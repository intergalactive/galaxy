package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class CommitGateTests {
    @Fact
    public async func CloseRefusesBothQueuedAndNewWorkAndWaitsOutTheCurrentCommit() Task {
        let gate = CommitGate()
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var finished = false
        let inFlight = gate.TryCommitAsync(async (ct) -> {
            await finish.Task.WaitAsync(ct)
            finished = true
        }, CancellationToken.None)
        let forbidden Func[CancellationToken, Task] = (_) -> {
            Assert.Fail("A closed gate ran a new side effect.")
            return Task.CompletedTask
        }
        let queued = gate.TryCommitAsync(forbidden, CancellationToken.None)
        Assert.False(queued.IsCompleted)
        gate.Close()
        gate.Close()
        let wait = gate.WaitForCommitsAsync(CancellationToken.None)
        Assert.False(wait.IsCompleted)
        let late = gate.TryCommitAsync(forbidden, CancellationToken.None)
        Assert.True(late.IsCompleted)
        Assert.False(await late)
        finish.SetResult()
        await wait
        Assert.True(finished)
        Assert.True(await inFlight)
        Assert.False(await queued)
        await gate.WaitForCommitsAsync(CancellationToken.None)
    }

    @Fact
    public async func FaultAndCancelledWaitersDoNotStrandOrOverReleaseTheMutex() Task {
        let gate = CommitGate()
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() ->
            gate.TryCommitAsync((_) -> { throw InvalidOperationException("failed before returning a task") }, CancellationToken.None))
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() ->
            gate.TryCommitAsync((_) -> Task.FromException(InvalidOperationException("failed")), CancellationToken.None))
        using let caller = CancellationTokenSource()
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let inFlight = gate.TryCommitAsync((_) -> finish.Task, CancellationToken.None)
        let queued = gate.TryCommitAsync((_) -> Task.CompletedTask, caller.Token)
        let abandoned = gate.WaitForCommitsAsync(caller.Token)
        caller.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> queued)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> abandoned)
        let remaining = gate.WaitForCommitsAsync(CancellationToken.None)
        Assert.False(remaining.IsCompleted)
        finish.SetResult()
        Assert.True(await inFlight)
        await remaining
        Assert.True(await gate.TryCommitAsync((_) -> Task.CompletedTask, CancellationToken.None))
    }

    @Fact
    public async func RegistrationsCanOverlapButBothMustFinishAfterClose() Task {
        let gate = RegistrationGate()
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let pending = RegisterAsync(gate, finish.Task)
        let second = gate.TryBeginRegistration()!!
        gate.Close()
        let wait = gate.WaitForRegistrationsAsync(CancellationToken.None)
        let repeated = gate.CloseAndWaitAsync(CancellationToken.None)
        Assert.Null(gate.TryBeginRegistration())
        Assert.False(wait.IsCompleted)
        await second.DisposeAsync()
        second.Dispose()
        Assert.False(wait.IsCompleted)
        Assert.False(repeated.IsCompleted)
        finish.SetResult()
        await Task.WhenAll(pending, wait, repeated)
        Assert.Null(gate.TryBeginRegistration())
    }

    @Fact
    public async func OpenRegistrationWaitsExcludeLaterAdmissionsEvenWhenTheGateCloses() Task {
        let watchdog = TimeSpan.FromSeconds(30)
        let gate = RegistrationGate()
        using let first = gate.TryBeginRegistration()!!
        let wait = gate.WaitForRegistrationsAsync(CancellationToken.None)
        using let second = gate.TryBeginRegistration()!!
        let laterWait = gate.WaitForRegistrationsAsync(CancellationToken.None)
        using let third = gate.TryBeginRegistration()!!
        let closing = gate.CloseAndWaitAsync(CancellationToken.None)
        Assert.Null(gate.TryBeginRegistration())
        Assert.False(wait.IsCompleted)
        first.Dispose()
        await wait.WaitAsync(watchdog)
        Assert.False(laterWait.IsCompleted)
        Assert.False(closing.IsCompleted)
        second.Dispose()
        await laterWait.WaitAsync(watchdog)
        Assert.False(closing.IsCompleted)
        third.Dispose()
        await closing.WaitAsync(watchdog)
    }

    private async func RegisterAsync(gate RegistrationGate, finish Task) Task {
        await using let lease = gate.TryBeginRegistration()!!
        await finish
    }
}
