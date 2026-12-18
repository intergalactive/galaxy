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
        let last = gate.TryAdmit()!!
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
        let previous = SynchronizationContext.Current
        var retirement Task
        try {
            SynchronizationContext.SetSynchronizationContext(context)
            retirement = AwaitRetirementAsync(gate)
        } finally {
            SynchronizationContext.SetSynchronizationContext(previous)
        }
        last.Dispose()
        await retirement
        Assert.False(lockHeld, "The dispatcher ran inside the admission lock.")
        Assert.True(refused, "Post must see the gate retiring.")
        Assert.True(drained, "Post must see the last admission already released.")
    }

    @Fact
    public async func RetirementLatchesImmediatelyAndEveryWaiterNeedsTheLastLease() Task {
        let gate = AdmissionGate()
        let first = gate.TryAdmit()!!
        let last = gate.TryAdmit()!!
        let retirement = gate.RetireAsync(CancellationToken.None)
        Assert.Null(gate.TryAdmit())
        Assert.False(retirement.IsCompleted)
        first.Dispose()
        first.Dispose()
        let repeated = gate.RetireAsync(CancellationToken.None)
        Assert.False(retirement.IsCompleted)
        Assert.False(repeated.IsCompleted)
        last.Dispose()
        await Task.WhenAll(retirement, repeated)
        await gate.RetireAsync(CancellationToken.None)
        Assert.Null(gate.TryAdmit())
    }

    @Fact
    public async func CancellingOneRetirementWaitDoesNotReopenOrCancelTheSharedDrain() Task {
        using let caller = CancellationTokenSource()
        let gate = AdmissionGate()
        let held = gate.TryAdmit()!!
        let abandoned = gate.RetireAsync(caller.Token)
        let other = gate.RetireAsync(CancellationToken.None)
        caller.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> abandoned)
        Assert.False(other.IsCompleted)
        Assert.Null(gate.TryAdmit())
        held.Dispose()
        await other
    }
}
