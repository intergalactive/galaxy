package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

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

public class OutboundFrameWriter {
    private data struct QueuedFrame(Body ReadOnlyMemory[uint8], IsFinal bool)

    private let sendGate object = Object()
    private let queue Channel[QueuedFrame] =
        Channel.CreateUnbounded[QueuedFrame](UnboundedChannelOptions{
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
        lock sendGate {
            return queue.Writer.TryWrite(QueuedFrame(body, false))
        }
    }

    // Seal the queue and let the writer flush the remaining frames.
    public func Complete() bool -> CompleteQueue(nil)

    public func CompleteWithFinalFrame(body ReadOnlyMemory[uint8]) bool {
        lock sendGate {
            let accepted = queue.Writer.TryWrite(QueuedFrame(body, true))
            let _ = queue.Writer.TryComplete()
            return accepted
        }
    }

    private func CompleteQueue(error Exception?) bool {
        lock sendGate {
            return queue.Writer.TryComplete(error)
        }
    }

    private async func RunAsync(cancellationToken CancellationToken) Task {
        try {
            while await queue.Reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false) {
                for i in 0 ... Limits.MaxFramesPerWriteWake {
                    if !queue.Reader.TryRead(out let frame) { break }
                    cancellationToken.ThrowIfCancellationRequested()
                    await sink.WriteFrameAsync(encoder.Encode(frame.Body), cancellationToken).ConfigureAwait(false)
                    if frame.IsFinal {
                        await sink.FlushAsync(cancellationToken).ConfigureAwait(false)
                        return
                    }
                }
                await sink.FlushAsync(cancellationToken).ConfigureAwait(false)
            }
        } catch (ex Exception) {
            if ex is OperationCanceledException && cancellationToken.IsCancellationRequested { rethrow }
            let _ = CompleteQueue(ex)
            try {
                onFatal(ex)
            } catch (callbackFault Exception) {
                throw AggregateException(ex, callbackFault)
            }
            rethrow
        } finally {
            let _ = Complete()
            while queue.Reader.TryRead(out _) { }
        }
    }
}
