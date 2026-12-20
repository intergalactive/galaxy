package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class OwnedTaskScopeTests {
    private class ShutdownTimerClock(token CancellationToken, rejectTimer bool) : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider()

        internal func Advance(delta TimeSpan) { clock.Advance(delta) }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            Assert.False(token.IsCancellationRequested)
            if rejectTimer { throw InvalidOperationException("Shutdown timer unavailable.") }
            return clock.CreateTimer(callback, state, dueTime, period)
        }
    }

    private class ScopeCleanup : IAsyncDisposable {
        private let taskScope OwnedTaskScope
        private let release TaskCompletionSource?

        internal init(taskScope OwnedTaskScope, release TaskCompletionSource? = nil) {
            this.taskScope = taskScope
            this.release = release
        }

        public func DisposeAsync() ValueTask {
            // Assertions can fail before the test releases its worker.
            let _ = release?.TrySetResult()
            return ValueTask(taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog))
        }
    }

    private class ThrowingSpawnScheduler : TaskScheduler {
        private let publishBeforeThrow bool
        internal let Failure InvalidOperationException = InvalidOperationException("injected scheduling failure")

        internal init(publishBeforeThrow bool) {
            this.publishBeforeThrow = publishBeforeThrow
        }

        protected override func QueueTask(task Task) {
            if publishBeforeThrow {
                var executed = false
                let thread = Thread(() -> {
                    executed = TryExecuteTask(task)
                })
                thread.IsBackground = true
                thread.Start()
                // Let the outer Task finish before Start handles the injected scheduler exception.
                // The worker has claimed the reservation but its inner Task still awaits release.
                Assert.True(thread.Join(TestLiveness.Watchdog), "The published worker never returned its inner task.")
                Assert.True(executed)
            }
            throw Failure
        }

        protected override func TryExecuteTaskInline(task Task, taskWasPreviouslyQueued bool) bool -> false
        protected override func GetScheduledTasks() IEnumerable[Task] -> Array.Empty[Task]()
    }

    @Fact
    public async func ScopeCleanup_ReleasesGatedWorkerDuringFailureUnwind() Task {
        let taskScope = OwnedTaskScope()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let expected = InvalidOperationException("test body failed before releasing the worker")
        let actual = await Assert.ThrowsAsync[InvalidOperationException](async () -> {
            await using let cleanup = ScopeCleanup(taskScope, release)
            let _ = taskScope.Spawn((_) -> release.Task)
            throw expected
        }).WaitAsync(TestLiveness.Watchdog)
        Assert.Same(expected, actual)
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func Spawn_PublishThenThrowLetsClaimedWorkerKeepReservation(generic bool) Task {
        let release = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let scheduler = ThrowingSpawnScheduler(true)
        let taskScope = OwnedTaskScope(scheduler, nil)
        try {
            let completion = await TestLiveness.RunDedicated[Task](() -> {
                if generic {
                    return taskScope.Spawn[int32]((_) -> release.Task).Completion
                }
                return taskScope.Spawn((_) -> Task(release.Task)).Completion
            }).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(1, taskScope.ActiveTaskCount)
            let drained = taskScope.ShutdownAsync()
            Assert.False(drained.IsCompleted)
            release.SetResult(42)
            await completion.WaitAsync(TestLiveness.Watchdog)
            await drained.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(0, taskScope.ActiveTaskCount)
            if generic {
                Assert.Equal(42, Task[int32](completion).Result)
            }
        } finally {
            let _ = release.TrySetResult(42)
            await taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func Spawn_StartFailureBeforeClaimRollsBackReservation(generic bool) Task {
        let scheduler = ThrowingSpawnScheduler(false)
        let taskScope = OwnedTaskScope(scheduler, nil)
        try {
            let failure = Assert.Throws[TaskSchedulerException](() -> {
                if generic {
                    let _ = taskScope.Spawn[int32]((_) -> Task.FromResult(42))
                } else {
                    let _ = taskScope.Spawn((_) -> Task.CompletedTask)
                }
            })
            Assert.Same(scheduler.Failure, failure.InnerException)
            Assert.Equal(0, taskScope.ActiveTaskCount)
        } finally {
            await taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func Spawn_WorkerStartupFaultSettlesCompletionAndReleasesReservation(generic bool) Task {
        let failure = InvalidOperationException("injected frame install failure")
        let taskScope = OwnedTaskScope(TaskScheduler.Default, () -> {
            throw failure
        })
        let invoked = TaskCompletionSource()
        try {
            let completion Task = if generic {
                taskScope.Spawn[int32]((_) -> {
                    invoked.SetResult()
                    return Task.FromResult(42)
                }).Completion
            } else {
                taskScope.Spawn((_) -> {
                    invoked.SetResult()
                    return Task.CompletedTask
                }).Completion
            }
            let observed = await Assert.ThrowsAsync[InvalidOperationException](() -> completion).WaitAsync(TestLiveness.Watchdog)
            Assert.Same(failure, observed)
            await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
            Assert.False(invoked.Task.IsCompleted)
            Assert.Same(failure, Assert.Single(taskScope.GetFaults()))
            Assert.Equal(0, taskScope.ActiveTaskCount)
        } finally {
            await taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        }
    }

    @Fact
    public async func ShutdownAsync_CancelsAndAwaitsRunningOwnedTaskBeforeReturning() Task {
        let taskScope = OwnedTaskScope()
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, allowExit)
        var cleanupCompleted = false

        let handle = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, ct)
            } catch (OperationCanceledException) {
                let _ = cancelled.TrySetResult()
            }
            await allowExit.Task
            cleanupCompleted = true
        })

        await started.Task.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(1, taskScope.ActiveTaskCount)

        let shutdownTask = taskScope.ShutdownAsync()
        await cancelled.Task.WaitAsync(TestLiveness.Watchdog)

        // Shutdown must NOT complete while the owned task is still draining cleanup work.
        Assert.False(shutdownTask.IsCompleted)
        Assert.False(cleanupCompleted)
        Assert.True(taskScope.IsShuttingDown)

        let _ = allowExit.TrySetResult()
        await shutdownTask.WaitAsync(TestLiveness.Watchdog)

        Assert.True(cleanupCompleted)
        Assert.True(handle.IsCompleted)
        Assert.False(handle.IsFaulted)
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func SpawnGeneric_ReturnsResultAndDisposeAsyncDrainsRunningTasks() Task {
        let taskScope = OwnedTaskScope()
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, allowExit)
        let valueHandle = taskScope.Spawn[int32]((ct) -> Task.FromResult(42))
        let result = await valueHandle.Completion.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(42, result)

        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let backgroundHandle = taskScope.Spawn[int32](async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
            ct.ThrowIfCancellationRequested()
            return 99
        })

        await started.Task.WaitAsync(TestLiveness.Watchdog)
        let disposeTask = taskScope.DisposeAsync().AsTask()
        Assert.False(disposeTask.IsCompleted)

        let _ = allowExit.TrySetResult()
        await disposeTask.WaitAsync(TestLiveness.Watchdog)

        Assert.True(backgroundHandle.IsCanceled)
        Assert.False(backgroundHandle.IsFaulted)
        Assert.Empty(taskScope.GetFaults())
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func Spawn_LinksScopeTokenWithCallerCancellationToken() Task {
        using let callerCts = CancellationTokenSource()
        let taskScope = OwnedTaskScope()
        await using let cleanup = ScopeCleanup(taskScope)
        let callerStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let siblingStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let siblingCancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let callerHandle = taskScope.Spawn(async (ct) -> {
            let _ = callerStarted.TrySetResult()
            await Task.Delay(Timeout.InfiniteTimeSpan, ct)
        }, callerCts.Token)

        let siblingHandle = taskScope.Spawn(async (ct) -> {
            let _ = siblingStarted.TrySetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, ct)
            } catch (OperationCanceledException) {
                let _ = siblingCancelled.TrySetResult()
                rethrow
            }
        })

        await callerStarted.Task.WaitAsync(TestLiveness.Watchdog)
        await siblingStarted.Task.WaitAsync(TestLiveness.Watchdog)

        callerCts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> callerHandle.Completion).WaitAsync(TestLiveness.Watchdog)
        Assert.True(callerHandle.IsCanceled)

        // Cancelling the caller token must NOT cancel the scope or sibling tasks.
        Assert.False(taskScope.IsShuttingDown)
        Assert.False(taskScope.Token.IsCancellationRequested)
        Assert.False(siblingHandle.IsCompleted)

        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
        await siblingCancelled.Task.WaitAsync(TestLiveness.Watchdog)
        Assert.True(siblingHandle.IsCanceled)
    }

    @Fact
    public async func Spawn_AfterShutdownStartedOrDisposed_ThrowsObjectDisposedException() Task {
        let taskScope = OwnedTaskScope()
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, allowExit)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TestLiveness.Watchdog)

        let shutdownTask = taskScope.ShutdownAsync()
        // Reject spawns immediately once shutdown has latched, even while tasks are still draining.
        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.CompletedTask))
        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.FromResult(1)))

        let _ = allowExit.TrySetResult()
        await shutdownTask.WaitAsync(TestLiveness.Watchdog)
        await taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)

        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.CompletedTask))
        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.FromResult(1)))
    }

    @Fact
    public async func FaultedTasks_AreTrackedAndDoNotTriggerUnobservedTaskException() Task {
        let sentinelVoid = "owned-scope-void-fault-${Guid.NewGuid():N}"
        let sentinelResult = "owned-scope-result-fault-${Guid.NewGuid():N}"
        let unobserved = List[Exception]()
        let gate = Object()

        let handler = EventHandler[UnobservedTaskExceptionEventArgs]((_, args) -> {
            let flat = args.Exception.Flatten()
            for inner in flat.InnerExceptions {
                if inner.Message == sentinelVoid || inner.Message == sentinelResult {
                    lock gate {
                        unobserved.Add(inner)
                    }
                    args.SetObserved()
                }
            }
        })

        TaskScheduler.UnobservedTaskException += handler
        try {
            let (recordedFaults, voidCompletion, resultCompletion) = await RunUnawaitedFaultingScopeAsync(sentinelVoid, sentinelResult)
            Assert.Equal(2, recordedFaults.Count)
            Assert.Contains(recordedFaults, ex -> ex.Message == sentinelVoid)
            Assert.Contains(recordedFaults, ex -> ex.Message == sentinelResult)

            let collected = await TestLiveness.RunDedicated[bool](() -> {
                let finalized = SpinWait.SpinUntil(() -> {
                    GC.Collect()
                    GC.WaitForPendingFinalizers()
                    return !voidCompletion.IsAlive && !resultCompletion.IsAlive
                }, TestLiveness.Watchdog)
                GC.Collect()
                GC.WaitForPendingFinalizers()
                return finalized
            }).WaitAsync(TestLiveness.Watchdog)
            Assert.True(collected, "Both faulted completions must be collected for this test to exercise finalization.")

            lock gate {
                Assert.Empty(unobserved)
            }
        } finally {
            TaskScheduler.UnobservedTaskException -= handler
        }
    }

    private async func RunUnawaitedFaultingScopeAsync(sentinelVoid string, sentinelResult string)
        Task[(IReadOnlyList[Exception], WeakReference, WeakReference)] {
        let taskScope = OwnedTaskScope()
        await using let cleanup = ScopeCleanup(taskScope)
        let voidHandle = taskScope.Spawn((_) -> Task.FromException(InvalidOperationException(sentinelVoid)))
        let resultHandle = taskScope.Spawn[int32]((_) -> Task.FromException[int32](InvalidOperationException(sentinelResult)))

        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
        Assert.True(voidHandle.IsFaulted)
        Assert.True(resultHandle.IsFaulted)
        // Reading Fault or awaiting Completion would observe the exception and mask a regression.
        return (taskScope.GetFaults(), WeakReference(voidHandle.Completion), WeakReference(resultHandle.Completion))
    }

    @Fact
    public async func FaultedHandle_PreservesOriginalExceptionWhenAwaited() Task {
        let taskScope = OwnedTaskScope()
        await using let cleanup = ScopeCleanup(taskScope)
        let handle = taskScope.Spawn[int32](async (ct) -> {
            await Task.Yield()
            throw InvalidOperationException("expected-boom")
        })

        let ex = await Assert.ThrowsAsync[InvalidOperationException](() -> handle.Completion).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal("expected-boom", ex.Message)
        Assert.Same(ex, handle.Fault)
        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
        Assert.Single(taskScope.GetFaults())
    }

    @Fact
    public async func VoidFaultGetterReturnsOriginalException() Task {
        let taskScope = OwnedTaskScope()
        await using let cleanup = ScopeCleanup(taskScope)
        let expected = InvalidOperationException("expected void fault")
        let handle = taskScope.Spawn((_) -> Task.FromException(expected))
        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
        Assert.Same(expected, handle.Fault)
    }

    @Fact
    public async func ShutdownAsync_DecisionCannotOvertakeInFlightTimeoutPublication() Task {
        let clock = ManualTimeProvider()
        let timeoutEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let decisionContended = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let publish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let taskScope = OwnedTaskScope(clock, () -> {
            let _ = timeoutEntered.TrySetResult()
            publish.Task.GetAwaiter().GetResult()
        }, () -> {
            let _ = decisionContended.TrySetResult()
        })
        await using let cleanup = ScopeCleanup(taskScope, allowExit)
        let _ = taskScope.Spawn((_) -> allowExit.Task)
        let budget = TimeSpan.FromSeconds(1)
        let shutdown = taskScope.ShutdownAsync(budget)
        let advance = Task.Factory.StartNew(() -> clock.Advance(budget), CancellationToken.None,
            TaskCreationOptions.LongRunning, TaskScheduler.Default)
        try {
            await timeoutEntered.Task.WaitAsync(TestLiveness.Watchdog)
            let _ = allowExit.TrySetResult()
            await decisionContended.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(shutdown.IsCompleted)
        } finally {
            let _ = allowExit.TrySetResult()
            publish.SetResult()
            await advance.WaitAsync(TestLiveness.Watchdog)
        }
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdown).WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func ShutdownAsync_TimeoutBudget_UsesInjectedManualTimeProvider() Task {
        let clock = ManualTimeProvider()
        let taskScope = OwnedTaskScope(clock)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, allowExit)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TestLiveness.Watchdog)

        let shutdownTask = taskScope.ShutdownAsync(TimeSpan.FromSeconds(5))
        clock.Advance(TimeSpan.FromSeconds(4))
        await Task.Yield()
        Assert.False(shutdownTask.IsCompleted)

        clock.Advance(TimeSpan.FromSeconds(1))
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdownTask).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(1, taskScope.ActiveTaskCount)

        // Subsequent unbounded shutdown waits cleanly once the task finishes.
        let _ = allowExit.TrySetResult()
        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func ShutdownAsync_TimerFailureDoesNotStrandCancellation() Task {
        using let taskScope = OwnedTaskScope()

        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() -> taskScope.ShutdownAsync(TimeSpan.MaxValue))
        Assert.True(taskScope.Token.IsCancellationRequested)
        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func ParentCancellationToken_CancelsOwnedTasks() Task {
        using let parentCts = CancellationTokenSource()
        let taskScope = OwnedTaskScope(ManualTimeProvider(), parentCts.Token)
        await using let cleanup = ScopeCleanup(taskScope)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let handle = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await Task.Delay(Timeout.InfiniteTimeSpan, ct)
        })
        await started.Task.WaitAsync(TestLiveness.Watchdog)

        parentCts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> handle.Completion).WaitAsync(TestLiveness.Watchdog)
        Assert.True(handle.IsCanceled)
        Assert.True(taskScope.Token.IsCancellationRequested)
    }

    @Fact
    public async func ParentCancellation_UsesTheSameTrackedNonblockingDrain() Task {
        using let parent = CancellationTokenSource()
        using let taskScope = OwnedTaskScope(parent.Token)
        using let callbackEntered = ManualResetEventSlim(false)
        let callbackExited = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let releaseCallback = ManualResetEventSlim(false)
        using let registration = taskScope.Token.Register(() -> {
            callbackEntered.Set()
            releaseCallback.Wait()
            let _ = callbackExited.TrySetResult()
        })

        try {
            let shutdown = await TestLiveness.RunDedicated[Task](() -> {
                parent.Cancel()
                Assert.True(callbackEntered.Wait(TestLiveness.Watchdog))
                let drain = taskScope.ShutdownAsync()
                Assert.False(drain.IsCompleted)
                Assert.True(taskScope.IsShuttingDown)
                taskScope.Dispose()
                Assert.False(drain.IsCompleted)
                return drain
            }).WaitAsync(TestLiveness.Watchdog)
            releaseCallback.Set()
            await shutdown.WaitAsync(TestLiveness.Watchdog)
            Assert.True(callbackExited.Task.IsCompletedSuccessfully)
        } finally {
            releaseCallback.Set()
        }
    }

    @Fact
    public async func SynchronousDispose_SignalsCancellationAndRejectsNewSpawnsWithoutBlocking() Task {
        let taskScope = OwnedTaskScope()
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, allowExit)

        let handle = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, ct)
            } catch (OperationCanceledException) {
                let _ = cancelled.TrySetResult()
            }
            await allowExit.Task
        })
        await started.Task.WaitAsync(TestLiveness.Watchdog)

        // Dispose must return immediately without blocking on allowExit.
        taskScope.Dispose()
        Assert.True(taskScope.IsShuttingDown)
        Assert.True(taskScope.Token.IsCancellationRequested)
        await cancelled.Task.WaitAsync(TestLiveness.Watchdog)
        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.CompletedTask))

        let _ = allowExit.TrySetResult()
        await handle.Completion.WaitAsync(TestLiveness.Watchdog)
        await taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func ArgumentValidation_RejectsInvalidInputs() Task {
        let nullProvider = ([1]TimeProvider)[0]
        let nullVoidWork = ([1]Func[CancellationToken, Task])[0]
        let nullResultWork = ([1]Func[CancellationToken, Task[int32]])[0]

        let _ = Assert.Throws[ArgumentNullException](() -> OwnedTaskScope(nullProvider))
        let _ = Assert.Throws[ArgumentNullException](() -> OwnedTaskScope(nullProvider, CancellationToken.None))

        let taskScope = OwnedTaskScope()
        await using let cleanup = ScopeCleanup(taskScope)
        let _ = Assert.Throws[ArgumentNullException](() -> taskScope.Spawn(nullVoidWork))
        let _ = Assert.Throws[ArgumentNullException](() -> taskScope.Spawn[int32](nullResultWork))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> OwnedTaskScope(ManualTimeProvider(), CancellationToken.None, -1))
        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() -> taskScope.ShutdownAsync(TimeSpan.FromMilliseconds(-2)))
    }

    @Fact
    public async func DisposeAsync_AlwaysCancelsScopeTokenUnderWorkerCompletionRace() Task {
        // Regression test for Issue #1: racing final worker completion with DisposeAsync must never
        // dispose the CancellationTokenSource before cancellation is triggered.
        for _ in 0 ... 500 {
            let taskScope = OwnedTaskScope()
            let gate = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            let handle = taskScope.Spawn((_) -> gate.Task)

            gate.SetResult()
            let disposeTask = taskScope.DisposeAsync().AsTask()

            await disposeTask.WaitAsync(TestLiveness.Watchdog)
            await handle.Completion.WaitAsync(TestLiveness.Watchdog)
            Assert.True(taskScope.Token.IsCancellationRequested)
            Assert.True(taskScope.IsShuttingDown)
        }
    }

    @Fact
    public async func ShutdownAsync_CallbackAdvancingClockExhaustsShutdownBudget() Task {
        // Regression test for Issue #2: TimeProvider deadline must be armed before cancellation
        // callbacks run so a callback advancing the clock consumes the shutdown budget.
        let clock = ManualTimeProvider()
        let taskScope = OwnedTaskScope(clock)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, allowExit)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TestLiveness.Watchdog)

        let _ = taskScope.Token.Register(() -> {
            clock.Advance(TimeSpan.FromSeconds(5))
        })

        let shutdownTask = taskScope.ShutdownAsync(TimeSpan.FromSeconds(5))
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdownTask).WaitAsync(TestLiveness.Watchdog)

        let _ = allowExit.TrySetResult()
        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func ShutdownAsyncAndDispose_DoNotBlockOnSlowCancellationCallbackAndRespectBudget() Task {
        // Regression test for Issue #2: blocking cancellation callbacks must run asynchronously off
        // the caller thread and be bounded by the same TimeProvider shutdown budget.
        let clock = ManualTimeProvider()
        let taskScope = OwnedTaskScope(clock)
        using let callbackEntered = ManualResetEventSlim(false)
        using let releaseCallback = ManualResetEventSlim(false)

        using let reg = taskScope.Token.Register(() -> {
            callbackEntered.Set()
            releaseCallback.Wait()
        })

        try {
            await TestLiveness.RunDedicated(() -> {
                try {
                    let firstShutdown = taskScope.ShutdownAsync(TimeSpan.FromSeconds(3))
                    Assert.True(callbackEntered.Wait(TestLiveness.Watchdog))
                    let secondShutdown = taskScope.ShutdownAsync(TimeSpan.FromSeconds(5))
                    Assert.True(taskScope.Token.IsCancellationRequested)
                    Assert.False(firstShutdown.IsCompleted)
                    Assert.False(secondShutdown.IsCompleted)

                    // This call must return even while the callback is held.
                    taskScope.Dispose()
                    clock.Advance(TimeSpan.FromSeconds(3))
                    AssertBudgetExpired(firstShutdown)
                    Assert.False(secondShutdown.IsCompleted)

                    clock.Advance(TimeSpan.FromSeconds(2))
                    AssertBudgetExpired(secondShutdown)
                } finally {
                    releaseCallback.Set()
                }
            }).WaitAsync(TestLiveness.Watchdog)
        } finally {
            releaseCallback.Set()
        }
        await taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
    }

    private func AssertBudgetExpired(shutdown Task) {
        let failure = Assert.Throws[AggregateException](() -> {
            Assert.True(shutdown.Wait(TestLiveness.Watchdog), "The manual clock did not complete shutdown.")
        })
        let _ = Assert.IsType[TimeoutException](Assert.Single(failure.InnerExceptions))
    }

    @Fact
    public async func SynchronousDisposeFirst_DoesNotBlockOnStuckCancellationCallback() Task {
        let taskScope = OwnedTaskScope()
        let callbackInvoked = TaskCompletionSource()
        using let releaseCallback = ManualResetEventSlim(false)

        using let reg = taskScope.Token.Register(() -> {
            let _ = callbackInvoked.TrySetResult()
            releaseCallback.Wait()
        })

        try {
            let drain = await TestLiveness.RunDedicated[Task](() -> {
                try {
                    taskScope.Dispose()
                    let shutdown = taskScope.DisposeAsync().AsTask()
                    Assert.True(taskScope.Token.IsCancellationRequested)
                    Assert.False(shutdown.IsCompleted)
                    return shutdown
                } finally {
                    releaseCallback.Set()
                }
            }).WaitAsync(TestLiveness.Watchdog)
            await drain.WaitAsync(TestLiveness.Watchdog)
            Assert.True(callbackInvoked.Task.IsCompletedSuccessfully)
        } finally {
            releaseCallback.Set()
        }
    }

    @Fact
    public async func ShutdownAsync_LateCompletionDoesNotEraseExpiredTimeout() Task {
        // Regression test for Issue #3: once the shutdown budget expires while work is incomplete,
        // late completion immediately afterward must not erase the TimeoutException.
        let clock = ManualTimeProvider()
        let taskScope = OwnedTaskScope(clock)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, allowExit)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TestLiveness.Watchdog)

        let shutdownTask = taskScope.ShutdownAsync(TimeSpan.FromSeconds(5))
        clock.Advance(TimeSpan.FromSeconds(5))
        // Immediately release the worker right after advancing past the deadline.
        let _ = allowExit.TrySetResult()

        // Put the watchdog outside ThrowsAsync so it cannot satisfy the timeout assertion.
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdownTask).WaitAsync(TestLiveness.Watchdog)
        await taskScope.ShutdownAsync().WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func ClockAwareShutdownFromOwnedTaskRejectsBeforeLatching() Task {
        let taskScope = OwnedTaskScope()
        await using let cleanup = ScopeCleanup(taskScope)
        let clock = ManualTimeProvider()
        let handle = taskScope.Spawn(async (token) -> {
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> taskScope.ShutdownAsync(TimeSpan.Zero, clock))
            Assert.False(taskScope.IsShuttingDown)
            Assert.False(token.IsCancellationRequested)
        })
        await handle.Completion.WaitAsync(TestLiveness.Watchdog)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ClockAwareShutdownArmsBeforeCancellationAndCancelsEvenIfArmingFails(rejectTimer bool) Task {
        let taskScope = OwnedTaskScope()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let cleanup = ScopeCleanup(taskScope, release)
        let budget = TimeSpan.FromSeconds(1)
        let clock = ShutdownTimerClock(taskScope.Token, rejectTimer)
        using let registration = taskScope.Token.Register(() -> clock.Advance(budget))
        let _ = taskScope.Spawn(_ -> release.Task)

        let shutdown = taskScope.ShutdownAsync(budget, clock)
        if rejectTimer {
            Assert.True(shutdown.IsFaulted)
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> shutdown)
            Assert.True(taskScope.Token.IsCancellationRequested)
        } else {
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdown).WaitAsync(TestLiveness.Watchdog)
        }
    }

    @Fact
    public async func CancellationCallbackCannotJoinItsScopeAfterRegisteringWorkerCompletes() Task {
        using let taskScope = OwnedTaskScope()
        let attemptedJoin = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = taskScope.Spawn[CancellationTokenRegistration]((token) ->
            Task.FromResult(token.Register(() -> attemptedJoin.SetResult(taskScope.DisposeAsync().AsTask()))))
        using let registration = await worker.Completion.WaitAsync(TestLiveness.Watchdog)

        await taskScope.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        let join = await attemptedJoin.Task.WaitAsync(TestLiveness.Watchdog)
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> join)
    }

    @Fact
    public async func ReentrantShutdownFromOwnedTask_ThrowsInvalidOperationExceptionWithoutDeadlock() Task {
        // Regression test for Issue #4: an owned worker awaiting ShutdownAsync or DisposeAsync on
        // its own scope (including nested scopes) must be rejected immediately rather than deadlocking.
        let outerScope = OwnedTaskScope()
        await using let outerCleanup = ScopeCleanup(outerScope)
        let innerScope = OwnedTaskScope()
        await using let innerCleanup = ScopeCleanup(innerScope)

        let selfShutdownHandle = outerScope.Spawn(async (ct) -> {
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.ShutdownAsync())
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.DisposeAsync().AsTask())
        })
        await selfShutdownHandle.Completion.WaitAsync(TestLiveness.Watchdog)

        // Nested scope worker must reject draining either innerScope or outerScope.
        let nestedHandle = outerScope.Spawn(async (outerCt) -> {
            let innerHandle = innerScope.Spawn(async (innerCt) -> {
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> innerScope.ShutdownAsync())
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.ShutdownAsync())
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.DisposeAsync().AsTask())
            })
            await innerHandle.Completion.WaitAsync(TestLiveness.Watchdog)
        })
        await nestedHandle.Completion.WaitAsync(TestLiveness.Watchdog)

        // Non-blocking RequestShutdown() from inside an owned task must succeed without deadlocking.
        let requestShutdownScope = OwnedTaskScope()
        await using let requestCleanup = ScopeCleanup(requestShutdownScope)
        let requestHandle = requestShutdownScope.Spawn(async (ct) -> {
            await Task.Yield()
            requestShutdownScope.RequestShutdown()
            Assert.True(requestShutdownScope.IsShuttingDown)
            Assert.True(ct.IsCancellationRequested)
        })
        await requestHandle.Completion.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func FaultRetention_IsBoundedTracksOverflowAndSupportsDrainFaults() Task {
        // Regression test for Issue #5: long-lived scopes cap retained faults, track total/dropped
        // counts, and allow callers to DrainFaults() to release references immediately.
        let taskScope = OwnedTaskScope(ManualTimeProvider(), CancellationToken.None, 3)
        await using let cleanup = ScopeCleanup(taskScope)
        Assert.Equal(3, taskScope.MaxRetainedFaults)

        let handles = List[OwnedTaskHandle]()
        for i in 0 ... 10 {
            let fault = InvalidOperationException("fault-$i")
            handles.Add(taskScope.Spawn((_) -> Task.FromException(fault)))
        }

        // Completion is published after recording the fault; pool latency is not part of this test.
        for i in 0 ... handles.Count {
            let handle = handles[i]
            let fault = await Assert.ThrowsAsync[InvalidOperationException](() -> handle.Completion).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal("fault-$i", fault.Message)
        }

        Assert.Equal(10L, taskScope.TotalFaultCount)
        Assert.Equal(7L, taskScope.DroppedFaultCount)
        let retained = taskScope.GetFaults()
        Assert.Equal(3, retained.Count)

        let drained = taskScope.DrainFaults()
        Assert.Equal(3, drained.Count)
        Assert.Empty(taskScope.GetFaults())
        Assert.Equal(10L, taskScope.TotalFaultCount)
        Assert.Equal(7L, taskScope.DroppedFaultCount)
    }
}
