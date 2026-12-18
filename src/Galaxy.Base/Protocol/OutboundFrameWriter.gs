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
    private data struct QueuedFrame(Body ReadOnlyMemory[uint8], IsFinal bool, Flushed TaskCompletionSource[bool]?)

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
    internal func WaitForCompletionAsync(cancellationToken CancellationToken) Task ->
        writer.Completion.WaitAsync(cancellationToken)

    // The caller transfers an immutable body. Only the writer encodes or calls the sink.
    public func TryEnqueue(body ReadOnlyMemory[uint8]) bool {
        lock sendGate {
            return queue.Writer.TryWrite(QueuedFrame(body, false, nil))
        }
    }

    // The receipt is false if cancellation or failure prevents the flush.
    internal func TryEnqueueTracked(body ReadOnlyMemory[uint8], out receipt Task[bool]?) bool {
        let flushed = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        lock sendGate {
            let accepted = queue.Writer.TryWrite(QueuedFrame(body, false, flushed))
            receipt = accepted ? flushed.Task : nil
            return accepted
        }
    }

    // Seal the queue and let the writer flush the remaining frames.
    public func Complete() bool -> CompleteQueue(nil)

    public func CompleteWithFinalFrame(body ReadOnlyMemory[uint8]) bool {
        lock sendGate {
            let accepted = queue.Writer.TryWrite(QueuedFrame(body, true, nil))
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
        let receipts = List[TaskCompletionSource[bool]]()
        return FinishDrainAsync(DrainAsync(receipts, cancellationToken), receipts, cancellationToken)
    }

    private async func FinishDrainAsync(drain Task, receipts List[TaskCompletionSource[bool]],
                                        cancellationToken CancellationToken) Task {
        try {
            await drain.ConfigureAwait(false)
        } catch (ex Exception) {
            let cancelled = ex is OperationCanceledException && cancellationToken.IsCancellationRequested
            StopAndDiscard(receipts, cancelled ? nil : ex)
            if cancelled { rethrow }
            try {
                onFatal(ex)
            } catch (callbackFault Exception) {
                throw AggregateException(ex, callbackFault)
            }
            rethrow
        }
        StopAndDiscard(receipts, nil)
    }

    private async func DrainAsync(receipts List[TaskCompletionSource[bool]], cancellationToken CancellationToken) Task {
        while await queue.Reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false) {
            var finalFrame = false
            for i in 0 ... Limits.MaxFramesPerWriteWake {
                if !queue.Reader.TryRead(out let frame) { break }
                if let receipt = frame.Flushed { receipts.Add(receipt) }
                cancellationToken.ThrowIfCancellationRequested()
                await sink.WriteFrameAsync(encoder.Encode(frame.Body), cancellationToken).ConfigureAwait(false)
                if frame.IsFinal {
                    finalFrame = true
                    break
                }
            }
            await sink.FlushAsync(cancellationToken).ConfigureAwait(false)
            CompleteReceipts(receipts, true)
            if finalFrame { return }
        }
    }

    private func StopAndDiscard(receipts List[TaskCompletionSource[bool]], error Exception?) {
        let _ = CompleteQueue(error)
        CompleteReceipts(receipts, false)
        while queue.Reader.TryRead(out let frame) {
            if let receipt = frame.Flushed { let _ = receipt.TrySetResult(false) }
        }
    }

    private func CompleteReceipts(receipts List[TaskCompletionSource[bool]], flushed bool) {
        for receipt in receipts { let _ = receipt.TrySetResult(flushed) }
        receipts.Clear()
    }
}
