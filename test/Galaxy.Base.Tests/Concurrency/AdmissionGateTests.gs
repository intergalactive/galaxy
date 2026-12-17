package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class AdmissionGateTests {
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
