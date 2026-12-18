package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Time
import System
import System.Threading
import System.Threading.Tasks

internal class QuantizedTimerClock : TimeProvider {
    private class QuantizedTimer(inner ITimer) : ITimer {
        shared {
            internal func RoundDown(due TimeSpan) TimeSpan ->
                if due == Timeout.InfiniteTimeSpan { due } else {
                    TimeSpan.FromTicks(due.Ticks / TimeSpan.TicksPerMillisecond * TimeSpan.TicksPerMillisecond)
                }
        }

        public func Change(dueTime TimeSpan, period TimeSpan) bool -> inner.Change(RoundDown(dueTime), period)
        public func Dispose() { inner.Dispose() }
        public func DisposeAsync() ValueTask -> inner.DisposeAsync()
    }

    internal let Inner ManualTimeProvider = ManualTimeProvider()
    internal var Deliveries int32 = 0

    public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
    public override func GetTimestamp() int64 -> Inner.GetTimestamp()

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
        QuantizedTimer(Inner.CreateTimer((value) -> {
            Deliveries += 1
            callback(value)
        }, state, QuantizedTimer.RoundDown(dueTime), period))
}
