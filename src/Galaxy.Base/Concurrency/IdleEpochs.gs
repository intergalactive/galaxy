package Galaxy.Base.Concurrency

// A plan carries the epoch it observed, not the epoch at the end of its work.
public class IdleEpochs {
    private let gate object = Object()
    private var epoch uint64
    private var finalizedEpoch uint64? = nil
    private var claimEpoch uint64? = nil
    private var minClaimEpoch uint64

    public init(initialEpoch uint64 = 0UL) {
        epoch = initialEpoch
        minClaimEpoch = initialEpoch
    }

    public prop Epoch uint64 {
        get {
            lock gate {
                return epoch
            }
        }
    }

    public func BeginActivity() uint64 {
        lock gate {
            epoch += 1UL
            finalizedEpoch = nil
            claimEpoch = nil
            // Once passed, a floor must not age into the other half of the ring.
            if IsLater(epoch, minClaimEpoch) {
                minClaimEpoch = epoch
            }
            return epoch
        }
    }

    public func TryFinalize(planEpoch uint64) bool {
        lock gate {
            if planEpoch != epoch || claimEpoch == planEpoch {
                return false
            }
            finalizedEpoch = planEpoch
            return true
        }
    }

    public func RaiseMinClaimEpoch(minimum uint64) {
        lock gate {
            if IsLater(minimum, epoch) && IsLater(minimum, minClaimEpoch) {
                minClaimEpoch = minimum
            }
        }
    }

    public func TryClaim(planEpoch uint64) bool {
        lock gate {
            if planEpoch != epoch || finalizedEpoch != planEpoch || claimEpoch == planEpoch {
                return false
            }
            if planEpoch != minClaimEpoch && !IsLater(planEpoch, minClaimEpoch) {
                return false
            }
            claimEpoch = planEpoch
            return true
        }
    }

    // Serial-number ordering: only distances strictly below half the range are forward.
    private func IsLater(candidate uint64, baseline uint64) bool ->
        int64(candidate - baseline) > 0L
}
