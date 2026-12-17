package Galaxy.Base.Time

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

public class ManualTimeProvider : TimeProvider {
    private let gate object = Object()
    private var utcNowTicks int64
    private var nextOrder int64 = 0L
    private var drainOwnerActive bool = false
    private var drainOwnerThreadId int32 = 0
    private var drainDepth int32 = 0
    private var notifyPending bool = false
    private var notifyingListeners bool = false
    private var lastNotifiedTicks int64 = -1L
    private let timers List[ManualTimer] = List[ManualTimer]()
    private let advanceListeners List[Action[int64]] = List[Action[int64]]()

    public init() {
        utcNowTicks = DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero).UtcTicks
    }

    public init(startUtc DateTimeOffset) {
        utcNowTicks = startUtc.UtcTicks
    }

    public override prop TimestampFrequency int64 {
        get -> TimeSpan.TicksPerSecond
    }

    public override func GetUtcNow() DateTimeOffset {
        lock gate {
            return DateTimeOffset(utcNowTicks, TimeSpan.Zero)
        }
    }

    public override func GetTimestamp() int64 {
        lock gate {
            return utcNowTicks
        }
    }

    public func SubscribeAdvance(listener Action[int64]) IDisposable {
        ArgumentNullException.ThrowIfNull(listener)
        lock gate {
            advanceListeners.Add(listener)
        }
        return ListenerSubscription(this, listener)
    }

    internal func UnsubscribeAdvance(listener Action[int64]) {
        lock gate {
            let _ = advanceListeners.Remove(listener)
        }
    }

    public func Advance(delta TimeSpan) {
        if delta < TimeSpan.Zero {
            throw ArgumentOutOfRangeException("delta", "Cannot advance clock backwards.")
        }
        var targetTicks int64 = 0L
        lock gate {
            let currentThread = Environment.CurrentManagedThreadId
            while drainOwnerActive && drainOwnerThreadId != currentThread {
                let _ = Monitor.Wait(gate)
            }
            if delta.Ticks > DateTimeOffset.MaxValue.UtcTicks - utcNowTicks {
                throw ArgumentOutOfRangeException("delta", "Advancing clock would exceed DateTimeOffset.MaxValue.")
            }
            targetTicks = utcNowTicks + delta.Ticks
            drainOwnerActive = true
            drainOwnerThreadId = currentThread
        }
        DrainUnderOwnership(targetTicks, true)
    }

    public func AdvanceTo(targetUtc DateTimeOffset) {
        let targetTicks = targetUtc.UtcTicks
        lock gate {
            let currentThread = Environment.CurrentManagedThreadId
            while drainOwnerActive && drainOwnerThreadId != currentThread {
                let _ = Monitor.Wait(gate)
            }
            if targetTicks < utcNowTicks {
                throw ArgumentOutOfRangeException("targetUtc", "Cannot advance clock backwards.")
            }
            drainOwnerActive = true
            drainOwnerThreadId = currentThread
        }
        DrainUnderOwnership(targetTicks, true)
    }

    internal func AdvanceToTicks(targetTicks int64) {
        lock gate {
            let currentThread = Environment.CurrentManagedThreadId
            while drainOwnerActive && drainOwnerThreadId != currentThread {
                let _ = Monitor.Wait(gate)
            }
            if targetTicks < utcNowTicks {
                throw ArgumentOutOfRangeException("targetTicks", "Cannot advance clock backwards.")
            }
            drainOwnerActive = true
            drainOwnerThreadId = currentThread
        }
        DrainUnderOwnership(targetTicks, true)
    }

    private func HasAnyDueTimerLocked() bool {
        for timer in timers {
            if !timer.Disposed && timer.Scheduled && timer.DueTicks <= utcNowTicks {
                return true
            }
        }
        return false
    }

    private func DrainUnderOwnership(targetTicks int64, notifyListeners bool) {
        var shouldRunNotificationLoop = false
        lock gate {
            if notifyListeners {
                notifyPending = true
            }
            drainDepth += 1
            if drainDepth == 1 && !notifyingListeners {
                notifyingListeners = true
                shouldRunNotificationLoop = true
            }
        }

        var finalized = false
        try {
            DrainTimersUnderOwnership(targetTicks)

            if shouldRunNotificationLoop {
                for {
                    var snapshot[]Action[int64] = Array.Empty[Action[int64]]()
                    var currentTicks int64 = 0L
                    var shouldInvoke = false

                    lock gate {
                        if notifyPending {
                            notifyPending = false
                            currentTicks = utcNowTicks
                            if currentTicks >= lastNotifiedTicks {
                                lastNotifiedTicks = currentTicks
                                if advanceListeners.Count > 0 {
                                    snapshot = advanceListeners.ToArray()
                                    shouldInvoke = true
                                }
                            }
                        }
                    }

                    if shouldInvoke {
                        for listener in snapshot {
                            listener(currentTicks)
                        }
                    }

                    var hasDueTimers = false
                    var nowTicks int64 = 0L
                    lock gate {
                        nowTicks = utcNowTicks
                        hasDueTimers = HasAnyDueTimerLocked()
                        if !hasDueTimers && !notifyPending {
                            notifyingListeners = false
                            drainDepth -= 1
                            drainOwnerActive = false
                            drainOwnerThreadId = 0
                            finalized = true
                            Monitor.PulseAll(gate)
                        }
                    }

                    if finalized {
                        break
                    }
                    if hasDueTimers {
                        DrainTimersUnderOwnership(nowTicks)
                    }
                }
            }
        } finally {
            if !finalized {
                lock gate {
                    if shouldRunNotificationLoop {
                        notifyingListeners = false
                    }
                    drainDepth -= 1
                    if drainDepth == 0 {
                        drainOwnerActive = false
                        drainOwnerThreadId = 0
                        Monitor.PulseAll(gate)
                    }
                }
            }
        }
    }

    private func DrainTimersUnderOwnership(targetTicks int64) {
        for {
            var dueCallback TimerCallback? = nil
            var dueState object? = nil
            var dueContext ExecutionContext? = nil
            var done = false

            lock gate {
                let effectiveTarget = if targetTicks > utcNowTicks {
                    targetTicks
                } else {
                    utcNowTicks
                }

                var earliest ManualTimer? = nil
                for timer in timers {
                    if timer.Disposed || !timer.Scheduled {
                        continue
                    }
                    if timer.DueTicks <= effectiveTarget {
                        if earliest == nil ||
                           timer.DueTicks < earliest.DueTicks ||
                           (timer.DueTicks == earliest.DueTicks && timer.Order < earliest.Order) {
                            earliest = timer
                        }
                    }
                }

                if earliest == nil {
                    if targetTicks > utcNowTicks {
                        utcNowTicks = targetTicks
                    }
                    done = true
                } else {
                    let firing = earliest
                    if firing.DueTicks > utcNowTicks {
                        utcNowTicks = firing.DueTicks
                    }
                    if firing.PeriodTicks > 0L && firing.PeriodTicks <= DateTimeOffset.MaxValue.UtcTicks - utcNowTicks {
                        firing.DueTicks = utcNowTicks + firing.PeriodTicks
                    } else {
                        firing.Scheduled = false
                    }
                    dueCallback = firing.Callback
                    dueState = firing.State
                    dueContext = firing.CapturedContext
                }
            }

            if done {
                break
            }
            let cb = dueCallback!!
            let st = dueState
            if let ctx = dueContext {
                ExecutionContext.Run(ctx, (_) -> cb(st), nil)
            } else {
                cb(st)
            }
        }
    }

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        ArgumentNullException.ThrowIfNull(callback)
        ValidateInterval(dueTime, "dueTime")
        ValidateInterval(period, "period")

        let capturedContext = ExecutionContext.Capture()
        var claimedDrain = false
        var currentTicks int64 = 0L
        var timer ManualTimer
        lock gate {
            nextOrder += 1L
            timer = ManualTimer(this, callback, state, capturedContext, nextOrder)
            timers.Add(timer)
            let isZeroDue = ApplyScheduleLocked(timer, dueTime, period)
            if isZeroDue && !drainOwnerActive {
                drainOwnerActive = true
                drainOwnerThreadId = Environment.CurrentManagedThreadId
                currentTicks = utcNowTicks
                claimedDrain = true
            }
        }
        if claimedDrain {
            DrainUnderOwnership(currentTicks, false)
        }
        return timer
    }

    internal func ChangeTimer(timer ManualTimer, dueTime TimeSpan, period TimeSpan) bool {
        ValidateInterval(dueTime, "dueTime")
        ValidateInterval(period, "period")

        var claimedDrain = false
        var currentTicks int64 = 0L
        lock gate {
            if timer.Disposed {
                return false
            }
            nextOrder += 1L
            timer.Order = nextOrder
            let isZeroDue = ApplyScheduleLocked(timer, dueTime, period)
            if isZeroDue && !drainOwnerActive {
                drainOwnerActive = true
                drainOwnerThreadId = Environment.CurrentManagedThreadId
                currentTicks = utcNowTicks
                claimedDrain = true
            }
        }
        if claimedDrain {
            DrainUnderOwnership(currentTicks, false)
        }
        return true
    }

    internal func DisposeTimer(timer ManualTimer) {
        lock gate {
            timer.Disposed = true
            timer.Scheduled = false
            let _ = timers.Remove(timer)
        }
    }

    private func ApplyScheduleLocked(timer ManualTimer, dueTime TimeSpan, period TimeSpan) bool {
        if dueTime == Timeout.InfiniteTimeSpan {
            timer.Scheduled = false
            timer.PeriodTicks = -1L
            return false
        }

        let periodTicks = if period == Timeout.InfiniteTimeSpan || period == TimeSpan.Zero {
            -1L
        } else {
            period.Ticks
        }
        timer.PeriodTicks = periodTicks

        if dueTime == TimeSpan.Zero {
            timer.DueTicks = utcNowTicks
            timer.Scheduled = true
            return true
        }

        if dueTime.Ticks > DateTimeOffset.MaxValue.UtcTicks - utcNowTicks {
            timer.DueTicks = DateTimeOffset.MaxValue.UtcTicks
        } else {
            timer.DueTicks = utcNowTicks + dueTime.Ticks
        }
        timer.Scheduled = true
        return false
    }

    private func ValidateInterval(value TimeSpan, paramName string) {
        if value != Timeout.InfiniteTimeSpan && value < TimeSpan.Zero {
            throw ArgumentOutOfRangeException(paramName, "Timer interval must be non-negative or Timeout.InfiniteTimeSpan.")
        }
    }

    private class ListenerSubscription : IDisposable {
        private let owner ManualTimeProvider
        private let listener Action[int64]
        private var disposed int32 = 0

        public init(owner ManualTimeProvider, listener Action[int64]) {
            this.owner = owner
            this.listener = listener
        }

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 {
                owner.UnsubscribeAdvance(listener)
            }
        }
    }

    internal class ManualTimer : ITimer {
        private let owner ManualTimeProvider
        internal let Callback TimerCallback
        internal let State object?
        internal let CapturedContext ExecutionContext?
        internal var Order int64
        internal var DueTicks int64 = 0L
        internal var PeriodTicks int64 = -1L
        internal var Scheduled bool = false
        internal var Disposed bool = false

        public init(
            owner ManualTimeProvider,
            callback TimerCallback,
            state object?,
            capturedContext ExecutionContext?,
            order int64
        ) {
            this.owner = owner
            Callback = callback
            State = state
            CapturedContext = capturedContext
            Order = order
        }

        public func Change(dueTime TimeSpan, period TimeSpan) bool {
            return owner.ChangeTimer(this, dueTime, period)
        }

        public func Dispose() {
            owner.DisposeTimer(this)
        }

        public func DisposeAsync() ValueTask {
            Dispose()
            return ValueTask.CompletedTask
        }
    }
}
