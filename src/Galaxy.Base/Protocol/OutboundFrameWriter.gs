package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.IO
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

public enum OutboundEnqueueResult { Queued, Closed, Expired, Cancelled }

internal data class OutboundWriterEnd(Timestamp int64, Failure Exception?)

public class OutboundFrameWriter {
    private data struct QueuedFrame(Body ReadOnlyMemory[uint8], IsFinal bool, BestEffort bool, OnFlushed Action? = nil)

    private let sendGate object = Object()
    // Stop can discard the queue independently of the delivery worker.
    private let queue Channel[QueuedFrame] =
        Channel.CreateUnbounded[QueuedFrame](UnboundedChannelOptions{
            SingleReader: false, SingleWriter: false, AllowSynchronousContinuations: false
        })
    private let encoder IFrameEncoder
    private let sink IOutboundFrameSink
    private let onFatal Action[Exception]
    private let reportBestEffortFailure Action[Exception]?
    private let enterContext Func[IDisposable]?
    private let ownerToken CancellationToken
    private let connectionCancellation CancellationToken
    private let writer OwnedTaskHandle
    private let completionClock TimeProvider
    private let ended TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var terminal OutboundWriterEnd?
    private var stopping int32
    private var admissionSealed bool = false
    private var reliableEncodeFailed bool = false

    public convenience init(
        tasks OwnedTaskScope,
        encoder IFrameEncoder,
        sink IOutboundFrameSink,
        onFatal Action[Exception],
        connectionCancellation CancellationToken = default(CancellationToken),
        enterContext Func[IDisposable]? = nil
    ) {
        init(tasks, encoder, sink, onFatal, connectionCancellation, enterContext, nil)
    }

    internal init(
        tasks OwnedTaskScope,
        encoder IFrameEncoder,
        sink IOutboundFrameSink,
        onFatal Action[Exception],
        connectionCancellation CancellationToken,
        enterContext Func[IDisposable]?,
        reportBestEffortFailure Action[Exception]?,
        completionClock TimeProvider? = nil
    ) {
        ArgumentNullException.ThrowIfNull(tasks)
        ArgumentNullException.ThrowIfNull(encoder)
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(onFatal)
        this.encoder = encoder
        this.sink = sink
        this.onFatal = onFatal
        this.reportBestEffortFailure = reportBestEffortFailure
        this.enterContext = enterContext
        this.completionClock = completionClock ?? TimeProvider.System
        ownerToken = tasks.Token
        this.connectionCancellation = connectionCancellation
        writer = if enterContext == nil { tasks.Spawn(RunAsync, connectionCancellation) } else {
            StartWithoutInheritedContext(() -> tasks.Spawn(RunAsync, connectionCancellation))
        }
    }

    private func StartWithoutInheritedContext[T](start Func[T]) T {
        if ExecutionContext.IsFlowSuppressed() { return start() }
        using let _ = ExecutionContext.SuppressFlow()
        return start()
    }

    public prop Completion Task -> writer.Completion
    internal prop IsCompleted bool -> writer.IsCompleted
    internal prop BufferedFrameCount int32 -> queue.Reader.Count
    public prop IsAccepting bool ->
        !Volatile.Read(in admissionSealed) && !connectionCancellation.IsCancellationRequested && !ownerToken.IsCancellationRequested
    internal prop HasReliableEncodeFailure bool -> Volatile.Read(in reliableEncodeFailed)

    internal func EndWithin(start int64, budget TimeSpan) OutboundWriterEnd? {
        let end = Volatile.Read(in terminal)
        return if end != nil && completionClock.GetElapsedTime(start, end.Timestamp) <= budget { end } else { nil }
    }

    internal func WaitForEndAsync(timeout TimeSpan, cancellationToken CancellationToken) Task ->
        ended.Task.WaitAsync(timeout, completionClock, cancellationToken)

    internal func OnEnded(callback Action) {
        let ready = ended.Task.ConfigureAwait(false).GetAwaiter()
        if ready.IsCompleted { callback() }
        else { ready.UnsafeOnCompleted(callback) }
    }

    // Lifecycle callbacks must not throw and may run inline if the writer has already completed.
    public func OnCompleted(callback Action) {
        ArgumentNullException.ThrowIfNull(callback)
        if writer.IsCompleted {
            callback()
        } else {
            writer.Completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(callback)
        }
    }

    internal func WaitForCompletionAsync(cancellationToken CancellationToken) Task ->
        writer.Completion.WaitAsync(cancellationToken)

    // The caller transfers an immutable body. Only the writer encodes or calls the sink.
    public func TryEnqueue(body ReadOnlyMemory[uint8]) bool -> TryEnqueueCore(body, false)

    public func TryEnqueueBestEffort(body ReadOnlyMemory[uint8]) bool -> TryEnqueueCore(body, true)

    private func TryEnqueueCore(body ReadOnlyMemory[uint8], bestEffort bool) bool {
        lock sendGate {
            return IsAccepting && queue.Writer.TryWrite(QueuedFrame(body, false, bestEffort))
        }
    }

    public func TryEnqueueForDelivery(body ReadOnlyMemory[uint8], clock TimeProvider?, start int64, budget TimeSpan,
                                      caller CancellationToken, lifetime CancellationToken, bestEffort bool = false) OutboundEnqueueResult {
        lock sendGate {
            if caller.IsCancellationRequested || lifetime.IsCancellationRequested { return OutboundEnqueueResult.Cancelled }
            if !IsAccepting { return OutboundEnqueueResult.Closed }
            let expired = clock != nil && clock.GetElapsedTime(start) >= budget
            if caller.IsCancellationRequested || lifetime.IsCancellationRequested { return OutboundEnqueueResult.Cancelled }
            if !IsAccepting { return OutboundEnqueueResult.Closed }
            if expired { return OutboundEnqueueResult.Expired }
            return if queue.Writer.TryWrite(QueuedFrame(body, false, bestEffort)) { OutboundEnqueueResult.Queued } else { OutboundEnqueueResult.Closed }
        }
    }

    // The request instance keeps a duplicate-ID refusal from settling the original.
    internal func TryEnqueueReply(body ReadOnlyMemory[uint8], request InboundJsonRpcMessage?,
        notifications IReadOnlyList[ReadOnlyMemory[uint8]]?, onFlushed Action? = nil) bool {
        lock sendGate {
            if !IsAccepting || (request != nil && !request.HasPendingReply) { return false }
            if !queue.Writer.TryWrite(QueuedFrame(body, false, false, onFlushed)) { return false }
            if notifications != nil {
                for notification in notifications { let _ = queue.Writer.TryWrite(QueuedFrame(notification, false, false)) }
            }
            request?.SettleReply()
            return true
        }
    }

    // Seal the queue and let the writer flush the remaining frames.
    public func Complete() bool -> CompleteQueue(nil)

    internal func Stop() -> StopAndDiscard(nil)

    public func CompleteWithFinalFrame(body ReadOnlyMemory[uint8]) bool -> CompleteWithFinalFrame(body, nil)

    // The flush callback runs only after the final frame is written and flushed.
    internal func CompleteWithFinalFrame(body ReadOnlyMemory[uint8], onFlushed Action?,
                                         mayEnqueue Func[bool]? = nil) bool {
        lock sendGate {
            if mayEnqueue?.Invoke() == false { return false }
            let accepted = IsAccepting && queue.Writer.TryWrite(QueuedFrame(body, true, false, onFlushed))
            let _ = CompleteQueueLocked(nil)
            return accepted
        }
    }

    private func CompleteQueue(error Exception?) bool {
        lock sendGate {
            return CompleteQueueLocked(error)
        }
    }

    private func CompleteQueueLocked(error Exception?) bool {
        Volatile.Write(ref admissionSealed, true)
        return queue.Writer.TryComplete(error)
    }

    private func SealForReliableEncodeFailure(error Exception) {
        lock sendGate {
            Volatile.Write(ref reliableEncodeFailed, true)
            let _ = CompleteQueueLocked(error)
        }
    }

    private async func RunAsync(cancellationToken CancellationToken) Task {
        try {
            var context IDisposable?
            try {
                context = enterContext?.Invoke()
            } catch (error Exception) {
                HandleFailure(error, cancellationToken)
                rethrow
            }
            using let _ = context
            try {
                await DrainAsync(cancellationToken).ConfigureAwait(false)
            } catch (error Exception) {
                HandleFailure(error, cancellationToken)
                rethrow
            }
            StopAndDiscard(nil)
        } catch (error Exception) {
            PublishEnd(error)
            rethrow
        }
        PublishEnd(nil)
    }

    private func PublishEnd(failure Exception?) {
        // Publish the outcome before waking any deadline waiter; the owning scope joins separately.
        Volatile.Write(ref terminal, OutboundWriterEnd(completionClock.GetTimestamp(), failure))
        ended.SetResult()
    }

    private func HandleFailure(error Exception, cancellationToken CancellationToken) {
        if error is OperationCanceledException && cancellationToken.IsCancellationRequested {
            StopAndDiscard(nil)
            return
        }
        StopAndDiscard(error)
        try {
            onFatal(error)
        } catch (callbackFault Exception) {
            throw AggregateException(error, callbackFault)
        }
    }

    private async func DrainAsync(cancellationToken CancellationToken) Task {
        while await queue.Reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false) {
            var wrote = false
            var finalFrame = false
            var fatalEncodeFailure IOException? = nil
            var onFlushed Action? = nil
            for i in 0 ... Limits.MaxFramesPerWriteWake {
                if Volatile.Read(in stopping) != 0 { return }
                if !queue.Reader.TryRead(out let frame) { break }
                if Volatile.Read(in stopping) != 0 { return }
                cancellationToken.ThrowIfCancellationRequested()
                let (encoded, encodeFailure) = TryEncode(frame.Body, cancellationToken)
                cancellationToken.ThrowIfCancellationRequested()
                if let bytes = encoded {
                    await sink.WriteFrameAsync(bytes, cancellationToken).ConfigureAwait(false)
                    wrote = true
                    onFlushed = frame.OnFlushed
                }
                if let failure = encodeFailure {
                    if !frame.BestEffort {
                        let message = frame.IsFinal ? "The final frame could not be encoded." : "An outbound frame could not be encoded."
                        fatalEncodeFailure = IOException(message, failure)
                        SealForReliableEncodeFailure(fatalEncodeFailure)
                        break
                    }
                    if let report = reportBestEffortFailure {
                        try { report(failure) } catch (Exception) {}
                    } else {
                        DeliveryDiagnostics.Report("Galaxy.Base.Protocol.OutboundFrameWriter", failure)
                    }
                }
                if frame.IsFinal {
                    finalFrame = true
                    break
                }
                if onFlushed != nil { break }
            }
            if wrote && Volatile.Read(in stopping) == 0 {
                await sink.FlushAsync(cancellationToken).ConfigureAwait(false)
                onFlushed?.Invoke()
            }
            if let failure = fatalEncodeFailure { throw failure }
            if finalFrame { return }
        }
    }

    private func TryEncode(body ReadOnlyMemory[uint8], cancellationToken CancellationToken)
                          (ReadOnlyMemory[uint8]?, Exception?) {
        try {
            return (encoder.Encode(body), nil)
        } catch (error Exception) {
            if error is OperationCanceledException && cancellationToken.IsCancellationRequested { rethrow }
            return (nil, error)
        }
    }

    private func StopAndDiscard(error Exception?) {
        Volatile.Write(ref stopping, 1)
        let _ = CompleteQueue(error)
        while queue.Reader.TryRead(out _) {}
    }
}
