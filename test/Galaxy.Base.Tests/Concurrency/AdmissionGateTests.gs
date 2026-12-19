package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import System
import System.Reflection
import System.Threading
import System.Threading.Tasks
import Xunit

public class AdmissionGateTests {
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

    private async func AwaitRetirementAsync(gate AdmissionGate) Task {
        await gate.RetireAsync(CancellationToken.None)
    }

    @Fact
    public async func LastReleasePostsRetirementOutsideTheGate() Task {
        let gate = AdmissionGate()
        using let last = gate.TryAdmit()!!
        // A monitor is recursive: reentry alone would not reveal that Post ran under it.
        let field = typeof(AdmissionGate).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let monitor = field.GetValue(gate)!!
        var lockHeld = false
        var refused = false
        var drained = false
        let context = ReenteringContext(() -> {
            lockHeld = Monitor.IsEntered(monitor)
            refused = gate.TryAdmit() == nil
            drained = gate.RetireAsync(CancellationToken.None).IsCompletedSuccessfully
        })
        let retirement = await TestLiveness.RunDedicated[Task](() -> {
            let previous = SynchronizationContext.Current
            var waiting Task
            try {
                SynchronizationContext.SetSynchronizationContext(context)
                waiting = AwaitRetirementAsync(gate)
            } finally {
                SynchronizationContext.SetSynchronizationContext(previous)
            }
            last.Dispose()
            return waiting
        }).WaitAsync(TestLiveness.Watchdog)
        await retirement.WaitAsync(TestLiveness.Watchdog)
        Assert.False(lockHeld, "The dispatcher ran inside the admission lock.")
        Assert.True(refused, "Post must see the gate retiring.")
        Assert.True(drained, "Post must see the last admission already released.")
    }

    @Fact
    public async func RetirementLatchesImmediatelyAndEveryWaiterNeedsTheLastLease() Task {
        let gate = AdmissionGate()
        using let first = gate.TryAdmit()!!
        using let last = gate.TryAdmit()!!
        let retirement = gate.RetireAsync(CancellationToken.None)
        Assert.Null(gate.TryAdmit())
        Assert.False(retirement.IsCompleted)
        first.Dispose()
        first.Dispose()
        let repeated = gate.RetireAsync(CancellationToken.None)
        Assert.False(retirement.IsCompleted)
        Assert.False(repeated.IsCompleted)
        last.Dispose()
        await Task.WhenAll(retirement, repeated).WaitAsync(TestLiveness.Watchdog)
        await gate.RetireAsync(CancellationToken.None)
        Assert.Null(gate.TryAdmit())
    }

    @Fact
    public async func CancellingOneRetirementWaitDoesNotReopenOrCancelTheSharedDrain() Task {
        using let caller = CancellationTokenSource()
        let gate = AdmissionGate()
        using let held = gate.TryAdmit()!!
        let abandoned = gate.RetireAsync(caller.Token)
        let other = gate.RetireAsync(CancellationToken.None)
        caller.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> abandoned).WaitAsync(TestLiveness.Watchdog)
        Assert.False(other.IsCompleted)
        Assert.Null(gate.TryAdmit())
        held.Dispose()
        await other.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public func RefusedRetirementLeavesAdmissionsOpenUntilAnIdleRetrySucceeds() {
        let gate = AdmissionGate()
        using let first = gate.TryAdmit()!!
        Assert.False(gate.TryRetireIfIdle())
        using let second = gate.TryAdmit()!!
        first.Dispose()
        Assert.False(gate.TryRetireIfIdle())
        second.Dispose()
        Assert.True(gate.TryRetireIfIdle())
        Assert.Null(gate.TryAdmit())
    }

    @Fact
    public async func RefusingRetirementRetriesUntilIdleWithoutClosingAdmissionsWhileBusy() Task {
        let gate = AdmissionGate()
        using let first = gate.TryAdmit()!!
        let retirement = gate.RetireWhenIdleAsync(CancellationToken.None)
        using let second = gate.TryAdmit()!!
        first.Dispose()
        Assert.False(retirement.IsCompleted)
        using let third = gate.TryAdmit()!!
        second.Dispose()
        third.Dispose()
        await retirement.WaitAsync(TestLiveness.Watchdog)
        Assert.Null(gate.TryAdmit())
    }

    @Fact
    public async func RefusingRetirementBudgetExpiryDoesNotCloseAdmissions() Task {
        let gate = AdmissionGate()
        using let held = gate.TryAdmit()!!
        using let budget = CancellationTokenSource()
        let abandoned = gate.RetireWhenIdleAsync(budget.Token)
        budget.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> abandoned).WaitAsync(TestLiveness.Watchdog)
        held.Dispose()
        using let admitted = gate.TryAdmit()!!
        Assert.False(gate.TryRetireIfIdle())
    }
}
