package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Linq
import System.Threading
import System.Threading.Tasks
import Xunit

public class QueueDrainerTests {
    private sealed class CallbackDriver : IRunDriver {
        private let run Func[FifoWork, CancellationToken, Task[DrainStep]]
        internal init(run Func[FifoWork, CancellationToken, Task[DrainStep]]) { this.run = run }

        public func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] -> run(work, token)
    }

    private sealed class Fixture : IAsyncDisposable {
        internal let Events SessionEventCore
        internal let Queue SessionQueue
        internal let Drainer SessionQueueDrainer
        internal let Tasks OwnedTaskScope
        internal let Faults List[Exception] = List[Exception]()
        internal var Current bool = true
        internal var TurnActive bool

        internal init(flush Func[CancellationToken, Task]? = nil, setup Func[CancellationToken]? = nil) {
            let clock = ManualTimeProvider()
            let stateLock = RecursiveReadWriteLock.CreateSessionLock(clock)
            Events = SessionEventCore(RegistryKey.Issue("drainer"), stateLock, clock, () -> Current)
            Queue = SessionQueue(Events, stateLock)
            Tasks = OwnedTaskScope(clock)
            Drainer = SessionQueueDrainer(Queue, Events, Tasks, () -> Current, () -> TurnActive,
                () -> "interactive", _ -> Task.CompletedTask, Faults.Add, flush, setup)
        }

        public async func DisposeAsync() ValueTask {
            await Tasks.DisposeAsync()
            Events.Dispose()
        }
    }

    private let timeout TimeSpan = TimeSpan.FromSeconds(15)

    @Fact
    public async func SingleFlightTransitionsThroughDeferredIdleAndSettlesOnce() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let setup = Gate()
        let setupStarted = Gate()
        let run = Gate()
        let runStarted = Gate()
        let shell = fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Shell)
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(AwaitMcpLoad: (token CancellationToken) -> {
            let _ = setupStarted.TrySetResult()
            return setup.Task.WaitAsync(token)
        }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver(async (_ FifoWork, token CancellationToken) -> {
            runStarted.SetResult()
            await run.Task.WaitAsync(token)
            return DrainStep.TurnCompleted()
        }))
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
        let running = fixture.Drainer.TryDrainAsync()
        await setupStarted.Task.WaitAsync(timeout)
        Assert.Equal(SessionProcessingState.Draining, fixture.Drainer.State)
        Assert.False(await fixture.Drainer.TryDrainAsync())
        setup.SetResult()
        await runStarted.Task.WaitAsync(timeout)
        Assert.Equal(SessionProcessingState.RunActive, fixture.Drainer.State)
        run.SetResult()
        Assert.True(await running.WaitAsync(timeout))
        Assert.Equal(SessionProcessingState.IdleDeferred, fixture.Drainer.State)
        Assert.True(fixture.Drainer.IsProcessing)
        Assert.Single(TakeEvents(feed), item -> item.Type == "assistant.idle")

        let finish = Gate()
        let agents = Enumerable.Range(0, 100).Select(_ -> fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Agent)).ToArray()
        let completions = agents.Select(agent -> CompleteBackgroundAsync(agent, finish.Task)).ToArray()
        shell.Dispose()
        finish.SetResult()
        await Task.WhenAll(completions).WaitAsync(timeout)
        let settled = await UntilSettledAsync(feed)
        Assert.Equal([]string{"assistant.idle", "session.idle", "session.run_settled"}, settled.Select(item -> item.Type))
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
        Assert.False(fixture.Drainer.IsProcessing)
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        Assert.Equal("assistant.idle", Assert.Single(TakeEvents(feed)).Type)
    }

    @Fact
    public async func AbortClearsBothLanesAndWriterFaultDoesNotSplitTheIdleTail() Task {
        let fault = InvalidOperationException("writer flush failed")
        await using let fixture = Fixture(_ -> Task.FromException(fault))
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let request = SendRequests.ReadSingle(System.Text.Json.JsonElement.Parse("{\"sessionId\":\"drainer\",\"prompt\":\"steer\"}"))
        let _ = await fixture.Queue.EnqueueImmediateAsync(request, ImmediateClass.Visible)
        var abort = DrainStop.None
        var ran = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            ran++
            abort = DrainStop.Abort
            return Task.FromResult[DrainStep](DrainStep.StopAndClearAll())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(PendingStop: () -> abort, AbortAftermath: async (token CancellationToken) -> {
            let _ = await fixture.Events.EmitInfoAsync("test", "abort aftermath", nil, token)
        }))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        Assert.Equal(1, ran)
        Assert.Same(fault, Assert.Single(fixture.Faults))
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Empty(snapshot.Items)
        Assert.Empty(snapshot.Immediate)
        let records = TakeEvents(feed)
        Assert.Equal([]string{"session.info", "assistant.idle", "session.idle", "session.run_settled"},
            records.TakeLast(4).Select(item -> item.Type))
        for item in records.TakeLast(3) { Assert.True(item.Snapshot().Data.GetProperty("aborted").GetBoolean()) }
        Assert.True(records[records.Count - 2].Ephemeral)
        Assert.False(records[records.Count - 1].Ephemeral)
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
    }

    @Fact
    public async func LastPauseReleaseWakesTheQueueButActiveAndStaleStartsAreRefused() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let item = await fixture.Queue.EnqueueResumePendingAsync()
        let popped = TaskCompletionSource[int64](TaskCreationOptions.RunContinuationsAsynchronously)
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, token CancellationToken) -> {
            popped.SetResult(work.Item.Order)
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))
        fixture.TurnActive = true
        Assert.False(await fixture.Drainer.TryDrainAsync())
        fixture.TurnActive = false
        fixture.Current = false
        Assert.False(await fixture.Drainer.TryDrainAsync())
        fixture.Current = true
        var compactionActive = true
        var resumeRequested = false
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(CheckManualCompactionAndRequestResume: () -> {
            if compactionActive { resumeRequested = true }
            return compactionActive
        }))
        Assert.False(await fixture.Drainer.TryDrainAsync())
        Assert.True(resumeRequested)
        compactionActive = false
        Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, true))
        Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, true))
        Assert.False(await fixture.Drainer.TryDrainAsync())
        Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, false))
        Assert.Equal(item.Order, Assert.Single((await fixture.Queue.SnapshotAsync()).Items).Item.Order)
        Assert.False(popped.Task.IsCompleted)
        Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, false))
        Assert.Equal(item.Order, await popped.Task.WaitAsync(timeout))
        let _ = await UntilSettledAsync(feed)
    }

    @Fact
    public async func DeclinedItemReturnsAfterConcurrentPrependsAndBeforeOlderPendingWork() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let second = await fixture.Queue.EnqueueResumePendingAsync()
        let started = Gate()
        let release = Gate()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver(async (work FifoWork, token CancellationToken) -> {
            Assert.Equal(first.Order, work.Item.Order)
            started.SetResult()
            await release.Task.WaitAsync(token)
            return DrainStep.NotProcessed()
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        await started.Task.WaitAsync(timeout)
        let prepended = await fixture.Queue.EnqueueResumePendingAsync(prepend: true)
        release.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Equal([]int64{prepended.Order, first.Order, second.Order}, snapshot.Items.Select(item -> item.Item.Order))
        Assert.DoesNotContain(TakeEvents(feed), item -> item.Type == "session.idle")
    }

    @Fact
    public async func StaleDeferredWakeCannotPublishIdle() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let host = fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Host)
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> Task.FromResult[DrainStep](DrainStep.Continue())))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        Assert.Equal(SessionProcessingState.IdleDeferred, fixture.Drainer.State)
        fixture.Current = false
        host.Dispose()
        Assert.False(await fixture.Drainer.TryDrainAsync())
        Assert.DoesNotContain(TakeEvents(feed), item -> item.Type == "session.idle")
    }

    @Fact
    public async func NewQueuedWorkDuringFlushPrecedesTheIdleClaim() Task {
        let started = Gate()
        let release = Gate()
        await using let fixture = Fixture(token -> {
            let _ = started.TrySetResult()
            return release.Task.WaitAsync(token)
        })
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        var pops = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            pops++
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        await started.Task.WaitAsync(timeout)
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        release.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        let records = await UntilSettledAsync(feed)
        Assert.Equal(2, pops)
        Assert.Equal(2, records.Count(item -> item.Type == "assistant.idle"))
        Assert.Equal("session.idle", records[records.Count - 2].Type)
    }

    @Fact
    public async func AbortingSetupDoesNotPopAnItem() Task {
        using let cancellation = SessionTurnCancellation()
        await using let fixture = Fixture(setup: cancellation.BeginSetup)
        using let feed = fixture.Events.SubscribeBroadcast()
        let loading = Gate()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            AwaitMcpLoad: (token CancellationToken) -> {
                loading.SetResult()
                return Gate().Task.WaitAsync(token)
            }, AbortAftermath: async (token CancellationToken) -> { let _ = await fixture.Queue.ClearAllAsync(token) }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            throw InvalidOperationException("Run started after setup abort.")
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        await loading.Task.WaitAsync(timeout)
        await cancellation.AbortAsync()
        Assert.True(await draining.WaitAsync(timeout))
        let records = await UntilSettledAsync(feed)
        Assert.Equal(2, records.Count(item -> item.Type == "pending_messages.modified"))
        Assert.True(records[records.Count - 2].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
    }

    private func Gate() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    private async func CompleteBackgroundAsync(lease IDisposable, finish Task) Task {
        await finish.ConfigureAwait(false)
        lease.Dispose()
    }

    private func TakeEvents(feed BroadcastEventSubscription) List[RecordedSessionEvent] {
        let records = List[RecordedSessionEvent]()
        while feed.TryRead(out let record) { records.Add(record) }
        return records
    }

    private async func UntilSettledAsync(feed BroadcastEventSubscription) Task[List[RecordedSessionEvent]] {
        let records = List[RecordedSessionEvent]()
        for {
            let record = await feed.ReadAsync().AsTask().WaitAsync(timeout)
            records.Add(record)
            if record.Type == "session.run_settled" { return records }
        }
    }
}
