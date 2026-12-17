package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import System
import System.Buffers
import System.IO.Pipelines
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public class InboundJsonRpcMessage : IDisposable {
    private var message JsonRpcMessage?
    private let lease IDisposable
    private let onFinished Action

    public prop Classification JsonRpcClassification

    internal init(classification JsonRpcClassification, message JsonRpcMessage, lease IDisposable, onFinished Action) {
        Classification = classification
        this.message = message
        this.lease = lease
        this.onFinished = onFinished
    }

    public func Dispose() {
        if let owned = Interlocked.Exchange[JsonRpcMessage?](ref message, nil) {
            try { owned.Dispose() }
            finally {
                lease.Dispose()
                onFinished()
            }
        }
    }
}

public class FramedJsonRpcConnection {
    private const DefaultReplyHeadroomBytes int64 = Limits.MaxRetainedRequestBytesPerConnection / 16

    private data class RefusalEnvelope(Prefix ReadOnlyMemory[uint8], Suffix ReadOnlyMemory[uint8])

    shared {
        private let refusalEnvelope RefusalEnvelope = CreateRefusalEnvelope()

        private func CreateRefusalEnvelope() RefusalEnvelope {
            let buffer = ArrayBufferWriter[uint8]()
            using let json = Utf8JsonWriter(buffer)
            WriteErrorStart(json)
            let start = int32(json.BytesCommitted) + json.BytesPending
            json.WriteNullValue()
            let end = int32(json.BytesCommitted) + json.BytesPending
            WriteErrorEnd(json, RetainedBytesBudget.RejectionCode, RetainedBytesBudget.RejectionMessage)
            json.Flush()
            return RefusalEnvelope(buffer.WrittenMemory.Slice(0, start), buffer.WrittenMemory.Slice(end))
        }

        private func WriteErrorStart(json Utf8JsonWriter) {
            json.WriteStartObject()
            json.WriteString("jsonrpc", "2.0")
            json.WritePropertyName("id")
        }

        private func WriteErrorEnd(json Utf8JsonWriter, code int32, message string) {
            json.WriteStartObject("error")
            json.WriteNumber("code", code)
            json.WriteString("message", message)
            json.WriteEndObject()
            json.WriteEndObject()
        }
    }

    private let input PipeReader
    private let codec IFrameCodec
    private let sink IOutboundFrameSink
    private let tasks OwnedTaskScope
    private let timeProvider TimeProvider
    private let closeTransport Action
    private let budget RetainedBytesBudget
    private let replyHeadroomBytes int64
    private let admission ContentAdmission?
    private let tryAcceptResponse Func[JsonElement, bool]?
    private let failUnbufferedResponse Action[JsonElement]?
    private let drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var activeHandlers int32 = 1 // The reader holds one slot until clean EOF.
    private var writer OutboundFrameWriter?
    private var refusalFlushed Task[bool]?
    private var started int32

    // Both response hooks are nonblocking. If a valid reply could not be retained,
    // failUnbufferedResponse must atomically match and fail its pending call, or
    // ignore it if unmatched. It borrows the ID; tryAcceptResponse has not run.
    public init(input PipeReader, framing FramingKind, sink IOutboundFrameSink, tasks OwnedTaskScope,
                timeProvider TimeProvider, closeTransport Action, budget RetainedBytesBudget? = nil,
                tryAcceptResponse Func[JsonElement, bool]? = nil,
                maxNdjsonLineBytes int32 = Limits.MaxNdjsonLineBytes,
                failUnbufferedResponse Action[JsonElement]? = nil) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(tasks)
        ArgumentNullException.ThrowIfNull(timeProvider)
        ArgumentNullException.ThrowIfNull(closeTransport)
        if (tryAcceptResponse == nil) != (failUnbufferedResponse == nil) {
            throw ArgumentException("Supply both response hooks or neither.", nameof(failUnbufferedResponse))
        }
        this.input = input
        this.sink = sink
        this.tasks = tasks
        this.timeProvider = timeProvider
        this.closeTransport = closeTransport
        this.budget = budget ?? RetainedBytesBudget()
        this.tryAcceptResponse = tryAcceptResponse
        this.failUnbufferedResponse = failUnbufferedResponse
        replyHeadroomBytes = tryAcceptResponse != nil ?
            Math.Min(DefaultReplyHeadroomBytes, this.budget.Capacity / 2L) : 0L
        if framing == FramingKind.ContentLength {
            let content = ContentAdmission(this.budget, replyHeadroomBytes)
            admission = content
            codec = ContentLengthCodec(input, content)
        } else if framing == FramingKind.Ndjson {
            codec = NdjsonCodec(input, maxNdjsonLineBytes)
        } else {
            throw ArgumentOutOfRangeException(nameof(framing))
        }
    }

    public func TrySend(body ReadOnlyMemory[uint8]) bool ->
        Volatile.Read[OutboundFrameWriter?](in writer)?.TryEnqueue(body) ?? false

    // Dispatch admits or schedules work without waiting for a handler. It
    // takes ownership of the message and disposes it when that work finishes.
    public func RunAsync(dispatch Action[InboundJsonRpcMessage], cancellationToken CancellationToken) Task {
        ArgumentNullException.ThrowIfNull(dispatch)
        return RunCoreAsync((message, _) -> dispatch(message), cancellationToken)
    }

    // Own asynchronous handlers and dispose their admission on every outcome.
    public func RunAsync(handler Func[InboundJsonRpcMessage, CancellationToken, Task], cancellationToken CancellationToken) Task {
        ArgumentNullException.ThrowIfNull(handler)
        return RunCoreAsync((message, token) -> {
            let work Func[CancellationToken, Task] = handlerToken -> handler.Invoke(message, handlerToken)
            let handle = tasks.Spawn(work, token)
            let completion = handle.Completion
            if completion.IsCompleted {
                message.Dispose()
            } else {
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(message.Dispose)
            }
        }, cancellationToken)
    }

    private async func RunCoreAsync(dispatch Action[InboundJsonRpcMessage, CancellationToken], cancellationToken CancellationToken) Task {
        if Interlocked.Exchange(ref started, 1) != 0 { throw InvalidOperationException("The connection has already run.") }
        let lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, tasks.Token)
        try {
            let output = OutboundFrameWriter(tasks, codec, sink, _ -> input.CancelPendingRead(), lifetime.Token)
            Volatile.Write[OutboundFrameWriter?](ref writer, output)
            for {
                let result = await codec.ReadNextAsync(lifetime.Token).ConfigureAwait(false)
                switch result {
                    case frame is Frame {
                        await DispatchFrameAsync(output, frame, dispatch, lifetime.Token).ConfigureAwait(false)
                    }
                    case _ is DrainedFrame {
                        let source = admission!!
                        if source.Unsupported {
                            await SendFailureAsync(output, JsonRpcFailure(JsonRpcClassifier.ParseErrorCode, default(JsonElement)),
                                lifetime.Token, "MessagePack bodies are not supported.").ConfigureAwait(false)
                        } else {
                            await FinishRejectedAsync(output, source.TakeRejected()!!, lifetime.Token).ConfigureAwait(false)
                        }
                    }
                    case error is FatalError {
                        await FinishFatalAsync(output, error.Message, lifetime.Token).ConfigureAwait(false)
                        return
                    }
                    case _ is EndOfStream {
                        await FinishEofAsync(output, lifetime.Token).ConfigureAwait(false)
                        return
                    }
                    case _ is Faulted { return }
                }
            }
        } finally {
            let output = Interlocked.Exchange[OutboundFrameWriter?](ref writer, nil)
            let _ = output?.Complete()
            admission?.Dispose()
            try {
                closeTransport()
            } finally {
                try { input.Complete() }
                finally { Cancel(lifetime) }
            }
        }
    }

    private async func FinishEofAsync(output OutboundFrameWriter, cancellationToken CancellationToken) Task {
        HandlerFinished()
        using let deadline = CancellationTokenSource(Limits.RequestDrainTimeout, timeProvider)
        using let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        try {
            let first = await Task.WhenAny(drained.Task, output.Completion).WaitAsync(wait.Token).ConfigureAwait(false)
            await first.ConfigureAwait(false)
            let _ = output.Complete()
            await output.Completion.WaitAsync(wait.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !deadline.IsCancellationRequested || cancellationToken.IsCancellationRequested { rethrow }
        }
    }

    private func HandlerFinished() {
        if Interlocked.Decrement(ref activeHandlers) == 0 { let _ = drained.TrySetResult() }
    }

    private async func FinishFatalAsync(output OutboundFrameWriter, message string, cancellationToken CancellationToken) Task {
        using let deadline = CancellationTokenSource(Limits.ParseErrorAndPostShutdownFlushTimeout, timeProvider)
        using let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        Volatile.Write[OutboundFrameWriter?](ref writer, nil)
        let _ = output.CompleteWithFinalFrame(ErrorResponse(JsonRpcClassifier.ParseErrorCode, message, default(JsonElement)))
        try {
            await output.Completion.WaitAsync(wait.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !deadline.IsCancellationRequested || cancellationToken.IsCancellationRequested { rethrow }
        }
    }

    private async func DispatchFrameAsync(output OutboundFrameWriter, frame Frame,
                                          dispatch Action[InboundJsonRpcMessage, CancellationToken],
                                          cancellationToken CancellationToken) ValueTask {
        let reservation = admission != nil ? admission.TakeReservation() :
            BufferReservation.TryReserve(frame.WireLength, budget, replyHeadroomBytes)
        var lease = reservation?.Lease
        try {
            let kind = JsonRpcClassifier.Inspect(frame.Body, out let id)
            if reservation == nil || (reservation.ReplyOnly && kind == EnvelopeKind.Request) {
                await RejectBufferedAsync(output, kind, id, cancellationToken).ConfigureAwait(false)
                return
            }
            if reservation.ReplyOnly && kind == EnvelopeKind.Notification { return }
            let classification = JsonRpcClassifier.Classify(frame.Body, kind, tryAcceptResponse)
            let message JsonRpcMessage? = switch classification {
                case request is Request: request.Message
                case notification is Notification: notification.Message
                case response is Response: response.Message
                case response is ErrorResponse: response.Message
                default: nil
            }
            if let accepted = message {
                let owned = InboundJsonRpcMessage(classification, accepted, reservation.Lease, HandlerFinished)
                let _ = Interlocked.Increment(ref activeHandlers)
                lease = nil
                try { dispatch.Invoke(owned, cancellationToken) }
                catch (Exception) {
                    owned.Dispose()
                    rethrow
                }
            } else {
                switch classification {
                    case error is ParseError {
                        await SendFailureAsync(output, error.Failure, cancellationToken).ConfigureAwait(false)
                    }
                    case error is InvalidRequest {
                        await SendFailureAsync(output, error.Failure, cancellationToken).ConfigureAwait(false)
                    }
                    default { }
                }
            }
        } finally {
            lease?.Dispose()
        }
    }

    private async func RejectBufferedAsync(output OutboundFrameWriter, kind EnvelopeKind, id ReadOnlyMemory[uint8],
                                           cancellationToken CancellationToken) ValueTask {
        switch kind {
            case EnvelopeKind.Request {
                await SendRefusalAsync(output, () -> BufferedRefusal(id), cancellationToken).ConfigureAwait(false)
            }
            case EnvelopeKind.Response or EnvelopeKind.ErrorResponse {
                if !id.IsEmpty {
                    if let fail = failUnbufferedResponse {
                        using let token = JsonRpcClassifier.OpenInspectedId(id)
                        fail.Invoke(token.RootElement)
                    }
                }
            }
            case EnvelopeKind.Malformed {
                await SendFailureAsync(output, JsonRpcFailure(JsonRpcClassifier.ParseErrorCode, default(JsonElement)),
                    cancellationToken).ConfigureAwait(false)
            }
            case EnvelopeKind.Invalid {
                await SendFailureAsync(output, JsonRpcFailure(JsonRpcClassifier.InvalidRequestCode, default(JsonElement)),
                    cancellationToken).ConfigureAwait(false)
            }
            default { }
        }
    }

    private func BufferedRefusal(validatedId ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
        // Inspect validated this scalar in the full envelope. Copy it into the
        // owned reply rather than passing it through the writer's string limit.
        let start = refusalEnvelope.Prefix.Length
        let end = start + validatedId.Length
        let bytes = [end + refusalEnvelope.Suffix.Length]uint8
        refusalEnvelope.Prefix.Span.CopyTo(bytes.AsSpan())
        validatedId.Span.CopyTo(bytes.AsSpan(start))
        JsonRpcClassifier.RepairInspectedIdInPlace(bytes, start, validatedId.Length)
        refusalEnvelope.Suffix.Span.CopyTo(bytes.AsSpan(end))
        return ReadOnlyMemory[uint8](bytes)
    }

    private async func FinishRejectedAsync(output OutboundFrameWriter, scanner RejectedRpcEnvelope,
                                           cancellationToken CancellationToken) ValueTask {
        if let failure = scanner.Failure() {
            await SendFailureAsync(output, failure, cancellationToken).ConfigureAwait(false)
        } else if failUnbufferedResponse != nil && scanner.TryGetResponseId(out let id) {
            failUnbufferedResponse.Invoke(id)
        }
    }

    private data class BufferReservation(Lease IDisposable, ReplyOnly bool) {
        shared {
            internal func TryReserve(wireLength int64, budget RetainedBytesBudget,
                                     replyHeadroomBytes int64) BufferReservation? {
                if let lease = budget.TryReserve(wireLength, replyHeadroomBytes) { return BufferReservation(lease, false) }
                if replyHeadroomBytes != 0L {
                    if let lease = budget.TryReserve(wireLength) { return BufferReservation(lease, true) }
                }
                return nil
            }
        }
    }

    private class ContentAdmission : IContentLengthAdmission, IDisposable {
        private let budget RetainedBytesBudget
        private let replyHeadroomBytes int64
        private var reservation BufferReservation?
        private var rejected RejectedRpcEnvelope?
        internal prop Unsupported bool

        internal init(budget RetainedBytesBudget, replyHeadroomBytes int64) {
            this.budget = budget
            this.replyHeadroomBytes = replyHeadroomBytes
        }

        public func TryBuffer(encoding FrameEncoding, wireLength int64) bool {
            Unsupported = encoding != FrameEncoding.Json
            if Unsupported { return false }
            reservation = BufferReservation.TryReserve(wireLength, budget, replyHeadroomBytes)
            if reservation != nil { return true }
            rejected = RejectedRpcEnvelope()
            return false
        }

        public func OnDrainedChunk(chunk ReadOnlySequence[uint8], isFinal bool) {
            rejected?.Feed(chunk, isFinal)
        }

        internal func TakeReservation() BufferReservation? {
            let held = reservation
            reservation = nil
            return held
        }

        internal func TakeRejected() RejectedRpcEnvelope? {
            let scanner = rejected
            rejected = nil
            return scanner
        }

        public func Dispose() {
            TakeReservation()?.Lease.Dispose()
            rejected = nil
        }
    }

    private func SendFailureAsync(output OutboundFrameWriter, failure JsonRpcFailure,
                                  cancellationToken CancellationToken, message string? = nil) ValueTask {
        let text = message ?? (switch failure.Code {
            case RetainedBytesBudget.RejectionCode: RetainedBytesBudget.RejectionMessage
            case JsonRpcClassifier.InvalidRequestCode: "Invalid Request"
            default: "Parse error"
        })
        return SendRefusalAsync(output, () -> ErrorResponse(failure.Code, text, failure.Id), cancellationToken)
    }

    // Only the reader produces admission/framing refusals. It can still read
    // and settle replies until it reaches another refusal that needs this slot.
    private async func SendRefusalAsync(output OutboundFrameWriter, build Func[ReadOnlyMemory[uint8]],
                                        cancellationToken CancellationToken) ValueTask {
        if let pending = refusalFlushed {
            if !await pending.WaitAsync(cancellationToken).ConfigureAwait(false) {
                await output.Completion.WaitAsync(cancellationToken).ConfigureAwait(false)
                throw InvalidOperationException("The writer closed before flushing the refusal.")
            }
        }
        cancellationToken.ThrowIfCancellationRequested()
        if let receipt = output.TryEnqueueTracked(build.Invoke()) {
            refusalFlushed = receipt
        } else {
            await output.Completion.WaitAsync(cancellationToken).ConfigureAwait(false)
            throw InvalidOperationException("The writer closed before accepting the refusal.")
        }
    }

    private func ErrorResponse(code int32, message string, id JsonElement) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(buffer)
        WriteErrorStart(json)
        if id.ValueKind == JsonValueKind.Undefined { json.WriteNullValue() }
        else { id.WriteTo(json) }
        WriteErrorEnd(json, code, message)
        json.Flush()
        return buffer.WrittenMemory
    }

    private func Cancel(source CancellationTokenSource) {
        let cancellation = source.CancelAsync()
        cancellation.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            let _ = cancellation.Exception
            source.Dispose()
        })
    }
}
