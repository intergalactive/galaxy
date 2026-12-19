package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Time
import System
import System.Threading
import System.Threading.Tasks

internal class CrossedDeadlineSamples {
    internal let BothEntered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private let release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var arrivals int32 = 0

    internal func ArriveAndWait() {
        if Interlocked.Increment(ref arrivals) == 2 {
            BothEntered.SetResult()
            // Both sampled timestamps are captured. Neither worker needs a third worker to release the rendezvous.
            Release()
        }
        release.Task.GetAwaiter().GetResult()
    }

    internal func Release() {
        let _ = release.TrySetResult()
    }
}

internal class CrossingDeadlineClock : TimeProvider {
    internal let Clock ManualTimeProvider = ManualTimeProvider()
    private let timers ManualTimeProvider = ManualTimeProvider()
    private var fire Action? = nil
    private var onSample Action? = nil
    internal let Crossed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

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

    internal func CrossNextSample(peer CrossingDeadlineClock, samples CrossedDeadlineSamples, advance TimeSpan) {
        onSample = () -> {
            samples.ArriveAndWait()
            peer.Clock.Advance(advance)
            peer.fire!!()
            Crossed.SetResult()
        }
    }
}
