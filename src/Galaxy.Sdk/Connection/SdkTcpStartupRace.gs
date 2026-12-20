package Galaxy.Sdk

import System
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

internal enum SdkTcpStartupSignal { Ready, Exited, Cancelled, Deadline }

internal data class SdkTcpStartupResult(Signal SdkTcpStartupSignal, Port int32 = 0, Failure ExceptionDispatchInfo? = nil)

internal class SdkTcpStartupRace {
    private let completion TaskCompletionSource[SdkTcpStartupResult] =
        TaskCompletionSource[SdkTcpStartupResult](TaskCreationOptions.RunContinuationsAsynchronously)
    private let clock TimeProvider
    private let started int64
    private let budget TimeSpan
    private let cancellation CancellationTokenRegistration
    private let timer ITimer

    internal init(clock TimeProvider, milliseconds int32, token CancellationToken, exit Task?) {
        this.clock = clock
        started = clock.GetTimestamp()
        budget = TimeSpan.FromMilliseconds(milliseconds)
        cancellation = token.Register(() -> Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Cancelled)))
        if exit != nil {
            if exit.IsCompleted { PublishExit() }
            else { exit.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(PublishExit) }
        }
        timer = clock.CreateTimer(_ -> Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Deadline)),
            nil, budget, Timeout.InfiniteTimeSpan)
    }

    internal func Ready(port int32) { Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Ready, port)) }

    internal func Connected(failure ExceptionDispatchInfo?) {
        Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Ready, Failure: failure))
    }

    private func PublishExit() { Publish(SdkTcpStartupResult(SdkTcpStartupSignal.Exited)) }

    private func Publish(result SdkTcpStartupResult) {
        let winner = clock.GetElapsedTime(started) >= budget ? SdkTcpStartupResult(SdkTcpStartupSignal.Deadline) : result
        let _ = completion.TrySetResult(winner)
    }

    internal async func WaitAsync() Task[SdkTcpStartupResult] {
        let result = await completion.Task.ConfigureAwait(false)
        timer.Dispose()
        cancellation.Dispose()
        return result
    }
}
