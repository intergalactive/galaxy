package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class OwnedTaskScopeTests {
    private class ThrowingSpawnScheduler : TaskScheduler {
        private let workerEntered ManualResetEventSlim?
        internal let Failure InvalidOperationException = InvalidOperationException("injected scheduling failure")

        internal init(workerEntered ManualResetEventSlim?) {
            this.workerEntered = workerEntered
        }

        protected override func QueueTask(task Task) {
            if let entered = workerEntered {
                let thread = Thread(() -> {
                    let _ = TryExecuteTask(task)
                })
                thread.IsBackground = true
                thread.Start()
                Assert.True(entered.Wait(TimeSpan.FromSeconds(5)), "The published worker never entered.")
            }
            throw Failure
        }

        protected override func TryExecuteTaskInline(task Task, taskWasPreviouslyQueued bool) bool -> false
        protected override func GetScheduledTasks() IEnumerable[Task] -> Array.Empty[Task]()
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func Spawn_PublishThenThrowLetsClaimedWorkerKeepReservation(generic bool) Task {
        using let entered = ManualResetEventSlim(false)
        let release = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let scheduler = ThrowingSpawnScheduler(entered)
        let taskScope = OwnedTaskScope(scheduler, nil)
        try {
            let completion Task = if generic {
                taskScope.Spawn[int32]((_) -> {
                    entered.Set()
                    return release.Task
                }).Completion
            } else {
                taskScope.Spawn((_) -> {
                    entered.Set()
                    return Task(release.Task)
                }).Completion
            }
            Assert.Equal(1, taskScope.ActiveTaskCount)
            let drained = taskScope.ShutdownAsync()
            Assert.False(drained.IsCompleted)
            release.SetResult(42)
            await completion.WaitAsync(TimeSpan.FromSeconds(5))
            await drained.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(0, taskScope.ActiveTaskCount)
            if generic {
                Assert.Equal(42, Task[int32](completion).Result)
            }
        } finally {
            let _ = release.TrySetResult(42)
            await taskScope.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5))
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func Spawn_StartFailureBeforeClaimRollsBackReservation(generic bool) Task {
        let scheduler = ThrowingSpawnScheduler(nil)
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
            await taskScope.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5))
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
            let observed = await Assert.ThrowsAsync[InvalidOperationException](() -> completion).WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Same(failure, observed)
            await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
            Assert.False(invoked.Task.IsCompleted)
            Assert.Same(failure, Assert.Single(taskScope.GetFaults()))
            Assert.Equal(0, taskScope.ActiveTaskCount)
        } finally {
            await taskScope.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5))
        }
    }

    @Fact
    public async func ShutdownAsync_CancelsAndAwaitsRunningOwnedTaskBeforeReturning() Task {
        await using let taskScope = OwnedTaskScope()
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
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

        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(1, taskScope.ActiveTaskCount)

        let shutdownTask = taskScope.ShutdownAsync()
        await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(5))

        // Shutdown must NOT complete while the owned task is still draining cleanup work.
        Assert.False(shutdownTask.IsCompleted)
        Assert.False(cleanupCompleted)
        Assert.True(taskScope.IsShuttingDown)

        let _ = allowExit.TrySetResult()
        await shutdownTask.WaitAsync(TimeSpan.FromSeconds(5))

        Assert.True(cleanupCompleted)
        Assert.True(handle.IsCompleted)
        Assert.False(handle.IsFaulted)
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func SpawnGeneric_ReturnsResultAndDisposeAsyncDrainsRunningTasks() Task {
        let taskScope = OwnedTaskScope()
        let valueHandle = taskScope.Spawn[int32]((ct) -> Task.FromResult(42))
        let result = await valueHandle.Completion.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(42, result)

        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let backgroundHandle = taskScope.Spawn[int32](async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
            ct.ThrowIfCancellationRequested()
            return 99
        })

        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))
        let disposeTask = taskScope.DisposeAsync().AsTask()
        Assert.False(disposeTask.IsCompleted)

        let _ = allowExit.TrySetResult()
        await disposeTask.WaitAsync(TimeSpan.FromSeconds(5))

        Assert.True(backgroundHandle.IsCanceled)
        Assert.False(backgroundHandle.IsFaulted)
        Assert.Empty(taskScope.GetFaults())
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func Spawn_LinksScopeTokenWithCallerCancellationToken() Task {
        await using let taskScope = OwnedTaskScope()
        using let callerCts = CancellationTokenSource()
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

        await callerStarted.Task.WaitAsync(TimeSpan.FromSeconds(5))
        await siblingStarted.Task.WaitAsync(TimeSpan.FromSeconds(5))

        callerCts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> callerHandle.Completion.WaitAsync(TimeSpan.FromSeconds(5)))
        Assert.True(callerHandle.IsCanceled)

        // Cancelling the caller token must NOT cancel the scope or sibling tasks.
        Assert.False(taskScope.IsShuttingDown)
        Assert.False(taskScope.Token.IsCancellationRequested)
        Assert.False(siblingHandle.IsCompleted)

        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
        await siblingCancelled.Task.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.True(siblingHandle.IsCanceled)
    }

    @Fact
    public async func Spawn_AfterShutdownStartedOrDisposed_ThrowsObjectDisposedException() Task {
        let taskScope = OwnedTaskScope()
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))

        let shutdownTask = taskScope.ShutdownAsync()
        // Reject spawns immediately once shutdown has latched, even while tasks are still draining.
        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.CompletedTask))
        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.FromResult(1)))

        let _ = allowExit.TrySetResult()
        await shutdownTask.WaitAsync(TimeSpan.FromSeconds(5))
        await taskScope.DisposeAsync()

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

            let collected = SpinWait.SpinUntil(() -> {
                GC.Collect()
                GC.WaitForPendingFinalizers()
                return !voidCompletion.IsAlive && !resultCompletion.IsAlive
            }, TimeSpan.FromSeconds(5))
            GC.Collect()
            GC.WaitForPendingFinalizers()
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
        await using let taskScope = OwnedTaskScope()
        let voidHandle = taskScope.Spawn(async (ct) -> {
            await Task.Yield()
            throw InvalidOperationException(sentinelVoid)
        })
        let resultHandle = taskScope.Spawn[int32](async (ct) -> {
            await Task.Yield()
            throw InvalidOperationException(sentinelResult)
        })

        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.True(voidHandle.IsFaulted)
        Assert.True(resultHandle.IsFaulted)
        // Reading Fault or awaiting Completion would observe the exception and mask a regression.
        return (taskScope.GetFaults(), WeakReference(voidHandle.Completion), WeakReference(resultHandle.Completion))
    }

    @Fact
    public async func FaultedHandle_PreservesOriginalExceptionWhenAwaited() Task {
        await using let taskScope = OwnedTaskScope()
        let handle = taskScope.Spawn[int32](async (ct) -> {
            await Task.Yield()
            throw InvalidOperationException("expected-boom")
        })

        let ex = await Assert.ThrowsAsync[InvalidOperationException](() -> handle.Completion.WaitAsync(TimeSpan.FromSeconds(5)))
        Assert.Equal("expected-boom", ex.Message)
        Assert.Same(ex, handle.Fault)
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Single(taskScope.GetFaults())
    }

    @Fact
    public async func VoidFaultGetterReturnsOriginalException() Task {
        await using let taskScope = OwnedTaskScope()
        let expected = InvalidOperationException("expected void fault")
        let handle = taskScope.Spawn((_) -> Task.FromException(expected))
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Same(expected, handle.Fault)
    }

    @Fact
    public async func ShutdownAsync_DecisionCannotOvertakeInFlightTimeoutPublication() Task {
        let clock = ManualTimeProvider()
        let timeoutEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let deciding = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let publish = ManualResetEventSlim(false)
        await using let taskScope = OwnedTaskScope(clock, () -> {
            let _ = timeoutEntered.TrySetResult()
            Assert.True(publish.Wait(TimeSpan.FromSeconds(5)))
        }, () -> {
            let _ = deciding.TrySetResult()
        })
        let _ = taskScope.Spawn((_) -> allowExit.Task)
        let budget = TimeSpan.FromSeconds(1)
        let shutdown = taskScope.ShutdownAsync(budget)
        let advance = Task.Factory.StartNew(() -> clock.Advance(budget), CancellationToken.None,
            TaskCreationOptions.LongRunning, TaskScheduler.Default)
        try {
            await timeoutEntered.Task.WaitAsync(TimeSpan.FromSeconds(5))
            let _ = allowExit.TrySetResult()
            await deciding.Task.WaitAsync(TimeSpan.FromSeconds(5))
            let first = await Task.WhenAny(shutdown, Task.Delay(TimeSpan.FromMilliseconds(150)))
            Assert.NotSame(shutdown, first)
        } finally {
            let _ = allowExit.TrySetResult()
            publish.Set()
            await advance.WaitAsync(TimeSpan.FromSeconds(5))
        }
        let _ = await Task.WhenAny(shutdown, Task.Delay(TimeSpan.FromSeconds(5)))
        Assert.True(shutdown.IsCompleted)
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdown)
    }

    @Fact
    public async func ShutdownAsync_TimeoutBudget_UsesInjectedManualTimeProvider() Task {
        let clock = ManualTimeProvider()
        await using let taskScope = OwnedTaskScope(clock)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))

        let shutdownTask = taskScope.ShutdownAsync(TimeSpan.FromSeconds(5))
        clock.Advance(TimeSpan.FromSeconds(4))
        await Task.Yield()
        Assert.False(shutdownTask.IsCompleted)

        clock.Advance(TimeSpan.FromSeconds(1))
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdownTask)
        Assert.Equal(1, taskScope.ActiveTaskCount)

        // Subsequent unbounded shutdown waits cleanly once the task finishes.
        let _ = allowExit.TrySetResult()
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func ShutdownAsync_TimerFailureDoesNotStrandCancellation() Task {
        using let taskScope = OwnedTaskScope()

        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() -> taskScope.ShutdownAsync(TimeSpan.MaxValue))
        Assert.True(taskScope.Token.IsCancellationRequested)
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
    }

    @Fact
    public async func ParentCancellationToken_CancelsOwnedTasks() Task {
        using let parentCts = CancellationTokenSource()
        await using let taskScope = OwnedTaskScope(ManualTimeProvider(), parentCts.Token)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let handle = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await Task.Delay(Timeout.InfiniteTimeSpan, ct)
        })
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))

        parentCts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> handle.Completion.WaitAsync(TimeSpan.FromSeconds(5)))
        Assert.True(handle.IsCanceled)
        Assert.True(taskScope.Token.IsCancellationRequested)
    }

    @Fact
    public async func ParentCancellation_UsesTheSameTrackedNonblockingDrain() Task {
        using let parent = CancellationTokenSource()
        using let taskScope = OwnedTaskScope(parent.Token)
        let callbackEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackExited = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let releaseCallback = ManualResetEventSlim(false)
        using let registration = taskScope.Token.Register(() -> {
            let _ = callbackEntered.TrySetResult()
            releaseCallback.Wait()
            let _ = callbackExited.TrySetResult()
        })

        let parentCancel = Task.Run(() -> parent.Cancel())
        try {
            await callbackEntered.Task.WaitAsync(TimeSpan.FromSeconds(5))
            let shutdown = taskScope.ShutdownAsync()
            Assert.False(shutdown.IsCompleted)
            Assert.True(taskScope.IsShuttingDown)
            await parentCancel.WaitAsync(TimeSpan.FromSeconds(5))
            await Task.Run(() -> taskScope.Dispose()).WaitAsync(TimeSpan.FromSeconds(5))
            Assert.False(shutdown.IsCompleted)

            releaseCallback.Set()
            await shutdown.WaitAsync(TimeSpan.FromSeconds(5))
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

        let handle = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, ct)
            } catch (OperationCanceledException) {
                let _ = cancelled.TrySetResult()
            }
            await allowExit.Task
        })
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))

        // Dispose must return immediately without blocking on allowExit.
        taskScope.Dispose()
        Assert.True(taskScope.IsShuttingDown)
        Assert.True(taskScope.Token.IsCancellationRequested)
        await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(5))
        let _ = Assert.Throws[ObjectDisposedException](() -> taskScope.Spawn((ct) -> Task.CompletedTask))

        let _ = allowExit.TrySetResult()
        await handle.Completion.WaitAsync(TimeSpan.FromSeconds(5))
        await taskScope.DisposeAsync()
        Assert.Equal(0, taskScope.ActiveTaskCount)
    }

    @Fact
    public async func ArgumentValidation_RejectsInvalidInputs() Task {
        let nullProvider = ([1]TimeProvider)[0]
        let nullVoidWork = ([1]Func[CancellationToken, Task])[0]
        let nullResultWork = ([1]Func[CancellationToken, Task[int32]])[0]

        let _ = Assert.Throws[ArgumentNullException](() -> OwnedTaskScope(nullProvider))
        let _ = Assert.Throws[ArgumentNullException](() -> OwnedTaskScope(nullProvider, CancellationToken.None))

        await using let taskScope = OwnedTaskScope()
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
            using let gate = ManualResetEventSlim(false)
            let handle = taskScope.Spawn((ct) -> {
                gate.Wait()
                return Task.CompletedTask
            })

            let disposeTask = Task.Run(async () -> {
                gate.Set()
                await taskScope.DisposeAsync()
            })

            await disposeTask.WaitAsync(TimeSpan.FromSeconds(5))
            await handle.Completion.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.True(taskScope.Token.IsCancellationRequested)
            Assert.True(taskScope.IsShuttingDown)
        }
    }

    @Fact
    public async func ShutdownAsync_CallbackAdvancingClockExhaustsShutdownBudget() Task {
        // Regression test for Issue #2: TimeProvider deadline must be armed before cancellation
        // callbacks run so a callback advancing the clock consumes the shutdown budget.
        let clock = ManualTimeProvider()
        await using let taskScope = OwnedTaskScope(clock)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))

        using let reg = taskScope.Token.Register(() -> {
            clock.Advance(TimeSpan.FromSeconds(5))
        })

        let shutdownTask = taskScope.ShutdownAsync(TimeSpan.FromSeconds(5))
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdownTask)

        let _ = allowExit.TrySetResult()
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
    }

    @Fact
    public async func ShutdownAsyncAndDispose_DoNotBlockOnSlowCancellationCallbackAndRespectBudget() Task {
        // Regression test for Issue #2: blocking cancellation callbacks must run asynchronously off
        // the caller thread and be bounded by the same TimeProvider shutdown budget.
        let clock = ManualTimeProvider()
        let taskScope = OwnedTaskScope(clock)
        let callbackEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let releaseCallback = ManualResetEventSlim(false)

        using let reg = taskScope.Token.Register(() -> {
            let _ = callbackEntered.TrySetResult()
            releaseCallback.Wait()
        })

        try {
            // StartNew preserves the outer task: the watchdog checks that the call itself returns.
            let firstInvocation = Task.Factory.StartNew[Task](
                () -> taskScope.ShutdownAsync(TimeSpan.FromSeconds(3)),
                CancellationToken.None, TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
            await callbackEntered.Task.WaitAsync(TimeSpan.FromSeconds(5))
            let firstShutdown = await firstInvocation.WaitAsync(TimeSpan.FromSeconds(5))
            let secondInvocation = Task.Factory.StartNew[Task](
                () -> taskScope.ShutdownAsync(TimeSpan.FromSeconds(5)),
                CancellationToken.None, TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
            let secondShutdown = await secondInvocation.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.True(taskScope.Token.IsCancellationRequested)
            Assert.False(firstShutdown.IsCompleted)
            Assert.False(secondShutdown.IsCompleted)

            // Synchronous Dispose must also return immediately without blocking on the stuck callback.
            let syncDisposeCompleted = Task.Run(() -> taskScope.Dispose())
            await syncDisposeCompleted.WaitAsync(TimeSpan.FromSeconds(2))

            clock.Advance(TimeSpan.FromSeconds(3))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> firstShutdown).WaitAsync(TimeSpan.FromSeconds(5))
            Assert.False(secondShutdown.IsCompleted)

            clock.Advance(TimeSpan.FromSeconds(2))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> secondShutdown).WaitAsync(TimeSpan.FromSeconds(5))
        } finally {
            releaseCallback.Set()
        }
        await taskScope.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5))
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

        let disposal = Task.Factory.StartNew[Task](() -> {
            taskScope.Dispose()
            return taskScope.DisposeAsync().AsTask()
        }, CancellationToken.None, TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
        var drain Task? = nil
        try {
            // Neither the caller nor the watchdog may need a pool worker while the callback is held.
            Assert.True(disposal.Wait(TimeSpan.FromSeconds(2)), "Synchronous disposal blocked on cancellation.")
            Assert.True(taskScope.Token.IsCancellationRequested)
            drain = disposal.Result
            Assert.False(drain.IsCompleted)
        } finally {
            releaseCallback.Set()
        }
        await drain.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.True(callbackInvoked.Task.IsCompletedSuccessfully)
    }

    @Fact
    public async func ShutdownAsync_LateCompletionDoesNotEraseExpiredTimeout() Task {
        // Regression test for Issue #3: once the shutdown budget expires while work is incomplete,
        // late completion immediately afterward must not erase the TimeoutException.
        let clock = ManualTimeProvider()
        await using let taskScope = OwnedTaskScope(clock)
        let allowExit = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let _ = taskScope.Spawn(async (ct) -> {
            let _ = started.TrySetResult()
            await allowExit.Task
        })
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))

        let shutdownTask = taskScope.ShutdownAsync(TimeSpan.FromSeconds(5))
        clock.Advance(TimeSpan.FromSeconds(5))
        // Immediately release the worker right after advancing past the deadline.
        let _ = allowExit.TrySetResult()

        // Assert on shutdownTask directly (not wrapped in WaitAsync) so TimeoutException comes from ShutdownAsync itself.
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdownTask)
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
    }

    @Fact
    public async func ReentrantShutdownFromOwnedTask_ThrowsInvalidOperationExceptionWithoutDeadlock() Task {
        // Regression test for Issue #4: an owned worker awaiting ShutdownAsync or DisposeAsync on
        // its own scope (including nested scopes) must be rejected immediately rather than deadlocking.
        await using let outerScope = OwnedTaskScope()
        await using let innerScope = OwnedTaskScope()

        let selfShutdownHandle = outerScope.Spawn(async (ct) -> {
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.ShutdownAsync())
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.DisposeAsync().AsTask())
        })
        await selfShutdownHandle.Completion.WaitAsync(TimeSpan.FromSeconds(5))

        // Nested scope worker must reject draining either innerScope or outerScope.
        let nestedHandle = outerScope.Spawn(async (outerCt) -> {
            let innerHandle = innerScope.Spawn(async (innerCt) -> {
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> innerScope.ShutdownAsync())
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.ShutdownAsync())
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> outerScope.DisposeAsync().AsTask())
            })
            await innerHandle.Completion.WaitAsync(TimeSpan.FromSeconds(5))
        })
        await nestedHandle.Completion.WaitAsync(TimeSpan.FromSeconds(5))

        // Non-blocking RequestShutdown() from inside an owned task must succeed without deadlocking.
        let requestShutdownScope = OwnedTaskScope()
        let requestHandle = requestShutdownScope.Spawn(async (ct) -> {
            await Task.Yield()
            requestShutdownScope.RequestShutdown()
            Assert.True(requestShutdownScope.IsShuttingDown)
            Assert.True(ct.IsCancellationRequested)
        })
        await requestHandle.Completion.WaitAsync(TimeSpan.FromSeconds(5))
        await requestShutdownScope.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5))
    }

    @Fact
    public async func FaultRetention_IsBoundedTracksOverflowAndSupportsDrainFaults() Task {
        // Regression test for Issue #5: long-lived scopes cap retained faults, track total/dropped
        // counts, and allow callers to DrainFaults() to release references immediately.
        await using let taskScope = OwnedTaskScope(ManualTimeProvider(), CancellationToken.None, 3)
        Assert.Equal(3, taskScope.MaxRetainedFaults)

        let handles = List[OwnedTaskHandle]()
        for i in 0 ... 10 {
            let index = i
            handles.Add(taskScope.Spawn(async (ct) -> {
                await Task.Yield()
                throw InvalidOperationException("fault-$index")
            }))
        }

        for handle in handles {
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> handle.Completion.WaitAsync(TimeSpan.FromSeconds(5)))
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
