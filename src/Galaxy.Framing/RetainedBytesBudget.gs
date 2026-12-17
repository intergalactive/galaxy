package Galaxy.Base.Protocol

import System
import System.Threading

public class RetainedBytesBudget {
    public const RejectionCode int32 = -32603
    public const RejectionMessage string = "over its retained-request byte budget"

    private let capacity int64
    private var retained int64
    public prop Capacity int64 -> capacity
    public prop RetainedBytes int64 -> Interlocked.CompareExchange(ref retained, 0L, 0L)

    public init(capacity int64 = Limits.MaxRetainedRequestBytesPerConnection) {
        if capacity < 0 { throw ArgumentOutOfRangeException(nameof(capacity)) }
        this.capacity = capacity
    }

    public func TryReserve(wireLength int64) IDisposable? -> TryReserve(wireLength, 0L)

    // Both admission paths charge the same counter; only their ceilings differ.
    public func TryReserve(wireLength int64, headroomBytes int64) IDisposable? {
        if wireLength < 0 { throw ArgumentOutOfRangeException(nameof(wireLength)) }
        if headroomBytes < 0 || headroomBytes > capacity { throw ArgumentOutOfRangeException(nameof(headroomBytes)) }
        let ceiling = capacity - headroomBytes
        if wireLength > ceiling - Limits.RetainedRequestOverheadBytes { return nil }
        let charge = wireLength + Limits.RetainedRequestOverheadBytes
        for {
            let current = RetainedBytes
            if charge > ceiling - current { return nil }
            if Interlocked.CompareExchange(ref retained, current + charge, current) == current {
                return Lease(this, charge)
            }
        }
    }

    private class Lease : IDisposable {
        private var owner RetainedBytesBudget?
        private let charge int64

        internal init(owner RetainedBytesBudget, charge int64) {
            this.owner = owner
            this.charge = charge
        }

        public func Dispose() {
            if let budget = Interlocked.Exchange[RetainedBytesBudget?](ref owner, nil) {
                let _ = Interlocked.Add(ref budget.retained, -charge)
            }
        }
    }
}
