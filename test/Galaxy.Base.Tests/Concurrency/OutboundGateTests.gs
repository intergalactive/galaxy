package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Reflection
import System.Threading
import System.Threading.Tasks
import Xunit

public class OutboundGateTests {
    private class ReenteringContext : SynchronizationContext {
        private let onPost Action

        internal init(onPost Action) {
            this.onPost = onPost
        }

        public override func Post(callback SendOrPostCallback, state object?) {
            onPost()
            callback(state)
        }
    }

    @Fact
    public async func CloseDuringDispatchStopsNewDispatchesSynchronouslyAndWaitsWithinBudget() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let observedTid = SetOnce[int32]()

        let worker = TestLiveness.RunDedicated(() -> {
            using let lease = gate.TryBeginDispatch()!!
            Assert.Equal(1, gate.InFlightCount)
            Assert.Equal(lease.DispatchThreadId, gate.DispatchingThreadId)
            let _ = observedTid.TrySet(lease.DispatchThreadId)
            entered.SetResult()
            release.Task.GetAwaiter().GetResult()
        })
        var closeTask Task[OutboundCloseResult]
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            closeTask = await TestLiveness.RunDedicated[Task[OutboundCloseResult]](() -> {
                Assert.Equal(1, gate.InFlightCount)
                Assert.Equal(observedTid.Value, gate.DispatchingThreadId)
                let close = gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
                // New dispatches are stopped synchronously before CloseAsync returns.
                Assert.True(gate.IsClosed)
                Assert.False(gate.IsTombstone)
                Assert.Null(gate.TryBeginDispatch())
                Assert.False(gate.TryDispatch(() -> Assert.Fail("Closed gate must not dispatch.")))
                Assert.False(close.IsCompleted)
                clock.Advance(TimeSpan.FromSeconds(2))
                Assert.False(close.IsCompleted)
                return close
            }).WaitAsync(TestLiveness.Watchdog)
        } finally {
            release.SetResult()
        }
        await worker.WaitAsync(TestLiveness.Watchdog)
        let result = await closeTask.WaitAsync(TestLiveness.Watchdog)

        Assert.Equal(OutboundCloseOutcome.Quiesced, result.Outcome)
        Assert.True(result.IsQuiesced)
        Assert.False(result.IsTombstone)
        Assert.Equal(0, result.InFlightCount)
        Assert.Equal(TimeSpan.FromSeconds(2), result.Elapsed)
        Assert.True(gate.IsTombstone)
        Assert.Equal(0, gate.InFlightCount)
        Assert.Null(gate.DispatchingThreadId)
    }

    @Fact
    public async func CloseOverBudgetStopsWaitingAtExactExpiryAndCanRetryAfterCallbackExits() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = StartHeldDispatch(gate, entered, release.Task)
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            let closeTask = gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
            Assert.False(closeTask.IsCompleted)

            clock.Advance(TimeSpan.FromMilliseconds(4999))
            Assert.False(closeTask.IsCompleted)

            clock.Advance(TimeSpan.FromMilliseconds(1))
            let timedOut = await closeTask.WaitAsync(TestLiveness.Watchdog)

            Assert.Equal(OutboundCloseOutcome.TimedOut, timedOut.Outcome)
            Assert.True(timedOut.IsTimedOut)
            Assert.False(timedOut.IsQuiesced)
            Assert.Equal(1, timedOut.InFlightCount)
            Assert.Equal(OutboundGate.DefaultCloseTimeout, timedOut.Elapsed)
            Assert.True(gate.IsClosed)
            Assert.False(gate.IsTombstone)

            // Zero-budget close also returns TimedOut while the callback is still running.
            let zeroWait = gate.Close()
            Assert.Equal(OutboundCloseOutcome.TimedOut, zeroWait.Outcome)
        } finally {
            release.SetResult()
        }
        await worker.WaitAsync(TestLiveness.Watchdog)

        let retried = await gate.CloseAsync(OutboundGate.DefaultCloseTimeout).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(OutboundCloseOutcome.Quiesced, retried.Outcome)
        Assert.True(retried.IsQuiesced)
        Assert.True(gate.IsTombstone)
    }

    @Fact
    public async func CloseFromInsideDispatchingCallbackIsDetectedWithoutDeadlocking() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        var syncResult OutboundCloseResult? = nil
        var asyncResult OutboundCloseResult? = nil
        var nestedRefused = false

        let dispatched = await TestLiveness.RunDedicated[bool](() -> gate.TryDispatch(() -> {
            Assert.True(gate.IsCurrentThreadDispatching)
            Assert.Equal(Environment.CurrentManagedThreadId, gate.DispatchingThreadId)

            syncResult = gate.Close()
            let asyncTask = gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
            Assert.True(asyncTask.IsCompletedSuccessfully)
            asyncResult = asyncTask.GetAwaiter().GetResult()
            nestedRefused = gate.TryBeginDispatch() == nil
        })).WaitAsync(TestLiveness.Watchdog)

        Assert.True(dispatched)
        Assert.Equal(OutboundCloseOutcome.Reentrant, syncResult!!.Outcome)
        Assert.True(syncResult!!.IsReentrant)
        Assert.False(syncResult!!.IsQuiesced)
        Assert.Equal(1, syncResult!!.InFlightCount)

        Assert.Equal(OutboundCloseOutcome.Reentrant, asyncResult!!.Outcome)
        Assert.True(asyncResult!!.IsReentrant)
        Assert.True(nestedRefused)
        Assert.True(gate.IsClosed)
        Assert.False(gate.IsTombstone)
        Assert.Equal(0, gate.InFlightCount)

        // Once the callback unwinds, closing from outside succeeds and tombstones the gate.
        let finalClose = await gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
        Assert.Equal(OutboundCloseOutcome.Quiesced, finalClose.Outcome)
        Assert.True(gate.IsTombstone)
    }

    @Fact
    public async func LateCloserAndPreTombstonedGateReturnTombstoneOutcome() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)

        let first = await gate.CloseAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(OutboundCloseOutcome.Quiesced, first.Outcome)
        Assert.True(gate.IsTombstone)

        let lateAsync = await gate.CloseAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(OutboundCloseOutcome.Tombstone, lateAsync.Outcome)
        Assert.True(lateAsync.IsTombstone)
        Assert.True(lateAsync.IsQuiesced)
        Assert.Equal(0, lateAsync.InFlightCount)

        let lateSync = gate.Close()
        Assert.Equal(OutboundCloseOutcome.Tombstone, lateSync.Outcome)
        Assert.True(lateSync.IsTombstone)

        let standaloneTombstone = OutboundGate.CreateTombstone(clock)
        Assert.True(standaloneTombstone.IsClosed)
        Assert.True(standaloneTombstone.IsTombstone)
        Assert.Null(standaloneTombstone.TryBeginDispatch())
        let fromTombstone = await standaloneTombstone.CloseAsync(TimeSpan.FromSeconds(1))
        Assert.Equal(OutboundCloseOutcome.Tombstone, fromTombstone.Outcome)
    }

    @Fact
    public async func LastDispatchReleaseCompletesWaiterStrictlyOutsideInternalLock() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let field = typeof(OutboundGate).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let monitor = field.GetValue(gate)!!
        var lockHeldInPost = false
        var sawZeroInFlight = false
        let context = ReenteringContext(() -> {
            lockHeldInPost = Monitor.IsEntered(monitor)
            sawZeroInFlight = gate.InFlightCount == 0
        })

        let worker = StartHeldDispatch(gate, entered, release.Task)
        var closeTask Task[OutboundCloseResult]
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            closeTask = await TestLiveness.RunDedicated[Task[OutboundCloseResult]](() -> {
                let previous = SynchronizationContext.Current
                try {
                    SynchronizationContext.SetSynchronizationContext(context)
                    return AwaitCloseOnCapturedContextAsync(gate)
                } finally {
                    SynchronizationContext.SetSynchronizationContext(previous)
                }
            }).WaitAsync(TestLiveness.Watchdog)
        } finally {
            release.SetResult()
        }
        await worker.WaitAsync(TestLiveness.Watchdog)
        let result = await closeTask.WaitAsync(TestLiveness.Watchdog)

        Assert.Equal(OutboundCloseOutcome.Quiesced, result.Outcome)
        Assert.False(lockHeldInPost, "OutboundGate completed its drain waiter while holding its internal lock.")
        Assert.True(sawZeroInFlight)
    }

    @Fact
    public async func CancellingOneCloserDoesNotBreakOtherConcurrentClosers() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = StartHeldDispatch(gate, entered, release.Task)
        using let cts = CancellationTokenSource()
        var survivingCloser Task[OutboundCloseResult]? = nil
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            let cancelledCloser = gate.CloseAsync(OutboundGate.DefaultCloseTimeout, cts.Token)
            survivingCloser = gate.CloseAsync(OutboundGate.DefaultCloseTimeout, CancellationToken.None)

            cts.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> cancelledCloser).WaitAsync(TestLiveness.Watchdog)
            Assert.False(survivingCloser.IsCompleted)
            Assert.False(gate.IsTombstone)
        } finally {
            release.SetResult()
        }
        await worker.WaitAsync(TestLiveness.Watchdog)

        let result = await survivingCloser.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(OutboundCloseOutcome.Quiesced, result.Outcome)
        Assert.True(gate.IsTombstone)
    }

    private async func AwaitCloseOnCapturedContextAsync(gate OutboundGate) Task[OutboundCloseResult] {
        return await gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
    }

    @Fact
    public async func CallbackFaultAndDoubleDisposeDoNotCorruptGate() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        let lease = gate.TryBeginDispatch()!!
        lease.Dispose()
        lease.Dispose()
        Assert.Equal(0, gate.InFlightCount)

        let _ = Assert.Throws[InvalidOperationException](() -> {
            let _ = gate.TryDispatch(() -> {
                throw InvalidOperationException("callback failed")
            })
        })
        Assert.Equal(0, gate.InFlightCount)
        Assert.Null(gate.DispatchingThreadId)

        let closed = await gate.CloseAsync(TimeSpan.FromSeconds(1))
        Assert.Equal(OutboundCloseOutcome.Quiesced, closed.Outcome)
    }

    @ConcurrencyStressFact
    public async func SeededRandomizedInterleavingStressMaintainsAllInvariants() Task {
        let seed = 6_001_009
        let random = Random(seed)
        try {
            let clock = ManualTimeProvider()
            await using let tasks = OwnedTaskScope(clock)
            for round in 0 ... 16 {
                await RunRandomizedRoundAsync(tasks, clock, random)
            }
        } catch (ex Exception) {
            Assert.Fail("OutboundGate randomized stress failed (seed=$seed): $ex")
        }
    }

    private async func RunRandomizedRoundAsync(
        tasks OwnedTaskScope,
        clock ManualTimeProvider,
        random Random
    ) Task {
        let gate = OutboundGate(clock)
        let startGate = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let dispatcherCount = random.Next(2, 5)
        let dispatchThreads = List[Thread]()
        let dispatchErrors = List[Exception]()
        let errorLock = Object()
        var reentrantCount = 0
        let closerStart = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let closers = List[Task[OutboundCloseResult]]()

        try {
            for i in 0 ... dispatcherCount {
                let nested = random.Next(0, 2) == 0
                let attemptReentrantClose = random.Next(0, 2) == 0
                let doubleDispose = random.Next(0, 2) == 0
                let spinWork = random.Next(1, 30)
                let thread = DedicatedThreadFactory.Create("p6-stress-$i", () -> {
                    try {
                        startGate.Task.GetAwaiter().GetResult()
                        if let lease = gate.TryBeginDispatch() {
                            try {
                                if nested {
                                    if let inner = gate.TryBeginDispatch() {
                                        inner.Dispose()
                                    }
                                }
                                if attemptReentrantClose {
                                    let res = gate.Close()
                                    if res.Outcome != OutboundCloseOutcome.Reentrant {
                                        throw InvalidOperationException("Expected Reentrant inside callback, got ${res.Outcome}.")
                                    }
                                    let _ = Interlocked.Increment(ref reentrantCount)
                                }
                                var acc = 0
                                for s in 0 ... spinWork {
                                    acc += s
                                }
                            } finally {
                                lease.Dispose()
                                if doubleDispose {
                                    lease.Dispose()
                                }
                            }
                        }
                    } catch (ex Exception) {
                        lock errorLock {
                            dispatchErrors.Add(ex)
                        }
                    }
                })
                thread.Start()
                dispatchThreads.Add(thread)
            }

            let closerCount = random.Next(2, 5)
            for j in 0 ... closerCount {
                let closerYields = random.Next(0, 4)
                let closer = tasks.Spawn[OutboundCloseResult](async (ct) -> {
                    await closerStart.Task
                    await YieldTurnsAsync(closerYields)
                    return await gate.CloseAsync(TimeSpan.FromSeconds(30), ct)
                })
                closers.Add(closer.Completion)
            }
        } finally {
            startGate.SetResult()
            closerStart.SetResult()
        }

        for thread in dispatchThreads {
            Assert.True(thread.Join(TestLiveness.Watchdog))
        }
        let results = await Task.WhenAll(closers).WaitAsync(TestLiveness.Watchdog)

        Assert.Empty(dispatchErrors)
        Assert.Equal(0, gate.InFlightCount)
        Assert.True(gate.IsClosed)
        Assert.True(gate.IsTombstone)
        Assert.Null(gate.TryBeginDispatch())

        var quiescedWinners = 0
        for result in results {
            Assert.True(result.IsQuiesced, "Every external closer must observe Quiesced or Tombstone, got ${result.Outcome}.")
            if result.Outcome == OutboundCloseOutcome.Quiesced {
                quiescedWinners += 1
            } else {
                Assert.Equal(OutboundCloseOutcome.Tombstone, result.Outcome)
            }
        }
        Assert.Equal(1, quiescedWinners)

        // Any late closer after the stress round gets Tombstone.
        let late = await gate.CloseAsync(TimeSpan.FromSeconds(1))
        Assert.Equal(OutboundCloseOutcome.Tombstone, late.Outcome)
    }

    private class DriftOnSecondReadTimeProvider : TimeProvider {
        private let inner ManualTimeProvider
        private let driftOnSecondTimestamp TimeSpan
        private var timestampReads int32 = 0

        internal init(inner ManualTimeProvider, driftOnSecondTimestamp TimeSpan) {
            this.inner = inner
            this.driftOnSecondTimestamp = driftOnSecondTimestamp
        }

        public override prop TimestampFrequency int64 {
            get -> inner.TimestampFrequency
        }

        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()

        public override func GetTimestamp() int64 {
            if Interlocked.Increment(ref timestampReads) == 2 {
                inner.Advance(driftOnSecondTimestamp)
            }
            return inner.GetTimestamp()
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            inner.CreateTimer(callback, state, dueTime, period)
    }

    @Fact
    public async func CloseAsyncRejectsNegativeAndInfiniteBudgets() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() ->
            gate.CloseAsync(TimeSpan.FromMilliseconds(-1)))
        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() ->
            gate.CloseAsync(Timeout.InfiniteTimeSpan))
    }

    @Fact
    public async func CloseAsyncUsesRemainingEndToEndDeadlineFromStartTimestamp() Task {
        let baseClock = ManualTimeProvider()
        let driftingClock = DriftOnSecondReadTimeProvider(baseClock, TimeSpan.FromSeconds(2))
        let gate = OutboundGate(driftingClock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = StartHeldDispatch(gate, entered, release.Task)
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            // 5 s budget with 2 s already elapsed before arming the timer => timer must be armed for 3 s.
            let closeTask = gate.CloseAsync(TimeSpan.FromSeconds(5))
            Assert.False(closeTask.IsCompleted)

            baseClock.Advance(TimeSpan.FromMilliseconds(2999))
            Assert.False(closeTask.IsCompleted)

            baseClock.Advance(TimeSpan.FromMilliseconds(1))
            let result = await closeTask.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(OutboundCloseOutcome.TimedOut, result.Outcome)
            Assert.Equal(TimeSpan.FromSeconds(5), result.Elapsed)
        } finally {
            release.SetResult()
        }
        await worker.WaitAsync(TestLiveness.Watchdog)
    }

    @Theory
    @InlineData(true, 1L, false)
    @InlineData(false, 1L, false)
    @InlineData(false, 10L, false)
    @InlineData(false, 2000L, false)
    @InlineData(false, 1000L, true)
    public async func EarlyQuantizedTimerDoesNotTimeOutClose(drainBeforeDeadline bool, quantumMilliseconds int64, cancelWhileTicking bool) Task {
        let clock = QuantizedTimerClock(quantumMilliseconds, cancelWhileTicking)
        let gate = OutboundGate(clock)
        using let cancel = CancellationTokenSource()
        let watchdog = TestLiveness.Watchdog
        let armReturned = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var retryAtCancellation = TimeSpan.Zero
        if cancelWhileTicking {
            clock.OnRead = (read int32) -> {
                if read == 12 {
                    armReturned.Task.GetAwaiter().GetResult()
                    retryAtCancellation = clock.LastRequested
                    cancel.Cancel()
                }
            }
        }
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let dispatch = TestLiveness.RunDedicated[bool](() ->
            gate.TryDispatch(() -> {
                entered.SetResult()
                release.Task.GetAwaiter().GetResult()
            }))
        try {
            await entered.Task.WaitAsync(watchdog)
            let started = clock.GetTimestamp()
            let roundsToZero = quantumMilliseconds > 1L
            let budget = if cancelWhileTicking { 100.0 } else if roundsToZero { 0.5 } else { 2.5 }
            let close = await TestLiveness.RunDedicated[Task[OutboundCloseResult]](
                () -> gate.CloseAsync(TimeSpan.FromMilliseconds(budget), cancel.Token)).WaitAsync(watchdog)
            armReturned.SetResult()
            if cancelWhileTicking {
                let ex = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> close.WaitAsync(watchdog))
                Assert.Equal(cancel.Token, ex.CancellationToken)
                Assert.True(retryAtCancellation > TimeSpan.FromMilliseconds(1))
                Assert.Equal(0, gate.PendingWaiterCount)
                return
            }
            if roundsToZero {
                await clock.PositiveArm.Task.WaitAsync(watchdog)
                Assert.True(clock.Deliveries > 1)
                Assert.Equal(started, clock.GetTimestamp())
            } else {
                clock.Inner.Advance(TimeSpan.FromMilliseconds(2))
                Assert.Equal(1, clock.Deliveries)
            }
            Assert.Equal(1, gate.PendingWaiterCount)
            if drainBeforeDeadline {
                release.SetResult()
            } else {
                clock.Inner.Advance(TimeSpan.FromMilliseconds(quantumMilliseconds))
            }
            let result = await close.WaitAsync(watchdog)
            Assert.Equal(if drainBeforeDeadline { OutboundCloseOutcome.Quiesced } else { OutboundCloseOutcome.TimedOut },
                result.Outcome)
            Assert.Equal(0, gate.PendingWaiterCount)
        } finally {
            let _ = armReturned.TrySetResult()
            let _ = release.TrySetResult()
            Assert.True(await dispatch.WaitAsync(watchdog))
        }
    }

    @Fact
    public async func ConcurrentLastDispatchSamplesCanFirePeersTimeoutInline() Task {
        let first = CrossingDeadlineClock()
        let second = CrossingDeadlineClock()
        let firstGate = OutboundGate(first)
        let secondGate = OutboundGate(second)
        let watchdog = TestLiveness.Watchdog
        let budget = TimeSpan.FromSeconds(1)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let samples = CrossedDeadlineSamples()
        let enteredFirst = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let enteredSecond = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let firstDispatch = StartHeldDispatch(firstGate, enteredFirst, release.Task)
        let secondDispatch = StartHeldDispatch(secondGate, enteredSecond, release.Task)
        try {
            await Task.WhenAll(enteredFirst.Task, enteredSecond.Task).WaitAsync(watchdog)
            let firstClose = firstGate.CloseAsync(budget)
            let secondClose = secondGate.CloseAsync(budget)
            Assert.False(firstClose.IsCompleted)
            Assert.False(secondClose.IsCompleted)
            first.CrossNextSample(second, samples, budget)
            second.CrossNextSample(first, samples, budget)
            release.SetResult()
            await samples.BothEntered.Task.WaitAsync(watchdog)
            samples.Release()

            let results = await Task.WhenAll(firstClose, secondClose).WaitAsync(watchdog)
            for result in results {
                Assert.Equal(OutboundCloseOutcome.Quiesced, result.Outcome)
            }
            await Task.WhenAll(firstDispatch, secondDispatch).WaitAsync(watchdog)
            await Task.WhenAll(first.Crossed.Task, second.Crossed.Task).WaitAsync(watchdog)
        } finally {
            let _ = release.TrySetResult()
            samples.Release()
        }
    }

    private func StartHeldDispatch(
        gate OutboundGate, entered TaskCompletionSource, release Task
    ) Task {
        return TestLiveness.RunDedicated(() -> {
            using let lease = gate.TryBeginDispatch()!!
            entered.SetResult()
            release.GetAwaiter().GetResult()
        })
    }

    private class DelayedTimerTimeProvider : TimeProvider {
        internal let Clock ManualTimeProvider = ManualTimeProvider()
        private let timerClock ManualTimeProvider = ManualTimeProvider()

        public override prop TimestampFrequency int64 {
            get -> Clock.TimestampFrequency
        }

        public override func GetTimestamp() int64 -> Clock.GetTimestamp()

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            timerClock.CreateTimer(callback, state, dueTime, period)
    }

    @Fact
    public async func LastDispatchAfterDeadlineCannotOutrunDelayedTimer() Task {
        let clock = DelayedTimerTimeProvider()
        let gate = OutboundGate(clock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let dispatch = StartHeldDispatch(gate, entered, release.Task)
        var close Task[OutboundCloseResult]? = nil
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            close = gate.CloseAsync(TimeSpan.FromSeconds(5))
            Assert.False(close.IsCompleted)
            clock.Clock.Advance(TimeSpan.FromSeconds(5))
        } finally {
            release.SetResult()
        }
        await dispatch.WaitAsync(TestLiveness.Watchdog)

        Assert.Equal(OutboundCloseOutcome.TimedOut, (await close.WaitAsync(TestLiveness.Watchdog)).Outcome)
        Assert.Equal(0, gate.PendingWaiterCount)
    }

    @ConcurrencyStressFact
    public async func ThousandCancelledCloseWaitsRetainZeroWaitersAndDoNotLeak() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = StartHeldDispatch(gate, entered, release.Task)
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            await TestLiveness.RunDedicated[Task](async () -> {
                let weakRefs = RunCancelledCloseWaitsAndCaptureWeakRefs(gate, 1000)
                for task in weakRefs.Item1 {
                    let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> task)
                }
                weakRefs.Item1.Clear()
                Assert.Equal(0, gate.PendingWaiterCount)
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()

                var aliveCount = 0
                for wr in weakRefs.Item2 {
                    if wr.IsAlive {
                        aliveCount += 1
                    }
                }
                Assert.True(aliveCount < 10, "Expected cancelled close wait tasks to be GC-collectible, but $aliveCount / 1000 remained alive.")
            }).Unwrap().WaitAsync(TestLiveness.Watchdog)
        } finally {
            release.SetResult()
        }
        await worker.WaitAsync(TestLiveness.Watchdog)

        let finalResult = await gate.CloseAsync(TimeSpan.FromSeconds(1)).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(OutboundCloseOutcome.Quiesced, finalResult.Outcome)
    }

    private func RunCancelledCloseWaitsAndCaptureWeakRefs(
        gate OutboundGate,
        count int32
    ) (List[Task[OutboundCloseResult]], List[WeakReference]) {
        let tasks = List[Task[OutboundCloseResult]](count)
        let refs = List[WeakReference](count)
        for i in 0 ... count {
            using let cts = CancellationTokenSource()
            let t = gate.CloseAsync(TimeSpan.FromSeconds(30), cts.Token)
            cts.Cancel()
            tasks.Add(t)
            refs.Add(WeakReference(t))
        }
        return (tasks, refs)
    }

    private async func YieldTurnsAsync(turns int32) Task {
        for i in 0 ... turns {
            await Task.Yield()
        }
    }
}
