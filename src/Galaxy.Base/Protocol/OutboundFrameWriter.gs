package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public interface IOutboundFrameSink {
    // Transport I/O must finish or fail without waiting for inbound dispatch.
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
    // Stop can discard the queue independently of the delivery worker.
    private let queue Channel[QueuedFrame] =
        Channel.CreateUnbounded[QueuedFrame](UnboundedChannelOptions{
            SingleReader: false, SingleWriter: false, AllowSynchronousContinuations: false
        })
    private let encoder IFrameEncoder
    private let sink IOutboundFrameSink
    private let onFatal Action[Exception]
    private let writer OwnedTaskHandle
    private var stopping int32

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
    internal prop IsCompleted bool -> writer.IsCompleted
    internal prop BufferedFrameCount int32 -> queue.Reader.Count
    internal func WaitForCompletionAsync(cancellationToken CancellationToken) Task ->
        writer.Completion.WaitAsync(cancellationToken)

    // The caller transfers an immutable body. Only the writer encodes or calls the sink.
    public func TryEnqueue(body ReadOnlyMemory[uint8]) bool {
        lock sendGate {
            return queue.Writer.TryWrite(QueuedFrame(body, false))
        }
    }

    // The request instance keeps a duplicate-ID refusal from settling the original.
    internal func TryEnqueueReply(body ReadOnlyMemory[uint8], request InboundJsonRpcMessage?,
        notifications IReadOnlyList[ReadOnlyMemory[uint8]]?) bool {
        lock sendGate {
            if request != nil && !request.HasPendingReply { return false }
            if !queue.Writer.TryWrite(QueuedFrame(body, false)) { return false }
            if notifications != nil {
                for notification in notifications { let _ = queue.Writer.TryWrite(QueuedFrame(notification, false)) }
            }
            request?.SettleReply()
            return true
        }
    }

    // Seal the queue and let the writer flush the remaining frames.
    public func Complete() bool -> CompleteQueue(nil)

    internal func Stop() -> StopAndDiscard(nil)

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

    private func RunAsync(cancellationToken CancellationToken) Task {
        return FinishDrainAsync(DrainAsync(cancellationToken), cancellationToken)
    }

    private async func FinishDrainAsync(drain Task, cancellationToken CancellationToken) Task {
        try {
            await drain.ConfigureAwait(false)
        } catch (ex Exception) {
            let cancelled = ex is OperationCanceledException && cancellationToken.IsCancellationRequested
            StopAndDiscard(cancelled ? nil : ex)
            if cancelled { rethrow }
            try {
                onFatal(ex)
            } catch (callbackFault Exception) {
                throw AggregateException(ex, callbackFault)
            }
            rethrow
        }
        StopAndDiscard(nil)
    }

    private async func DrainAsync(cancellationToken CancellationToken) Task {
        while await queue.Reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false) {
            var finalFrame = false
            for i in 0 ... Limits.MaxFramesPerWriteWake {
                if Volatile.Read(in stopping) != 0 { return }
                if !queue.Reader.TryRead(out let frame) { break }
                if Volatile.Read(in stopping) != 0 { return }
                cancellationToken.ThrowIfCancellationRequested()
                await sink.WriteFrameAsync(encoder.Encode(frame.Body), cancellationToken).ConfigureAwait(false)
                if frame.IsFinal {
                    finalFrame = true
                    break
                }
            }
            if Volatile.Read(in stopping) != 0 { return }
            await sink.FlushAsync(cancellationToken).ConfigureAwait(false)
            if finalFrame { return }
        }
    }

    private func StopAndDiscard(error Exception?) {
        Volatile.Write(ref stopping, 1)
        let _ = CompleteQueue(error)
        while queue.Reader.TryRead(out _) {}
    }
}
