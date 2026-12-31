package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Time
import System
import System.Threading
import System.Threading.Tasks

internal class QuantizedTimerClock(quantumMilliseconds int64 = 1L, tickOnRead bool = false) : TimeProvider {
    private class QuantizedTimer(inner ITimer, quantumTicks int64, clock QuantizedTimerClock) : ITimer {
        shared {
            internal func RoundDown(due TimeSpan, quantumTicks int64) TimeSpan ->
                if due == Timeout.InfiniteTimeSpan { due } else {
                    TimeSpan.FromTicks(due.Ticks / quantumTicks * quantumTicks)
                }
        }

        public func Change(dueTime TimeSpan, period TimeSpan) bool {
            clock.BeforeChange?.Invoke()
            clock.LastRequested = dueTime
            let rounded = RoundDown(dueTime, quantumTicks)
            let changed = inner.Change(rounded, period)
            if changed && rounded > TimeSpan.Zero {
                let _ = clock.PositiveArm.TrySetResult()
            }
            return changed
        }
        public func Dispose() { inner.Dispose() }
        public func DisposeAsync() ValueTask -> inner.DisposeAsync()
    }

    internal let Inner ManualTimeProvider = ManualTimeProvider()
    internal let PositiveArm TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Deliveries int32 = 0
    internal var LastRequested TimeSpan = TimeSpan.Zero
    internal var BeforeChange Action? = nil
    internal var OnRead Action[int32]? = nil
    private var reads int32 = 0

    public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
    public override func GetTimestamp() int64 {
        let timestamp = Inner.GetTimestamp()
        if tickOnRead {
            let read = Interlocked.Increment(ref reads)
            OnRead?.Invoke(read)
            return timestamp + read
        }
        return timestamp
    }

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let quantumTicks = quantumMilliseconds * TimeSpan.TicksPerMillisecond
        let timer = Inner.CreateTimer((value) -> {
            Deliveries += 1
            if Deliveries > 32 {
                throw InvalidOperationException("Quantized timer kept delivering without progress.")
            }
            callback(value)
        }, state, QuantizedTimer.RoundDown(dueTime, quantumTicks), period)
        return QuantizedTimer(timer, quantumTicks, this)
    }
}
