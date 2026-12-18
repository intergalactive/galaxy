package Fixture.Async

import Galaxy.Base.Concurrency
import System
import System.Threading
import System.Threading.Tasks

public class AsyncViolationsFixture {
    private let gate object = Object()
    private let otherGate object = Object()
    private let rwLock ReaderWriterLockSlim = ReaderWriterLockSlim()
    private var spinLock SpinLock = SpinLock(false)
    private var counter int32 = 0
    private var retained Task? = nil

    public func ObservesVoidHandle(taskScope OwnedTaskScope) bool {
        return taskScope.Spawn((_) -> Task.CompletedTask).IsCompleted
    }

    public func ObservesResultHandle(taskScope OwnedTaskScope) Exception? {
        return taskScope.Spawn[int32]((_) -> Task.FromResult(1)).Fault
    }

    public func DiscardsVoidCompletion(taskScope OwnedTaskScope) {
        let _ = taskScope.Spawn((_) -> Task.CompletedTask).Completion
    }

    public func ReturnsResultCompletion(taskScope OwnedTaskScope) Task[int32] {
        return taskScope.Spawn[int32]((_) -> Task.FromResult(1)).Completion
    }

    public async func ReturnAwaitWithUsingAsync(work Task[int32], token CancellationToken) Task[int32] {
        using let registration = token.Register(() -> GC.KeepAlive(work))
        return await work
    }

    public async func DivideBeforeReleaseAcrossAwaitAsync(divisor int32) Task {
        try {
            Monitor.Enter(gate)
            let _ = 42 / divisor
            Monitor.Exit(gate)
        } catch (DivideByZeroException) {
            counter += 1
        }
        await Task.Yield()
    }

    public async func JoinedLockTakenAcrossAwaitAsync(keep bool) Task {
        var taken = false
        Monitor.Enter(gate, ref taken)
        taken = if keep { false } else { true }
        if taken {
            Monitor.Exit(gate)
        }
        await Task.Yield()
    }

    public async func ReleasedLoopLockBeforeAwaitAsync(keep bool, work Task) Task {
        while keep {
            lock gate {
                counter += 1
            }
            await work
        }
    }

    public async func ReboundReceiverAcrossAwaitAsync(keep bool) Task {
        var receiver = gate
        Monitor.Enter(receiver)
        if keep {
            receiver = otherGate
        }
        Monitor.Exit(receiver)
        await Task.Yield()
    }

    public func TaskRetainedInFinally() {
        let pending = Task.Run(() -> 42)
        try {
            counter += 1
        } finally {
            retained = pending
        }
    }

    public func TaskReturnedFromCatch() Task {
        let pending = Task.Run(() -> 42)
        try {
            throw InvalidOperationException("fixture")
        } catch (InvalidOperationException) {
            return pending
        }
    }

    public async func NestedCleanupCannotProveLockSafetyAsync() Task {
        try {
            counter += 1
        } finally {
            try {
                try {
                    counter += 1
                } finally {
                    Monitor.Enter(gate)
                    throw InvalidOperationException("inner cleanup")
                }
            } catch (InvalidOperationException) {
                counter += 1
            }
        }
        await Task.Yield()
    }

    public func DiscardedTaskInExceptionalCleanup(work Action) {
        try {
            while true {
                work()
            }
        } finally {
            let _ = Task.Delay(1)
        }
    }

    public func TaskOwnershipUnprovenAfterNestedCleanup() Task {
        let pending = Task.Delay(1)
        try {
            counter += 1
        } finally {
            try {
                try {
                    counter += 1
                } finally {
                    throw InvalidOperationException("inner cleanup")
                }
            } catch (InvalidOperationException) {
                counter += 1
            }
        }
        return pending
    }

    public async func ConditionalTaskLossAsync(consume bool) Task {
        let pending = Task.Run(() -> 42)
        await Task.Yield()
        if consume {
            let _ = await pending
        }
    }

    public async func AllBranchesConsumeAsync(first bool) Task {
        let pending = Task.Run(() -> 42)
        await Task.Yield()
        if first {
            let _ = await pending
        } else {
            let _ = await pending.ConfigureAwait(false)
        }
    }

    public func TaskLostOnCatchExit(check Action) Task {
        let pending = Task.Run(() -> 42)
        try {
            check()
        } catch (Exception) {
            return Task.CompletedTask
        }
        return pending
    }

    public async func ExplicitAsyncVoid() void {
        await Task.Yield()
    }

    public async func FailedReadinessThenGetResultAsync(task Task) Task {
        await Task.Yield()
        let awaiter = task.GetAwaiter()
        if !awaiter.IsCompleted {
            awaiter.GetResult()
        }
    }

    public async func PollAwaiterAfterAwaitAsync(task Task) Task {
        await Task.Yield()
        let awaiter = task.GetAwaiter()
        while !awaiter.IsCompleted {
        }
    }

    public async func EnterMayFailBeforeFinallyAsync() Task {
        try {
            Monitor.Enter(gate)
            try {
                counter += 1
            } finally {
                Monitor.Exit(gate)
            }
        } catch (Exception) {
            counter += 1
        }
        await Task.Yield()
    }

    public async func RefEnterMayFailBeforeFinallyAsync() Task {
        var taken = false
        try {
            try {
                Monitor.Enter(gate, ref taken)
                counter += 1
            } finally {
                if taken {
                    Monitor.Exit(gate)
                }
            }
        } catch (Exception) {
            counter += 1
        }
        await Task.Yield()
    }

    public async func DifferentReceiverDoesNotReleaseAsync() Task {
        Monitor.Enter(gate)
        Monitor.Exit(otherGate)
        await Task.Yield()
        Monitor.Exit(gate)
    }

    public async func MutatedLockTakenDoesNotProveReleaseAsync() Task {
        var taken = false
        Monitor.Enter(gate, ref taken)
        ClearTaken(ref taken)
        if taken {
            Monitor.Exit(gate)
        }
        await Task.Yield()
    }

    private func ClearTaken(ref taken bool) {
        taken = false
    }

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

    private func InvokeGeneric[T](fn Func[T]) T -> fn()

    public func DiscardValueTaskMethod() {
        let _ = ProduceValueTaskAsync()
    }

    public func DiscardFuncTaskInvoke(fn Func[Task]) {
        let _ = fn()
    }

    public func DiscardGenericInvokeTask(fn Func[Task]) {
        let _ = InvokeGeneric[Task](fn)
    }

    public func DiscardNewValueTask(task Task) {
        let _ = ValueTask(task)
    }

    public async func AsyncDiscardTaskRunAsync() Task {
        await Task.Yield()
        let _ = Task.Run(() -> { counter += 1 })
    }

    public async func AsyncDiscardOwnedTaskSpawnAsync(taskScope OwnedTaskScope) Task {
        await Task.Yield()
        let _ = taskScope.Spawn((ct) -> Task.CompletedTask)
    }

    public async func OverwriteLocalTaskBeforeConsumptionAsync() Task {
        var t = Task.Run(() -> { counter += 1 })
        t = Task.CompletedTask
        await t
    }

    public async func OverwriteHoistedTaskAcrossAwaitAsync() Task {
        var t = Task.Run(() -> { counter += 1 })
        await Task.Yield()
        t = Task.CompletedTask
        await t
    }

    // Rule 1: Retained/awaited spawns (clean)
    public async func AwaitedTaskRunAsync() Task {
        await Task.Run(() -> { counter += 1 })
    }

    public async func ConsumeThenOverwriteLocalTaskAsync() Task {
        var t = Task.Run(() -> { counter += 1 })
        await t
        t = Task.CompletedTask
        await t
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

    public async func CallTaskAwaiterGetResultInsideCatchAsync(task Task) Task {
        try {
            await Task.Yield()
        } catch (Exception) {
            task.GetAwaiter().GetResult()
        }
    }

    public async func CallHoistedAwaiterGetResultAcrossAwaitAsync(task Task) Task {
        let awaiter = task.GetAwaiter()
        await Task.Yield()
        awaiter.GetResult()
    }

    public func OverloadedWait(task Task) {
        task.Wait()
    }

    public func OverloadedWait(task Task, timeout TimeSpan) bool {
        return task.Wait(timeout)
    }

    public func TwoBlockingCallsInOneMethod(task Task) {
        let _ = task.Wait(TimeSpan.FromMilliseconds(1))
        Thread.Sleep(1)
    }

    // Rule 2: Legitimate awaits (clean)
    public async func LegitimateAwaitsAsync() Task[int32] {
        await Task.Yield()
        let a = await Task.FromResult(10).ConfigureAwait(false)
        await ValueTask.CompletedTask
        let b = await ValueTask[int32](32).ConfigureAwait(false)
        return a + b
    }

    // Polling loops (violations unless allowlisted)
    public func PollTaskIsCompletedLoop(task Task) {
        while !task.IsCompleted {
        }
    }

    public func PollWithThreadSpinWaitLoop() {
        var i = 0
        while i < 10 {
            Thread.SpinWait(1)
            i += 1
        }
    }

    public func PollCancellationTokenSpinLoop(ct CancellationToken) {
        while !ct.IsCancellationRequested {
        }
    }

    // Non-polling loops and single status checks (clean)
    public async func AsyncLoopAwaitingTasksAsync() Task {
        for _ in 0 ... 3 {
            await Task.Yield()
        }
    }

    public func SingleTaskIsCompletedCheck(task Task) bool {
        return task.IsCompleted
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

    public async func ConditionalExitInFinallyAcrossAwaitAsync(shouldRelease bool) Task {
        Monitor.Enter(gate)
        try {
            counter += 1
        } finally {
            if shouldRelease {
                Monitor.Exit(gate)
            }
        }
        await Task.Yield()
    }

    public async func AcquireInFinallyAcrossAwaitAsync() Task {
        try {
            counter += 1
        } finally {
            Monitor.Enter(gate)
        }
        await Task.Yield()
        Monitor.Exit(gate)
    }

    public async func FiveNestedEntersFourExitsAcrossAwaitAsync() Task {
        Monitor.Enter(gate)
        Monitor.Enter(gate)
        Monitor.Enter(gate)
        Monitor.Enter(gate)
        Monitor.Enter(gate)
        Monitor.Exit(gate)
        Monitor.Exit(gate)
        Monitor.Exit(gate)
        Monitor.Exit(gate)
        await Task.Yield()
        Monitor.Exit(gate)
    }

    public async func EighteenNestedEntersSeventeenExitsAcrossAwaitAsync() Task {
        for _ in 0 ... 18 {
            Monitor.Enter(gate)
        }
        for _ in 0 ... 17 {
            Monitor.Exit(gate)
        }
        await Task.Yield()
        Monitor.Exit(gate)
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
