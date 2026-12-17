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
    private let lease IDisposable?

    public prop Classification JsonRpcClassification

    internal init(classification JsonRpcClassification, message JsonRpcMessage, lease IDisposable?) {
        Classification = classification
        this.message = message
        this.lease = lease
    }

    public func Dispose() {
        if let owned = Interlocked.Exchange[JsonRpcMessage?](ref message, nil) {
            try { owned.Dispose() }
            finally { lease?.Dispose() }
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
    private let tryAcceptResponse Func[JsonElement, bool]?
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
        this.codec = framing == FramingKind.Ndjson ?
            NdjsonCodec(input, maxNdjsonLineBytes) : FramingSelector.Create(framing, input)
        this.sink = sink
        this.tasks = tasks
        this.timeProvider = timeProvider
        this.closeTransport = closeTransport
        this.budget = budget ?? RetainedBytesBudget()
        this.tryAcceptResponse = tryAcceptResponse
    }

    public func TrySend(body ReadOnlyMemory[uint8]) bool ->
        Volatile.Read[OutboundFrameWriter?](in writer)?.TryEnqueue(body) ?? false

    // Dispatch admits or schedules work without waiting for a handler. It
    // takes ownership of the message and disposes it when that work finishes.
    public async func RunAsync(dispatch Action[InboundJsonRpcMessage], cancellationToken CancellationToken) Task {
        ArgumentNullException.ThrowIfNull(dispatch)
        if Interlocked.Exchange(ref started, 1) != 0 { throw InvalidOperationException("The connection has already run.") }
        let lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, tasks.Token)
        try {
            let output = OutboundFrameWriter(tasks, codec, sink, _ -> input.CancelPendingRead(), lifetime.Token)
            Volatile.Write[OutboundFrameWriter?](ref writer, output)
            for {
                let result = await codec.ReadNextAsync(lifetime.Token).ConfigureAwait(false)
                switch result {
                    case frame is Frame {
                        DispatchFrame(frame.Body, frame.Encoding, frame.WireLength, dispatch)
                    }
                    case error is FatalError {
                        await FinishFatalAsync(output, error.Message, lifetime.Token).ConfigureAwait(false)
                        return
                    }
                    default {
                        let _ = output.Complete()
                        await output.Completion.WaitAsync(lifetime.Token).ConfigureAwait(false)
                        return
                    }
                }
            }
        } finally {
            let output = Interlocked.Exchange[OutboundFrameWriter?](ref writer, nil)
            let _ = output?.Complete()
            try {
                closeTransport()
            } finally {
                try { input.Complete() }
                finally { Cancel(lifetime) }
            }
        }
    }

    private async func FinishFatalAsync(output OutboundFrameWriter, message string, cancellationToken CancellationToken) Task {
        using let deadline = CancellationTokenSource(Limits.ParseErrorAndPostShutdownFlushTimeout, timeProvider)
        using let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        Volatile.Write[OutboundFrameWriter?](ref writer, nil)
        output.CompleteWithFinalFrame(ErrorResponse(JsonRpcClassifier.ParseErrorCode, message, default(JsonElement)))
        try {
            await output.Completion.WaitAsync(wait.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !deadline.IsCancellationRequested || cancellationToken.IsCancellationRequested { rethrow }
        }
    }

    private func DispatchFrame(body ReadOnlyMemory[uint8], encoding FrameEncoding, wireLength int64,
                               dispatch Action[InboundJsonRpcMessage]) {
        if encoding != FrameEncoding.Json {
            SendError(JsonRpcClassifier.ParseErrorCode, "MessagePack bodies are not supported.", default(JsonElement))
            return
        }
        let classification = JsonRpcClassifier.Classify(body, tryAcceptResponse)
        switch classification {
            case request is Request {
                let lease = budget.TryReserve(wireLength)
                if lease == nil {
                    using let rejected = request.Message
                    SendError(RetainedBytesBudget.RejectionCode, RetainedBytesBudget.RejectionMessage, rejected.Id)
                    return
                }
                Dispatch(dispatch, classification, request.Message, lease)
            }
            case notification is Notification { Dispatch(dispatch, classification, notification.Message, nil) }
            case response is Response { Dispatch(dispatch, classification, response.Message, nil) }
            case response is ErrorResponse { Dispatch(dispatch, classification, response.Message, nil) }
            case error is ParseError { SendError(error.Failure.Code, "Parse error", error.Failure.Id) }
            case error is InvalidRequest { SendError(error.Failure.Code, "Invalid Request", error.Failure.Id) }
            case _ is Unknown { }
        }
    }

    private func Dispatch(dispatch Action[InboundJsonRpcMessage], classification JsonRpcClassification,
                          message JsonRpcMessage, lease IDisposable?) {
        let owned = InboundJsonRpcMessage(classification, message, lease)
        try { dispatch(owned) }
        catch (Exception) {
            owned.Dispose()
            rethrow
        }
    }

    private func SendError(code int32, message string, id JsonElement) {
        let _ = TrySend(ErrorResponse(code, message, id))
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
