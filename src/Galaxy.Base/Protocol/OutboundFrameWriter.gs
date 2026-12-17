package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public interface IFrameEncoder {
    func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8];
}

public interface IOutboundFrameSink {
    func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask;
    func FlushAsync(cancellationToken CancellationToken) ValueTask;
}

public class InProcessFrameSink : IOutboundFrameSink {
    private let deliver Action[ReadOnlyMemory[uint8]]

    public init(deliver Action[ReadOnlyMemory[uint8]]) {
        ArgumentNullException.ThrowIfNull(deliver)
        this.deliver = deliver
    }

    public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
        cancellationToken.ThrowIfCancellationRequested()
        deliver(frame)
        return ValueTask.CompletedTask
    }

    public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask
}

public enum OutboundEnqueueResult { Queued, Closed, Expired, Cancelled }

public class OutboundFrameWriter {
    private let admission object = Object()
    private let queue Channel[ReadOnlyMemory[uint8]] =
        Channel.CreateUnbounded[ReadOnlyMemory[uint8]](UnboundedChannelOptions{
            SingleReader: true, SingleWriter: false, AllowSynchronousContinuations: false
        })
    private let encoder IFrameEncoder
    private let sink IOutboundFrameSink
    private let onFatal Action[Exception]
    private let writer OwnedTaskHandle

    public init(
        tasks OwnedTaskScope,
        encoder IFrameEncoder,
        sink IOutboundFrameSink,
        onFatal Action[Exception],
        connectionCancellation CancellationToken = default(CancellationToken)
    ) {
        ArgumentNullException.ThrowIfNull(tasks)
        ArgumentNullException.ThrowIfNull(encoder)
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(onFatal)
        this.encoder = encoder
        this.sink = sink
        this.onFatal = onFatal
        writer = tasks.Spawn(RunAsync, connectionCancellation)
    }

    public prop Completion Task -> writer.Completion

    // The caller transfers an immutable body. Only the writer encodes or calls the sink.
    public func TryEnqueue(body ReadOnlyMemory[uint8]) bool {
        lock admission {
            return queue.Writer.TryWrite(body)
        }
    }

    public func TryEnqueueForDelivery(body ReadOnlyMemory[uint8], clock TimeProvider?, start int64, budget TimeSpan,
                                      caller CancellationToken, lifetime CancellationToken) OutboundEnqueueResult {
        lock admission {
            let expired = clock != nil && clock.GetElapsedTime(start) >= budget
            if caller.IsCancellationRequested || lifetime.IsCancellationRequested { return OutboundEnqueueResult.Cancelled }
            if expired { return OutboundEnqueueResult.Expired }
            return if queue.Writer.TryWrite(body) { OutboundEnqueueResult.Queued } else { OutboundEnqueueResult.Closed }
        }
    }

    // Seal the queue and let the writer flush the remaining frames.
    public func Complete() bool -> Seal(nil)

    private func Seal(fault Exception?) bool {
        lock admission {
            return queue.Writer.TryComplete(fault)
        }
    }

    private async func RunAsync(cancellationToken CancellationToken) Task {
        try {
            while await queue.Reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false) {
                for i in 0 ... Limits.MaxFramesPerWriteWake {
                    if !queue.Reader.TryRead(out let body) { break }
                    cancellationToken.ThrowIfCancellationRequested()
                    await sink.WriteFrameAsync(encoder.Encode(body), cancellationToken).ConfigureAwait(false)
                }
                await sink.FlushAsync(cancellationToken).ConfigureAwait(false)
            }
        } catch (ex Exception) {
            if ex is OperationCanceledException && cancellationToken.IsCancellationRequested { rethrow }
            let _ = Seal(ex)
            try {
                onFatal(ex)
            } catch (callbackFault Exception) {
                throw AggregateException(ex, callbackFault)
            }
            rethrow
        } finally {
            let _ = Seal(nil)
            while queue.Reader.TryRead(out _) { }
        }
    }
}
