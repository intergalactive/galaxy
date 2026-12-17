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
    private let input PipeReader
    private let codec IFrameCodec
    private let sink IOutboundFrameSink
    private let tasks OwnedTaskScope
    private let timeProvider TimeProvider
    private let closeTransport Action
    private let budget RetainedBytesBudget
    private let admission ContentAdmission?
    private let tryAcceptResponse Func[JsonElement, bool]?
    private let drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var activeHandlers int32 = 1 // The reader holds one slot until clean EOF.
    private var writer OutboundFrameWriter?
    private var started int32

    // The owner supplies a prompt transport close/abort callback. The reader
    // and writer queue are owned by this connection for the duration of RunAsync.
    public init(input PipeReader, framing FramingKind, sink IOutboundFrameSink, tasks OwnedTaskScope,
                timeProvider TimeProvider, closeTransport Action, budget RetainedBytesBudget? = nil,
                tryAcceptResponse Func[JsonElement, bool]? = nil,
                maxNdjsonLineBytes int32 = Limits.MaxNdjsonLineBytes) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(tasks)
        ArgumentNullException.ThrowIfNull(timeProvider)
        ArgumentNullException.ThrowIfNull(closeTransport)
        this.input = input
        this.sink = sink
        this.tasks = tasks
        this.timeProvider = timeProvider
        this.closeTransport = closeTransport
        this.budget = budget ?? RetainedBytesBudget()
        this.tryAcceptResponse = tryAcceptResponse
        if framing == FramingKind.ContentLength {
            let content = ContentAdmission(this.budget)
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
                        DispatchFrame(frame, dispatch, lifetime.Token)
                    }
                    case _ is DrainedFrame {
                        let source = admission!!
                        if let failure = source.TakeFailure() {
                            let message = source.Unsupported ? "MessagePack bodies are not supported." : nil
                            SendFailure(failure, message)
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

    private func DispatchFrame(frame Frame, dispatch Action[InboundJsonRpcMessage, CancellationToken],
                               cancellationToken CancellationToken) {
        var lease = admission != nil ? admission.TakeLease() : budget.TryReserve(frame.WireLength)
        if lease == nil {
            let refused = RejectedRpcEnvelope()
            refused.Feed(ReadOnlySequence[uint8](frame.Body), true)
            if let failure = refused.Failure() { SendFailure(failure) }
            return
        }
        try {
            let classification = JsonRpcClassifier.Classify(frame.Body, tryAcceptResponse)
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
                try { dispatch(owned, cancellationToken) }
                catch (Exception) {
                    owned.Dispose()
                    rethrow
                }
            } else {
                switch classification {
                    case error is ParseError { SendFailure(error.Failure) }
                    case error is InvalidRequest { SendFailure(error.Failure) }
                    default { }
                }
            }
        } finally {
            lease?.Dispose()
        }
    }

    private class ContentAdmission : IContentLengthAdmission, IDisposable {
        private let budget RetainedBytesBudget
        private var lease IDisposable?
        private var rejected RejectedRpcEnvelope?
        internal prop Unsupported bool

        internal init(budget RetainedBytesBudget) { this.budget = budget }

        public func TryBuffer(encoding FrameEncoding, wireLength int64) bool {
            Unsupported = encoding != FrameEncoding.Json
            if Unsupported { return false }
            lease = budget.TryReserve(wireLength)
            if lease != nil { return true }
            rejected = RejectedRpcEnvelope()
            return false
        }

        public func OnDrainedChunk(chunk ReadOnlySequence[uint8], isFinal bool) {
            rejected?.Feed(chunk, isFinal)
        }

        internal func TakeLease() IDisposable? {
            let held = lease
            lease = nil
            return held
        }

        internal func TakeFailure() JsonRpcFailure? {
            if Unsupported {
                return JsonRpcFailure(JsonRpcClassifier.ParseErrorCode, default(JsonElement))
            }
            let scanner = rejected
            rejected = nil
            return scanner?.Failure()
        }

        public func Dispose() {
            TakeLease()?.Dispose()
            rejected = nil
        }
    }

    private func SendFailure(failure JsonRpcFailure, message string? = nil) {
        let text = message ?? (switch failure.Code {
            case RetainedBytesBudget.RejectionCode: RetainedBytesBudget.RejectionMessage
            case JsonRpcClassifier.InvalidRequestCode: "Invalid Request"
            default: "Parse error"
        })
        let _ = TrySend(ErrorResponse(failure.Code, text, failure.Id))
    }

    private func ErrorResponse(code int32, message string, id JsonElement) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(buffer)
        json.WriteStartObject()
        json.WriteString("jsonrpc", "2.0")
        json.WritePropertyName("id")
        if id.ValueKind == JsonValueKind.Undefined { json.WriteNullValue() }
        else { id.WriteTo(json) }
        json.WriteStartObject("error")
        json.WriteNumber("code", code)
        json.WriteString("message", message)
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
