package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SendAdmissionTests {
    private sealed class Driver(run Func[FifoWork, CancellationToken, Task[DrainStep]]) : IRunDriver {
        public func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] -> run(work, token)
    }

    private sealed class CommitClock : TimeProvider {
        private var readsUntilCommit int32
        private var atCommit Action?

        internal func Arm(action Action) {
            atCommit = action
            // The envelope takes the first UTC reading; the post-staging commit takes the second.
            Volatile.Write(ref readsUntilCommit, 2)
        }

        public override func GetUtcNow() DateTimeOffset {
            if Interlocked.Decrement(ref readsUntilCommit) == 0 { atCommit?.Invoke() }
            return DateTimeOffset.UnixEpoch
        }
    }

    private sealed class HeldScheduler : TaskScheduler {
        internal let Queued TaskCompletionSource[Task] = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)

        protected override func QueueTask(task Task) -> Queued.SetResult(task)
        protected override func TryExecuteTaskInline(task Task, taskWasPreviouslyQueued bool) bool -> false
        protected override func GetScheduledTasks() IEnumerable[Task] -> Array.Empty[Task]()

        internal func Release() {
            if Queued.Task.IsCompletedSuccessfully { let _ = TryExecuteTask(Queued.Task.Result) }
        }
    }

    private sealed class Fixture : IAsyncDisposable {
        private let tasks OwnedTaskScope
        internal let Events SessionEventCore
        internal let Queue SessionQueue
        internal let Drainer SessionQueueDrainer
        internal let Admission SessionSendAdmission
        internal var Current bool = true
        internal var Mode SessionMode = SessionMode.Interactive

        internal init(nameOf Func[string, string?]? = nil, scheduler TaskScheduler? = nil,
                      files IWorkspaceFiles? = nil, eventClock TimeProvider? = nil) {
            let clock = ManualTimeProvider()
            let key = RegistryKey.Issue("send")
            let stateLock = RecursiveReadWriteLock.CreateSessionLock(clock)
            Events = SessionEventCore(key, stateLock, eventClock ?? clock, () -> Current)
            let filesForPath Func[string, IWorkspaceFiles]? = if files == nil { nil } else { (_ string) -> files }
            Queue = SessionQueue(Events, stateLock, nameOf, filesForPath)
            tasks = if scheduler == nil { OwnedTaskScope(clock) } else { OwnedTaskScope(scheduler, nil) }
            Drainer = SessionQueueDrainer(Queue, Events, tasks, () -> Current, () -> false,
                () -> "interactive", _ -> Task.CompletedTask, _ -> {})
            Admission = SessionSendAdmission(key, Queue, Drainer, () -> Current, () -> Mode, clock)
        }

        internal func Send(prompt string, fields string = "", options SendAdmissionOptions? = nil,
                           token CancellationToken = default(CancellationToken)) Task[string] ->
            Admission.SendAsync(JsonElement.Parse("{\"sessionId\":\"send\",\"prompt\":\"" + prompt + "\"" + fields + "}"),
                token, options)

        internal async func SendBatch(fields string) Task[string] {
            let request = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"send\",\"messages\":[{\"prompt\":\"first\"," +
                fields + "}]}"))
            let admitted = await Queue.EnqueueMessagesAsync(request)
            return Assert.Single(admitted.Items).MessageId
        }

        public async func DisposeAsync() ValueTask {
            await tasks.DisposeAsync()
            Events.Dispose()
        }
    }

    private let timeout TimeSpan = TimeSpan.FromSeconds(15)

    @Fact
    public async func BusyImmediateUsesSteeringAndWaitsForItsConsumingDrain() Task {
        await using let fixture = Fixture(files: RecordingExecutionTarget())
        let started = Gate()
        let release = Gate()
        fixture.Drainer.Driver.SetOrThrow(Driver(async (_ FifoWork, token CancellationToken) -> {
            started.SetResult()
            await release.Task.WaitAsync(token)
            let _ = await fixture.Queue.TakeReadyImmediateAsync(token)
            return DrainStep.TurnCompleted()
        }))
        let _ = await fixture.Send("initial").WaitAsync(timeout)
        await started.Task.WaitAsync(timeout)
        Assert.True(SpinWait.SpinUntil(() -> fixture.Drainer.SteeringConsumer != nil, timeout))
        fixture.Mode = SessionMode.Autopilot
        let sending = fixture.Send("steer", ",\"mode\":\"immediate\",\"wait\":true,\"agentMode\":\"shell\"," +
            "\"attachments\":[{\"type\":\"file\",\"path\":\"/a&b\",\"taggedFilesEntry\":\"forged\"}]")
        let snapshot = await fixture.Queue.SnapshotAsync().WaitAsync(timeout)
        Assert.False(sending.IsCompleted)
        Assert.Empty(snapshot.Items)
        let entry = Assert.Single(snapshot.Immediate)
        Assert.Equal(ImmediateDelivery.Steering, entry.Delivery)
        Assert.Equal("user", entry.Options.Message.Source)
        Assert.Equal(SendAgentMode.Autopilot, entry.Options.Options.AgentMode)
        Assert.Equal(2, entry.Options.ParamsJson.GetProperty("attachmentXmlVersion").GetInt32())
        for items in []JsonElement{entry.Options.Message.Attachments!!, entry.Options.ParamsJson.GetProperty("attachments")} {
            Assert.Equal("* /a&amp;b (error: path not found)", items[0].GetProperty("taggedFilesEntry").GetString())
        }
        Assert.NotNull(entry.Submission)
        release.SetResult()
        Assert.Equal(entry.MessageId, await sending.WaitAsync(timeout))
    }

    @Fact
    public async func ConsumedSteeringWaitReportsDriverFailure() Task {
        await using let fixture = Fixture()
        let read = Gate()
        let consumed = Gate()
        let fail = Gate()
        let failure = InvalidOperationException("driver failed after consuming steering")
        fixture.Drainer.Driver.SetOrThrow(Driver(async (_ FifoWork, token CancellationToken) -> {
            await read.Task.WaitAsync(token)
            let _ = Assert.Single(await fixture.Queue.TakeReadyImmediateAsync(token))
            consumed.SetResult()
            await fail.Task.WaitAsync(token)
            throw failure
        }))
        let _ = await fixture.Send("initial").WaitAsync(timeout)
        Assert.True(SpinWait.SpinUntil(() -> fixture.Drainer.SteeringConsumer != nil, timeout))
        let sending = fixture.Send("steer", ",\"mode\":\"immediate\",\"wait\":true")
        let snapshot = await fixture.Queue.SnapshotAsync().WaitAsync(timeout)
        Assert.Single(snapshot.Immediate)
        read.SetResult()
        await consumed.Task.WaitAsync(timeout)
        Assert.False(sending.IsCompleted)
        fail.SetResult()
        Assert.Same(failure, await Assert.ThrowsAsync[InvalidOperationException](() -> sending.WaitAsync(timeout)))
    }

    @Fact
    public async func ConsumedFifoWaitReportsRetirementFailure() Task {
        await using let fixture = Fixture()
        let retiring = Gate()
        let settle = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let failure = InvalidOperationException("retirement failed")
        fixture.Drainer.Driver.SetOrThrow(Driver((_ FifoWork, _ CancellationToken) ->
            Task.FromResult[DrainStep](DrainStep.TurnCompleted())))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(Retire: (_ int64?, token CancellationToken) -> {
            retiring.SetResult()
            return settle.Task.WaitAsync(token)
        }))
        let sending = fixture.Send("queued", ",\"wait\":true")
        await retiring.Task.WaitAsync(timeout)
        Assert.False(sending.IsCompleted)
        settle.SetException(failure)
        Assert.Same(failure, await Assert.ThrowsAsync[InvalidOperationException](() -> sending.WaitAsync(timeout)))
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func QueueClearOrRegistryRebuildRejectsAnInFlightAdmission(rebuild bool) Task {
        using let release = ManualResetEventSlim()
        let entered = Gate()
        await using let fixture = Fixture(_ -> {
            entered.SetResult()
            Assert.True(release.Wait(timeout))
            return "name"
        })
        using let feed = fixture.Events.SubscribeBroadcast()
        let sending = Task.Run(() -> fixture.Send("stale",
            ",\"attachments\":[{\"type\":\"session_reference\",\"sessionId\":\"other\"}]",
            SendAdmissionOptions(Experimental: true)))
        try {
            await entered.Task.WaitAsync(timeout)
            if rebuild { fixture.Current = false }
            else { Assert.Equal(0, await fixture.Queue.ClearAllAsync().WaitAsync(timeout)) }
        } finally { release.Set() }
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> sending.WaitAsync(timeout))
        Assert.Equal(RequestErrorCode.RequestCancelled, error.Error.Code)
        Assert.Contains("queue was cleared", error.Error.Message)
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Empty(snapshot.Items)
        Assert.Empty(snapshot.Immediate)
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        Assert.False(feed.TryRead(out _))
    }

    @Fact
    public async func WaitAndConcurrentAdmissionsPreserveFifoThroughTheConsumingDrain() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let seen = List[string]()
        let started = Gate()
        let release = Gate()
        let retiring = Gate()
        let retire = Gate()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(Retire: async (_ int64?, token CancellationToken) -> {
            retiring.SetResult()
            await retire.Task.WaitAsync(token)
            return false
        }))
        fixture.Drainer.Driver.SetOrThrow(Driver(async (work FifoWork, token CancellationToken) -> {
            let item = Assert.IsType[FifoItem.Message](work.Item)
            seen.Add(item.MessageId)
            if item.DisplayText == "first" {
                started.SetResult()
                await release.Task.WaitAsync(token)
            }
            return DrainStep.TurnCompleted()
        }))
        let first = fixture.Send("first", ",\"wait\":true")
        await started.Task.WaitAsync(timeout)
        let second = fixture.Send("second", ",\"wait\":true,\"mode\":null")
        let third = await fixture.Send("third", ",\"prepend\":true").WaitAsync(timeout)
        let fourth = await fixture.Send("fourth").WaitAsync(timeout)
        Assert.False(second.IsCompleted)
        release.SetResult()
        await retiring.Task.WaitAsync(timeout)
        Assert.False(first.IsCompleted)
        Assert.False(second.IsCompleted)
        retire.SetResult()
        let firstId = await first.WaitAsync(timeout)
        let secondId = await second.WaitAsync(timeout)
        Assert.Equal([]string{firstId, third, secondId, fourth}, seen.ToArray())
        var idle = false
        while feed.TryRead(out let record) { idle = idle || record.Type == "session.idle" }
        Assert.True(idle)
    }

    @Fact
    public async func InterruptIsUnsupportedWithoutQueueOrEventSideEffects() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> fixture.Send("no", ",\"mode\":\"interrupt\""))
        Assert.Equal(RequestErrorCode.InvalidParams, error.Error.Code)
        Assert.Equal("Invalid send mode 'interrupt'. Supported values are: enqueue, immediate.", error.Error.Message)
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Equal(0L, snapshot.LastOrder)
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        Assert.False(feed.TryRead(out _))
    }

    @Fact
    public async func DeclinedWorkDoesNotSettleAWaiterButClearingItDoes() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        fixture.Drainer.Driver.SetOrThrow(Driver((_ FifoWork, _ CancellationToken) ->
            Task.FromResult[DrainStep](DrainStep.NotProcessed())))
        let sending = fixture.Send("parked", ",\"wait\":true")
        var foregroundIdle = false
        while !foregroundIdle {
            let record = await feed.ReadAsync().AsTask().WaitAsync(timeout)
            foregroundIdle = record.Type == "assistant.idle"
        }
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.False(sending.IsCompleted)
        Assert.Equal(1, await fixture.Queue.ClearAllAsync().WaitAsync(timeout))
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> sending.WaitAsync(timeout))
        Assert.Equal(RequestErrorCode.RequestCancelled, error.Error.Code)
    }

    @Fact
    public async func FullClearPreventsAnInFlightDeclineFromRestoringItsItem() Task {
        await using let fixture = Fixture()
        let popped = Gate()
        let decline = Gate()
        let seen = List[string]()
        fixture.Drainer.Driver.SetOrThrow(Driver(async (work FifoWork, token CancellationToken) -> {
            let prompt = Assert.IsType[FifoItem.Message](work.Item).DisplayText
            seen.Add(prompt)
            if prompt != "discard" { return DrainStep.TurnCompleted() }
            popped.SetResult()
            await decline.Task.WaitAsync(token)
            return DrainStep.NotProcessed()
        }))
        let discarded = fixture.Send("discard", ",\"wait\":true")
        await popped.Task.WaitAsync(timeout)
        Assert.Equal(0, await fixture.Queue.ClearAllAsync().WaitAsync(timeout))
        decline.SetResult()
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> discarded.WaitAsync(timeout))
        Assert.Equal(RequestErrorCode.RequestCancelled, error.Error.Code)
        Assert.Contains("queue was cleared", error.Error.Message)
        let _ = await fixture.Send("fresh", ",\"wait\":true").WaitAsync(timeout)
        Assert.Equal([]string{"discard", "fresh"}, seen.ToArray())
        Assert.Empty((await fixture.Queue.SnapshotAsync()).Items)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AdmissionAfterAnAbortClearWakesWhenAftermathRetires(inline bool) Task {
        await using let fixture = Fixture()
        let started = Gate()
        let abort = Gate()
        let request = DrainAbortRequest()
        let cleared = Gate()
        let retire = Gate()
        let seen = List[string]()
        fixture.Drainer.Driver.SetOrThrow(Driver(async (work FifoWork, token CancellationToken) -> {
            let prompt = Assert.IsType[FifoItem.Message](work.Item).DisplayText
            seen.Add(prompt)
            if prompt == "running" {
                started.SetResult()
                await abort.Task.WaitAsync(token)
            }
            return DrainStep.TurnCompleted()
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if abort.Task.IsCompleted && !retire.Task.IsCompleted { DrainStop(request) } else { DrainStop.None },
            AbortAftermath: async (_ DrainAbortRequest, token CancellationToken) -> {
                Assert.Equal(1, await fixture.Queue.ClearAllAsync(token))
                cleared.SetResult()
                await retire.Task.WaitAsync(token)
            }))
        let first = fixture.Send("running", if inline { ",\"wait\":true" } else { "" })
        await started.Task.WaitAsync(timeout)
        let _ = await fixture.Send("cleared").WaitAsync(timeout)
        abort.SetResult()
        await cleared.Task.WaitAsync(timeout)
        let sending = fixture.Send("after-clear", ",\"wait\":true")
        let queued = Assert.Single((await fixture.Queue.SnapshotAsync()).Items)
        Assert.Equal("after-clear", Assert.IsType[FifoItem.Message](queued.Item).DisplayText)
        Assert.False(sending.IsCompleted)
        retire.SetResult()
        let _ = await first.WaitAsync(timeout)
        let _ = await sending.WaitAsync(timeout)
        Assert.Equal([]string{"running", "after-clear"}, seen.ToArray())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func WaitingDuringSetupCanEndWithoutStoppingTheOwnedDrain(cancelCaller bool) Task {
        await using let fixture = Fixture()
        using let caller = CancellationTokenSource()
        let setup = Gate()
        let release = Gate()
        let seen = List[string]()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(AwaitMcpLoad: (token CancellationToken) -> {
            setup.SetResult()
            return release.Task.WaitAsync(token)
        }))
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            seen.Add(Assert.IsType[FifoItem.Message](work.Item).DisplayText)
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        }))
        let sending = fixture.Send("pending", ",\"wait\":true", token: caller.Token)
        await setup.Task.WaitAsync(timeout)
        let drained = fixture.Drainer.WaitForReservationReleaseAsync()
        if cancelCaller {
            caller.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> sending.WaitAsync(timeout))
            Assert.Single((await fixture.Queue.SnapshotAsync()).Items)
        } else {
            Assert.Equal(1, await fixture.Queue.ClearAllAsync().WaitAsync(timeout))
            let error = await Assert.ThrowsAsync[StructuredRequestException](() -> sending.WaitAsync(timeout))
            Assert.Equal(RequestErrorCode.RequestCancelled, error.Error.Code)
            Assert.Contains("queue was cleared", error.Error.Message)
        }
        Assert.False(drained.IsCompleted)
        Assert.Empty(seen)
        release.SetResult()
        await drained.WaitAsync(timeout)
        Assert.Equal(if cancelCaller { []string{"pending"} } else { Array.Empty[string]() }, seen.ToArray())
        Assert.Empty((await fixture.Queue.SnapshotAsync()).Items)
    }

    @Fact
    public async func IdleWaitingSendStartsWithoutTheDeferredScheduler() Task {
        let scheduler = HeldScheduler()
        await using let fixture = Fixture(scheduler: scheduler)
        let deferredRan = Gate()
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            if Assert.IsType[FifoItem.Message](work.Item).DisplayText == "deferred" { deferredRan.SetResult() }
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        }))
        try {
            let inlineSend = fixture.Send("inline", ",\"wait\":true")
            Assert.Same(inlineSend, await Task.WhenAny(inlineSend, scheduler.Queued.Task).WaitAsync(timeout))
            let _ = await inlineSend.WaitAsync(timeout)
            Assert.False(scheduler.Queued.Task.IsCompleted)

            let _ = await fixture.Send("deferred").WaitAsync(timeout)
            let _ = await scheduler.Queued.Task.WaitAsync(timeout)
            Assert.False(deferredRan.Task.IsCompleted)
        } finally {
            scheduler.Release()
        }
        await deferredRan.Task.WaitAsync(timeout)
    }

    @Fact
    public async func ImmediateDuringDriverInvocationDoesNotEnterSteeringBeforeATaskIsPublished() Task {
        await using let fixture = Fixture()
        let entered = Gate()
        using let release = ManualResetEventSlim()
        let complete = Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            if Assert.IsType[FifoItem.Message](work.Item).DisplayText == "initial" {
                entered.SetResult()
                Assert.True(release.Wait(timeout))
            }
            return complete
        }))
        let _ = await fixture.Send("initial").WaitAsync(timeout)
        await entered.Task.WaitAsync(timeout)
        var sending Task[string]
        var queued FifoItem.Message
        try {
            sending = fixture.Send("next", ",\"mode\":\"immediate\",\"wait\":true")
            let snapshot = await fixture.Queue.SnapshotAsync().WaitAsync(timeout)
            Assert.Empty(snapshot.Immediate)
            queued = Assert.IsType[FifoItem.Message](Assert.Single(snapshot.Items).Item)
            Assert.Equal(FifoDelivery.Queued, queued.Delivery)
        } finally {
            release.Set()
        }
        Assert.Equal(queued.MessageId, await sending.WaitAsync(timeout))
    }

    @Fact
    public async func ImmediateFallsBackToFifoIfItsConsumerRetiresDuringCommitClockRead() Task {
        let clock = CommitClock()
        using let retired = ManualResetEventSlim()
        await using let fixture = Fixture(eventClock: clock)
        let running = TaskCompletionSource[DrainStep](TaskCreationOptions.RunContinuationsAsynchronously)
        let seen = List[string]()
        var fifoMessageId string? = nil
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            let item = Assert.IsType[FifoItem.Message](work.Item)
            seen.Add(item.DisplayText)
            if item.DisplayText == "initial" { return running.Task }
            Assert.Equal(FifoDelivery.Queued, item.Delivery)
            fifoMessageId = item.MessageId
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(AfterItem: (work FifoWork, _ DrainStep, _ CancellationToken) -> {
            if Assert.IsType[FifoItem.Message](work.Item).DisplayText == "initial" { retired.Set() }
            return Task.CompletedTask
        }))
        let _ = await fixture.Send("initial").WaitAsync(timeout)
        Assert.True(SpinWait.SpinUntil(() -> fixture.Drainer.SteeringConsumer != nil, timeout))
        clock.Arm(() -> {
            running.SetResult(DrainStep.TurnCompleted())
            Assert.True(retired.Wait(timeout))
        })
        try {
            let id = await fixture.Send("next", ",\"mode\":\"immediate\",\"wait\":true").WaitAsync(timeout)
            Assert.Equal(id, fifoMessageId)
            Assert.Equal([]string{"initial", "next"}, seen.ToArray())
            let snapshot = await fixture.Queue.SnapshotAsync().WaitAsync(timeout)
            Assert.Empty(snapshot.Items)
            Assert.Empty(snapshot.Immediate)
        } finally {
            let _ = running.TrySetResult(DrainStep.TurnCompleted())
        }
    }

    @Fact
    public async func ImmediateAfterDriverReturnsQueuesWhileAfterItemIsStillRunning() Task {
        await using let fixture = Fixture()
        let afterItem = Gate()
        let release = Gate()
        let seen = List[string]()
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            seen.Add(Assert.IsType[FifoItem.Message](work.Item).DisplayText)
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(AfterItem: (work FifoWork, _ DrainStep, token CancellationToken) -> {
            if Assert.IsType[FifoItem.Message](work.Item).DisplayText != "initial" { return Task.CompletedTask }
            afterItem.SetResult()
            return release.Task.WaitAsync(token)
        }))
        let _ = await fixture.Send("initial").WaitAsync(timeout)
        await afterItem.Task.WaitAsync(timeout)
        let sending = fixture.Send("next", ",\"mode\":\"immediate\",\"wait\":true")
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Empty(snapshot.Immediate)
        let queued = Assert.IsType[FifoItem.Message](Assert.Single(snapshot.Items).Item)
        Assert.Equal("next", queued.DisplayText)
        Assert.Equal(FifoDelivery.Queued, queued.Delivery)
        release.SetResult()
        Assert.Equal(queued.MessageId, await sending.WaitAsync(timeout))
        Assert.Equal([]string{"initial", "next"}, seen.ToArray())
    }

    @Fact
    public async func DeferralAndManualCompactionQueueWithoutWakingAndKeepInternalIdentity() Task {
        await using let fixture = Fixture()
        let seen = List[FifoItem.Message]()
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            seen.Add(Assert.IsType[FifoItem.Message](work.Item))
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        }))
        let id = await fixture.Send("deferred", ",\"messageId\":\"spoof\",\"__galaxyMessageId\":\"spoof\",\"mode\":null",
            SendAdmissionOptions(MessageId: "internal", DeferInitialProcessing: true))
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
        let _ = await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, true)
        let _ = await fixture.Send("compacting", ",\"mode\":\"immediate\"")
        let snapshot = await fixture.Queue.SnapshotAsync()
        let item = Assert.IsType[FifoItem.Message](snapshot.Items[0].Item)
        Assert.Equal("internal", id)
        Assert.Equal(id, item.MessageId)
        Assert.False(item.ParamsJson.TryGetProperty("messageId", out _))
        Assert.False(item.ParamsJson.TryGetProperty("__galaxyMessageId", out _))
        Assert.False(item.ParamsJson.TryGetProperty("mode", out _))
        Assert.Equal(SendMode.Enqueue, snapshot.Items[0].TurnOptions!!.Mode)
        Assert.Equal(2, snapshot.Items.Length)
        Assert.Empty(snapshot.Immediate)
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
        let _ = await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, false)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal([]string{"deferred", "compacting"}, seen.Select(item -> item.DisplayText).ToArray())
    }

    @Fact
    public async func BoundSendPreservesRawAttachmentFieldsWhenAddingLabels() Task {
        await using let fixture = Fixture(_ -> "Original name")
        let directory = "{\"type\":\"directory\", \"path\":\"/dir\", \"opaque\":\"\\ud800\"}"
        let opaque = "{\"text\":\"\\ud800\", \"number\":1e+2}"
        let reference = "{\"type\":\"session_reference\",\"sessionId\":\"other\",\"opaque\":$opaque}"
        let id = await fixture.Send("deferred", ",\"mode\":null,\"attachments\":[$directory,$reference]",
            SendAdmissionOptions(DeferInitialProcessing: true, Experimental: true)).WaitAsync(timeout)
        let item = Assert.IsType[FifoItem.Message](Assert.Single((await fixture.Queue.SnapshotAsync()).Items).Item)
        Assert.Equal(id, item.MessageId)
        Assert.False(item.ParamsJson.TryGetProperty("mode", out _))
        Assert.Equal(2, item.ParamsJson.GetProperty("attachmentXmlVersion").GetInt32())
        let attachments = item.ParamsJson.GetProperty("attachments")
        Assert.Equal(directory, attachments[0].GetRawText())
        Assert.Equal(opaque, attachments[1].GetProperty("opaque").GetRawText())
        Assert.Equal("Original name", attachments[1].GetProperty("label").GetString())
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func OrdinarySendWaitsForEarlierAttachmentStatUnlessTheQueueWasCleared(batch bool, clear bool) Task {
        let entered = Gate()
        let stat = TaskCompletionSource[WorkspaceStat?](TaskCreationOptions.RunContinuationsAsynchronously)
        let files = RecordingExecutionTarget(stat: (_ string, token CancellationToken) -> {
            entered.SetResult()
            return ValueTask[WorkspaceStat?](stat.Task.WaitAsync(token))
        })
        await using let fixture = Fixture(files: files)
        let fields = "\"attachments\":[{\"type\":\"file\",\"path\":\"/attachment\"}]"
        let first = if batch { fixture.SendBatch(fields) } else { fixture.Send("first", "," + fields) }
        var second Task[string]
        try {
            await entered.Task.WaitAsync(timeout)
            if clear { Assert.Equal(0, await fixture.Queue.ClearAllAsync().WaitAsync(timeout)) }
            second = fixture.Send("second")
            if clear { let _ = await second.WaitAsync(timeout) }
            else {
                Assert.False(second.IsCompleted)
                Assert.Empty((await fixture.Queue.SnapshotAsync().WaitAsync(timeout)).Items)
            }
        } finally { stat.SetResult(WorkspaceStat(WorkspaceEntryKind.File, 0L, DateTimeOffset.UnixEpoch)) }
        var ids []string
        if clear {
            let error = await Assert.ThrowsAsync[StructuredRequestException](() -> first.WaitAsync(timeout))
            Assert.Equal(RequestErrorCode.RequestCancelled, error.Error.Code)
            ids = []string{await second.WaitAsync(timeout)}
        } else { ids = await Task.WhenAll(first, second).WaitAsync(timeout) }
        let snapshot = await fixture.Queue.SnapshotAsync().WaitAsync(timeout)
        Assert.Equal(ids, snapshot.Items.Select(work -> switch work.Item {
            case messages is FifoItem.Messages: Assert.Single(messages.Items).MessageId
            default: Assert.IsType[FifoItem.Message](work.Item).MessageId
        }).ToArray())
        Assert.Equal("stat:/attachment", Assert.Single(files.Calls))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SteeringBypassesAnEarlierStatButItsFifoFallbackDoesNot(loseConsumer bool) Task {
        let entered = Gate()
        let stat = TaskCompletionSource[WorkspaceStat?](TaskCreationOptions.RunContinuationsAsynchronously)
        let files = RecordingExecutionTarget(stat: (_ string, token CancellationToken) -> {
            entered.SetResult()
            return ValueTask[WorkspaceStat?](stat.Task.WaitAsync(token))
        })
        await using let fixture = Fixture(files: files)
        let running = TaskCompletionSource[DrainStep](TaskCreationOptions.RunContinuationsAsynchronously)
        let committing = Gate()
        let seen = List[string]()
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            let item = Assert.IsType[FifoItem.Message](work.Item)
            seen.Add(item.DisplayText)
            return if item.DisplayText == "initial" { running.Task } else { Task.FromResult[DrainStep](DrainStep.TurnCompleted()) }
        }))
        var queued Task[string]
        var sending Task[string]
        try {
            let _ = await fixture.Send("initial").WaitAsync(timeout)
            Assert.True(SpinWait.SpinUntil(() -> fixture.Drainer.SteeringConsumer != nil, timeout))
            queued = fixture.Send("queued", ",\"wait\":true,\"attachments\":[{\"type\":\"file\",\"path\":\"/attachment\"}]")
            await entered.Task.WaitAsync(timeout)
            if loseConsumer {
                fixture.Queue.BeforeSteeringCommitForTest = () -> {
                    let _ = running.TrySetResult(DrainStep.TurnCompleted())
                    let _ = committing.TrySetResult()
                }
            }
            sending = fixture.Send("steer", if loseConsumer { ",\"mode\":\"immediate\",\"wait\":true" } else { ",\"mode\":\"immediate\"" })
            if loseConsumer {
                await committing.Task.WaitAsync(timeout)
                Assert.False(sending.IsCompleted)
                let snapshot = await fixture.Queue.SnapshotAsync().WaitAsync(timeout)
                Assert.Empty(snapshot.Items)
                Assert.Empty(snapshot.Immediate)
            } else {
                let id = await sending.WaitAsync(timeout)
                Assert.False(queued.IsCompleted)
                let entries = await fixture.Queue.TakeReadyImmediateAsync().WaitAsync(timeout)
                Assert.Equal(id, Assert.Single(entries).MessageId)
            }
        } finally {
            stat.SetResult(WorkspaceStat(WorkspaceEntryKind.File, 0L, DateTimeOffset.UnixEpoch))
            let _ = running.TrySetResult(DrainStep.TurnCompleted())
        }
        let _ = await Task.WhenAll(queued, sending).WaitAsync(timeout)
        let expected = if loseConsumer { []string{"initial", "queued", "steer"} } else { []string{"initial", "queued"} }
        Assert.Equal(expected, seen.ToArray())
    }

    @Fact
    public async func ImmediateWithoutAConsumerWaitsForEarlierPreparation() Task {
        using let release = ManualResetEventSlim()
        let entered = Gate()
        await using let fixture = Fixture(_ -> {
            entered.SetResult()
            Assert.True(release.Wait(timeout))
            return "name"
        })
        let first = Task.Run(() -> fixture.Send("first",
            ",\"attachments\":[{\"type\":\"session_reference\",\"sessionId\":\"other\"}]",
            SendAdmissionOptions(Experimental: true)))
        var immediate Task[string]
        try {
            await entered.Task.WaitAsync(timeout)
            immediate = fixture.Send("immediate", ",\"mode\":\"immediate\"")
            Assert.False(immediate.IsCompleted)
            Assert.Empty((await fixture.Queue.SnapshotAsync()).Items)
        } finally { release.Set() }
        let firstId = await first.WaitAsync(timeout)
        let secondId = await immediate.WaitAsync(timeout)
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Equal([]string{firstId, secondId},
            snapshot.Items.Select(work -> Assert.IsType[FifoItem.Message](work.Item).MessageId).ToArray())
        Assert.Empty(snapshot.Immediate)
    }

    @Fact
    public async func BackgroundCompletionSuppressesPreviewAndDrainsAfterLastLease() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        using let shell = fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Shell)
        using let agent = fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Agent)
        let consumed = TaskCompletionSource[FifoItem.Message](TaskCreationOptions.RunContinuationsAsynchronously)
        fixture.Drainer.Driver.SetOrThrow(Driver((work FifoWork, _ CancellationToken) -> {
            consumed.SetResult(Assert.IsType[FifoItem.Message](work.Item))
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        }))
        let id = await fixture.Send("notification", ",\"source\":\"system\"",
            SendAdmissionOptions(Visible: false, DeferInitialProcessing: true, BackgroundCompletion: true))
        shell.Dispose()
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        Assert.False(consumed.Task.IsCompleted)
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
        Assert.False(feed.TryRead(out _))
        Assert.Single((await fixture.Queue.SnapshotAsync()).Items)
        agent.Dispose()
        Assert.Equal(id, (await consumed.Task.WaitAsync(timeout)).MessageId)
        Assert.Equal("pending_messages.modified", (await feed.ReadAsync().AsTask().WaitAsync(timeout)).Type)
    }

    private func Gate() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
}
