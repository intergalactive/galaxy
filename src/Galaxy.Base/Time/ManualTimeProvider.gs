package Galaxy.Base.Time

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

public class ManualTimeProvider : TimeProvider {
    private let gate object = Object()
    private var utcNowTicks int64
    private var nextOrder int64 = 0L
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
            if delta.Ticks > DateTimeOffset.MaxValue.UtcTicks - utcNowTicks {
                throw ArgumentOutOfRangeException("delta", "Advancing clock would exceed DateTimeOffset.MaxValue.")
            }
            targetTicks = utcNowTicks + delta.Ticks
        }
        AdvanceToTicks(targetTicks)
    }

    public func AdvanceTo(targetUtc DateTimeOffset) {
        let targetTicks = targetUtc.UtcTicks
        lock gate {
            if targetTicks < utcNowTicks {
                throw ArgumentOutOfRangeException("targetUtc", "Cannot advance clock backwards.")
            }
        }
        AdvanceToTicks(targetTicks)
    }

    internal func AdvanceToTicks(targetTicks int64) {
        lock gate {
            if targetTicks < utcNowTicks {
                throw ArgumentOutOfRangeException("targetTicks", "Cannot advance clock backwards.")
            }
        }

        for {
            var dueCallback TimerCallback? = nil
            var dueState object? = nil
            var done = false

            lock gate {
                if utcNowTicks > targetTicks {
                    done = true
                } else {
                    var earliest ManualTimer? = nil
                    for timer in timers {
                        if timer.Disposed || !timer.Scheduled {
                            continue
                        }
                        if timer.DueTicks <= targetTicks {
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
                    }
                }
            }

            if done {
                break
            }
            dueCallback!!(dueState)
        }

        var snapshot[]Action[int64] = Array.Empty[Action[int64]]()
        var currentTicks int64 = 0L
        lock gate {
            currentTicks = utcNowTicks
            if advanceListeners.Count > 0 {
                snapshot = advanceListeners.ToArray()
            }
        }
        for listener in snapshot {
            listener(currentTicks)
        }
    }

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        ArgumentNullException.ThrowIfNull(callback)
        ValidateInterval(dueTime, "dueTime")
        ValidateInterval(period, "period")

        var fireImmediately = false
        var timer ManualTimer
        lock gate {
            nextOrder += 1L
            timer = ManualTimer(this, callback, state, nextOrder)
            timers.Add(timer)
            fireImmediately = ApplyScheduleLocked(timer, dueTime, period)
        }
        if fireImmediately {
            callback(state)
        }
        return timer
    }

    internal func ChangeTimer(timer ManualTimer, dueTime TimeSpan, period TimeSpan) bool {
        ValidateInterval(dueTime, "dueTime")
        ValidateInterval(period, "period")

        var fireImmediately = false
        var callback TimerCallback? = nil
        var state object? = nil
        lock gate {
            if timer.Disposed {
                return false
            }
            fireImmediately = ApplyScheduleLocked(timer, dueTime, period)
            if fireImmediately {
                callback = timer.Callback
                state = timer.State
            }
        }
        if fireImmediately {
            callback!!(state)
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
            if periodTicks > 0L && periodTicks <= DateTimeOffset.MaxValue.UtcTicks - utcNowTicks {
                timer.DueTicks = utcNowTicks + periodTicks
                timer.Scheduled = true
            } else {
                timer.Scheduled = false
            }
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
        internal let Order int64
        internal var DueTicks int64 = 0L
        internal var PeriodTicks int64 = -1L
        internal var Scheduled bool = false
        internal var Disposed bool = false

        public init(owner ManualTimeProvider, callback TimerCallback, state object?, order int64) {
            this.owner = owner
            Callback = callback
            State = state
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
