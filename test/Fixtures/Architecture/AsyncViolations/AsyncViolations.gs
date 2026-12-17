package Fixture.Async

import Galaxy.Base.Concurrency
import System
import System.Threading
import System.Threading.Tasks

public class AsyncViolationsFixture {
    private let gate object = Object()
    private let rwLock ReaderWriterLockSlim = ReaderWriterLockSlim()
    private var spinLock SpinLock = SpinLock(false)
    private var counter int32 = 0

    // Rule 1: Discarded spawns (violations)
    public func DiscardTaskRun() {
        let _ = Task.Run(() -> { counter += 1 })
    }

    public func DiscardGenericTaskRun() {
        let _ = Task.Run(() -> 42)
    }

    public func DiscardTaskFactoryStartNew() {
        let _ = Task.Factory.StartNew(() -> { counter += 1 })
    }

    public func DiscardOwnedTaskSpawn(taskScope OwnedTaskScope) {
        let _ = taskScope.Spawn((ct) -> Task.CompletedTask)
    }

    public func DiscardGenericOwnedTaskSpawn(taskScope OwnedTaskScope) {
        let _ = taskScope.Spawn((ct) -> Task.FromResult(42))
    }

    private func ProduceValueTaskAsync() ValueTask -> ValueTask.CompletedTask

    public func DiscardValueTaskMethod() {
        let _ = ProduceValueTaskAsync()
    }

    // Rule 1: Retained/awaited spawns (clean)
    public async func AwaitedTaskRunAsync() Task {
        await Task.Run(() -> { counter += 1 })
    }

    public func ReturnedOwnedTaskSpawn(taskScope OwnedTaskScope) OwnedTaskHandle {
        return taskScope.Spawn((ct) -> Task.CompletedTask)
    }

    // Rule 2: Blocking waits (violations unless allowlisted)
    public func CallTaskWait(task Task) {
        task.Wait()
    }

    public func CallTaskWaitAll(task Task) {
        Task.WaitAll(task)
    }

    public func CallTaskWaitAny(task Task) {
        let _ = Task.WaitAny(task)
    }

    public func CallTaskResult(task Task[int32]) int32 {
        return task.Result
    }

    public func CallTaskAwaiterGetResult(task Task) {
        task.GetAwaiter().GetResult()
    }

    public func CallValueTaskAwaiterGetResult(task ValueTask) {
        let awaiter = task.GetAwaiter()
        awaiter.GetResult()
    }

    public func CallThreadSleep() {
        Thread.Sleep(1)
    }

    public async func CallTaskAwaiterGetResultInsideAsync(task Task) Task {
        await Task.Yield()
        task.GetAwaiter().GetResult()
    }

    public async func CallTaskAwaiterGetResultAfterSameTypeAwaitAsync(task Task) Task {
        await Task.CompletedTask
        task.GetAwaiter().GetResult()
    }

    // Rule 2: Legitimate awaits (clean)
    public async func LegitimateAwaitsAsync() Task[int32] {
        await Task.Yield()
        let a = await Task.FromResult(10).ConfigureAwait(false)
        await ValueTask.CompletedTask
        let b = await ValueTask[int32](32).ConfigureAwait(false)
        return a + b
    }

    // Rule 3: Sync locks held across await (violations)
    public async func MonitorEnterAcrossAwaitAsync() Task {
        Monitor.Enter(gate)
        await Task.Yield()
        Monitor.Exit(gate)
    }

    public async func MonitorTryEnterAcrossAwaitAsync() Task {
        if Monitor.TryEnter(gate) {
            await Task.Yield()
            Monitor.Exit(gate)
        }
    }

    public async func MonitorTryEnterRefBoolAcrossAwaitAsync() Task {
        var taken = false
        Monitor.TryEnter(gate, ref taken)
        if taken {
            await Task.Yield()
            Monitor.Exit(gate)
        }
    }

    public async func ReaderWriterReadAcrossAwaitAsync() Task {
        rwLock.EnterReadLock()
        await Task.Yield()
        rwLock.ExitReadLock()
    }

    public async func ReaderWriterWriteAcrossAwaitAsync() Task {
        rwLock.EnterWriteLock()
        await Task.Yield()
        rwLock.ExitWriteLock()
    }

    public async func SpinLockAcrossAwaitAsync() Task {
        var taken = false
        spinLock.Enter(ref taken)
        await Task.Yield()
        if taken {
            spinLock.Exit()
        }
    }

    // Rule 3: Sync locks released before await (clean)
    public async func LockBeforeAndAfterAwaitAsync() Task {
        lock gate {
            counter += 1
        }
        await Task.Yield()
        lock gate {
            counter += 1
        }
    }

    public async func ManualMonitorReleasedBeforeAwaitAsync() Task {
        Monitor.Enter(gate)
        try {
            counter += 1
        } finally {
            Monitor.Exit(gate)
        }
        await Task.Yield()
    }

    public async func TryEnterReleasedBeforeAwaitAsync() Task {
        if Monitor.TryEnter(gate) {
            try {
                counter += 1
            } finally {
                Monitor.Exit(gate)
            }
        }
        await Task.Yield()
    }

    public async func ReaderWriterReleasedBeforeAwaitAsync() Task {
        rwLock.EnterReadLock()
        try {
            counter += 1
        } finally {
            rwLock.ExitReadLock()
        }
        await Task.Yield()
    }

    public async func TryEnterRefBoolReleasedBeforeAwaitAsync() Task {
        var taken = false
        Monitor.TryEnter(gate, ref taken)
        if taken {
            try {
                counter += 1
            } finally {
                Monitor.Exit(gate)
            }
        }
        await Task.Yield()
    }

    public async func SpinLockReleasedBeforeAwaitAsync() Task {
        var taken = false
        spinLock.Enter(ref taken)
        counter += 1
        if taken {
            spinLock.Exit()
        }
        await Task.Yield()
    }
}
