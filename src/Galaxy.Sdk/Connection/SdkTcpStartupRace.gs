package Galaxy.Sdk

import System
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

internal enum SdkTcpStartupSignal { Ready, Exited, Cancelled, Deadline }

internal data class SdkTcpStartupResult(Signal SdkTcpStartupSignal, Port int32 = 0, Failure ExceptionDispatchInfo? = nil)

internal class SdkChildExitSignal {
    // Share the gate with the active startup race so a timer cannot interleave with recording an exit.
    internal let Gate object = Object()
    private let clock TimeProvider
    private var recorded int64?
    private var observer Action[int64]?
    internal prop Recorded int64? {
        get { lock Gate { return recorded } }
    }

    internal init(clock TimeProvider) { this.clock = clock }

    internal func Record() {
        lock Gate {
            if recorded != nil { return }
            let stamp = clock.GetTimestamp()
            recorded = stamp
            observer?.Invoke(stamp)
        }
    }

    internal func SetObserver(next Action[int64]?) {
        lock Gate {
            observer = next
            if let stamp = recorded { next?.Invoke(stamp) }
        }
    }
}

internal class SdkTcpStartupRace {
    private let completion TaskCompletionSource[SdkTcpStartupResult] =
        TaskCompletionSource[SdkTcpStartupResult](TaskCreationOptions.RunContinuationsAsynchronously)
    private let clock TimeProvider
    private let started int64
    private let budget TimeSpan
    private let cancellation CancellationTokenRegistration
    private let timer ITimer
    private let exit SdkChildExitSignal?
    private let gate object
    private var timerStopped bool

    internal init(clock TimeProvider, milliseconds int32, token CancellationToken, exit SdkChildExitSignal?) {
        this.clock = clock
        this.exit = exit
        gate = exit?.Gate ?? Object()
        started = clock.GetTimestamp()
        budget = TimeSpan.FromMilliseconds(milliseconds)
        exit?.SetObserver(PublishExit)
        cancellation = token.Register(() -> Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Cancelled)))
        lock gate {
            timer = clock.CreateTimer(_ -> OnTimer(), nil,
                TimerDelay(clock.GetTimestamp()), Timeout.InfiniteTimeSpan)
        }
    }

    internal func Ready(port int32) { Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Ready, port)) }

    internal func Connected(failure ExceptionDispatchInfo?) {
        Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Ready, Failure: failure))
    }

    private func PublishExit(stamp int64) { PublishLocked(SdkTcpStartupResult(SdkTcpStartupSignal.Exited), stamp) }

    private func Publish(result SdkTcpStartupResult) {
        lock gate { PublishLocked(result, clock.GetTimestamp()) }
    }

    private func PublishLocked(result SdkTcpStartupResult, stamp int64) {
        let winner = clock.GetElapsedTime(started, stamp) >= budget ? SdkTcpStartupResult(SdkTcpStartupSignal.Deadline) : result
        let _ = completion.TrySetResult(winner)
    }

    private func TimerDelay(stamp int64) TimeSpan {
        let remaining = budget - clock.GetElapsedTime(started, stamp)
        // A system timer can truncate a fractional millisecond in its due time.
        return remaining <= TimeSpan.Zero ? TimeSpan.Zero : TimeSpan.FromMilliseconds(Math.Ceiling(remaining.TotalMilliseconds))
    }

    private func OnTimer() {
        lock gate {
            if timerStopped { return }
            let delay = TimerDelay(clock.GetTimestamp())
            if delay > TimeSpan.Zero { let _ = timer.Change(delay, Timeout.InfiniteTimeSpan) }
            else { let _ = completion.TrySetResult(SdkTcpStartupResult(SdkTcpStartupSignal.Deadline)) }
        }
    }

    internal async func WaitAsync() Task[SdkTcpStartupResult] {
        let result = await completion.Task.ConfigureAwait(false)
        exit?.SetObserver(nil)
        lock gate {
            timerStopped = true
            timer.Dispose()
        }
        cancellation.Dispose()
        return result
    }
}
