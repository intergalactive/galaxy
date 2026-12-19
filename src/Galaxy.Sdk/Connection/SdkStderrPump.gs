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
    private let stop CancellationTokenSource = CancellationTokenSource()
    private let finished TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let echoInterrupted TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let drain Task
    private var cancellationWorker Task?
    private var owner int32
    private var inputDisposed int32
    // The drain and the decision to schedule cancellation each start with one claim.
    private var stopUsers int32 = 2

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

    // The pump owns the launcher stream; shutdown can close it while the drain is active.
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
            try { await CopyAsync(stop.Token).ConfigureAwait(false) }
            finally { DisposeInput() }
        } catch (error Exception) {
            failure = error
        }
        ReleaseStop()
        if Interlocked.CompareExchange(ref owner, Drained, 0) == 0 {
            ReleaseStop()
            if let error = failure { let _ = finished.TrySetException(error) }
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
            let _ = Interlocked.Increment(ref stopUsers)
            let echoWorker = Task.Run(() -> EchoAsync(chunk, token))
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
        finally { ReleaseStop() }
    }

    private func Interrupt() {
        if Interlocked.CompareExchange(ref owner, TimedOut, 0) != 0 { return }
        try { DisposeInput() }
        catch (Exception) { }
        let _ = echoInterrupted.TrySetResult(true)
        cancellationWorker = Task.Run(() -> CancelOnWorker())
        let _ = finished.TrySetResult(true)
    }

    private func DisposeInput() {
        if Interlocked.Exchange(ref inputDisposed, 1) == 0 { input.Dispose() }
    }

    private func DeadlineWon() bool -> Interlocked.CompareExchange(ref owner, 0, 0) == TimedOut

    private func CancelOnWorker() {
        try { stop.Cancel() }
        catch (AggregateException) { }
        finally { ReleaseStop() }
    }

    private func ReleaseStop() {
        if Interlocked.Decrement(ref stopUsers) == 0 { stop.Dispose() }
    }
}
