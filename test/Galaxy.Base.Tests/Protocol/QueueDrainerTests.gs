package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Network
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class QueueDrainerTests {
    private sealed class CallbackDriver : IRunDriver {
        private let run Func[FifoWork, CancellationToken, Task[DrainStep]]
        internal init(run Func[FifoWork, CancellationToken, Task[DrainStep]]) { this.run = run }

        public func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] -> run(work, token)
    }

    private sealed class ObservedClock(onArmed Action[TimeSpan]? = nil) : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider()
        internal let Armed TaskCompletionSource[TimeSpan] =
            TaskCompletionSource[TimeSpan](TaskCreationOptions.RunContinuationsAsynchronously)

        internal func Advance(delta TimeSpan) -> clock.Advance(delta)
        public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
        public override func GetTimestamp() int64 -> clock.GetTimestamp()
        public override prop TimestampFrequency int64 -> clock.TimestampFrequency

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = clock.CreateTimer(callback, state, dueTime, period)
            let _ = Armed.TrySetResult(dueTime)
            onArmed?.Invoke(dueTime)
            return timer
        }
    }

    private sealed class Fixture : IAsyncDisposable {
        internal let Events SessionEventCore
        internal let Queue SessionQueue
        internal let StateLock RecursiveReadWriteLock
        internal let Drainer SessionQueueDrainer
        internal let Admission SessionSendAdmission
        internal let Tasks OwnedTaskScope
        internal let Faults List[Exception] = List[Exception]()
        internal var Current bool = true
        internal var TurnActive bool

        internal init(flush Func[CancellationToken, Task]? = nil, setup Func[CancellationToken]? = nil,
                      lockClock TimeProvider? = nil, stamp Func[EventEmission, JsonElement]? = nil,
                      flushDetached Func[CancellationToken, Task]? = nil, pauseClock TimeProvider? = nil) {
            let clock = ManualTimeProvider()
            let key = RegistryKey.Issue("drainer")
            StateLock = RecursiveReadWriteLock.CreateSessionLock(lockClock ?? clock)
            Events = SessionEventCore(key, StateLock, clock, () -> Current, stamp: stamp)
            Queue = SessionQueue(Events, StateLock)
            Tasks = OwnedTaskScope(clock)
            Drainer = SessionQueueDrainer(Queue, Events, Tasks, () -> Current, () -> TurnActive,
                () -> "interactive", flushDetached ?? ((_ CancellationToken) -> Task.CompletedTask), Faults.Add, flush, setup,
                clock: pauseClock)
            Admission = SessionSendAdmission(key, Queue, Drainer, () -> Current, () -> SessionMode.Interactive, clock)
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
        Assert.Equal([]string{"session.idle", "session.run_settled"}, settled.Select(item -> item.Type))
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
        Assert.False(fixture.Drainer.IsProcessing)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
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
            abort = DrainStop(DrainAbortRequest())
            return Task.FromResult[DrainStep](DrainStep.StopAndClearAll())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(PendingStop: () -> abort,
            AbortAftermath: async (_ DrainAbortRequest, token CancellationToken) -> {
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
        Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, true))
        release.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Equal([]int64{prepended.Order, first.Order, second.Order}, snapshot.Items.Select(item -> item.Item.Order))
        Assert.DoesNotContain(TakeEvents(feed), item -> item.Type == "session.idle")
    }

    @Theory
    @InlineData("admission", 2)
    @InlineData("process", 2)
    @InlineData("process during cleanup", 2)
    @InlineData("none", 1)
    @InlineData("idle check", 1)
    @InlineData("paused admission", 1)
    public async func DeclinedRetirementRescansOnlyForEligibleWake(wake string, expectedAttempts int32) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let retiring = Gate()
        let release = Gate()
        let duringCleanup = wake == "process during cleanup"
        let hold Func[CancellationToken, Task] = token -> {
            let _ = retiring.TrySetResult()
            return release.Task.WaitAsync(token)
        }
        var attempts = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            Assert.Equal(first.Order, work.Item.Order)
            attempts++
            return Task.FromResult[DrainStep](DrainStep.NotProcessed())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            AfterItem: (_ FifoWork, step DrainStep, token CancellationToken) ->
                if duringCleanup && step is DrainStep.NotProcessed { hold(token) } else { Task.CompletedTask },
            Retire: async (_ int64?, token CancellationToken) -> {
                if !duringCleanup { await hold(token) }
                return false
            }))

        let draining = fixture.Drainer.TryDrainAsync()
        await retiring.Task.WaitAsync(timeout)
        if duringCleanup || wake is "process" or "paused admission" { Assert.False(await fixture.Drainer.TryDrainAsync()) }
        if wake == "paused admission" { Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, true)) }
        if wake is "admission" or "paused admission" { let _ = await fixture.Queue.EnqueueResumePendingAsync() }
        if wake == "idle check" { fixture.Queue.WakeDrainer.Value.Invoke(QueueWake.IdleCheck, 0L) }
        release.SetResult()

        Assert.True(await draining.WaitAsync(timeout))
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal(expectedAttempts, attempts)
        Assert.True(fixture.Drainer.IsProcessing)
        Assert.Equal(first.Order, (await fixture.Queue.SnapshotAsync()).Items[0].Item.Order)
        Assert.DoesNotContain(TakeEvents(feed), item -> item.Type is "session.idle" or "session.run_settled")
        Assert.Empty(fixture.Faults)
    }

    @Theory
    @InlineData("none")
    @InlineData("before retry")
    @InlineData("during setup")
    @InlineData("at writer")
    public async func CoalescedDeclineWakesKeepAdmissionThroughInterruptedRescan(pauseAt string) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let retiring = Gate()
        let releaseRetirement = Gate()
        let pauseDuringRetry = pauseAt is "during setup" or "at writer"
        let retrySetup = Gate()
        let releaseRetrySetup = Gate()
        let beforeWriter = Gate()
        let releaseWriter = Gate()
        let rescanStarted = Gate()
        let releaseRescan = Gate()
        let abortRequested = Gate()
        let abortCleared = Gate()
        let abort = DrainAbortRequest()
        let processed = List[int64]()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            processed.Add(work.Item.Order)
            return if processed.Count == 1 { Task.FromResult[DrainStep](DrainStep.NotProcessed()) }
                else { Task.FromResult[DrainStep](DrainStep.Continue()) }
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            Retire: async (_ int64?, token CancellationToken) -> {
                if retiring.TrySetResult() { await releaseRetirement.Task.WaitAsync(token) }
                return false
            },
            AwaitMcpLoad: (token CancellationToken) -> {
                if !retiring.Task.IsCompleted || abortCleared.Task.IsCompleted { return Task.CompletedTask }
                if pauseDuringRetry && retrySetup.TrySetResult() { return releaseRetrySetup.Task.WaitAsync(token) }
                rescanStarted.SetResult()
                return releaseRescan.Task.WaitAsync(token)
            },
            SandboxBlockReason: async (token CancellationToken) -> {
                if pauseAt == "at writer" && releaseRetrySetup.Task.IsCompleted && beforeWriter.TrySetResult() {
                    // This policy check runs after the scan's pause check and before FIFO reservation.
                    await releaseWriter.Task.WaitAsync(token)
                }
                let reason string? = nil
                return reason
            },
            PendingStop: () -> if abortRequested.Task.IsCompleted && !abortCleared.Task.IsCompleted {
                DrainStop(abort)
            } else { DrainStop.None },
            AbortAftermath: (request DrainAbortRequest, _ CancellationToken) -> {
                Assert.Same(abort, request)
                Assert.Equal(first.Order, Assert.Single(processed))
                abortCleared.SetResult()
                return Task.CompletedTask
            }))

        let draining = fixture.Drainer.TryDrainAsync()
        await retiring.Task.WaitAsync(timeout)
        let later = await fixture.Queue.EnqueueResumePendingAsync()
        Assert.False(await fixture.Drainer.TryDrainAsync())
        if pauseAt != "none" { Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, true)) }
        releaseRetirement.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        if pauseAt != "none" {
            Assert.False(rescanStarted.Task.IsCompleted)
            Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, false))
        }
        if pauseDuringRetry {
            await retrySetup.Task.WaitAsync(timeout)
            if pauseAt == "at writer" {
                releaseRetrySetup.SetResult()
                await beforeWriter.Task.WaitAsync(timeout)
                Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Sandbox, true))
                releaseWriter.SetResult()
            } else {
                Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Sandbox, true))
                releaseRetrySetup.SetResult()
            }
            await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
            Assert.False(rescanStarted.Task.IsCompleted)
            Assert.Equal(first.Order, Assert.Single(processed))
            Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Sandbox, false))
        }

        await rescanStarted.Task.WaitAsync(timeout)
        abortRequested.SetResult()
        releaseRescan.SetResult()
        let _ = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal([]int64{first.Order, first.Order, later.Order}, processed)
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func RemovingDeclinedItemDuringRetirementSkipsDeferredRetry() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let item = await fixture.Queue.EnqueueResumePendingAsync()
        let cleaningUp = Gate()
        let releaseCleanup = Gate()
        let retiring = Gate()
        let releaseRetirement = Gate()
        var pops = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, _ CancellationToken) -> {
            pops++
            return Task.FromResult[DrainStep](DrainStep.NotProcessed())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            AfterItem: (_ FifoWork, step DrainStep, token CancellationToken) -> {
                Assert.IsType[DrainStep.NotProcessed](step)
                cleaningUp.SetResult()
                return releaseCleanup.Task.WaitAsync(token)
            },
            Retire: async (_ int64?, token CancellationToken) -> {
                if retiring.TrySetResult() { await releaseRetirement.Task.WaitAsync(token) }
                return false
            }))

        let draining = fixture.Drainer.TryDrainAsync()
        await cleaningUp.Task.WaitAsync(timeout)
        Assert.False(await fixture.Drainer.TryDrainAsync())
        releaseCleanup.SetResult()
        await retiring.Task.WaitAsync(timeout)
        Assert.Equal(1, await fixture.Queue.RemoveAsync(item.Order))
        releaseRetirement.SetResult()

        Assert.True(await draining.WaitAsync(timeout))
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        let records = TakeEvents(feed)
        Assert.Equal(1, pops)
        Assert.False(fixture.Drainer.IsProcessing)
        Assert.Single(records, record -> record.Type == "assistant.idle")
        Assert.Single(records, record -> record.Type == "session.run_settled")
        Assert.Empty(fixture.Faults)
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

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func NewQueuedWorkDuringFlushPrecedesTheIdleClaim(aborts bool) Task {
        let started = Gate()
        let release = Gate()
        let abortRequested = Gate()
        let request = DrainAbortRequest()
        await using let fixture = Fixture(token -> {
            let _ = started.TrySetResult()
            return release.Task.WaitAsync(token)
        })
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        var pops = 0
        var aftermaths = 0
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if abortRequested.Task.IsCompleted && aftermaths == 0 {
                DrainStop(request)
            } else { DrainStop.None },
            AbortAftermath: (attempted DrainAbortRequest, _ CancellationToken) -> {
                Assert.Same(request, attempted)
                Assert.Equal(1, pops)
                aftermaths++
                return Task.CompletedTask
            }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            pops++
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        await started.Task.WaitAsync(timeout)
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        if aborts { abortRequested.SetResult() }
        release.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        let records = await UntilSettledAsync(feed)
        Assert.Equal(2, pops)
        Assert.Equal(if aborts { 1 } else { 0 }, aftermaths)
        if aborts { Assert.True(records[records.Count - 1].Snapshot().Data.GetProperty("aborted").GetBoolean()) }
        else { Assert.Equal(2, records.Count(item -> item.Type == "assistant.idle")) }
        Assert.Equal("session.idle", records[records.Count - 2].Type)
        Assert.Empty(fixture.Faults)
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
            }, AbortAftermath: async (_ DrainAbortRequest, token CancellationToken) -> {
                let _ = await fixture.Queue.ClearAllAsync(token)
            }))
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

    @Fact
    public async func AdmissionAfterStopClearStartsFreshCycle() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let retiring = Gate()
        let release = Gate()
        let processed = List[int64]()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(Retire: async (_ int64?, token CancellationToken) -> {
            let _ = retiring.TrySetResult()
            await release.Task.WaitAsync(token)
            return false
        }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            processed.Add(work.Item.Order)
            return if work.Item.Order == first.Order {
                Task.FromResult[DrainStep](DrainStep.StopAndClearAll())
            } else { Task.FromResult[DrainStep](DrainStep.Continue()) }
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        try {
            await retiring.Task.WaitAsync(timeout)
            Assert.Empty((await fixture.Queue.SnapshotAsync()).Items)
            let request = SendRequests.ReadSingle(System.Text.Json.JsonElement.Parse("{\"sessionId\":\"drainer\",\"prompt\":\"late\"}"))
            let late = await fixture.Queue.EnqueueMessageAsync(request)
            release.SetResult()
            Assert.True(await draining.WaitAsync(timeout))
            let _ = await UntilSettledAsync(feed)
            await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
            Assert.Equal([]int64{first.Order, late.Order}, processed)
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FinalBackgroundReleaseRechecksGatedQueue(duringRetirement bool) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let item = await fixture.Queue.EnqueueResumePendingAsync()
        using let shell = fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Shell)
        let eligible = Gate()
        let retiring = Gate()
        let release = Gate()
        let popped = TaskCompletionSource[int64](TaskCreationOptions.RunContinuationsAsynchronously)
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(CanPop: (_ FifoWork) -> eligible.Task.IsCompleted,
            Retire: async (_ int64?, token CancellationToken) -> {
                let _ = retiring.TrySetResult()
                await release.Task.WaitAsync(token)
                return false
            }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            popped.SetResult(work.Item.Order)
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))
        let first = fixture.Drainer.TryDrainAsync()
        await retiring.Task.WaitAsync(timeout)
        Assert.False(popped.Task.IsCompleted)
        if !duringRetirement {
            release.SetResult()
            Assert.True(await first.WaitAsync(timeout))
        }
        eligible.SetResult()
        shell.Dispose()
        if duringRetirement { release.SetResult() }
        Assert.True(await first.WaitAsync(timeout))
        Assert.Equal(item.Order, await popped.Task.WaitAsync(timeout))
        let _ = await UntilSettledAsync(feed)
    }

    @Fact
    public async func SuspendWhilePopWaitsForWriterPreservesItem() Task {
        let clock = ObservedClock()
        await using let fixture = Fixture(lockClock: clock)
        using let feed = fixture.Events.SubscribeBroadcast()
        let item = await fixture.Queue.EnqueueResumePendingAsync()
        let suspendRequested = Gate()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if suspendRequested.Task.IsCompleted { DrainStop.Suspend } else { DrainStop.None }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            throw InvalidOperationException("Run started after suspend.")
        }))
        var draining Task[bool]
        {
            using let owner = LockOwnerScope.Enter()
            using let write = fixture.StateLock.TryAcquireWrite("hold pop writer")!!
            draining = fixture.Drainer.TryDrainAsync()
            let _ = await clock.Armed.Task.WaitAsync(timeout)
            Assert.Equal(1, fixture.StateLock.WaitingWriterCount)
            suspendRequested.SetResult()
        }
        Assert.True(await draining.WaitAsync(timeout))
        Assert.Equal(item.Order, Assert.Single((await fixture.Queue.SnapshotAsync()).Items).Item.Order)
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        Assert.Equal(1, TakeEvents(feed).Count(record -> record.Type == "pending_messages.modified"))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FailedRunRetiresAndSettlesWithoutRetry(hasUntouchedWork bool) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let expected = List[int64]()
        expected.Add(first.Order)
        if hasUntouchedWork { expected.Add((await fixture.Queue.EnqueueResumePendingAsync()).Order) }
        let fault = InvalidOperationException("driver failed after pop")
        let processed = List[int64]()
        var retired = 0
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(Retire: (_ int64?, token CancellationToken) -> {
            retired++
            return Task.FromResult(false)
        }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            processed.Add(work.Item.Order)
            return if work.Item.Order == first.Order { Task.FromException[DrainStep](fault) }
                else { Task.FromResult[DrainStep](DrainStep.Continue()) }
        }))
        let observed = await Assert.ThrowsAsync[InvalidOperationException](async () -> {
            let _ = await fixture.Drainer.TryDrainAsync().WaitAsync(timeout)
        })
        Assert.Same(fault, observed)
        let records = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Same(fault, Assert.Single(fixture.Faults))
        Assert.Equal(expected, processed)
        Assert.Equal(expected.Count, retired)
        Assert.Equal(SessionProcessingState.Idle, fixture.Drainer.State)
        Assert.Single(records, item -> item.Type == "session.idle")
    }

    @Fact
    public async func AdmissionDuringUnpausedRateLimitRetirementStartsFreshCycle() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let retiring = Gate()
        let release = Gate()
        let processed = List[int64]()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(Retire: async (_ int64?, token CancellationToken) -> {
            let _ = retiring.TrySetResult()
            await release.Task.WaitAsync(token)
            return false
        }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            processed.Add(work.Item.Order)
            return if work.Item.Order == first.Order {
                Task.FromResult[DrainStep](DrainStep.TurnCompleted(outcome: RunOutcome(ErrorCode: RunOutcome.RateLimitedCode)))
            } else { Task.FromResult[DrainStep](DrainStep.Continue()) }
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        await retiring.Task.WaitAsync(timeout)
        Assert.False(fixture.Queue.IsPaused)
        let late = await fixture.Queue.EnqueueResumePendingAsync()
        release.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        let _ = await UntilSettledAsync(feed)
        Assert.Equal([]int64{first.Order, late.Order}, processed)
    }

    @Theory
    @InlineData("7", 7, false, false)
    @InlineData(nil, 120, false, false)
    @InlineData("7", 7, true, false)
    @InlineData(nil, 0, false, true)
    public async func Terminal429PausesQueuedRunsOnlyForRateLimits(retryAfter string?, seconds int32,
                                                                  abort bool, contextLimit bool) Task {
        let clock = ObservedClock()
        using let cancellation = SessionTurnCancellation()
        await using let fixture = Fixture(setup: cancellation.BeginSetup, pauseClock: clock)
        using let feed = fixture.Events.SubscribeBroadcast()
        let headers = Dictionary[string, []string](StringComparer.OrdinalIgnoreCase){
            ["x-should-retry"] = []string{if contextLimit { "true" } else { "false" }}
        }
        if retryAfter != nil { headers.Add("retry-after", []string{retryAfter}) }
        let body = if contextLimit {
            "{\"error\":{\"code\":\"context_length_exceeded\",\"message\":\"Prompt is too long\"}}"
        } else { "{\"error\":{\"message\":\"Busy\"}}" }
        let wire = WireError(429, headers, body)
        let failure = ProviderErrors.Classify(wire, ProviderKind.OpenAi, "https://provider.invalid", nil, clock)
        let limited = AttemptOutcome.ApiError(failure.Class, JsonElement.Parse("{\"status\":429}"), nil, nil,
            false, false, false, nil, failure.Message, wire: wire, providerFailure: failure)
        let model = ScriptedModelClient(clock,
            []ModelScript{ModelScript(limited), ModelScript(AttemptOutcome.ResponseEmitted(nil)),
                ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        let turns = TurnLoopDriver(fixture.Events, cancellation, clock)
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())
        let processed = List[int64]()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let second = await fixture.Queue.EnqueueResumePendingAsync()
        let third = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver(async (item FifoWork, _ CancellationToken) -> {
            processed.Add(item.Item.Order)
            using let run = cancellation.BeginRun()
            let result = await turns.RunAsync(work, run)
            return result.ToDrainStep()
        }))

        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        if contextLimit {
            Assert.False(fixture.Queue.IsPaused)
        } else {
            Assert.Equal(TimeSpan.FromSeconds(seconds), await clock.Armed.Task.WaitAsync(timeout))
            Assert.True(fixture.Queue.IsPaused)
            Assert.Equal(first.Order, Assert.Single(processed))
            if abort {
                await cancellation.AbortAsync()
            } else {
                clock.Advance(TimeSpan.FromSeconds(seconds - 1))
                Assert.True(fixture.Queue.IsPaused)
                Assert.Equal(first.Order, Assert.Single(processed))
                clock.Advance(TimeSpan.FromSeconds(1))
            }
        }
        let records = await UntilSettledAsync(feed)
        Assert.False(fixture.Queue.IsPaused)
        Assert.Equal([]int64{first.Order, second.Order, third.Order}, processed)
        let error = Assert.Single(records, item -> item.Type == "session.error")
        let pauses = records.Where(item -> item.Type == "session.info" &&
            item.Snapshot().Data.GetProperty("infoType").GetString() == "rate_limit_pause")
        if contextLimit {
            Assert.False(clock.Armed.Task.IsCompleted)
            Assert.Empty(pauses)
            let data = error.Snapshot().Data
            Assert.Equal("context_limit", data.GetProperty("errorType").GetString())
            Assert.Equal("Provider error: 429 Prompt is too long", data.GetProperty("message").GetString())
        } else {
            let pause = Assert.Single(pauses)
            let firstIdle = records.First(item -> item.Type == "assistant.idle")
            Assert.True(error.Ordinal < pause.Ordinal && pause.Ordinal < firstIdle.Ordinal)
        }
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func AbortBetweenRateLimitPauseAndNoticeDoesNotPublishStaleNotice() Task {
        let clock = ObservedClock()
        await using let fixture = Fixture(pauseClock: clock)
        using let feed = fixture.Events.SubscribeBroadcast()
        let installed = Gate()
        let publish = Gate()
        fixture.Drainer.BeforeRateLimitNoticeForTest = () -> {
            installed.SetResult()
            return publish.Task
        }
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, _ CancellationToken) ->
            Task.FromResult[DrainStep](DrainStep.TurnCompleted(outcome:
                RunOutcome(ErrorCode: RunOutcome.RateLimitedCode, RetryAfterSeconds: 7)))))
        let drain = fixture.Drainer.TryDrainAsync()
        try {
            await installed.Task.WaitAsync(timeout)
            Assert.True(fixture.Queue.IsPaused)
            await fixture.Events.CommitAbortAsync("user_initiated", () -> {
                let _ = fixture.Queue.ClearForAbortLocked()
                return true
            }, () -> {}, CancellationToken.None)
            Assert.False(fixture.Queue.IsPaused)
        } finally { let _ = publish.TrySetResult() }
        Assert.True(await drain.WaitAsync(timeout))
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        let records = TakeEvents(feed)
        Assert.Single(records, item -> item.Type == "abort")
        Assert.DoesNotContain(records, item -> item.Type == "session.info" &&
            item.Snapshot().Data.GetProperty("infoType").ValueEquals("rate_limit_pause"))
        Assert.False(clock.Armed.Task.IsCompleted)
    }

    @Fact
    public async func CancelledRateLimitTimerCannotReleaseANewerPause() Task {
        let newTimer = Gate()
        let clock = ObservedClock((due TimeSpan) -> {
            if due == TimeSpan.FromSeconds(23) { let _ = newTimer.TrySetResult() }
        })
        using let cancellation = SessionTurnCancellation()
        await using let fixture = Fixture(setup: cancellation.BeginSetup, pauseClock: clock)
        let oldReleasing = Gate()
        let resumeOld = Gate()
        let oldReleased = Gate()
        let newReleased = Gate()
        let lastRun = Gate()
        var releases = 0
        fixture.Drainer.RateLimitReleaseForTest = (finished bool) -> {
            if finished {
                if Interlocked.Increment(ref releases) == 1 { oldReleased.SetResult() }
                else { newReleased.SetResult() }
            } else if oldReleasing.TrySetResult() {
                return resumeOld.Task
            }
            return Task.CompletedTask
        }
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        var lastOrder int64? = nil
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((item FifoWork, _ CancellationToken) -> {
            if item.Item.Order == lastOrder {
                lastRun.SetResult()
                return Task.FromResult[DrainStep](DrainStep.Continue())
            }
            let seconds = if item.Item.Order == first.Order { 7.0 } else { 23.0 }
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted(outcome:
                RunOutcome(ErrorCode: RunOutcome.RateLimitedCode, RetryAfterSeconds: seconds)))
        }))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        Assert.Equal(TimeSpan.FromSeconds(7), await clock.Armed.Task.WaitAsync(timeout))
        let _ = await fixture.Events.ChangePendingMessagesAsync[bool](
            () -> PendingMessageChange[bool](fixture.Queue.ClearForAbortLocked()), CancellationToken.None)
        await cancellation.AbortAsync()
        try {
            await oldReleasing.Task.WaitAsync(timeout)
            let _ = await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, true)
            let _ = await fixture.Queue.EnqueueResumePendingAsync()
            lastOrder = (await fixture.Queue.EnqueueResumePendingAsync()).Order
            let _ = await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, false)
            await newTimer.Task.WaitAsync(timeout)
            Assert.True(fixture.Queue.IsPaused)
            resumeOld.SetResult()
            await oldReleased.Task.WaitAsync(timeout)
            Assert.True(fixture.Queue.IsPaused)
            Assert.False(lastRun.Task.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(23))
            await newReleased.Task.WaitAsync(timeout)
            await lastRun.Task.WaitAsync(timeout)
            Assert.False(fixture.Queue.IsPaused)
        } finally { let _ = resumeOld.TrySetResult() }
    }

    @Fact
    public async func ExpiringRateLimitAfterRemovingLastItemDoesNotPublishIdleAgain() Task {
        let clock = ObservedClock()
        await using let fixture = Fixture(pauseClock: clock)
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let last = await fixture.Queue.EnqueueResumePendingAsync()
        var runs = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, _ CancellationToken) -> {
            runs++
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted(outcome:
                RunOutcome(ErrorCode: RunOutcome.RateLimitedCode, RetryAfterSeconds: 7)))
        }))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        let duration = await clock.Armed.Task.WaitAsync(timeout)
        Assert.Equal(1, await fixture.Queue.RemoveAsync(last.Order))
        let records = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.True(fixture.Queue.IsPaused)

        clock.Advance(duration)
        // The queue worker stays active; the other owned task is the timer that wakes it.
        Assert.True(SpinWait.SpinUntil(() -> fixture.Tasks.ActiveTaskCount == 1, timeout))
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        records.AddRange(TakeEvents(feed))
        Assert.False(fixture.Queue.IsPaused)
        Assert.Equal(1, runs)
        Assert.Single(records, item -> item.Type == "assistant.idle")
        Assert.Single(records, item -> item.Type == "session.run_settled")
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func FlushesDetachedEventsBeforeForegroundIdle() Task {
        var flushed = false
        await using let fixture = Fixture(flushDetached: (_ CancellationToken) -> {
            flushed = true
            return Task.CompletedTask
        })
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        var foregroundCalls = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) ->
            Task.FromResult[DrainStep](DrainStep.Continue())))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(ForegroundIdle: (_ CancellationToken) -> {
            Assert.True(flushed)
            flushed = false
            foregroundCalls++
            return Task.CompletedTask
        }))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        Assert.Equal(2, foregroundCalls)
    }

    @Theory
    @InlineData("session.idle", 1)
    @InlineData("session.run_settled", 2)
    public async func FailedIdleStagingLeavesEpochAvailableForRetry(failedType string, failures int32) Task {
        let fault = InvalidOperationException("idle stamp failed")
        var remaining = failures
        await using let fixture = Fixture(stamp: (emission EventEmission) -> {
            if remaining > 0 && emission.Type == failedType {
                remaining--
                throw fault
            }
            return emission.Data
        })
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        var pops = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            pops++
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))
        let error = await Record.ExceptionAsync(async () -> {
            let _ = await fixture.Drainer.TryDrainAsync().WaitAsync(timeout)
        })
        let records = List[RecordedSessionEvent]()
        if failures == 1 { Assert.Same(fault, error) }
        else {
            let aggregate = Assert.IsType[AggregateException](error)
            Assert.Equal([]Exception{fault, fault}, aggregate.InnerExceptions)
            Assert.True(fixture.Drainer.IsProcessing)
            records.AddRange(TakeEvents(feed))
            Assert.DoesNotContain(records, item -> item.Type is "session.idle" or "session.run_settled")
            Assert.Single(records, item -> item.Type == "assistant.idle")
            Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        }
        records.AddRange(await UntilSettledAsync(feed))
        Assert.Equal([]string{"assistant.idle", "session.idle", "session.run_settled"},
            records.TakeLast(3).Select(item -> item.Type))
        Assert.Single(records, item -> item.Type == "assistant.idle")
        Assert.Equal(1, pops)
        Assert.False(fixture.Drainer.IsProcessing)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    public async func LateAbortRunsAftermathBeforeIdle(duringStaging bool, failAftermathFlush bool) Task {
        let started = Gate()
        let release = Gate()
        let abortRequested = Gate()
        let abort = DrainStop(DrainAbortRequest())
        let fault = InvalidOperationException("post-aftermath flush failed")
        var flushes = 0
        var aftermaths = 0
        await using let fixture = Fixture(flush: (token CancellationToken) -> {
            let _ = started.TrySetResult()
            return release.Task.WaitAsync(token)
        }, stamp: (emission EventEmission) -> {
            if duringStaging && emission.Type == "session.idle" { let _ = abortRequested.TrySetResult() }
            return emission.Data
        }, flushDetached: (_ CancellationToken) -> {
            if aftermaths != 0 {
                flushes++
                if failAftermathFlush { return Task.FromException(fault) }
            }
            return Task.CompletedTask
        })
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) ->
            Task.FromResult[DrainStep](DrainStep.Continue())))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if abortRequested.Task.IsCompleted { abort } else { DrainStop.None },
            AbortAftermath: async (_ DrainAbortRequest, token CancellationToken) -> {
                aftermaths++
                let _ = await fixture.Events.EmitInfoAsync("test", "abort aftermath", nil, token)
            }))
        let draining = fixture.Drainer.TryDrainAsync()
        await started.Task.WaitAsync(timeout)
        if !duringStaging { abortRequested.SetResult() }
        release.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        if failAftermathFlush { Assert.Same(fault, Assert.Single(fixture.Faults)) }
        Assert.Equal(1, flushes)
        let records = await UntilSettledAsync(feed)
        Assert.Equal([]string{"assistant.idle", "session.info", "session.idle", "session.run_settled"},
            records.TakeLast(4).Select(item -> item.Type))
        Assert.Single(records, item -> item.Type == "assistant.idle")
        Assert.Equal(1, aftermaths)
        Assert.True(records[records.Count - 2].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.True(records[records.Count - 1].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.False(fixture.Drainer.IsProcessing)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func AdmissionDuringLateAbortRunsAfterStopClears(clearsInAftermath bool) Task {
        let flushing = Gate()
        let flushed = Gate()
        let aftermathStarted = Gate()
        let aftermathRelease = Gate()
        let abortRequested = Gate()
        let abortCleared = Gate()
        let abort = DrainStop(DrainAbortRequest())
        let lateRun = TaskCompletionSource[int64](TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(flush: (token CancellationToken) -> {
            let _ = flushing.TrySetResult()
            return flushed.Task.WaitAsync(token)
        })
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            if work.Item.Order != first.Order { lateRun.SetResult(work.Item.Order) }
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if abortRequested.Task.IsCompleted && !abortCleared.Task.IsCompleted {
                abort
            } else { DrainStop.None },
            AbortAftermath: async (_ DrainAbortRequest, token CancellationToken) -> {
                aftermathStarted.SetResult()
                await aftermathRelease.Task.WaitAsync(token)
                if clearsInAftermath { abortCleared.SetResult() }
            }))
        let draining = fixture.Drainer.TryDrainAsync()
        await flushing.Task.WaitAsync(timeout)
        abortRequested.SetResult()
        flushed.SetResult()
        await aftermathStarted.Task.WaitAsync(timeout)
        let late = await fixture.Queue.EnqueueResumePendingAsync()
        aftermathRelease.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        if !clearsInAftermath {
            Assert.False(lateRun.Task.IsCompleted)
            abortCleared.SetResult()
            // An idle check cannot pop the item; it must replay the remembered admission.
            fixture.Queue.WakeDrainer.Value.Invoke(QueueWake.IdleCheck, 0L)
        }
        Assert.Equal(late.Order, await lateRun.Task.WaitAsync(timeout))
        let records = await UntilSettledAsync(feed)
        Assert.True(records[records.Count - 1].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func LateSteeringSalvagesUsersBeforeAndNotificationsBehindOlderQueuedItems() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let seen = List[string]()
        let queued = Gate()
        let started = Gate()
        let _ = await fixture.Queue.EnqueueMessageAsync(Send("first"))
        let _ = await fixture.Queue.EnqueueMessageAsync(Send("older"))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver(async (work FifoWork, _ CancellationToken) -> {
            let item = Assert.IsType[FifoItem.Message](work.Item)
            seen.Add(item.DisplayText)
            if item.DisplayText == "later" { Assert.Equal(FifoDelivery.Idle, item.Delivery) }
            if item.DisplayText.StartsWith("late ", StringComparison.Ordinal) {
                Assert.Equal(FifoDelivery.Queued, item.Delivery)
            }
            if item.DisplayText == "late priority" {
                let pending = await fixture.Queue.SnapshotAsync()
                Assert.Equal[string]([]string{"late one", "late two", "older", "system", "hidden"},
                    pending.Items.Select(work -> Assert.IsType[FifoItem.Message](work.Item).DisplayText))
            }
            if item.DisplayText == "first" {
                started.SetResult()
                await queued.Task.WaitAsync(timeout)
                let system = Assert.Single((await fixture.Queue.SnapshotAsync()).Immediate)
                let consumed = await fixture.Queue.EnqueueImmediateAsync(Send("consumed"), ImmediateClass.Visible)
                let hidden = await fixture.Queue.EnqueueImmediateAsync(Send("hidden"), ImmediateClass.Hidden)
                Assert.Equal(consumed.Order, Assert.Single(await fixture.Queue.TakeSteeringAsync()).Order)
                Assert.Empty(await fixture.Queue.TakeSteeringAsync())
                let pending = await fixture.Queue.SnapshotAsync()
                Assert.Equal[int64]([]int64{system.Order, hidden.Order}, pending.Immediate.Select(entry -> entry.Order))
                Assert.Equal(consumed.Order, Assert.Single(pending.InFlight).Order)
                // The final model call has returned; this steering is not consumed by the run.
                let _ = await fixture.Queue.EnqueueImmediateAsync(Send("late one"), ImmediateClass.Visible)
                let _ = await fixture.Queue.EnqueueImmediateAsync(Send("late two"), ImmediateClass.Visible)
                let _ = await fixture.Queue.EnqueueImmediateAsync(Send("late priority"), ImmediateClass.Visible, sendNow: true)
                let snapshot = await fixture.Queue.SnapshotAsync()
                Assert.Equal("older", Assert.IsType[FifoItem.Message](Assert.Single(snapshot.Items).Item).DisplayText)
            }
            return DrainStep.TurnCompleted()
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        await started.Task.WaitAsync(timeout)
        Assert.True(SpinWait.SpinUntil(() -> fixture.Drainer.SteeringConsumer != nil, timeout))
        let sending = fixture.Admission.SendAsync(JsonElement.Parse(
            "{\"prompt\":\"system\",\"source\":\"system\",\"mode\":\"immediate\",\"wait\":true}"))
        let system = Assert.Single((await fixture.Queue.SnapshotAsync()).Immediate)
        Assert.False(sending.IsCompleted)
        queued.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        Assert.Equal(system.MessageId, await sending.WaitAsync(timeout))
        Assert.Single(TakeEvents(feed), item -> item.Type == "session.idle")
        Assert.False(fixture.Drainer.ReadProcessing())
        Assert.Equal[string]([]string{"first", "late priority", "late one", "late two", "older"}, seen)
        let _ = await fixture.Admission.SendAsync(JsonElement.Parse("{\"prompt\":\"later\",\"wait\":true}")).WaitAsync(timeout)
        Assert.Equal("later", seen.Last())
        Assert.Single(TakeEvents(feed), item -> item.Type == "session.idle")
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Equal[string]([]string{"system", "hidden"},
            snapshot.Items.Select(work -> Assert.IsType[FifoItem.Message](work.Item).DisplayText))
        Assert.All(snapshot.Items, work -> Assert.False(Assert.IsType[FifoItem.Message](work.Item).Visible))
        Assert.Empty(snapshot.Immediate)
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func SteeringAfterAnAbortSitsAtTheFifoFront() Task {
        await using let fixture = Fixture()
        var aborted = false
        let abort = DrainAbortRequest()
        let seen = List[string]()
        let queued = Gate()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if Volatile.Read(in aborted) { DrainStop(abort) } else { DrainStop.None }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver(async (work FifoWork, _ CancellationToken) -> {
            seen.Add(Assert.IsType[FifoItem.Message](work.Item).DisplayText)
            await queued.Task.WaitAsync(timeout)
            Assert.True(await fixture.Queue.ClearPendingForAbortAsync(CancellationToken.None))
            Volatile.Write(ref aborted, true)
            let _ = await fixture.Queue.EnqueueImmediateAsync(Send("system note", ",\"source\":\"system\""),
                ImmediateClass.Visible)
            let _ = await fixture.Queue.EnqueueImmediateAsync(Send("after abort"), ImmediateClass.Visible)
            return DrainStep.TurnCompleted()
        }))
        let _ = await fixture.Queue.EnqueueMessageAsync(Send("first"))
        let _ = await fixture.Queue.EnqueueMessageAsync(Send("dropped"))
        let draining = fixture.Drainer.TryDrainAsync()
        queued.SetResult()
        let _ = await draining.WaitAsync(timeout)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal[string]([]string{"first"}, seen)
        let _ = await fixture.Queue.EnqueueMessageAsync(Send("newer"))
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Equal[string]([]string{"after abort", "system note", "newer"},
            snapshot.Items.Select(work -> Assert.IsType[FifoItem.Message](work.Item).DisplayText))
        Assert.All(snapshot.Items.Take(2), work -> Assert.Equal(FifoDelivery.Queued, Assert.IsType[FifoItem.Message](work.Item).Delivery))
        Assert.Empty(snapshot.Immediate)
        Assert.Empty(snapshot.InFlight)
    }

    @Fact
    public func QueueAndSteeringStateMachinesFollowTheTransitionTables() {
        let items = Enum.GetValues[QueueItemState]()
        let allowed = HashSet[(QueueItemState, QueueItemState)]{
            (QueueItemState.Admitted, QueueItemState.Popped), (QueueItemState.Admitted, QueueItemState.Withdrawn),
            (QueueItemState.Admitted, QueueItemState.Cleared), (QueueItemState.Popped, QueueItemState.Processing),
            (QueueItemState.Popped, QueueItemState.Cleared), (QueueItemState.Processing, QueueItemState.Completed),
            (QueueItemState.Processing, QueueItemState.NotProcessed), (QueueItemState.Processing, QueueItemState.Withdrawn),
            (QueueItemState.Processing, QueueItemState.Cleared), (QueueItemState.NotProcessed, QueueItemState.Admitted)
        }
        for from in items {
            for to in items { Assert.Equal(allowed.Contains((from, to)), QueueStateMachines.CanMove(from, to)) }
        }
        let steering = Enum.GetValues[SteeringEntryState]()
        let moves = HashSet[(SteeringEntryState, SteeringEntryState)]{
            (SteeringEntryState.Buffered, SteeringEntryState.InFlight), (SteeringEntryState.Buffered, SteeringEntryState.Salvaged),
            (SteeringEntryState.InFlight, SteeringEntryState.Consumed)
        }
        for from in steering {
            for to in steering { Assert.Equal(moves.Contains((from, to)), QueueStateMachines.CanMove(from, to)) }
            Assert.Equal(if from == SteeringEntryState.Buffered { QueueItemState.Admitted } else { nil },
                QueueStateMachines.Salvage(from))
        }
    }

    @Fact
    public async func RealLaneOperationsOnlyMakeTableTransitions() Task {
        // No drainer: admissions must not start work behind the test's back.
        let clock = ManualTimeProvider()
        let stateLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        using let events = SessionEventCore(RegistryKey.Issue("machines"), stateLock, clock, () -> true)
        let queue = SessionQueue(events, stateLock)

        let first = await queue.EnqueueMessageAsync(Send("first"))
        var item = QueueItemState.Admitted
        Assert.Equal("fifo", await LaneAsync(queue, first.Order))
        let popped = (await queue.TryStartFifoItemAsync()).Work!!
        Assert.Same(first, popped.Item)
        item = Step(Step(item, QueueItemState.Popped), QueueItemState.Processing)
        Assert.Equal("reserved", await LaneAsync(queue, first.Order))
        let second = await queue.EnqueueMessageAsync(Send("second"))
        Assert.False(await queue.FinishFifoItemAsync(second.Order))
        Assert.False(QueueStateMachines.CanMove(QueueItemState.Admitted, QueueItemState.Completed))
        Assert.True(await queue.RestoreFifoItemAsync(popped))
        item = Step(Step(item, QueueItemState.NotProcessed), QueueItemState.Admitted)
        Assert.Equal[int64]([]int64{first.Order, second.Order}, (await queue.SnapshotAsync()).Items.Select(work -> work.Item.Order))
        let again = (await queue.TryStartFifoItemAsync()).Work!!
        item = Step(Step(item, QueueItemState.Popped), QueueItemState.Processing)
        Assert.True(await queue.FinishFifoItemAsync(first.Order))
        item = Step(item, QueueItemState.Completed)
        Assert.Equal("gone", await LaneAsync(queue, first.Order))
        Assert.False(await queue.RestoreFifoItemAsync(again))
        Assert.False(QueueStateMachines.CanMove(item, QueueItemState.NotProcessed))
        Assert.Equal("gone", await LaneAsync(queue, first.Order))

        Assert.Equal(1, await queue.RemoveAsync(second.Order))
        let withdrawn = Step(QueueItemState.Admitted, QueueItemState.Withdrawn)
        Assert.Equal("gone", await LaneAsync(queue, second.Order))
        Assert.Equal(0, await queue.RemoveAsync(second.Order))
        Assert.False(QueueStateMachines.CanMove(withdrawn, QueueItemState.Admitted))
        let third = await queue.EnqueueMessageAsync(Send("third"))
        Assert.True(await queue.ClearPendingForAbortAsync(CancellationToken.None))
        let _ = Step(QueueItemState.Admitted, QueueItemState.Cleared)
        Assert.Equal("gone", await LaneAsync(queue, third.Order))

        let consumed = await queue.EnqueueImmediateAsync(Send("consumed"), ImmediateClass.Visible)
        var steering = SteeringEntryState.Buffered
        Assert.Equal("immediate", await LaneAsync(queue, consumed.Order))
        Assert.False(await queue.ClearInFlightSteeringAsync())
        Assert.False(QueueStateMachines.CanMove(steering, SteeringEntryState.Consumed))
        Assert.Equal("immediate", await LaneAsync(queue, consumed.Order))
        Assert.Equal[int64]([]int64{consumed.Order}, (await queue.TakeSteeringAsync()).Select(entry -> entry.Order))
        steering = Step(steering, SteeringEntryState.InFlight)
        Assert.Equal("inflight", await LaneAsync(queue, consumed.Order))
        Assert.Empty(await queue.TakeSteeringAsync())
        let late = await queue.EnqueueImmediateAsync(Send("late"), ImmediateClass.Visible)
        // Salvage moves only buffered entries; the in-flight one is consumed, never re-queued.
        Assert.Equal(late.Order, await queue.SalvageSteeringAsync())
        Assert.Equal[QueueItemState?](nil, QueueStateMachines.Salvage(steering))
        steering = Step(steering, SteeringEntryState.Consumed)
        Assert.Equal("gone", await LaneAsync(queue, consumed.Order))
        let lateState = Step(SteeringEntryState.Buffered, SteeringEntryState.Salvaged)
        Assert.Equal(QueueItemState.Admitted, QueueStateMachines.Salvage(SteeringEntryState.Buffered))
        Assert.Equal("fifo", await LaneAsync(queue, late.Order))
        let salvaged = Assert.IsType[FifoItem.Message](Assert.Single((await queue.SnapshotAsync()).Items).Item)
        Assert.Equal(FifoDelivery.Queued, salvaged.Delivery)
        Assert.False(QueueStateMachines.CanMove(lateState, SteeringEntryState.InFlight))
        Assert.Empty(await queue.TakeSteeringAsync())

        let shown = await queue.EnqueueImmediateAsync(Send("shown"), ImmediateClass.Visible)
        let _ = await queue.TakeSteeringAsync()
        Assert.True(await queue.ClearInFlightSteeringAsync())
        let _ = Step(Step(SteeringEntryState.Buffered, SteeringEntryState.InFlight), SteeringEntryState.Consumed)
        Assert.Equal("gone", await LaneAsync(queue, shown.Order))
    }

    private func Step(from QueueItemState, to QueueItemState) QueueItemState {
        Assert.True(QueueStateMachines.CanMove(from, to), "$from -> $to")
        return to
    }

    private func Step(from SteeringEntryState, to SteeringEntryState) SteeringEntryState {
        Assert.True(QueueStateMachines.CanMove(from, to), "$from -> $to")
        return to
    }

    // Lane membership is the only stored state.
    private async func LaneAsync(queue SessionQueue, order int64) Task[string] {
        let snapshot = await queue.SnapshotAsync()
        if snapshot.Items.Any(work -> work.Item.Order == order) { return "fifo" }
        if snapshot.Immediate.Any(entry -> entry.Order == order) { return "immediate" }
        if snapshot.InFlight.Any(entry -> entry.Order == order) { return "inflight" }
        return if queue.HasReservedItem { "reserved" } else { "gone" }
    }

    private func Send(prompt string, extra string = "") ValidatedSend ->
        SendRequests.ReadSingle(JsonElement.Parse("{\"sessionId\":\"drainer\",\"prompt\":\"$prompt\"$extra}"))

    @Fact
    public async func ImmediateAdmissionDuringFlushDoesNotHideLateAbort() Task {
        let flushing = Gate()
        let flushed = Gate()
        let abortRequested = Gate()
        let abort = DrainAbortRequest()
        var aftermaths = 0
        await using let fixture = Fixture(flush: (token CancellationToken) -> {
            let _ = flushing.TrySetResult()
            return flushed.Task.WaitAsync(token)
        })
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, _ CancellationToken) ->
            Task.FromResult[DrainStep](DrainStep.Continue())))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if abortRequested.Task.IsCompleted { DrainStop(abort) } else { DrainStop.None },
            AbortAftermath: async (request DrainAbortRequest, token CancellationToken) -> {
                Assert.Same(abort, request)
                aftermaths++
                let _ = await fixture.Queue.ClearForStopAsync(int64.MaxValue, token)
            }))

        let draining = fixture.Drainer.TryDrainAsync()
        await flushing.Task.WaitAsync(timeout)
        let request = SendRequests.ReadSingle(JsonElement.Parse("{\"sessionId\":\"drainer\",\"prompt\":\"steer\"}"))
        let _ = await fixture.Queue.EnqueueImmediateAsync(request, ImmediateClass.Visible)
        abortRequested.SetResult()
        flushed.SetResult()

        Assert.True(await draining.WaitAsync(timeout))
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal(1, aftermaths)
        let records = await UntilSettledAsync(feed)
        Assert.True(records[records.Count - 1].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.Empty((await fixture.Queue.SnapshotAsync()).Immediate)
        Assert.False(fixture.Drainer.IsProcessing)
        Assert.Empty(fixture.Faults)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AdmissionStartingWhileAbortingRunsAfterStopClears(pauseBeforeExecution bool) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let starting = Gate()
        let releaseStart = Gate()
        let entered = Gate()
        let release = Gate()
        let abortCleared = Gate()
        let abort = DrainStop(DrainAbortRequest())
        let processed = TaskCompletionSource[int64](TaskCreationOptions.RunContinuationsAsynchronously)
        var startChecks = 0
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            CheckManualCompactionAndRequestResume: () -> {
                if pauseBeforeExecution && Interlocked.Increment(ref startChecks) == 2 {
                    // The second check runs on the worker, after reservation but before the pause check.
                    starting.SetResult()
                    releaseStart.Task.WaitAsync(timeout).GetAwaiter().GetResult()
                }
                return false
            },
            PendingStop: () -> if abortCleared.Task.IsCompleted { DrainStop.None } else { abort },
            AbortAftermath: async (_ DrainAbortRequest, token CancellationToken) -> {
                entered.SetResult()
                await release.Task.WaitAsync(token)
                abortCleared.SetResult()
            }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            processed.SetResult(work.Item.Order)
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))
        let item = await fixture.Queue.EnqueueResumePendingAsync()
        if pauseBeforeExecution {
            await starting.Task.WaitAsync(timeout)
            try { Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, true)) }
            finally { releaseStart.SetResult() }
            await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
            Assert.False(entered.Task.IsCompleted)
            Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, false))
        }
        await entered.Task.WaitAsync(timeout)
        Assert.False(processed.Task.IsCompleted)
        release.SetResult()
        Assert.Equal(item.Order, await processed.Task.WaitAsync(timeout))
        let _ = await UntilSettledAsync(feed)
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func FailedAbortAftermathStillSettlesEmptyEpoch() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        using let background = fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Host)
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let fault = InvalidOperationException("abort aftermath failed")
        var pending = DrainStop.None
        var attempts = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            pending = DrainStop(DrainAbortRequest())
            return Task.FromResult[DrainStep](DrainStep.StopAndClearAll())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(PendingStop: () -> pending,
            AbortAftermath: (_ DrainAbortRequest, _ CancellationToken) -> {
                attempts++
                return Task.FromException(fault)
            }))
        let error = await Assert.ThrowsAsync[InvalidOperationException](async () -> {
            let _ = await fixture.Drainer.TryDrainAsync().WaitAsync(timeout)
        })
        Assert.Same(fault, error)
        Assert.Same(fault, Assert.Single(fixture.Faults))
        Assert.Equal(SessionProcessingState.IdleDeferred, fixture.Drainer.State)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        background.Dispose()
        let records = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.True(records[records.Count - 2].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.True(records[records.Count - 1].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.Equal(1, attempts)
        Assert.Same(fault, Assert.Single(fixture.Faults))
        Assert.False(fixture.Drainer.IsProcessing)
    }

    @Fact
    public async func DistinctAbortsRunAftermathWithoutObservingClear() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        using let background = fixture.Drainer.BeginBackgroundWork(BackgroundWorkSource.Host)
        let first = DrainAbortRequest()
        let second = DrainAbortRequest()
        var pending = DrainStop(first)
        let attempted = List[DrainAbortRequest]()
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, _ CancellationToken) ->
            Task.FromResult[DrainStep](DrainStep.Continue())))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(PendingStop: () -> pending,
            AbortAftermath: (request DrainAbortRequest, _ CancellationToken) -> {
                attempted.Add(request)
                return Task.CompletedTask
            }))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Same(first, Assert.Single(attempted))
        Assert.Equal(SessionProcessingState.IdleDeferred, fixture.Drainer.State)
        pending = DrainStop.None
        pending = DrainStop(second)
        background.Dispose()
        let records = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal([]DrainAbortRequest{first, second}, attempted)
        Assert.True(records[records.Count - 1].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.Empty(fixture.Faults)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PartialClearRunsSurvivorAdmittedBeforeClear(aborts bool) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let stopping = await fixture.Queue.EnqueueResumePendingAsync()
        let cleared = await fixture.Queue.EnqueueResumePendingAsync()
        let entered = Gate()
        let release = Gate()
        let abortRequested = Gate()
        let abortCleared = Gate()
        let abort = DrainStop(DrainAbortRequest())
        let processed = List[int64]()
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if abortRequested.Task.IsCompleted && !abortCleared.Task.IsCompleted {
                abort
            } else { DrainStop.None },
            AbortAftermath: (_ DrainAbortRequest, _ CancellationToken) -> {
                abortCleared.SetResult()
                return Task.CompletedTask
            }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver(async (work FifoWork, token CancellationToken) -> {
            processed.Add(work.Item.Order)
            if work.Item.Order != stopping.Order { return DrainStep.Continue() }
            entered.SetResult()
            await release.Task.WaitAsync(token)
            return DrainStep.StopAndClearThrough(cleared.Order)
        }))
        let draining = fixture.Drainer.TryDrainAsync()
        await entered.Task.WaitAsync(timeout)
        let survivor = await fixture.Queue.EnqueueResumePendingAsync()
        if aborts { abortRequested.SetResult() }
        release.SetResult()
        Assert.True(await draining.WaitAsync(timeout))
        let _ = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal([]int64{stopping.Order, survivor.Order}, processed)
        Assert.Equal(aborts, abortCleared.Task.IsCompleted)
    }

    @Theory
    @InlineData("none")
    @InlineData("driver")
    @InlineData("retirement")
    public async func PartialClearReplaysSurvivorScanAfterBlockingAborts(thirdAbortAt string) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let stopping = await fixture.Queue.EnqueueResumePendingAsync()
        let cleared = await fixture.Queue.EnqueueResumePendingAsync()
        let survivor = await fixture.Queue.EnqueueResumePendingAsync()
        let first = DrainAbortRequest()
        let second = DrainAbortRequest()
        let third = DrainAbortRequest()
        let scanningSurvivors = Gate()
        let secondRequested = Gate()
        let readyForThirdAbort = Gate()
        let thirdRequested = Gate()
        let attempted = List[DrainAbortRequest]()
        let processed = List[int64]()
        var pending = DrainStop.None
        var scans = 0
        var survivorAttempts = 0
        let thirdAbort = thirdAbortAt != "none"
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            AwaitAbortCleanup: (token CancellationToken) -> {
                scans++
                if scans != 2 { return Task.CompletedTask }
                scanningSurvivors.SetResult()
                return secondRequested.Task.WaitAsync(token)
            },
            Retire: async (_ int64?, token CancellationToken) -> {
                if thirdAbortAt == "retirement" && survivorAttempts == 1 {
                    Assert.True(await fixture.Queue.HasQueuedFifoAsync(token))
                    readyForThirdAbort.SetResult()
                    await thirdRequested.Task.WaitAsync(token)
                }
                return false
            },
            PendingStop: () -> pending,
            AbortAftermath: (request DrainAbortRequest, _ CancellationToken) -> {
                attempted.Add(request)
                Assert.Equal(stopping.Order, Assert.Single(processed))
                pending = DrainStop.None
                return Task.CompletedTask
            }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver(async (work FifoWork, token CancellationToken) -> {
            if work.Item.Order == stopping.Order {
                processed.Add(work.Item.Order)
                pending = DrainStop(first)
                return DrainStep.StopAndClearThrough(cleared.Order)
            }
            survivorAttempts++
            if thirdAbort && survivorAttempts == 1 {
                if thirdAbortAt == "driver" {
                    readyForThirdAbort.SetResult()
                    await thirdRequested.Task.WaitAsync(token)
                    Assert.Same(third, pending.AbortRequest)
                }
                return DrainStep.NotProcessed()
            }
            processed.Add(work.Item.Order)
            return DrainStep.Continue()
        }))

        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        await scanningSurvivors.Task.WaitAsync(timeout)
        pending = DrainStop(second)
        secondRequested.SetResult()
        if thirdAbort {
            await readyForThirdAbort.Task.WaitAsync(timeout)
            pending = DrainStop(third)
            thirdRequested.SetResult()
        }
        let _ = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        let expectedAborts = if thirdAbort { []DrainAbortRequest{first, second, third} } else { []DrainAbortRequest{first, second} }
        Assert.Equal(expectedAborts, attempted)
        Assert.Equal([]int64{stopping.Order, survivor.Order}, processed)
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func CompetingReservationConsumesSurvivorRestartWithoutExtraIdle() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let stopping = await fixture.Queue.EnqueueResumePendingAsync()
        let survivor = await fixture.Queue.EnqueueResumePendingAsync()
        let waking = Gate()
        let releaseWake = Gate()
        let processed = List[int64]()
        var holdWake = 0
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(CheckManualCompactionAndRequestResume: () -> {
            if Interlocked.Exchange(ref holdWake, 0) == 1 {
                waking.SetResult()
                releaseWake.Task.WaitAsync(timeout).GetAwaiter().GetResult()
            }
            return false
        }))
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((work FifoWork, _ CancellationToken) -> {
            processed.Add(work.Item.Order)
            if work.Item.Order == stopping.Order {
                // Park the survivor wake at its start check, before it tries to reserve the scan.
                let _ = Interlocked.Exchange(ref holdWake, 1)
                return Task.FromResult[DrainStep](DrainStep.StopAndClearThrough(stopping.Order))
            }
            return Task.FromResult[DrainStep](DrainStep.Continue())
        }))

        let initial = fixture.Drainer.TryDrainAsync()
        await waking.Task.WaitAsync(timeout)
        var competing Task[bool]
        try {
            competing = fixture.Drainer.TryDrainAsync()
            Assert.False(competing.IsCompleted)
        } finally { releaseWake.SetResult() }
        Assert.True(await initial.WaitAsync(timeout))
        Assert.True(await competing.WaitAsync(timeout))
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        Assert.Equal([]int64{stopping.Order, survivor.Order}, processed)
        Assert.Equal(2, TakeEvents(feed).Count(item -> item.Type == "assistant.idle"))
        Assert.Empty(fixture.Faults)
    }

    @Fact
    public async func ClearingParkedQueueRunsAbortAftermathBeforeIdle() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let abortRequested = Gate()
        let abort = DrainStop(DrainAbortRequest())
        var attempts = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            attempts++
            return Task.FromResult[DrainStep](DrainStep.NotProcessed())
        }))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(
            PendingStop: () -> if abortRequested.Task.IsCompleted { abort } else { DrainStop.None },
            AbortAftermath: async (_ DrainAbortRequest, token CancellationToken) -> {
                let _ = await fixture.Events.EmitInfoAsync("test", "abort aftermath", nil, token)
            }))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        abortRequested.SetResult()
        Assert.Equal(1, await fixture.Queue.ClearAllAsync())
        let records = await UntilSettledAsync(feed)
        Assert.Single(records, item -> item.Type == "session.info")
        Assert.True(records[records.Count - 2].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.True(records[records.Count - 1].Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.Equal(1, attempts)
    }

    @Fact
    public async func FailedRunStillSettlesWhenRetirementHookThrows() Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let _ = await fixture.Queue.EnqueueResumePendingAsync()
        let runError = InvalidOperationException("driver failed")
        let retirementError = InvalidOperationException("retirement failed")
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) ->
            Task.FromException[DrainStep](runError)))
        fixture.Drainer.Hooks.SetOrThrow(DrainHooks(Retire: (_ int64?, token CancellationToken) ->
            Task.FromException[bool](retirementError)))
        let error = await Assert.ThrowsAsync[AggregateException](async () -> {
            let _ = await fixture.Drainer.TryDrainAsync().WaitAsync(timeout)
        })
        Assert.Equal([]Exception{runError, retirementError}, error.InnerExceptions)
        Assert.Same(error, Assert.Single(fixture.Faults))
        let records = await UntilSettledAsync(feed)
        Assert.Single(records, item -> item.Type == "session.idle")
        Assert.False(fixture.Drainer.IsProcessing)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func RemovingLastParkedItemSettlesWithoutRetry(paused bool) Task {
        await using let fixture = Fixture()
        using let feed = fixture.Events.SubscribeBroadcast()
        let first = await fixture.Queue.EnqueueResumePendingAsync()
        let last = await fixture.Queue.EnqueueResumePendingAsync()
        var attempts = 0
        fixture.Drainer.Driver.SetOrThrow(CallbackDriver((_ FifoWork, token CancellationToken) -> {
            attempts++
            return Task.FromResult[DrainStep](DrainStep.NotProcessed())
        }))
        Assert.True(await fixture.Drainer.TryDrainAsync().WaitAsync(timeout))
        Assert.True(fixture.Drainer.IsProcessing)
        await fixture.Events.DrainAsync().WaitAsync(timeout)
        let foregroundIdle = TakeEvents(feed)
        Assert.Single(foregroundIdle, item -> item.Type == "assistant.idle")
        Assert.DoesNotContain(foregroundIdle, item -> item.Type is "session.idle" or "session.run_settled")
        if paused { Assert.True(await fixture.Queue.SetPauseAsync(QueuePause.Budget, true)) }
        Assert.Equal(1, await fixture.Queue.RemoveAsync(last.Order))
        Assert.Equal(1, await fixture.Queue.RemoveAsync(first.Order))
        let records = await UntilSettledAsync(feed)
        await fixture.Drainer.WaitForReservationReleaseAsync().WaitAsync(timeout)
        records.AddRange(TakeEvents(feed))
        Assert.Equal(1, attempts)
        Assert.False(fixture.Drainer.IsProcessing)
        Assert.Equal(paused, fixture.Queue.IsPaused)
        Assert.DoesNotContain(records, item -> item.Type == "assistant.idle")
        Assert.Single(records, item -> item.Type == "session.idle")
        Assert.Single(records, item -> item.Type == "session.run_settled")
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
