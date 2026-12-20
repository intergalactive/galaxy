package Galaxy.Sdk

import System

internal class SdkConnectDeadline {
    shared {
        internal let Budget TimeSpan = TimeSpan.FromMilliseconds(SdkTimeouts.ConnectHandshakeMilliseconds)
    }
    private let clock TimeProvider
    private let exit SdkChildExitSignal?
    private let gate object
    private var sent int64?
    private var repliedInTime bool

    internal init(clock TimeProvider, exit SdkChildExitSignal?) {
        this.clock = clock
        this.exit = exit
        gate = exit?.Gate ?? Object()
    }

    internal func MarkSent() {
        lock gate { sent = clock.GetTimestamp() }
    }

    internal func Remaining() TimeSpan {
        lock gate { return Budget - clock.GetElapsedTime(sent ?? throw InvalidOperationException("The handshake has not been sent.")) }
    }

    internal func ObserveReply() bool {
        lock gate {
            let stamp = clock.GetTimestamp()
            repliedInTime = !AtOrAfterCutoff(stamp)
            return MissedCutoffLocked(stamp)
        }
    }

    internal func MissedCutoff() bool {
        lock gate { return MissedCutoffLocked(clock.GetTimestamp()) }
    }

    // The timer and startup continuation can run after an exit was already observed.
    private func MissedCutoffLocked(stamp int64) bool ->
        !repliedInTime && AtOrAfterCutoff(exit?.Recorded ?? stamp)

    private func AtOrAfterCutoff(stamp int64) bool {
        guard let start = sent else { return false }
        return clock.GetElapsedTime(start, stamp) >= Budget
    }
}
