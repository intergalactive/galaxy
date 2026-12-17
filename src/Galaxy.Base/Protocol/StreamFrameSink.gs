package Galaxy.Base.Protocol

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

    public convenience init(stream Stream, timeProvider TimeProvider) {
        init(StreamByteWriteSink(stream), timeProvider)
    }

    public init(sink IByteWriteSink, timeProvider TimeProvider) {
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(timeProvider)
        this.sink = sink
        this.timeProvider = timeProvider
    }

    public async func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
        let io = CancellationTokenSource()
        try {
            var offset = 0
            while offset < frame.Length {
                let chunk = frame.Slice(offset, Math.Min(Limits.StreamWriteChunkBytes, frame.Length - offset))
                var written = 0
                while written < chunk.Length {
                    written += await WriteUntilProgressAsync(chunk.Slice(written), written > 0, io.Token, cancellationToken)
                        .ConfigureAwait(false)
                }
                offset += chunk.Length
            }
        } catch (Exception) {
            CancelIo(io)
            rethrow
        }
        io.Dispose()
    }

    public async func FlushAsync(cancellationToken CancellationToken) ValueTask {
        let io = CancellationTokenSource()
        using let deadline = CancellationTokenSource(Limits.StreamWriteStallDeadline, timeProvider)
        using let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        try {
            wait.Token.ThrowIfCancellationRequested()
            await WaitForIoAsync(sink.FlushAsync(io.Token).AsTask(), wait.Token).ConfigureAwait(false)
        } catch (ex Exception) {
            CancelIo(io)
            if ex is OperationCanceledException && !cancellationToken.IsCancellationRequested && deadline.IsCancellationRequested {
                throw TimeoutException("The outbound stream flush stalled.", ex)
            }
            rethrow
        }
        io.Dispose()
    }

    private async func WriteUntilProgressAsync(
        bytes ReadOnlyMemory[uint8],
        delayBeforeFirstAttempt bool,
        ioToken CancellationToken,
        cancellationToken CancellationToken
    ) Task[int32] {
        // A positive write starts a fresh inactivity window. Zero-byte writes
        // and their delays share the same deadline until progress is made.
        using let deadline = CancellationTokenSource(Limits.StreamWriteStallDeadline, timeProvider)
        using let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        var retry = delayBeforeFirstAttempt
        try {
            for {
                if retry {
                    await Task.Delay(Limits.PartialWriteRetryDelay, timeProvider, wait.Token).ConfigureAwait(false)
                }
                wait.Token.ThrowIfCancellationRequested()
                let pending = sink.WriteAsync(bytes, ioToken).AsTask()
                await WaitForIoAsync(pending, wait.Token).ConfigureAwait(false)
                let count = await pending.ConfigureAwait(false)
                if count < 0 || count > bytes.Length {
                    throw IOException("The byte sink returned an invalid write count.")
                }
                if count > 0 { return count }
                retry = true
            }
        } catch (ex OperationCanceledException) {
            if !cancellationToken.IsCancellationRequested && deadline.IsCancellationRequested {
                throw TimeoutException("The outbound stream write stalled.", ex)
            }
            rethrow
        }
    }

    // Keep the wait independent of the I/O token: a transport that ignores
    // cancellation cannot keep its connection writer alive past the deadline.
    private async func WaitForIoAsync(pending Task, waitToken CancellationToken) Task {
        try {
            await pending.WaitAsync(waitToken).ConfigureAwait(false)
            waitToken.ThrowIfCancellationRequested()
        } catch (OperationCanceledException) {
            pending.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = pending.Exception })
            rethrow
        }
    }

    private func CancelIo(io CancellationTokenSource) {
        let cancellation = io.CancelAsync()
        cancellation.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            let _ = cancellation.Exception
            io.Dispose()
        })
    }
}
