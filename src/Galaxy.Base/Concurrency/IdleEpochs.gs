package Galaxy.Base.Concurrency

import System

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
            if epoch == uint64.MaxValue {
                throw OverflowException("Idle epoch space exhausted.")
            }
            epoch += 1UL
            finalizedEpoch = nil
            claimEpoch = nil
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
            if epoch < minimum && minimum - epoch > 1UL {
                throw ArgumentOutOfRangeException("minimum", "The minimum claim epoch cannot be more than one epoch ahead.")
            }
            if minClaimEpoch < minimum {
                minClaimEpoch = minimum
            }
        }
    }

    public func TryClaim(planEpoch uint64) bool {
        lock gate {
            if planEpoch != epoch || finalizedEpoch != planEpoch || claimEpoch == planEpoch {
                return false
            }
            if planEpoch < minClaimEpoch {
                return false
            }
            claimEpoch = planEpoch
            return true
        }
    }
}
