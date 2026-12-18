package Galaxy.Base.Concurrency

import System
import System.Threading

internal class BudgetDeadline(
    clock TimeProvider, startTimestamp int64, budget TimeSpan,
    expire Action, inclusiveBoundary bool = false
) : IDisposable {
    private var timer ITimer? = nil

    // Arm once, before exposing the wait to disposal. Publish before Change:
    // an injected provider can deliver a timer callback inline.
    internal func Arm(allowBoundary bool = false) {
        let beforeCreation = budget - clock.GetElapsedTime(startTimestamp)
        if beforeCreation > TimeSpan.Zero || (allowBoundary && beforeCreation == TimeSpan.Zero) {
            let active = clock.CreateTimer((_) -> OnTimer(), nil,
                Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
            Volatile.Write(ref timer, active)
            let remaining = budget - clock.GetElapsedTime(startTimestamp)
            if remaining > TimeSpan.Zero || (allowBoundary && remaining == TimeSpan.Zero) {
                let due = if inclusiveBoundary && remaining < TimeSpan.MaxValue {
                    remaining + TimeSpan.FromTicks(1)
                } else { remaining }
                let _ = active.Change(due, Timeout.InfiniteTimeSpan)
                return
            }
        }
        expire()
    }

    private func OnTimer() {
        if let active = Volatile.Read(in timer) {
            let remaining = budget - clock.GetElapsedTime(startTimestamp)
            if remaining > TimeSpan.Zero || (inclusiveBoundary && remaining == TimeSpan.Zero) {
                // A sub-millisecond retry can round down to immediate redelivery.
                let due = if remaining < TimeSpan.FromMilliseconds(1) { TimeSpan.FromMilliseconds(1) } else { remaining }
                try {
                    let _ = active.Change(due, Timeout.InfiniteTimeSpan)
                } catch (ex ObjectDisposedException) {
                    // Disposal won the race to rearm.
                    if Volatile.Read(in timer) != nil {
                        throw ex
                    }
                }
            } else if Volatile.Read(in timer) != nil {
                expire()
            }
        }
    }

    public func Dispose() {
        Interlocked.Exchange(ref timer, nil)?.Dispose()
    }
}
