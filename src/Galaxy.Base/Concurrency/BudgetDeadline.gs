package Galaxy.Base.Concurrency

import System
import System.Threading

internal class BudgetDeadline(
    clock TimeProvider, startTimestamp int64, budget TimeSpan,
    expire Action, inclusiveBoundary bool = false
) : IDisposable {
    private var timer ITimer? = nil
    private let minimumRetry TimeSpan = TimeSpan.FromMilliseconds(1)
    private let maximumDue TimeSpan = TimeSpan.FromMilliseconds(4294967294L)
    private var deliveryState int32 = 0 // 0: idle, 1: processing or arming, 2: delivery queued
    private var lastRemaining TimeSpan = TimeSpan.Zero
    private var lastDue TimeSpan = TimeSpan.Zero
    private var backoff TimeSpan = TimeSpan.Zero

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
                Volatile.Write(ref deliveryState, 1)
                try {
                    Change(active, due, remaining)
                } finally {
                    FinishDelivery()
                }
                return
            }
        }
        expire()
    }

    private func OnTimer() {
        for {
            let state = Volatile.Read(in deliveryState)
            if state == 2 {
                return
            }
            if Interlocked.CompareExchange(ref deliveryState, state + 1, state) == state {
                if state == 0 {
                    ProcessDelivery(false)
                }
                return
            }
        }
    }

    // Leave at most one delivery queued while Change is active. Hand it off
    // only after Change returns, without draining a retry loop on this stack.
    private func FinishDelivery() {
        if Interlocked.CompareExchange(ref deliveryState, 0, 1) == 2 {
            let _ = ThreadPool.UnsafeQueueUserWorkItem((_ object?) -> {
                Volatile.Write(ref deliveryState, 1)
                ProcessDelivery(true)
            }, nil)
        }
    }

    private func ProcessDelivery(queuedDuringArm bool) {
        try {
            if let active = Volatile.Read(in timer) {
                let remaining = budget - clock.GetElapsedTime(startTimestamp)
                if remaining > TimeSpan.Zero || (inclusiveBoundary && remaining == TimeSpan.Zero) {
                    let waitThreshold = if lastDue < minimumRetry { lastDue } else { minimumRetry }
                    let waited = !queuedDuringArm && lastRemaining - remaining >= waitThreshold
                    if waited || backoff == TimeSpan.Zero {
                        backoff = minimumRetry
                    } else {
                        let doubled = backoff + backoff
                        backoff = if doubled < maximumDue { doubled } else { maximumDue }
                    }
                    // If the entire remaining budget already produced an
                    // immediate delivery, round up to a representable wakeup.
                    // That changes scheduling, never the deadline comparison.
                    let limit = if remaining < minimumRetry { minimumRetry } else { remaining }
                    let due = if backoff <= limit || (!waited && lastDue >= limit) {
                        backoff
                    } else { limit }
                    Change(active, due, remaining)
                } else if Volatile.Read(in timer) != nil {
                    expire()
                }
            }
        } finally {
            FinishDelivery()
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
