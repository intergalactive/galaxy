package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Time
import System
import System.Threading

internal class CrossingDeadlineClock : TimeProvider {
    internal let Clock ManualTimeProvider = ManualTimeProvider()
    private let timers ManualTimeProvider = ManualTimeProvider()
    private var fire Action? = nil
    private var onSample Action? = nil

    public override prop TimestampFrequency int64 -> Clock.TimestampFrequency

    public override func GetTimestamp() int64 {
        let observed = Clock.GetTimestamp()
        Interlocked.Exchange(ref onSample, nil)?.Invoke()
        return observed
    }

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        fire = () -> callback(state)
        return timers.CreateTimer(callback, state, dueTime, period)
    }

    internal func CrossNextSample(peer CrossingDeadlineClock, barrier Barrier, advance TimeSpan, watchdog TimeSpan) {
        onSample = () -> {
            if !barrier.SignalAndWait(watchdog) {
                throw TimeoutException("Peer did not enter its clock sample.")
            }
            peer.Clock.Advance(advance)
            peer.fire!!()
        }
    }
}
