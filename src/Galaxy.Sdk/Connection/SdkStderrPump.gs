package Galaxy.Sdk

import Microsoft.Extensions.Logging
import System
import System.IO
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

internal class SdkStderrPump {
    private let input Stream
    private let echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]
    private let clock TimeProvider
    private let logger ILogger?
    private let readStop CancellationTokenSource = CancellationTokenSource()
    private let echoStop CancellationTokenSource = CancellationTokenSource()
    private let finished TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let echoInterrupted TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let close Lazy[Task]
    private let drain Task
    private var echoCancellation Task?
    private var owner int32
    // The drain and the decision to schedule echo cancellation each own one claim.
    private var echoUsers int32 = 2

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

    internal init(input Stream, echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask],
                  clock TimeProvider, logger ILogger? = nil) {
        this.input = input
        this.echo = echo
        this.clock = clock
        this.logger = logger
        close = Lazy[Task](() -> Task.Run(() -> CloseInput()))
        drain = Task.Run(() -> DrainAsync())
    }

    // The launcher calls once, at child exit or at the end of the kill wait.
    internal async func FinishAtExitAsync() Task {
        using let timer = clock.CreateTimer(_ -> Interrupt(), nil,
            TimeSpan.FromMilliseconds(SdkTimeouts.StderrDrainMilliseconds), Timeout.InfiniteTimeSpan)
        var timedOut = false
        try {
            timedOut = await finished.Task.ConfigureAwait(false)
            if timedOut { let _ = await AwaitCloseAsync().ConfigureAwait(false) }
        } finally { await drain.ConfigureAwait(false) }
        if timedOut {
            if let sink = logger { QueueWarning(sink) }
        }
    }

    private async func DrainAsync() Task {
        var failure Exception? = nil
        try { await CopyAsync(readStop.Token).ConfigureAwait(false) }
        catch (error Exception) { failure = error }
        finally { ReleaseEchoStop() }
        let closeFailure = await AwaitCloseAsync().ConfigureAwait(false)
        readStop.Dispose()
        if Interlocked.CompareExchange(ref owner, Drained, 0) == 0 {
            ReleaseEchoStop()
            if let error = closeFailure ?? failure { let _ = finished.TrySetException(error) }
            else { let _ = finished.TrySetResult(false) }
        }
    }

    private async func CopyAsync(token CancellationToken) Task {
        let bytes = [8192]uint8
        let interrupted = echoInterrupted.Task
        for !DeadlineWon() {
            token.ThrowIfCancellationRequested()
            let count = await input.ReadAsync(bytes, 0, bytes.Length, token).ConfigureAwait(false)
            if count == 0 || DeadlineWon() { return }
            let chunk = ReadOnlyMemory[uint8](bytes, 0, count)
            let _ = Interlocked.Increment(ref echoUsers)
            let echoWorker = Task.Run(() -> EchoAsync(chunk, echoStop.Token))
            let settled = await Task.WhenAny(echoWorker, interrupted).ConfigureAwait(false)
            if !Object.ReferenceEquals(settled, echoWorker) { return }
            let failure = await echoWorker.ConfigureAwait(false)
            if let error = failure { error.Throw() }
        }
    }

    private async func EchoAsync(chunk ReadOnlyMemory[uint8], token CancellationToken) Task[ExceptionDispatchInfo?] {
        try {
            if !DeadlineWon() {
                await echo.Invoke(chunk, token).ConfigureAwait(false)
            }
            return nil
        } catch (error Exception) { return ExceptionDispatchInfo.Capture(error) }
        finally { ReleaseEchoStop() }
    }

    private func Interrupt() {
        if Interlocked.CompareExchange(ref owner, TimedOut, 0) != 0 { return }
        let _ = echoInterrupted.TrySetResult(true)
        echoCancellation = Task.Run(() -> CancelEcho())
        let _ = finished.TrySetResult(true)
    }

    private func CloseOnce() Task -> close.Value

    private async func AwaitCloseAsync() Task[Exception?] {
        try { await CloseOnce().ConfigureAwait(false) }
        catch (error Exception) { return error }
        return nil
    }

    private func CloseInput() {
        try { readStop.Cancel() }
        finally { input.Dispose() }
    }

    private func DeadlineWon() bool -> Interlocked.CompareExchange(ref owner, 0, 0) == TimedOut

    private func CancelEcho() {
        try { echoStop.Cancel() }
        catch (AggregateException) { }
        finally { ReleaseEchoStop() }
    }

    private func ReleaseEchoStop() {
        if Interlocked.Decrement(ref echoUsers) == 0 { echoStop.Dispose() }
    }
}
