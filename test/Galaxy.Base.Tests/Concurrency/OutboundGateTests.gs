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
        using let entered = ManualResetEventSlim(false)
        using let release = ManualResetEventSlim(false)
        let observedTid = SetOnce[int32]()
        var threadFault Exception? = nil

        let worker = DedicatedThreadFactory.Create(DedicatedThreadNames.CabiOutbound, () -> {
            try {
                using let lease = gate.TryBeginDispatch()!!
                Assert.Equal(1, gate.InFlightCount)
                Assert.Equal(lease.DispatchThreadId, gate.DispatchingThreadId)
                let _ = observedTid.TrySet(lease.DispatchThreadId)
                entered.Set()
                release.Wait()
            } catch (ex Exception) {
                threadFault = ex
                entered.Set()
            }
        })
        worker.Start()
        entered.Wait()

        let dispatchTid = observedTid.Value
        Assert.Equal(1, gate.InFlightCount)
        Assert.Equal(dispatchTid, gate.DispatchingThreadId)

        let closeTask = gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
        // New dispatches are stopped synchronously before CloseAsync returns.
        Assert.True(gate.IsClosed)
        Assert.False(gate.IsTombstone)
        Assert.Null(gate.TryBeginDispatch())
        Assert.False(gate.TryDispatch(() -> Assert.Fail("Closed gate must not dispatch.")))
        Assert.False(closeTask.IsCompleted)

        clock.Advance(TimeSpan.FromSeconds(2))
        Assert.False(closeTask.IsCompleted)

        release.Set()
        worker.Join()
        Assert.Null(threadFault)
        let result = await closeTask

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
        using let entered = ManualResetEventSlim(false)
        using let release = ManualResetEventSlim(false)
        var threadFault Exception? = nil

        let worker = DedicatedThreadFactory.Create(DedicatedThreadNames.CabiOutbound, () -> {
            try {
                using let lease = gate.TryBeginDispatch()!!
                entered.Set()
                release.Wait()
            } catch (ex Exception) {
                threadFault = ex
                entered.Set()
            }
        })
        worker.Start()
        entered.Wait()

        let closeTask = gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
        Assert.False(closeTask.IsCompleted)

        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(closeTask.IsCompleted)

        clock.Advance(TimeSpan.FromMilliseconds(1))
        let timedOut = await closeTask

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

        release.Set()
        worker.Join()
        Assert.Null(threadFault)

        let retried = await gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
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

        let dispatched = gate.TryDispatch(() -> {
            Assert.True(gate.IsCurrentThreadDispatching)
            Assert.Equal(Environment.CurrentManagedThreadId, gate.DispatchingThreadId)

            syncResult = gate.Close()
            let asyncTask = gate.CloseAsync(OutboundGate.DefaultCloseTimeout)
            Assert.True(asyncTask.IsCompletedSuccessfully)
            asyncResult = asyncTask.GetAwaiter().GetResult()
            nestedRefused = gate.TryBeginDispatch() == nil
        })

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
        using let entered = ManualResetEventSlim(false)
        using let release = ManualResetEventSlim(false)
        var threadFault Exception? = nil

        let worker = DedicatedThreadFactory.Create(DedicatedThreadNames.CabiOutbound, () -> {
            try {
                using let lease = gate.TryBeginDispatch()!!
                entered.Set()
                release.Wait()
            } catch (ex Exception) {
                threadFault = ex
                entered.Set()
            }
        })
        worker.Start()
        entered.Wait()

        let field = typeof(OutboundGate).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let monitor = field.GetValue(gate)!!
        var lockHeldInPost = false
        var sawZeroInFlight = false
        let context = ReenteringContext(() -> {
            lockHeldInPost = Monitor.IsEntered(monitor)
            sawZeroInFlight = gate.InFlightCount == 0
        })

        let previous = SynchronizationContext.Current
        var closeTask Task[OutboundCloseResult]
        try {
            SynchronizationContext.SetSynchronizationContext(context)
            closeTask = AwaitCloseOnCapturedContextAsync(gate)
        } finally {
            SynchronizationContext.SetSynchronizationContext(previous)
        }

        release.Set()
        worker.Join()
        Assert.Null(threadFault)
        let result = await closeTask

        Assert.Equal(OutboundCloseOutcome.Quiesced, result.Outcome)
        Assert.False(lockHeldInPost, "OutboundGate completed its drain waiter while holding its internal lock.")
        Assert.True(sawZeroInFlight)
    }

    @Fact
    public async func CancellingOneCloserDoesNotBreakOtherConcurrentClosers() Task {
        let clock = ManualTimeProvider()
        let gate = OutboundGate(clock)
        using let entered = ManualResetEventSlim(false)
        using let release = ManualResetEventSlim(false)
        var threadFault Exception? = nil

        let worker = DedicatedThreadFactory.Create(DedicatedThreadNames.CabiOutbound, () -> {
            try {
                using let lease = gate.TryBeginDispatch()!!
                entered.Set()
                release.Wait()
            } catch (ex Exception) {
                threadFault = ex
                entered.Set()
            }
        })
        worker.Start()
        entered.Wait()

        using let cts = CancellationTokenSource()
        let cancelledCloser = gate.CloseAsync(OutboundGate.DefaultCloseTimeout, cts.Token)
        let survivingCloser = gate.CloseAsync(OutboundGate.DefaultCloseTimeout, CancellationToken.None)

        cts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> cancelledCloser)
        Assert.False(survivingCloser.IsCompleted)
        Assert.False(gate.IsTombstone)

        release.Set()
        worker.Join()
        Assert.Null(threadFault)

        let result = await survivingCloser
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

    @Fact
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
        using let startGate = ManualResetEventSlim(false)
        let dispatcherCount = random.Next(2, 5)
        let dispatchThreads = List[Thread]()
        let dispatchErrors = List[Exception]()
        let errorLock = Object()
        var reentrantCount = 0

        for i in 0 ... dispatcherCount {
            let nested = random.Next(0, 2) == 0
            let attemptReentrantClose = random.Next(0, 2) == 0
            let doubleDispose = random.Next(0, 2) == 0
            let spinWork = random.Next(1, 30)
            let thread = DedicatedThreadFactory.Create("p6-stress-$i", () -> {
                try {
                    startGate.Wait()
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

        let closerStart = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let closerCount = random.Next(2, 5)
        let closers = List[Task[OutboundCloseResult]]()
        for j in 0 ... closerCount {
            let closerYields = random.Next(0, 4)
            let closer = tasks.Spawn[OutboundCloseResult](async (ct) -> {
                await closerStart.Task.WaitAsync(ct)
                await YieldTurnsAsync(closerYields)
                return await gate.CloseAsync(Timeout.InfiniteTimeSpan, ct)
            })
            closers.Add(closer.Completion)
        }

        startGate.Set()
        closerStart.SetResult()

        for thread in dispatchThreads {
            thread.Join()
        }
        let results = await Task.WhenAll(closers)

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

    private async func YieldTurnsAsync(turns int32) Task {
        for i in 0 ... turns {
            await Task.Yield()
        }
    }
}
