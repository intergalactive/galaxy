package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.IO
import System.Threading
import System.Threading.Tasks

public interface IByteWriteSink {
    // Return the committed prefix length (possibly zero). Like Stream.WriteAsync,
    // the call must return promptly even when the underlying write cannot complete.
    func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[int32];
    func FlushAsync(cancellationToken CancellationToken) ValueTask;
}

public class StreamFrameSink : IOutboundFrameSink {
    private class StreamByteWriteSink : IByteWriteSink {
        private let stream Stream

        internal init(stream Stream) {
            ArgumentNullException.ThrowIfNull(stream)
            this.stream = stream
        }

        public async func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[int32] {
            await stream.WriteAsync(bytes, cancellationToken).ConfigureAwait(false)
            return bytes.Length
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask ->
            ValueTask(stream.FlushAsync(cancellationToken))
    }

    private let sink IByteWriteSink
    private let timeProvider TimeProvider

    private class StallWindow(clock TimeProvider, start int64, message string) {
        internal func Observe(cancellationToken CancellationToken) int64 {
            cancellationToken.ThrowIfCancellationRequested()
            let observed = clock.GetTimestamp()
            if clock.GetElapsedTime(start, observed) > Limits.StreamWriteStallDeadline {
                throw TimeoutException(message)
            }
            return observed
        }

        internal async func WaitForWakeAsync(pending Task, cancellationToken CancellationToken) Task {
            let wake = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            // The losing transport operation may finish after the writer exits.
            pending.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                let _ = pending.Exception
                let _ = wake.TrySetResult()
            })
            using let registration = cancellationToken.UnsafeRegister((_) -> { let _ = wake.TrySetResult() }, nil)
            using let deadline = BudgetDeadline(clock, start, Limits.StreamWriteStallDeadline, () -> {
                let _ = wake.TrySetResult()
            }, inclusiveBoundary: true)
            if !wake.Task.IsCompleted {
                deadline.Arm(allowBoundary: true)
            }
            await wake.Task.ConfigureAwait(false)
        }
    }

    public convenience init(stream Stream, timeProvider TimeProvider) {
        init(StreamByteWriteSink(stream), timeProvider)
    }

    public init(sink IByteWriteSink, timeProvider TimeProvider) {
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(timeProvider)
        this.sink = sink
        this.timeProvider = timeProvider
    }

    public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
        let io = CancellationTokenSource()
        return FinishIoAsync(WriteChunksAsync(frame, io.Token, cancellationToken), io)
    }

    private async func WriteChunksAsync(
        frame ReadOnlyMemory[uint8], ioToken CancellationToken, cancellationToken CancellationToken
    ) Task {
        var offset = 0
        var progressAt = timeProvider.GetTimestamp()
        while offset < frame.Length {
            let chunk = frame.Slice(offset, Math.Min(Limits.StreamWriteChunkBytes, frame.Length - offset))
            var written = 0
            while written < chunk.Length {
                let (count, observed) = await WriteUntilProgressAsync(
                    chunk.Slice(written), written > 0, progressAt, ioToken, cancellationToken).ConfigureAwait(false)
                written += count
                progressAt = observed
            }
            offset += chunk.Length
        }
    }

    public func FlushAsync(cancellationToken CancellationToken) ValueTask {
        let io = CancellationTokenSource()
        return FinishIoAsync(FlushWithBudgetAsync(io.Token, cancellationToken), io)
    }

    private async func FinishIoAsync(operation Task, io CancellationTokenSource) ValueTask {
        try {
            await operation.ConfigureAwait(false)
        } catch (Exception) {
            CancelIo(io)
            rethrow
        }
        io.Dispose()
    }

    private async func FlushWithBudgetAsync(ioToken CancellationToken, cancellationToken CancellationToken) Task {
        let stall = StallWindow(timeProvider, timeProvider.GetTimestamp(), "The outbound stream flush stalled.")
        let _ = stall.Observe(cancellationToken)
        let pending = sink.FlushAsync(ioToken).AsTask()
        let _ = await WaitForIoAsync(pending, stall, cancellationToken).ConfigureAwait(false)
    }

    private async func WriteUntilProgressAsync(
        bytes ReadOnlyMemory[uint8],
        delayBeforeFirstAttempt bool,
        progressAt int64,
        ioToken CancellationToken,
        cancellationToken CancellationToken
    ) Task[(int32, int64)] {
        let stall = StallWindow(timeProvider, progressAt, "The outbound stream write stalled.")
        var retry = delayBeforeFirstAttempt
        var retryAt = progressAt
        for {
            if retry {
                await WaitToRetryAsync(retryAt, stall, cancellationToken).ConfigureAwait(false)
            }
            let _ = stall.Observe(cancellationToken)
            let pending = sink.WriteAsync(bytes, ioToken).AsTask()
            let observed = await WaitForIoAsync(pending, stall, cancellationToken).ConfigureAwait(false)
            let count = await pending.ConfigureAwait(false)
            if count < 0 || count > bytes.Length {
                throw IOException("The byte sink returned an invalid write count.")
            }
            if count > 0 { return (count, observed) }
            retryAt = observed
            retry = true
        }
    }

    private func WaitToRetryAsync(retryAt int64, stall StallWindow, cancellationToken CancellationToken) Task {
        let ready = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let delay = BudgetDeadline(timeProvider, retryAt, Limits.PartialWriteRetryDelay, () -> {
            let _ = ready.TrySetResult()
        })
        try {
            delay.Arm()
        } catch (Exception) {
            delay.Dispose()
            rethrow
        }
        return FinishRetryAsync(WaitForIoAsync(ready.Task, stall, cancellationToken), delay)
    }

    private async func FinishRetryAsync(wait Task, delay BudgetDeadline) Task {
        using let owned = delay
        await wait.ConfigureAwait(false)
    }

    // Keep the wait independent of the I/O token: a transport that ignores
    // cancellation cannot keep its connection writer alive past the deadline.
    private async func WaitForIoAsync(
        pending Task, stall StallWindow, cancellationToken CancellationToken
    ) Task[int64] {
        if pending.IsCompleted {
            let _ = pending.Exception
        } else {
            await stall.WaitForWakeAsync(pending, cancellationToken).ConfigureAwait(false)
        }
        let observed = stall.Observe(cancellationToken)
        await pending.ConfigureAwait(false)
        return observed
    }

    private func CancelIo(io CancellationTokenSource) {
        let cancellation = io.CancelAsync()
        cancellation.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            let _ = cancellation.Exception
            io.Dispose()
        })
    }
}
