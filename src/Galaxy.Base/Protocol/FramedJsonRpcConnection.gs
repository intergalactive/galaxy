package Galaxy.Base.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Strings
import System
import System.Buffers
import System.Collections.Generic
import System.IO.Pipelines
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime.Core")

public class InboundJsonRpcMessage : IDisposable {
    private var message JsonRpcMessage?
    private let lease IDisposable?
    private let onFinished Action[InboundJsonRpcMessage]
    internal let PendingReply LinkedListNode[(JsonValueKind, string)]?

    public prop Classification JsonRpcClassification

    internal init(classification JsonRpcClassification, message JsonRpcMessage, lease IDisposable?,
        onFinished Action[InboundJsonRpcMessage], pendingReply LinkedListNode[(JsonValueKind, string)]?) {
        Classification = classification
        this.message = message
        this.lease = lease
        this.onFinished = onFinished
        PendingReply = pendingReply
    }

    public func Dispose() {
        if let owned = Interlocked.Exchange[JsonRpcMessage?](ref message, nil) {
            try { owned.Dispose() }
            finally {
                lease?.Dispose()
                onFinished(this)
            }
        }
    }
}

public class FramedJsonRpcConnection {
    private data class RefusalEnvelope(Prefix ReadOnlyMemory[uint8], Suffix ReadOnlyMemory[uint8])
    private data struct DecodedRejection(Kind EnvelopeKind, Id JsonRpcIdToken, Limit FatalLimit?, OverCap bool = false)
    private enum ReadAction {
        ContinueReading;
        Reject(Rejection DecodedRejection);
        UnsupportedEncoding;
        Fault(Message string);
        Eof;
        Stop
    }

    shared {
        internal const DuplicateInFlightMessage string = "Duplicate in-flight request id"
        private let refusalEnvelope RefusalEnvelope = CreateRefusalEnvelope(RetainedBytesBudget.RejectionCode,
            RetainedBytesBudget.RejectionMessage)
        private let duplicateEnvelope RefusalEnvelope = CreateRefusalEnvelope(JsonRpcClassifier.InvalidRequestCode,
            DuplicateInFlightMessage)

        private func CreateRefusalEnvelope(code int32, message string) RefusalEnvelope {
            let buffer = ArrayBufferWriter[uint8]()
            using let json = Utf8JsonWriter(buffer)
            WriteErrorStart(json)
            let start = int32(json.BytesCommitted) + json.BytesPending
            json.WriteNullValue()
            let end = int32(json.BytesCommitted) + json.BytesPending
            WriteErrorEnd(json, code, message)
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
    private let failOversizedResponse Action[JsonRpcIdToken, int32]?
    private let drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var activeHandlers int32 = 1 // The reader holds one slot until clean EOF.
    private let repliesDrained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private let replyGate object = Object()
    private let pendingReplies Dictionary[(JsonValueKind, string), LinkedList[(JsonValueKind, string)]] =
        Dictionary[(JsonValueKind, string), LinkedList[(JsonValueKind, string)]]()
    private var activeReplies int32 = 1 // The reader holds one slot until a fatal drain.
    private var writer OutboundFrameWriter?
    private var started int32

    // The response hooks borrow the ID and are nonblocking. The failure hook
    // settles an oversized response after its one-time claim succeeds.
    public convenience init(input PipeReader, framing FramingKind, sink IOutboundFrameSink, tasks OwnedTaskScope,
                timeProvider TimeProvider, closeTransport Action, budget RetainedBytesBudget? = nil,
                tryAcceptResponse Func[JsonRpcIdToken, bool]? = nil,
                maxNdjsonLineBytes int32 = Limits.MaxNdjsonLineBytes,
                mayAcceptResponse Func[JsonRpcIdToken, bool]? = nil,
                failOversizedResponse Action[JsonRpcIdToken, int32]? = nil) {
        init(input, framing, sink, tasks, timeProvider, closeTransport, Limits.MaxContentLengthStagingBytes,
            budget, tryAcceptResponse, maxNdjsonLineBytes, mayAcceptResponse, failOversizedResponse)
    }

    internal init(input PipeReader, framing FramingKind, sink IOutboundFrameSink, tasks OwnedTaskScope,
                timeProvider TimeProvider, closeTransport Action, maxContentLengthStagingBytes int32,
                budget RetainedBytesBudget? = nil, tryAcceptResponse Func[JsonRpcIdToken, bool]? = nil,
                maxNdjsonLineBytes int32 = Limits.MaxNdjsonLineBytes,
                mayAcceptResponse Func[JsonRpcIdToken, bool]? = nil,
                failOversizedResponse Action[JsonRpcIdToken, int32]? = nil) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(sink)
        ArgumentNullException.ThrowIfNull(tasks)
        ArgumentNullException.ThrowIfNull(timeProvider)
        ArgumentNullException.ThrowIfNull(closeTransport)
        if tryAcceptResponse == nil && mayAcceptResponse != nil {
            throw ArgumentException("A response probe requires a claim hook.", nameof(mayAcceptResponse))
        }
        if (tryAcceptResponse == nil) != (failOversizedResponse == nil) {
            throw ArgumentException("A response claim requires a matching oversized-response failure hook.", nameof(failOversizedResponse))
        }
        ArgumentOutOfRangeException.ThrowIfNegative(maxContentLengthStagingBytes)
        this.input = input
        this.sink = sink
        this.tasks = tasks
        this.timeProvider = timeProvider
        this.closeTransport = closeTransport
        this.tryAcceptResponse = tryAcceptResponse
        this.failOversizedResponse = failOversizedResponse
        admission = ConnectionAdmission(budget ?? RetainedBytesBudget(),
            tryAcceptResponse == nil ? _ -> false : mayAcceptResponse, maxContentLengthStagingBytes)
        codec = switch framing {
            case FramingKind.ContentLength: ContentLengthCodec(input, admission)
            case FramingKind.Ndjson: NdjsonCodec(input, admission, maxNdjsonLineBytes)
            default: throw ArgumentOutOfRangeException(nameof(framing))
        }
    }

    public func TrySend(body ReadOnlyMemory[uint8]) bool {
        let output = Volatile.Read[OutboundFrameWriter?](in writer)
        if output == nil { return false }
        let inspection = JsonRpcClassifier.Inspect(body)
        if (inspection.Kind == EnvelopeKind.Response || inspection.Kind == EnvelopeKind.ErrorResponse) &&
            inspection.IdType != JsonTokenType.Null {
            let raw = body.Slice(inspection.IdStart, inspection.IdLength)
            if let key = InboundRequestId.Read(JsonElement.Parse(JsonSurrogateRepair.Repair(raw).Span)) {
                lock replyGate {
                    if !output.TryEnqueue(body) { return false }
                    RemovePendingReplyLocked(pendingReplies.GetValueOrDefault(key)?.First)
                    return true
                }
            }
        }
        return output.TryEnqueue(body)
    }

    // Reserve requests in the reader before processing any later cancellation.
    // Notifications, including cancellation, share the same serial worker.
    internal func RunDispatchedAsync(dispatch Action[InboundJsonRpcMessage],
        prepare Func[Notification, Action?], notify Func[InboundJsonRpcMessage, CancellationToken, Task], onReady Action[OutboundFrameWriter],
        onEof Action, isDuplicate Func[JsonRpcIdToken, bool], onFatalClose Action, cancellationToken CancellationToken) Task {
        let notifications = NotificationWorker(tasks, notify)
        return RunCoreAsync((message, token) -> {
            if let notification = message.Classification as Notification {
                notifications.Enqueue(message, token, prepare(notification))
            } else {
                dispatch.Invoke(message)
            }
        }, cancellationToken, notifications.Discard, onReady, onEof, isDuplicate, onFatalClose)
    }

    // Dispatch admits or schedules work without waiting for a handler. It
    // takes ownership, routes ordinary notifications to its serial worker,
    // and disposes the message when its work finishes.
    public func RunAsync(dispatch Action[InboundJsonRpcMessage], cancellationToken CancellationToken) Task {
        ArgumentNullException.ThrowIfNull(dispatch)
        return RunCoreAsync((message, _) -> dispatch(message), cancellationToken)
    }

    // Own asynchronous handlers and dispose their admission on every outcome.
    public func RunAsync(handler Func[InboundJsonRpcMessage, CancellationToken, Task], cancellationToken CancellationToken) Task {
        ArgumentNullException.ThrowIfNull(handler)
        let notifications = NotificationWorker(tasks, handler)
        return RunCoreAsync((message, token) -> {
            if let notification = message.Classification as Notification {
                if notification.Method != "$/cancelRequest" {
                    notifications.Enqueue(message, token)
                    return
                }
            }
            let work Func[CancellationToken, Task] = handlerToken -> handler.Invoke(message, handlerToken)
            HandlerCompletion(message, tasks.Spawn(work, token)).ReleaseWhenComplete()
        }, cancellationToken, notifications.Discard)
    }

    private class NotificationWorker {
        private data class Work(Message InboundJsonRpcMessage, Before Action?)
        private let queue Channel[Work] = Channel.CreateUnbounded[Work]()
        private let tasks OwnedTaskScope
        private let handler Func[InboundJsonRpcMessage, CancellationToken, Task]
        private var work OwnedTaskHandle?
        private var activeNotification OwnedTaskHandle?

        internal init(tasks OwnedTaskScope, handler Func[InboundJsonRpcMessage, CancellationToken, Task]) {
            this.tasks = tasks
            this.handler = handler
        }

        internal func Enqueue(message InboundJsonRpcMessage, token CancellationToken, before Action? = nil) {
            if work == nil { Start(token) }
            if !queue.Writer.TryWrite(Work(message, before)) { message.Dispose() }
        }

        private func Start(token CancellationToken) {
            let worker = tasks.Spawn(RunAsync, token)
            work = worker
            let completion = worker.Completion
            if completion.IsCompleted {
                Discard()
            } else {
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(Discard)
            }
        }

        private async func RunAsync(token CancellationToken) Task {
            while await queue.Reader.WaitToReadAsync(token).ConfigureAwait(false) {
                if queue.Reader.TryRead(out let message) {
                    await HandleNotificationAsync(message, token).ConfigureAwait(false)
                }
            }
        }

        private func StartNotification(next Work, token CancellationToken) {
            let handleNotification Func[CancellationToken, Task] = handlerToken -> {
                handlerToken.ThrowIfCancellationRequested()
                next.Before?.Invoke()
                return handler.Invoke(next.Message, handlerToken)
            }
            activeNotification = tasks.Spawn(handleNotification, token)
        }

        private async func HandleNotificationAsync(next Work, token CancellationToken) Task {
            using let message = next.Message
            token.ThrowIfCancellationRequested()
            StartNotification(next, token)
            try {
                await activeNotification!!.Completion.ConfigureAwait(false)
            } catch (Exception) {
                // The scope records handler faults; the serial worker can continue.
            } finally {
                activeNotification = nil
            }
        }

        internal func Discard() {
            let _ = queue.Writer.TryComplete()
            while queue.Reader.TryRead(out let next) { next.Message.Dispose() }
        }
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

    private func RunCoreAsync(dispatch Action[InboundJsonRpcMessage, CancellationToken], cancellationToken CancellationToken,
                              stopDispatch Action? = nil, onReady Action[OutboundFrameWriter]? = nil,
                              onEof Action? = nil, isDuplicate Func[JsonRpcIdToken, bool]? = nil, onFatalClose Action? = nil) Task {
        if Interlocked.Exchange(ref started, 1) != 0 { throw InvalidOperationException("The connection has already run.") }
        let lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, tasks.Token)
        var output OutboundFrameWriter
        try {
            output = OutboundFrameWriter(tasks, codec, sink, OnWriterFault, lifetime.Token, ReleasePendingReply)
            Volatile.Write[OutboundFrameWriter?](ref writer, output)
            onReady?.Invoke(output)
        } catch (Exception) {
            CloseConnection(lifetime, stopDispatch)
            rethrow
        }
        return CloseAfterAsync(ReadLoopAsync(output, dispatch, lifetime.Token, onEof, isDuplicate, onFatalClose), lifetime, stopDispatch)
    }

    private func OnWriterFault(failure Exception) {
        let _ = drained.TrySetResult()
        let _ = repliesDrained.TrySetResult()
        input.CancelPendingRead()
    }

    private async func ReadLoopAsync(output OutboundFrameWriter, dispatch Action[InboundJsonRpcMessage, CancellationToken],
                                     cancellationToken CancellationToken, onEof Action?,
                                     isDuplicate Func[JsonRpcIdToken, bool]?, onFatalClose Action?) Task {
        for {
            let action = DispatchRead(await codec.ReadNextAsync(cancellationToken).ConfigureAwait(false),
                dispatch, cancellationToken)
            switch action {
                case _ is ContinueReading {}
                case rejected is Reject {
                    if let limit = rejected.Rejection.Limit {
                        await FinishLimitAsync(output, limit, cancellationToken, onFatalClose).ConfigureAwait(false)
                        return
                    }
                    FinishRejected(output, rejected.Rejection, isDuplicate)
                }
                case _ is UnsupportedEncoding {
                    QueueFailure(output, JsonRpcClassifier.ParseErrorCode, "MessagePack bodies are not supported.")
                }
                case error is Fault {
                    await FinishFatalAsync(output, ErrorResponse(JsonRpcClassifier.ParseErrorCode, error.Message),
                        Limits.ParseErrorAndPostShutdownFlushTimeout, cancellationToken, onFatalClose).ConfigureAwait(false)
                    return
                }
                case _ is Eof {
                    onEof?.Invoke()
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
                admission.SkipFrame()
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

    private async func CloseAfterAsync(read Task, lifetime CancellationTokenSource, stopDispatch Action?) Task {
        try {
            await read.ConfigureAwait(false)
        } finally {
            CloseConnection(lifetime, stopDispatch)
        }
    }

    private func CloseConnection(lifetime CancellationTokenSource, stopDispatch Action?) {
        let output = Interlocked.Exchange[OutboundFrameWriter?](ref writer, nil)
        let _ = output?.Complete()
        admission.Dispose()
        stopDispatch?.Invoke()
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

    private func MessageFinished(message InboundJsonRpcMessage) {
        ReleasePendingReply(message)
        HandlerFinished()
    }

    private func TrackReply(key (JsonValueKind, string)) LinkedListNode[(JsonValueKind, string)] {
        lock replyGate {
            let _ = Interlocked.Increment(ref activeReplies)
            if !pendingReplies.TryGetValue(key, out let existing) {
                let pending = LinkedList[(JsonValueKind, string)]()
                pendingReplies.Add(key, pending)
                return pending.AddLast(key)
            }
            return existing.AddLast(key)
        }
    }

    private func ReleasePendingReply(message InboundJsonRpcMessage) {
        if let pending = message.PendingReply {
            lock replyGate { RemovePendingReplyLocked(pending) }
        }
    }

    private func RemovePendingReplyLocked(pending LinkedListNode[(JsonValueKind, string)]?) {
        if pending == nil { return }
        if let queue = pending.List {
            queue.Remove(pending)
            if queue.Count == 0 { let _ = pendingReplies.Remove(pending.Value) }
            ReleaseReplySlot()
        }
    }

    private func ReleaseReplySlot() {
        if Interlocked.Decrement(ref activeReplies) == 0 { let _ = repliesDrained.TrySetResult() }
    }

    private func FinishLimitAsync(output OutboundFrameWriter, limit FatalLimit, cancellationToken CancellationToken,
        onFatalClose Action?) Task {
        let variant = limit.LimitName == "nesting" ? 0 : 1
        let text = InterfaceStrings.Format(StringKeys.S02_021, variant)
        return FinishFatalAsync(output, ErrorResponse(limit.Failure.Code, text, limit),
            Limits.FatalLimitFlushTimeout, cancellationToken, onFatalClose)
    }

    private func FinishFatalAsync(output OutboundFrameWriter, body ReadOnlyMemory[uint8],
                                  timeout TimeSpan, cancellationToken CancellationToken, onFatalClose Action?) Task {
        onFatalClose?.Invoke()
        let deadline = CancellationTokenSource(timeout, timeProvider)
        let wait = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token)
        ReleaseReplySlot()
        return ObserveDeadlineAsync(DrainFatalAsync(output, body, wait.Token), deadline, wait, cancellationToken)
    }

    private async func DrainFatalAsync(output OutboundFrameWriter, body ReadOnlyMemory[uint8],
        cancellationToken CancellationToken) Task {
        await repliesDrained.Task.WaitAsync(cancellationToken).ConfigureAwait(false)
        cancellationToken.ThrowIfCancellationRequested()
        Volatile.Write[OutboundFrameWriter?](ref writer, nil)
        let _ = output.CompleteWithFinalFrame(body)
        await output.WaitForCompletionAsync(cancellationToken).ConfigureAwait(false)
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
        var lease = kind == EnvelopeKind.Request ? admission.TryReserve(frame.WireLength) : nil
        if kind == EnvelopeKind.Request && lease == nil {
            let id = ReadOnlyMemory[uint8](frame.Body.Slice(inspection.IdStart, inspection.IdLength).ToArray())
            return DecodedRejection(kind, JsonRpcIdToken(inspection.IdType, id), nil)
        }
        try {
            let classification = JsonRpcClassifier.Classify(frame.Body, inspection, tryAcceptResponse, ownsInput: true)
            let message JsonRpcMessage? = switch classification {
                case request is Request: request.Message
                case notification is Notification: notification.Message
                case response is Response: response.Message
                case response is ErrorResponse: response.Message
                default: nil
            }
            if let accepted = message {
                var reply LinkedListNode[(JsonValueKind, string)]? = nil
                if classification is Request {
                    if let key = InboundRequestId.Read(accepted.Id) { reply = TrackReply(key) }
                }
                let owned = InboundJsonRpcMessage(classification, accepted, lease, MessageFinished, reply)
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

    private func FinishRejected(output OutboundFrameWriter, rejected DecodedRejection, isDuplicate Func[JsonRpcIdToken, bool]?) {
        switch rejected.Kind {
            case EnvelopeKind.Request {
                let envelope = isDuplicate?.Invoke(rejected.Id) == true ? duplicateEnvelope : refusalEnvelope
                let _ = output.TryEnqueue(BufferedRefusal(rejected.Id.RawUtf8, envelope))
            }
            case EnvelopeKind.Response or EnvelopeKind.ErrorResponse {
                if rejected.OverCap && (tryAcceptResponse?.Invoke(rejected.Id) ?? false) {
                    failOversizedResponse!!.Invoke(rejected.Id, RetainedBytesBudget.RejectionCode)
                }
            }
            case EnvelopeKind.Malformed {
                QueueFailure(output, JsonRpcClassifier.ParseErrorCode)
            }
            case EnvelopeKind.Invalid {
                QueueFailure(output, JsonRpcClassifier.InvalidRequestCode)
            }
            default { }
        }
    }

    private func BufferedRefusal(validatedId ReadOnlyMemory[uint8], envelope RefusalEnvelope) ReadOnlyMemory[uint8] {
        // The scanner or classifier validated this token in the full envelope.
        let start = envelope.Prefix.Length
        let end = start + validatedId.Length
        let bytes = [end + envelope.Suffix.Length]uint8
        envelope.Prefix.Span.CopyTo(bytes.AsSpan())
        validatedId.Span.CopyTo(bytes.AsSpan(start))
        envelope.Suffix.Span.CopyTo(bytes.AsSpan(end))
        return ReadOnlyMemory[uint8](bytes)
    }

    private class ConnectionAdmission : IFrameScanAdmission, IDisposable {
        private let requests RetainedBytesBudget
        private let mayAcceptResponse Func[JsonRpcIdToken, bool]?
        private let maxContentLengthStagingBytes int32
        private var scanner RejectedRpcEnvelope?
        private var discarding bool
        private var probeDone bool
        internal prop Unsupported bool
        private var overCap bool

        internal init(requests RetainedBytesBudget, mayAcceptResponse Func[JsonRpcIdToken, bool]?,
                      maxContentLengthStagingBytes int32) {
            this.requests = requests
            this.mayAcceptResponse = mayAcceptResponse
            this.maxContentLengthStagingBytes = maxContentLengthStagingBytes
        }

        internal func TryReserve(wireLength int64) IDisposable? -> requests.TryReserve(wireLength)

        public func TryBuffer(encoding FrameEncoding, wireLength int64) bool -> StartBody(encoding, wireLength)

        public func StartBody(encoding FrameEncoding, bodyLength int64) bool {
            Unsupported = encoding != FrameEncoding.Json
            overCap = bodyLength > maxContentLengthStagingBytes
            return !Unsupported && !overCap
        }

        public func OnDrainedChunk(chunk ReadOnlySequence[uint8], isFinal bool) {}

        public func KeepChunk(chunk ReadOnlySequence[uint8], wireLength int64, isFinal bool) bool {
            if Unsupported { return false }
            let scan = scanner ?? RejectedRpcEnvelope()
            scanner = scan
            scan.Feed(chunk, isFinal)
            if discarding || overCap { return false }
            if scan.HasFailure || (scan.HasRequestShape &&
                wireLength > requests.Capacity - requests.RetainedBytes - Limits.RetainedRequestOverheadBytes) {
                discarding = true
                return false
            }
            if scan.HasReplyShape && !probeDone {
                probeDone = true
                if let probe = mayAcceptResponse {
                    discarding = !probe(scan.IdToken)
                }
            }
            return !discarding
        }

        public func SkipFrame() {
            scanner?.Reset()
            discarding = false
            probeDone = false
            overCap = false
        }

        internal func TakeRejection() DecodedRejection {
            let scan = scanner!!
            let outcome = DecodedRejection(scan.Kind, scan.IdToken, scan.Limit as FatalLimit, overCap)
            SkipFrame()
            return outcome
        }

        public func Dispose() {
            scanner = nil
        }
    }

    private func QueueFailure(output OutboundFrameWriter, code int32, message string? = nil) {
        let text = message ?? (switch code {
            case JsonRpcClassifier.InvalidRequestCode: "Invalid Request"
            default: "Parse error"
        })
        let _ = output.TryEnqueue(ErrorResponse(code, text))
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
