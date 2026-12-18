package Galaxy.Base.Concurrency

import System
import System.Threading

internal class BudgetDeadline(
    clock TimeProvider, startTimestamp int64, budget TimeSpan,
    expire Action, inclusiveBoundary bool = false
) : IDisposable {
    private class Delivery(context ExecutionContext?) {
        internal let Context ExecutionContext? = context
    }

    private var timer ITimer? = nil
    private let minimumRetry TimeSpan = TimeSpan.FromMilliseconds(1)
    private let maximumDue TimeSpan = TimeSpan.FromMilliseconds(4294967294L)
    private let activeDelivery Delivery = Delivery(nil)
    private var deliveryState Delivery? = nil // nil: idle; marker: active; otherwise a queued callback
    private var lastRemaining TimeSpan = TimeSpan.Zero
    private var lastDue TimeSpan = TimeSpan.Zero
    private var backoff TimeSpan = TimeSpan.Zero

    private func Remaining() TimeSpan {
        let elapsed = clock.GetElapsedTime(startTimestamp)
        return if elapsed > TimeSpan.Zero { budget - elapsed } else { budget }
    }

    private func BudgetDue(remaining TimeSpan) TimeSpan ->
        if inclusiveBoundary && remaining < maximumDue {
            remaining + TimeSpan.FromTicks(1)
        } else { remaining }

    // Arm once, before exposing the wait to disposal. Publish before Change:
    // an injected provider can deliver a timer callback inline.
    internal func Arm(allowBoundary bool = false) {
        let beforeCreation = Remaining()
        if beforeCreation > TimeSpan.Zero || (allowBoundary && beforeCreation == TimeSpan.Zero) {
            let active = clock.CreateTimer((_) -> OnTimer(), nil,
                Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
            Volatile.Write(ref timer, active)
            let remaining = Remaining()
            if remaining > TimeSpan.Zero || (allowBoundary && remaining == TimeSpan.Zero) {
                Volatile.Write(ref deliveryState, activeDelivery)
                try {
                    Change(active, BudgetDue(remaining), remaining)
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
            if state == nil {
                if Interlocked.CompareExchange(ref deliveryState, activeDelivery, nil) == nil {
                    ProcessDelivery(false)
                    return
                }
            } else if !Object.ReferenceEquals(state, activeDelivery) {
                return
            } else if Object.ReferenceEquals(
                Interlocked.CompareExchange(ref deliveryState, Delivery(ExecutionContext.Capture()), activeDelivery),
                activeDelivery
            ) {
                return
            }
        }
    }

    // Leave at most one delivery queued while Change is active. Hand it off
    // after Change returns, using the callback's context, not the armer's.
    private func FinishDelivery() {
        let state = Interlocked.CompareExchange(ref deliveryState, nil, activeDelivery)
        if state != nil && !Object.ReferenceEquals(state, activeDelivery) {
            let _ = ThreadPool.UnsafeQueueUserWorkItem((_ object?) -> {
                Volatile.Write(ref deliveryState, activeDelivery)
                if let context = state.Context {
                    ExecutionContext.Run(context, (_) -> ProcessDelivery(true), nil)
                } else {
                    ProcessDelivery(true)
                }
            }, nil)
        }
    }

    private func ProcessDelivery(queuedDuringArm bool) {
        try {
            if let active = Volatile.Read(in timer) {
                let remaining = Remaining()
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
                    let due = if waited && lastDue == maximumDue {
                        // A capped arm is an intermediate wakeup, not a rounding retry.
                        BudgetDue(remaining)
                    } else if backoff <= limit || (!waited && lastDue >= limit) {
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
        let cappedDue = if due > maximumDue { maximumDue } else { due }
        lastDue = cappedDue
        try {
            let _ = active.Change(cappedDue, Timeout.InfiniteTimeSpan)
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
