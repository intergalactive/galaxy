package Galaxy.Sdk

import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

internal class SdkStderrPump {
    private let input Stream
    private let echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]
    private let capture Action[ReadOnlyMemory[uint8]]?
    private let completeCapture Action?
    private let echoDropped Func[int64, CancellationToken, ValueTask]?
    private let completeEcho Func[CancellationToken, ValueTask]?
    private let echoQueue Queue[ReadOnlyMemory[uint8]] = Queue[ReadOnlyMemory[uint8]]()
    private let echoReady SemaphoreSlim = SemaphoreSlim(0)
    private var queuedBytes int32
    private var droppedBytes int64
    private var echoWaiting bool
    private var readsFinished bool
    private let clock TimeProvider
    private let logger ILogger?
    private let readStop CancellationTokenSource = CancellationTokenSource()
    private let echoStop CancellationTokenSource = CancellationTokenSource()
    private let finished TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let echoInterrupted TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let close Lazy[Task]
    private let echoWorker Task
    private let drain Task
    private var echoCancellation Task?
    private var owner int32
    private var bytesAtEof int64 = -1
    // The echo worker and the decision to schedule cancellation each own one claim.
    private var echoUsers int32 = 2

    internal prop BytesAtEof int64? {
        get {
            let count = Interlocked.CompareExchange(ref bytesAtEof, -1L, -1L)
            return count < 0 ? nil : count
        }
    }

    shared {
        private const Drained int32 = 1
        private const TimedOut int32 = 2
        private const EchoQueueCapacity int32 = 64 * 1024

        private func QueueWarning(logger ILogger) {
            let _ = ThreadPool.UnsafeQueueUserWorkItem(_ -> {
                try { logger.LogWarning("The SDK stopped draining runtime stderr at the deadline.") }
                catch (Exception) { }
            }, nil)
        }
    }

    internal init(input Stream, echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask],
                  clock TimeProvider, logger ILogger? = nil,
                  capture Action[ReadOnlyMemory[uint8]]? = nil, completeCapture Action? = nil,
                  echoDropped Func[int64, CancellationToken, ValueTask]? = nil,
                  completeEcho Func[CancellationToken, ValueTask]? = nil) {
        this.input = input
        this.echo = echo
        this.capture = capture
        this.completeCapture = completeCapture
        this.echoDropped = echoDropped
        this.completeEcho = completeEcho
        this.clock = clock
        this.logger = logger
        close = Lazy[Task](() -> Task.Run(() -> CloseInput()))
        echoWorker = Task.Run(() -> EchoQueueOwnedAsync())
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
        let failure = await SdkClientConnection.CaptureFailureAsync(CopyAsync(readStop.Token)).ConfigureAwait(false)
        lock echoQueue {
            readsFinished = true
            SignalEcho()
        }
        await AwaitEchoOrDeadlineAsync().ConfigureAwait(false)
        let closeFailure = await AwaitCloseAsync().ConfigureAwait(false)
        readStop.Dispose()
        if Interlocked.CompareExchange(ref owner, Drained, 0) == 0 {
            ReleaseEchoStop()
            if let error = closeFailure ?? failure?.SourceException { let _ = finished.TrySetException(error) }
            else { let _ = finished.TrySetResult(false) }
        }
    }

    private async func AwaitEchoOrDeadlineAsync() Task {
        let winner = await Task.WhenAny(echoWorker, echoInterrupted.Task).ConfigureAwait(false)
        if Object.ReferenceEquals(winner, echoWorker) { await echoWorker.ConfigureAwait(false) }
    }

    private async func CopyAsync(token CancellationToken) Task {
        let bytes = [8192]uint8
        var total int64 = 0
        for !DeadlineWon() {
            token.ThrowIfCancellationRequested()
            let count = await input.ReadAsync(bytes, 0, bytes.Length, token).ConfigureAwait(false)
            if DeadlineWon() { return }
            if count == 0 {
                let _ = Interlocked.Exchange(ref bytesAtEof, total)
                completeCapture?.Invoke()
                return
            }
            total += count
            let chunk = ReadOnlyMemory[uint8](bytes, 0, count)
            capture?.Invoke(chunk)
            QueueEcho(chunk)
        }
    }

    private func QueueEcho(chunk ReadOnlyMemory[uint8]) {
        lock echoQueue {
            if DeadlineWon() { return }
            let count = Math.Min(chunk.Length, EchoQueueCapacity - queuedBytes)
            droppedBytes += chunk.Length - count
            if count != 0 {
                echoQueue.Enqueue(ReadOnlyMemory[uint8](chunk.Slice(0, count).ToArray()))
                queuedBytes += count
                SignalEcho()
            }
        }
    }

    // Called under the queue lock, so a change cannot race the worker going idle.
    private func SignalEcho() {
        if echoWaiting {
            echoWaiting = false
            let _ = echoReady.Release()
        }
    }

    private async func EchoQueueOwnedAsync() Task {
        let _ = await SdkClientConnection.CaptureFailureAsync(EchoQueueAsync(echoStop.Token)).ConfigureAwait(false)
        ReleaseEchoStop()
    }

    private async func EchoQueueAsync(token CancellationToken) Task {
        for !DeadlineWon() {
            var chunk = default(ReadOnlyMemory[uint8])
            var dropped int64 = 0
            var done = false
            lock echoQueue {
                if DeadlineWon() { return }
                if echoQueue.Count != 0 {
                    chunk = echoQueue.Dequeue()
                    queuedBytes -= chunk.Length
                } else if droppedBytes != 0 {
                    dropped = droppedBytes
                    droppedBytes = 0
                } else if readsFinished { done = true }
                else { echoWaiting = true }
            }
            if done {
                if completeEcho != nil { await completeEcho.Invoke(token).ConfigureAwait(false) }
                return
            }
            if dropped != 0 {
                if echoDropped != nil { await echoDropped.Invoke(dropped, token).ConfigureAwait(false) }
            } else if !chunk.IsEmpty { await echo.Invoke(chunk, token).ConfigureAwait(false) }
            else { await echoReady.WaitAsync(token).ConfigureAwait(false) }
        }
    }

    private func Interrupt() {
        if Interlocked.CompareExchange(ref owner, TimedOut, 0) != 0 { return }
        lock echoQueue { echoQueue.Clear() }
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
