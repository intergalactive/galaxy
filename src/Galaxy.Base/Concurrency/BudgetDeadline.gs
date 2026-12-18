package Galaxy.Base.Concurrency

import System
import System.Threading

internal class BudgetDeadline(
    clock TimeProvider, startTimestamp int64, budget TimeSpan,
    expire Action, inclusiveBoundary bool = false
) : IDisposable {
    private var timer ITimer? = nil
    private let maxBackoff TimeSpan = TimeSpan.FromSeconds(1)
    private var work int32 = 0
    private var lastRemaining TimeSpan = TimeSpan.Zero
    private var lastDue TimeSpan = TimeSpan.Zero
    private var usingSystemTimer bool = false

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
                let _ = Interlocked.Increment(ref work)
                Change(active, due, remaining)
                DrainQueuedDeliveries()
                return
            }
        }
        expire()
    }

    private func OnTimer() {
        if Interlocked.Increment(ref work) == 1 {
            ProcessDelivery()
            DrainQueuedDeliveries()
        }
    }

    // A callback delivered inside Change only queues work for the current
    // armer, so rearming never nests even for a zero-delay timer.
    private func DrainQueuedDeliveries() {
        while Interlocked.Decrement(ref work) != 0 {
            ProcessDelivery()
        }
    }

    private func ProcessDelivery() {
        if let active = Volatile.Read(in timer) {
            let remaining = budget - clock.GetElapsedTime(startTimestamp)
            if remaining > TimeSpan.Zero || (inclusiveBoundary && remaining == TimeSpan.Zero) {
                var minimum = TimeSpan.FromMilliseconds(1)
                var target = active
                if remaining == lastRemaining {
                    if lastDue >= maxBackoff {
                        minimum = maxBackoff
                        if !usingSystemTimer {
                            // The injected scheduler still rounds to zero. Use a
                            // system wakeup, but keep measuring the original clock.
                            let fallback = TimeProvider.System.CreateTimer((_) -> OnTimer(), nil,
                                Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
                            if !Object.ReferenceEquals(Interlocked.CompareExchange(ref timer, fallback, active), active) {
                                fallback.Dispose()
                                return
                            }
                            target = fallback
                            usingSystemTimer = true
                            active.Dispose()
                        }
                    } else {
                        let doubled = lastDue + lastDue
                        if doubled > minimum {
                            minimum = if doubled < maxBackoff { doubled } else { maxBackoff }
                        }
                    }
                }
                Change(target, if remaining < minimum { minimum } else { remaining }, remaining)
            } else if Volatile.Read(in timer) != nil {
                expire()
            }
        }
    }

    private func Change(active ITimer, due TimeSpan, remaining TimeSpan) {
        lastRemaining = remaining
        lastDue = due
        try {
            let _ = active.Change(due, Timeout.InfiniteTimeSpan)
        } catch (ex ObjectDisposedException) {
            if Volatile.Read(in timer) != nil {
                throw ex
            }
        }
    }

    public func Dispose() {
        Interlocked.Exchange(ref timer, nil)?.Dispose()
    }
}
