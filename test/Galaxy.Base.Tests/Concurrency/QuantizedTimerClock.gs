package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Time
import System
import System.Threading
import System.Threading.Tasks

internal class QuantizedTimerClock(quantumMilliseconds int64 = 1L) : TimeProvider {
    private class QuantizedTimer(inner ITimer, quantumTicks int64) : ITimer {
        shared {
            internal func RoundDown(due TimeSpan, quantumTicks int64) TimeSpan ->
                if due == Timeout.InfiniteTimeSpan { due } else {
                    TimeSpan.FromTicks(due.Ticks / quantumTicks * quantumTicks)
                }
        }

        public func Change(dueTime TimeSpan, period TimeSpan) bool -> inner.Change(RoundDown(dueTime, quantumTicks), period)
        public func Dispose() { inner.Dispose() }
        public func DisposeAsync() ValueTask -> inner.DisposeAsync()
    }

    internal let Inner ManualTimeProvider = ManualTimeProvider()
    internal var Deliveries int32 = 0

    public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
    public override func GetTimestamp() int64 -> Inner.GetTimestamp()

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let quantumTicks = quantumMilliseconds * TimeSpan.TicksPerMillisecond
        let timer = Inner.CreateTimer((value) -> {
            Deliveries += 1
            if Deliveries > 32 {
                throw InvalidOperationException("Quantized timer kept delivering without progress.")
            }
            callback(value)
        }, state, QuantizedTimer.RoundDown(dueTime, quantumTicks), period)
        return QuantizedTimer(timer, quantumTicks)
    }
}
