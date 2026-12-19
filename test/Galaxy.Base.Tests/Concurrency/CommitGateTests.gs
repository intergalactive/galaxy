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
            await finish.Task
            finished = true
        }, CancellationToken.None)
        let forbidden Func[CancellationToken, Task] = (_) -> {
            Assert.Fail("A closed gate ran a new side effect.")
            return Task.CompletedTask
        }
        var queued Task[bool]
        var wait Task
        try {
            queued = await TestLiveness.RunDedicated[Task[bool]](
                () -> gate.TryCommitAsync(forbidden, CancellationToken.None)).WaitAsync(TestLiveness.Watchdog)
            Assert.False(queued.IsCompleted)
            gate.Close()
            gate.Close()
            wait = gate.WaitForCommitsAsync(CancellationToken.None)
            Assert.False(wait.IsCompleted)
            let late = gate.TryCommitAsync(forbidden, CancellationToken.None)
            Assert.True(late.IsCompleted)
            Assert.False(await late)
        } finally {
            finish.SetResult()
        }
        await wait.WaitAsync(TestLiveness.Watchdog)
        Assert.True(finished)
        Assert.True(await inFlight.WaitAsync(TestLiveness.Watchdog))
        Assert.False(await queued.WaitAsync(TestLiveness.Watchdog))
        await gate.WaitForCommitsAsync(CancellationToken.None).WaitAsync(TestLiveness.Watchdog)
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
        var remaining Task
        try {
            await TestLiveness.RunDedicated(() -> caller.Cancel()).WaitAsync(TestLiveness.Watchdog)
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> queued).WaitAsync(TestLiveness.Watchdog)
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> abandoned).WaitAsync(TestLiveness.Watchdog)
            remaining = gate.WaitForCommitsAsync(CancellationToken.None)
            Assert.False(remaining.IsCompleted)
        } finally {
            finish.SetResult()
        }
        Assert.True(await inFlight.WaitAsync(TestLiveness.Watchdog))
        await remaining.WaitAsync(TestLiveness.Watchdog)
        Assert.True(await gate.TryCommitAsync((_) -> Task.CompletedTask, CancellationToken.None).WaitAsync(TestLiveness.Watchdog))
    }

    @Fact
    public async func RegistrationsCanOverlapButBothMustFinishAfterClose() Task {
        let gate = RegistrationGate()
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let pending = RegisterAsync(gate, finish.Task)
        var wait Task
        var repeated Task
        try {
            using let second = gate.TryBeginRegistration()!!
            gate.Close()
            wait = gate.WaitForRegistrationsAsync(CancellationToken.None)
            repeated = gate.CloseAndWaitAsync(CancellationToken.None)
            Assert.Null(gate.TryBeginRegistration())
            Assert.False(wait.IsCompleted)
            await second.DisposeAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
            second.Dispose()
            Assert.False(wait.IsCompleted)
            Assert.False(repeated.IsCompleted)
        } finally {
            finish.SetResult()
        }
        await Task.WhenAll(pending, wait, repeated).WaitAsync(TestLiveness.Watchdog)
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
