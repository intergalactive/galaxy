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
    private let interrupted TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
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

    // Both endpoints must honor cancellation; the launcher owns the input stream.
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
        try {
            await drain.ConfigureAwait(false)
        } catch (error Exception) {
            if !DeadlineWon() || !(error is OperationCanceledException || error is ObjectDisposedException || error is IOException) {
                rethrow
            }
        } finally {
            if DeadlineWon() {
                await interrupted.Task.ConfigureAwait(false)
                ReleaseTimeoutStop()
                if let sink = logger { QueueWarning(sink) }
            } else { stop.Dispose() }
        }
    }

    private async func DrainAsync() Task {
        try {
            await CopyAsync(stop.Token).ConfigureAwait(false)
        } finally {
            if Interlocked.CompareExchange(ref owner, Drained, 0) == 0 { input.Dispose() }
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

    private func DeadlineWon() bool -> Interlocked.CompareExchange(ref owner, 0, 0) == TimedOut

    private func Interrupt() {
        if Interlocked.CompareExchange(ref owner, TimedOut, 0) != 0 { return }
        cancellationWorker = Task.Run(() -> CancelOnWorker())
        try { input.Dispose() }
        catch (Exception) { }
        finally { let _ = interrupted.TrySetResult(true) }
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
