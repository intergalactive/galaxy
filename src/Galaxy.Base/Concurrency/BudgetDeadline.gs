package Galaxy.Base.Concurrency

import System
import System.Threading

public class BudgetDeadline(
    clock TimeProvider, startTimestamp int64, budget TimeSpan,
    expire Action, inclusiveBoundary bool = false, onCallbackFailure Action[Exception]? = nil
) : IDisposable {
    private class Delivery(context ExecutionContext?) {
        internal let Context ExecutionContext? = context
    }

    private let arming object = Object()
    private let completed object = Object()
    private let disposed object = Object()
    private var timerState object? = nil // nil: new; arming/completed/disposed markers; otherwise the installed timer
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

    private func IsExpired(remaining TimeSpan) bool ->
        remaining < TimeSpan.Zero || (!inclusiveBoundary && remaining == TimeSpan.Zero)

    public func Arm(allowBoundary bool = false) {
        let prior = Interlocked.CompareExchange(ref timerState, arming, nil)
        if Object.ReferenceEquals(prior, disposed) { throw ObjectDisposedException("BudgetDeadline") }
        if prior != nil { throw InvalidOperationException("The deadline has already been armed.") }

        let beforeCreation = Remaining()
        if beforeCreation > TimeSpan.Zero || (allowBoundary && beforeCreation == TimeSpan.Zero) {
            let active = clock.CreateTimer((_) -> OnTimer(), nil,
                Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
            // Dispose can win during CreateTimer. Publish before Change, which may call back inline.
            if !Object.ReferenceEquals(Interlocked.CompareExchange(ref timerState, active, arming), arming) {
                active.Dispose()
                return
            }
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
            Expire(active)
        } else {
            Expire(arming)
        }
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
            if Volatile.Read(in timerState) is ITimer active {
                let remaining = Remaining()
                if !IsExpired(remaining) {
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
                } else {
                    Expire(active)
                }
            }
        } catch (error Exception) {
            if let report = onCallbackFailure {
                report(error)
            } else {
                rethrow
            }
        } finally {
            FinishDelivery()
        }
    }

    private func Change(active ITimer, due TimeSpan, remaining TimeSpan) {
        var nextDue = due
        var sampled = remaining
        var lead = TimeSpan.Zero
        var correcting = false
        while Object.ReferenceEquals(Volatile.Read(in timerState), active) {
            lastRemaining = sampled
            lastDue = if nextDue > maximumDue { maximumDue } else { nextDue }
            try {
                if !active.Change(lastDue, Timeout.InfiniteTimeSpan) { return }
            } catch (ex ObjectDisposedException) {
                if Object.ReferenceEquals(Volatile.Read(in timerState), active) { throw ex }
                return
            }
            // A queued callback must resample in its own clock context.
            if !Object.ReferenceEquals(Volatile.Read(in deliveryState), activeDelivery) { return }
            sampled = Remaining()
            if !Object.ReferenceEquals(Volatile.Read(in deliveryState), activeDelivery) { return }
            if IsExpired(sampled) {
                Expire(active)
                return
            }
            let latestDue = BudgetDue(sampled)
            // A rounding retry can intentionally exceed the remainder to get a real wakeup.
            if lastDue <= latestDue || lastDue > BudgetDue(lastRemaining) { return }
            // First correct to the current remainder. If scheduling keeps slipping, aim early
            // to make progress; the callback still checks the absolute deadline before expiring.
            if correcting {
                let drift = lastDue - latestDue
                let doubled = lead + lead
                lead = if drift > doubled { drift } else { doubled }
            }
            nextDue = if lead < latestDue { latestDue - lead } else { TimeSpan.Zero }
            correcting = true
        }
    }

    private func Expire(expected object) {
        if !Object.ReferenceEquals(Interlocked.CompareExchange(ref timerState, completed, expected), expected) { return }
        if expected is ITimer active { active.Dispose() }
        expire()
    }

    public func Dispose() {
        if Interlocked.Exchange(ref timerState, disposed) is ITimer active { active.Dispose() }
    }
}
