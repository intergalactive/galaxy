package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class OwnedTaskScopeTests {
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
            let recordedFaults = await RunUnawaitedFaultingScopeAsync(sentinelVoid, sentinelResult)
            Assert.Equal(2, recordedFaults.Count)
            Assert.Contains(recordedFaults, ex -> ex.Message == sentinelVoid)
            Assert.Contains(recordedFaults, ex -> ex.Message == sentinelResult)

            // Force finalization of the unawaited task handles to verify zero UnobservedTaskException events.
            for _ in 0 ... 3 {
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
            }

            lock gate {
                Assert.Empty(unobserved)
            }
        } finally {
            TaskScheduler.UnobservedTaskException -= handler
        }
    }

    private async func RunUnawaitedFaultingScopeAsync(sentinelVoid string, sentinelResult string) Task[IReadOnlyList[Exception]] {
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
        Assert.Equal(sentinelVoid, voidHandle.Fault?.Message)
        Assert.Equal(sentinelResult, resultHandle.Fault?.Message)

        // Deliberately do NOT await voidHandle.Completion or resultHandle.Completion here.
        return taskScope.GetFaults()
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
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Single(taskScope.GetFaults())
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
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> shutdownTask.WaitAsync(TimeSpan.FromSeconds(5)))
        Assert.Equal(1, taskScope.ActiveTaskCount)

        // Subsequent unbounded shutdown waits cleanly once the task finishes.
        let _ = allowExit.TrySetResult()
        await taskScope.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, taskScope.ActiveTaskCount)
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
        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() -> taskScope.ShutdownAsync(TimeSpan.FromMilliseconds(-2)))
    }
}
