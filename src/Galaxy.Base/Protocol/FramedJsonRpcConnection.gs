package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Strings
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
    private data class RefusalEnvelope(Prefix ReadOnlyMemory[uint8], Suffix ReadOnlyMemory[uint8])
    private data struct DecodedRejection(Kind EnvelopeKind, Id JsonRpcIdToken, Limit FatalLimit?)
    private enum ReadAction {
        ContinueReading;
        Reject(Rejection DecodedRejection);
        UnsupportedEncoding;
        Fault(Message string);
        Eof;
        Stop
    }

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
    private let admission ConnectionAdmission
    private let tryAcceptResponse Func[JsonRpcIdToken, bool]?
    private let failUnbufferedResponse Action[JsonRpcIdToken]?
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
                tryAcceptResponse Func[JsonRpcIdToken, bool]? = nil,
                maxNdjsonLineBytes int32 = Limits.MaxNdjsonLineBytes,
                failUnbufferedResponse Action[JsonRpcIdToken]? = nil,
                retainedControlBytes int32 = Limits.MaxRetainedControlBytesPerConnection) {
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
        this.tryAcceptResponse = tryAcceptResponse
        this.failUnbufferedResponse = failUnbufferedResponse
        admission = ConnectionAdmission(budget ?? RetainedBytesBudget(), RetainedBytesBudget(retainedControlBytes))
        codec = switch framing {
            case FramingKind.ContentLength: ContentLengthCodec(input, admission)
            case FramingKind.Ndjson: NdjsonCodec(input, admission, maxNdjsonLineBytes)
            default: throw ArgumentOutOfRangeException(nameof(framing))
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
            HandlerCompletion(message, tasks.Spawn(work, token)).ReleaseWhenComplete()
        }, cancellationToken)
    }

    private class HandlerCompletion {
        private let message InboundJsonRpcMessage
        private let work OwnedTaskHandle

        internal init(message InboundJsonRpcMessage, work OwnedTaskHandle) {
            this.message = message
            this.work = work
        }

        internal func ReleaseWhenComplete() {
            let completion = work.Completion
            if completion.IsCompleted {
                message.Dispose()
            } else {
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(message.Dispose)
            }
        }
    }

    private func RunCoreAsync(dispatch Action[InboundJsonRpcMessage, CancellationToken], cancellationToken CancellationToken) Task {
        if Interlocked.Exchange(ref started, 1) != 0 { throw InvalidOperationException("The connection has already run.") }
        let lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, tasks.Token)
        var output OutboundFrameWriter
        try {
            output = OutboundFrameWriter(tasks, codec, sink, OnWriterFault, lifetime.Token)
        } catch (Exception) {
            CloseConnection(lifetime)
            rethrow
        }
        Volatile.Write[OutboundFrameWriter?](ref writer, output)
        return CloseAfterAsync(ReadLoopAsync(output, dispatch, lifetime.Token), lifetime)
    }

    private func OnWriterFault(failure Exception) {
        let _ = drained.TrySetResult()
        input.CancelPendingRead()
    }

    private async func ReadLoopAsync(output OutboundFrameWriter, dispatch Action[InboundJsonRpcMessage, CancellationToken],
                                     cancellationToken CancellationToken) Task {
        for {
            let action = DispatchRead(await codec.ReadNextAsync(cancellationToken).ConfigureAwait(false),
                dispatch, cancellationToken)
            switch action {
                case _ is ContinueReading {}
                case rejected is Reject {
                    if let limit = rejected.Rejection.Limit {
                        await FinishLimitAsync(output, limit, cancellationToken).ConfigureAwait(false)
                        return
                    }
                    await FinishRejectedAsync(output, rejected.Rejection, cancellationToken).ConfigureAwait(false)
                }
                case _ is UnsupportedEncoding {
                    await SendFailureAsync(output, JsonRpcClassifier.ParseErrorCode,
                        cancellationToken, "MessagePack bodies are not supported.").ConfigureAwait(false)
                }
                case error is Fault {
                    await FinishFatalAsync(output, ErrorResponse(JsonRpcClassifier.ParseErrorCode, error.Message),
                        Limits.ParseErrorAndPostShutdownFlushTimeout, cancellationToken).ConfigureAwait(false)
                    return
                }
                case _ is Eof {
                    await FinishEofAsync(output, cancellationToken).ConfigureAwait(false)
                    return
                }
                case _ is Stop { return }
            }
        }
    }

    // Keep the staging body out of asynchronous error writes, including refusals.
    private func DispatchRead(result FrameReadResult, dispatch Action[InboundJsonRpcMessage, CancellationToken],
                              cancellationToken CancellationToken) ReadAction {
        switch result {
            case frame is Frame {
                if let rejection = DispatchFrame(frame, dispatch, cancellationToken) { return Reject(rejection) }
                return ContinueReading{}
            }
            case _ is DrainedFrame {
                return admission.Unsupported ? UnsupportedEncoding{} : Reject(admission.TakeRejection())
            }
            case error is FatalError { return Fault(error.Message) }
            case _ is EndOfStream { return Eof{} }
            case _ is Faulted { return Stop{} }
        }
    }

    private async func CloseAfterAsync(read Task, lifetime CancellationTokenSource) Task {
        try {
            await read.ConfigureAwait(false)
        } finally {
            CloseConnection(lifetime)
        }
    }

    private func CloseConnection(lifetime CancellationTokenSource) {
        let output = Interlocked.Exchange[OutboundFrameWriter?](ref writer, nil)
        let _ = output?.Complete()
        admission.Dispose()
        try {
            closeTransport()
        } finally {
            try { input.Complete() }
            finally { Cancel(lifetime) }
        }
    }

    private func FinishEofAsync(output OutboundFrameWriter, cancellationToken CancellationToken) Task {
        HandlerFinished()
        let deadline = CancellationTokenSource(Limits.RequestDrainTimeout, timeProvider)
        let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        return ObserveDeadlineAsync(DrainEofAsync(output, wait.Token), deadline, wait, cancellationToken)
    }

    private async func DrainEofAsync(output OutboundFrameWriter, cancellationToken CancellationToken) Task {
        await drained.Task.WaitAsync(cancellationToken).ConfigureAwait(false)
        let _ = output.Complete()
        await output.WaitForCompletionAsync(cancellationToken).ConfigureAwait(false)
    }

    private func HandlerFinished() {
        if Interlocked.Decrement(ref activeHandlers) == 0 { let _ = drained.TrySetResult() }
    }

    private func FinishLimitAsync(output OutboundFrameWriter, limit FatalLimit, cancellationToken CancellationToken) Task {
        let variant = limit.LimitName == "nesting" ? 0 : 1
        let text = InterfaceStrings.Format(StringKeys.S02_021, variant)
        return FinishFatalAsync(output, ErrorResponse(limit.Failure.Code, text, limit),
            Limits.FatalLimitFlushTimeout, cancellationToken)
    }

    private func FinishFatalAsync(output OutboundFrameWriter, body ReadOnlyMemory[uint8],
                                  timeout TimeSpan, cancellationToken CancellationToken) Task {
        let deadline = CancellationTokenSource(timeout, timeProvider)
        let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        Volatile.Write[OutboundFrameWriter?](ref writer, nil)
        let _ = output.CompleteWithFinalFrame(body)
        return ObserveDeadlineAsync(output.WaitForCompletionAsync(wait.Token), deadline, wait, cancellationToken)
    }

    private async func ObserveDeadlineAsync(operation Task, deadline CancellationTokenSource,
                                            wait CancellationTokenSource, caller CancellationToken) Task {
        try {
            await operation.ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !deadline.IsCancellationRequested || caller.IsCancellationRequested { rethrow }
        } finally {
            wait.Dispose()
            deadline.Dispose()
        }
    }

    private func DispatchFrame(frame Frame,
                               dispatch Action[InboundJsonRpcMessage, CancellationToken],
                               cancellationToken CancellationToken) DecodedRejection? {
        let inspection = JsonRpcClassifier.Inspect(frame.Body)
        let kind = inspection.Kind
        switch kind {
            case EnvelopeKind.DepthLimit {
                return DecodedRejection(kind, default(JsonRpcIdToken), JsonRpcClassifier.DepthLimit as FatalLimit)
            }
            case EnvelopeKind.IdLimit {
                return DecodedRejection(kind, default(JsonRpcIdToken), JsonRpcClassifier.IdLimit as FatalLimit)
            }
            case EnvelopeKind.Malformed or EnvelopeKind.Invalid {
                return DecodedRejection(kind, default(JsonRpcIdToken), nil)
            }
            case EnvelopeKind.Unknown { return nil }
            default { }
        }
        var lease = admission.TryReserve(kind, frame.WireLength)
        if lease == nil {
            let id = ReadOnlyMemory[uint8](frame.Body.Slice(inspection.IdStart, inspection.IdLength).ToArray())
            return DecodedRejection(kind, JsonRpcIdToken(inspection.IdType, id), nil)
        }
        try {
            let classification = JsonRpcClassifier.Classify(frame.Body, inspection, tryAcceptResponse)
            let message JsonRpcMessage? = switch classification {
                case request is Request: request.Message
                case notification is Notification: notification.Message
                case response is Response: response.Message
                case response is ErrorResponse: response.Message
                default: nil
            }
            if let accepted = message {
                let owned = InboundJsonRpcMessage(classification, accepted, lease, HandlerFinished)
                let _ = Interlocked.Increment(ref activeHandlers)
                lease = nil
                try { dispatch.Invoke(owned, cancellationToken) }
                catch (Exception) {
                    owned.Dispose()
                    rethrow
                }
            } else {
                switch classification {
                    case _ is ParseError {
                        return DecodedRejection(EnvelopeKind.Malformed, default(JsonRpcIdToken), nil)
                    }
                    default { }
                }
            }
            return nil
        } finally {
            lease?.Dispose()
        }
    }

    private func FinishRejectedAsync(output OutboundFrameWriter, rejected DecodedRejection,
                                     cancellationToken CancellationToken) ValueTask {
        switch rejected.Kind {
            case EnvelopeKind.Request {
                let id = rejected.Id.RawUtf8
                return SendRefusalAsync(output, () -> BufferedRefusal(id), cancellationToken)
            }
            case EnvelopeKind.Response or EnvelopeKind.ErrorResponse {
                failUnbufferedResponse?.Invoke(rejected.Id)
            }
            case EnvelopeKind.Malformed {
                return SendFailureAsync(output, JsonRpcClassifier.ParseErrorCode, cancellationToken)
            }
            case EnvelopeKind.Invalid {
                return SendFailureAsync(output, JsonRpcClassifier.InvalidRequestCode, cancellationToken)
            }
            default { }
        }
        return ValueTask.CompletedTask
    }

    private func BufferedRefusal(validatedId ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
        // The scanner or classifier validated this token in the full envelope.
        let start = refusalEnvelope.Prefix.Length
        let end = start + validatedId.Length
        let bytes = [end + refusalEnvelope.Suffix.Length]uint8
        refusalEnvelope.Prefix.Span.CopyTo(bytes.AsSpan())
        validatedId.Span.CopyTo(bytes.AsSpan(start))
        refusalEnvelope.Suffix.Span.CopyTo(bytes.AsSpan(end))
        return ReadOnlyMemory[uint8](bytes)
    }

    private class ConnectionAdmission : INdjsonAdmission, IDisposable {
        private let requests RetainedBytesBudget
        private let control RetainedBytesBudget
        private var rejected RejectedRpcEnvelope?
        internal prop Unsupported bool

        internal init(requests RetainedBytesBudget, control RetainedBytesBudget) {
            this.requests = requests
            this.control = control
        }

        // The envelope can end with "method", "id" or "result". Stage only
        // while one of the pools could fit it, then charge the classified kind.
        public func CanStage(wireLength int64) bool ->
            Fits(requests, wireLength) || Fits(control, wireLength)

        private func Fits(pool RetainedBytesBudget, wireLength int64) bool ->
            wireLength <= pool.Capacity - pool.RetainedBytes - Limits.RetainedRequestOverheadBytes

        internal func TryReserve(kind EnvelopeKind, wireLength int64) IDisposable? ->
            (kind == EnvelopeKind.Request ? requests : control).TryReserve(wireLength)

        public func StartDrain() { rejected = RejectedRpcEnvelope() }

        public func SkipLine() { rejected = nil }

        public func TryBuffer(encoding FrameEncoding, wireLength int64) bool {
            Unsupported = encoding != FrameEncoding.Json
            if Unsupported { return false }
            if CanStage(wireLength) { return true }
            StartDrain()
            return false
        }

        public func OnDrainedChunk(chunk ReadOnlySequence[uint8], isFinal bool) {
            rejected?.Feed(chunk, isFinal)
        }

        internal func TakeRejection() DecodedRejection {
            let scanner = rejected!!
            rejected = nil
            return DecodedRejection(scanner.Kind, scanner.IdToken, scanner.Limit as FatalLimit)
        }

        public func Dispose() {
            rejected = nil
        }
    }

    private func SendFailureAsync(output OutboundFrameWriter, code int32,
                                  cancellationToken CancellationToken, message string? = nil) ValueTask {
        let text = message ?? (switch code {
            case JsonRpcClassifier.InvalidRequestCode: "Invalid Request"
            default: "Parse error"
        })
        return SendRefusalAsync(output, () -> ErrorResponse(code, text), cancellationToken)
    }

    // Only the reader produces admission/framing refusals. It can still read
    // and settle replies until it reaches another refusal that needs this slot.
    private async func SendRefusalAsync(output OutboundFrameWriter, build Func[ReadOnlyMemory[uint8]],
                                        cancellationToken CancellationToken) ValueTask {
        if let pending = refusalFlushed {
            if !await pending.WaitAsync(cancellationToken).ConfigureAwait(false) {
                await output.WaitForCompletionAsync(cancellationToken).ConfigureAwait(false)
                throw InvalidOperationException("The writer closed before flushing the refusal.")
            }
        }
        cancellationToken.ThrowIfCancellationRequested()
        if output.TryEnqueueTracked(build.Invoke(), out let receipt) {
            refusalFlushed = receipt
        } else {
            await output.WaitForCompletionAsync(cancellationToken).ConfigureAwait(false)
            throw InvalidOperationException("The writer closed before accepting the refusal.")
        }
    }

    private func ErrorResponse(code int32, message string, limit FatalLimit? = nil) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(buffer)
        WriteErrorStart(json)
        json.WriteNullValue()
        json.WriteStartObject("error")
        json.WriteNumber("code", code)
        json.WriteString("message", message)
        if let detail = limit {
            json.WriteStartObject("data")
            json.WriteString("limit", detail.LimitName)
            json.WriteNumber("max", detail.Maximum)
            json.WriteEndObject()
        }
        json.WriteEndObject()
        json.WriteEndObject()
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
