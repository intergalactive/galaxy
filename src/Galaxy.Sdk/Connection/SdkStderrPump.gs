package Galaxy.Sdk

import Microsoft.Extensions.Logging
import System
import System.IO
import System.Threading
import System.Threading.Tasks

internal class SdkStderrPump {
    private let input Stream
    private let echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]
    private let clock TimeProvider
    private let logger ILogger?
    private let stop CancellationTokenSource = CancellationTokenSource()
    private let finished TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let drain Task
    private var cancellationWorker Task?
    private var owner int32
    private var timeoutStopUsers int32 = 2

    shared {
        private const Drained int32 = 1
        private const TimedOut int32 = 2

        private func QueueWarning(logger ILogger) {
            let _ = ThreadPool.UnsafeQueueUserWorkItem(_ -> {
                try { logger.LogWarning("The SDK stopped draining runtime stderr at the deadline.") }
                catch (Exception) { }
            }, nil)
        }
    }

    // The drain owns the stream; the launcher does not wait for it after the deadline.
    internal init(input Stream, echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask],
                  clock TimeProvider, logger ILogger? = nil) {
        this.input = input
        this.echo = echo
        this.clock = clock
        this.logger = logger
        drain = Task.Run(() -> DrainAsync())
    }

    // The launcher calls once, at child exit or at the end of the kill wait.
    internal async func FinishAtExitAsync() Task {
        using let timer = clock.CreateTimer(_ -> Interrupt(), nil,
            TimeSpan.FromMilliseconds(SdkTimeouts.StderrDrainMilliseconds), Timeout.InfiniteTimeSpan)
        let timedOut = await finished.Task.ConfigureAwait(false)
        if timedOut {
            if let sink = logger { QueueWarning(sink) }
        }
    }

    private async func DrainAsync() Task {
        var failure Exception? = nil
        try {
            using let owned = input
            await CopyAsync(stop.Token).ConfigureAwait(false)
        } catch (error Exception) {
            failure = error
        }
        if Interlocked.CompareExchange(ref owner, Drained, 0) == 0 {
            stop.Dispose()
            if let error = failure { let _ = finished.TrySetException(error) }
            else { let _ = finished.TrySetResult(false) }
        } else {
            ReleaseTimeoutStop()
        }
    }

    private async func CopyAsync(token CancellationToken) Task {
        let bytes = [8192]uint8
        for {
            token.ThrowIfCancellationRequested()
            let count = await input.ReadAsync(bytes, 0, bytes.Length, token).ConfigureAwait(false)
            if count == 0 { return }
            await echo.Invoke(ReadOnlyMemory[uint8](bytes, 0, count), token).ConfigureAwait(false)
        }
    }

    private func Interrupt() {
        if Interlocked.CompareExchange(ref owner, TimedOut, 0) != 0 { return }
        cancellationWorker = Task.Run(() -> CancelOnWorker())
        let _ = finished.TrySetResult(true)
    }

    private func CancelOnWorker() {
        try { stop.Cancel() }
        catch (AggregateException) { }
        finally { ReleaseTimeoutStop() }
    }

    private func ReleaseTimeoutStop() {
        // The drain and any cancellation callbacks may still be using the source.
        if Interlocked.Decrement(ref timeoutStopUsers) == 0 { stop.Dispose() }
    }
}
