package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Architecture.Tests")

internal class RequestPipelineHooks {
    internal prop TokenGate Func[ConnectionScope, Request, RequestErrorEnvelope?]? { get; init; }
    internal prop ExperimentalGate Func[ConnectionScope, Request, NativeContractRoute, RequestErrorEnvelope?]? { get; init; }
    internal prop DispatchLifecycle Func[ConnectionScope, string, JsonElement, CancellationToken, NativeResult?]? { get; init; }
    // Lifecycle-owned leases span the native invocation; the transport still owns the request task.
    internal prop EnterLifecycleLock Func[SessionScope, CancellationToken, ValueTask[IDisposable?]]? { get; init; }
    internal prop EnterSessionBarrier Func[SessionScope, CancellationToken, ValueTask[IDisposable?]]? { get; init; }
    internal prop OnSessionPreparation Action? { get; init; }
    internal prop OnRejected Action[RequestRejection]? { get; init; }
    internal prop OnNotification Func[string, JsonElement?, CancellationToken, Task]? { get; init; }
    internal prop BeforeHandshakeReply Func[Request, CancellationToken, Task]? { get; init; }
    internal prop BeforeCreateReply Func[Request, CancellationToken, Task]? { get; init; }
    internal prop BeforeResumeReply Func[Request, CancellationToken, Task]? { get; init; }
    internal prop BeforeToolSetReply Func[Request, CancellationToken, Task]? { get; init; }
    internal prop OnConnectionClose Func[ConnectionScope, CancellationToken, Task]? { get; init; }
}

// Each request gets a distinct dispatch token, even when a caller reuses a wire ID.
internal class RequestDispatch {
    private let gate object = Object()
    private let notifications List[ReadOnlyMemory[uint8]] = List[ReadOnlyMemory[uint8]]()
    private let postWork List[Func[CancellationToken, Task]] = List[Func[CancellationToken, Task]]()
    private let eventGates List[SessionAttachment] = List[SessionAttachment]()
    private let preserveResultBytes bool
    private var sealedDispatch bool
    private var messageSegmentChars int32 = 1024 * 1024
    internal prop HandshakeReply PreparedHandshake?
    internal prop SessionLease IDisposable?
    internal prop ToolSetSlot ToolSetOrder.Slot?
    internal var ExternalToolReply ExternalToolReplyGate? = nil
    internal prop RequestKey string? { get; init; }
    internal prop OnReplyFailure Action? { get; init; }
    // Tests shrink the segments to split escapes and surrogate pairs.
    internal prop MessageSegmentChars int32 {
        get -> messageSegmentChars
        init {
            ArgumentOutOfRangeException.ThrowIfNegativeOrZero(value, nameof(MessageSegmentChars))
            messageSegmentChars = value
        }
    }
    internal prop AbandonedEventGateCleanup Task? { get; private set; }
    internal var ResumeReply Func[JsonElement, IReadOnlyList[ReadOnlyMemory[uint8]], bool]? = nil
    internal var BeforeResumeReply Func[CancellationToken, Task]? = nil
    internal var ResumeReplyAccepted bool

    internal init(preserveResultBytes bool = false) {
        this.preserveResultBytes = preserveResultBytes
    }

    internal func RegisterEventGate(attachment SessionAttachment) {
        lock gate {
            if sealedDispatch { throw InvalidOperationException("Request dispatch has completed.") }
            if eventGates.Count != 0 && !Object.ReferenceEquals(eventGates[0].Connection, attachment.Connection) {
                throw InvalidOperationException("A request cannot gate another connection's events.")
            }
            eventGates.Add(attachment)
        }
    }

    internal async func DrainEventGatesAsync(token CancellationToken) Task {
        for attachment in eventGates {
            let session = attachment.Session
            await session.Route!!.Events.DrainAsync().WaitAsync(token).ConfigureAwait(false)
            await session.EventDelivery.DrainForCreateAsync().WaitAsync(token).ConfigureAwait(false)
            if session.EventDelivery.HasFailed { throw InvalidOperationException("Session event delivery failed before the create reply.") }
        }
    }

    internal func DiscardEventGates() {
        AbandonedEventGateCleanup = DiscardEventGatesAsync()
    }

    private async func DiscardEventGatesAsync() Task {
        var pending []SessionAttachment
        lock gate {
            sealedDispatch = true
            if eventGates.Count == 0 { return }
            pending = eventGates.ToArray()
            eventGates.Clear()
        }
        await Task.WhenAll(pending.Select(attachment -> attachment.Connection.DiscardAttachmentClaimAsync(attachment, this)))
            .ConfigureAwait(false)
    }

    internal func NotifyAfterResponse(method string, parameters JsonElement) {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteString("method", method)
        if parameters.ValueKind != JsonValueKind.Undefined {
            writer.WritePropertyName("params")
            parameters.WriteTo(writer)
        }
        writer.WriteEndObject()
        writer.Flush()
        lock gate {
            if sealedDispatch { throw InvalidOperationException("Request dispatch has completed.") }
            notifications.Add(buffer.WrittenMemory)
        }
    }

    internal func RunAfterResponse(run Func[CancellationToken, Task]) {
        lock gate {
            if sealedDispatch { throw InvalidOperationException("Request dispatch has completed.") }
            postWork.Add(run)
        }
    }

    internal async func CompleteAsync(connection ConnectionScope, request JsonRpcMessage, result JsonElement, error RequestErrorEnvelope?,
                                publish Func[ReadOnlyMemory[uint8], IReadOnlyList[ReadOnlyMemory[uint8]]?, ConnectedClient?, bool],
                                token CancellationToken) Task {
        lock gate { sealedDispatch = true }
        var accepted bool
        let handshake = HandshakeReply
        if error == nil && handshake != nil {
            lock connection.HandshakeReplyGate {
                let router = connection.Engine.Router
                handshake.Result.Features = List[string](if connection.HasExperimentalOptIn || handshake.Client.Experimental {
                    router.Features
                } else { router.StableFeatures })
                var body ReadOnlyMemory[uint8]
                var encoded = true
                try {
                    let response = JsonSerializer.SerializeToElement(handshake.Result, RpcJsonContext.Default.ConnectResult)
                    body = WriteResponse(request, response, nil)
                } catch (failure Exception) {
                    // A handshake whose reply cannot be encoded fails without committing client state.
                    body = WriteFailure(request, failure)
                    encoded = false
                }
                accepted = publish(body, if encoded { notifications } else { nil }, if encoded { handshake.Client } else { nil }) && encoded
            }
        } else {
            accepted = TryPublishResponse(connection, request, result, error, publish)
        }
        await DiscardEventGatesAsync().ConfigureAwait(false)
        if accepted { await RunPostWorkAsync(connection.Engine, token).ConfigureAwait(false) }
    }

    private func TryPublishResponse(connection ConnectionScope, request JsonRpcMessage, result JsonElement,
                                    error RequestErrorEnvelope?,
                                    publish Func[ReadOnlyMemory[uint8], IReadOnlyList[ReadOnlyMemory[uint8]]?, ConnectedClient?, bool]) bool {
        if error != nil || eventGates.Count == 0 {
            let (body, encoded) = WriteReply(request, result, error)
            let succeeded = error == nil && encoded
            let enqueued = publish(body, succeeded ? notifications : nil, nil)
            ResolveExternalToolReply(connection, enqueued && succeeded)
            return enqueued && succeeded
        }
        if !Object.ReferenceEquals(eventGates[0].Connection, connection) {
            throw InvalidOperationException("Only a request's connection can open its event gate.")
        }
        let engine = connection.Engine
        let (body, encoded) = WriteReply(request, result, nil)
        lock engine.SessionGate {
            // A closing connection may still have a writer that accepts frames.
            if !connection.IsOpen() { return false }
            for attachment in eventGates {
                if attachment.Session.EventDelivery.HasFailed || !attachment.IsAttached ||
                    !engine.IsSessionLiveLocked(attachment.Session) {
                    let failure = InvalidOperationException("Session event delivery failed before the create reply.")
                    let method = request.Body.GetProperty("method").GetString()!!
                    let rejected = RequestErrorFinalization.FromException(method, failure).Error
                    let _ = publish(WriteReply(request, default(JsonElement), rejected).Item1, nil, nil)
                    return false
                }
            }

            if !encoded {
                let _ = publish(body, nil, nil)
                return false
            }
            for attachment in eventGates { attachment.AppendClaimLocked(this, notifications) }
            if !publish(body, notifications, nil) { return false }
            let _ = eventGates.RemoveAll(attachment -> {
                if !attachment.CommitClaimLocked(this) { return false }
                engine.CommitCreateLifecycleLocked(attachment.Session, connection)
                return true
            })
            return true
        }
    }

    internal func ResolveExternalToolReply(connection ConnectionScope, queued bool) {
        if let reply = ExternalToolReply {
            lock connection.Engine.SessionGate { reply.ResolveLocked(queued) }
            ExternalToolReply = nil
        }
    }

    private async func RunPostWorkAsync(engine EngineScope, token CancellationToken) Task {
        for i in 0 ... postWork.Count {
            let hook = postWork[i]
            await engine.InvokeWorkAsync(() -> hook.Invoke(token)).ConfigureAwait(false)
        }
    }

    // Every reply path encodes through here so an unencodable reply still settles its request.
    // The second item is false when the body is the fixed internal error instead of the requested reply.
    internal func WriteReply(request JsonRpcMessage, result JsonElement, error RequestErrorEnvelope?) (ReadOnlyMemory[uint8], bool) {
        try {
            return (WriteResponse(request, result, error), true)
        } catch (failure Exception) {
            return (WriteFailure(request, failure), false)
        }
    }

    internal func ReplyFailure(request JsonRpcMessage) RequestErrorEnvelope ->
        RequestErrorFinalization.FromPlain(request.Body.GetProperty("method").GetString()!!, nil).Error

    // Diagnostics record only the failure type, never the payload or the exception message.
    private func WriteFailure(request JsonRpcMessage, failure Exception) ReadOnlyMemory[uint8] {
        DeliveryDiagnostics.Report("Galaxy.Runtime.Core.RequestDispatch", failure)
        OnReplyFailure?.Invoke()
        return WriteResponse(request, default(JsonElement), ReplyFailure(request))
    }

    internal func WriteResponse(request JsonRpcMessage, result JsonElement, error RequestErrorEnvelope?) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        request.WriteIdValue(writer)
        if error != nil {
            writer.WriteStartObject("error")
            writer.WriteNumber("code", error.Code)
            writer.WritePropertyName("message")
            WriteSegmented(writer, error.Message)
            if let data = error.Data {
                writer.WritePropertyName("data")
                writer.WriteRawValue(data.GetRawText(), skipInputValidation: true)
            }
            writer.WriteEndObject()
        } else {
            writer.WritePropertyName("result")
            if result.ValueKind == JsonValueKind.Undefined { writer.WriteNullValue() }
            else if preserveResultBytes { writer.WriteRawValue(result.GetRawText(), skipInputValidation: true) }
            else { result.WriteTo(writer) }
        }
        writer.WriteEndObject()
        writer.Flush()
        return buffer.WrittenMemory
    }

    // WriteString rejects values above the writer's single-token limit, which an echoed request value can exceed.
    private func WriteSegmented(writer Utf8JsonWriter, text string) {
        let chars = text.AsSpan()
        var offset = 0
        while true {
            let count = Math.Min(MessageSegmentChars, chars.Length - offset)
            let final = offset + count == chars.Length
            writer.WriteStringValueSegment(chars.Slice(offset, count), final)
            if final { return }
            offset += count
        }
    }
}

internal class RequestPipeline {
    private let engine EngineScope
    private let hooks RequestPipelineHooks
    private let tasks OwnedTaskScope
    private let toolSetOrder ToolSetOrder = ToolSetOrder()

    internal init(engine EngineScope, hooks RequestPipelineHooks) {
        this.engine = engine
        this.hooks = hooks
        tasks = engine.CreateOwnedTaskScope()
    }

    // The classified message transfers to this task; the writer owns its encoded copies.
    internal func Start(connection ConnectionScope, request Request, outbound OutboundFrameWriter,
                        token CancellationToken = default(CancellationToken), retained InboundJsonRpcMessage? = nil) OwnedTaskHandle {
        let id = InboundRequestId.Read(request.Message.Id) ?? throw InvalidOperationException("Request has no valid id.")
        let dispatch = RequestDispatch((engine.Queries != nil && request.Method == ServerQueries.SchemaMethod) ||
            ModelQueries.CarriesOpaqueJson(request.Method)) {
            RequestKey = "${id.Item1}:${id.Item2}",
            OnReplyFailure = () -> hooks.OnRejected?.Invoke(RequestRejection(RequestStage.Finalization, RequestErrorCode.InternalError))
        }
        let lifetime = InboundRequestLifetime()
        let own = Object.ReferenceEquals(connection.Engine, engine)
        try {
            if own && !connection.TryRegisterInbound(id, lifetime) {
                let reject Func[CancellationToken, Task] = _ -> {
                    CompleteDuplicate(request, outbound, dispatch, retained)
                    return Task.CompletedTask
                }
                lifetime.Settle()
                return tasks.Spawn(reject)
            }
            if own && request.Method == ExternalToolRpc.SetMethod && request.Message.Parameters is JsonElement parameters &&
                parameters.ValueKind == JsonValueKind.Object && SessionCreate.Text(parameters, "sessionId") is string sessionId &&
                SessionId.IsValid(sessionId) {
                dispatch.ToolSetSlot = ReserveToolSet(sessionId)
            }
            let work Func[CancellationToken, Task] = stop -> RunScopedAsync(connection, request, dispatch, outbound,
                lifetime, id, own ? connection.Tasks.Token : stop, stop, token, retained)
            if own {
                try {
                    return connection.Tasks.Spawn(work, lifetime.PeerToken)
                } catch (ObjectDisposedException) {
                    // A frame already handed off by a closing transport still needs an admission verdict.
                }
            }
            return tasks.Spawn(work, token)
        } catch (Exception) {
            dispatch.ToolSetSlot?.Dispose()
            connection.RemoveInbound(id, lifetime)
            Release(request, retained)
            rethrow
        }
    }

    internal func ReserveToolSet(sessionId string) ToolSetOrder.Slot -> toolSetOrder.Reserve(sessionId)

    internal func Stop() Task -> tasks.RequestDisposal()

    internal func HandleConnectionClose(connection ConnectionScope, token CancellationToken) Task {
        if let close = hooks.OnConnectionClose {
            return engine.InvokeWorkAsync(() -> close.Invoke(connection, token))
        }
        return Task.CompletedTask
    }

    internal func PrepareNotification(connection ConnectionScope, message Notification) Action? {
        let value = message.Message.Parameters.GetValueOrDefault()
        if message.Method == "$/cancelRequest" && value.ValueKind == JsonValueKind.Object &&
            value.TryGetProperty("id", out let id) {
            // Resolve at the reader boundary. A delayed notification must not
            // reach a newer request that happens to reuse this id.
            if let lifetime = connection.FindInbound(id) { return lifetime.Cancel }
        }
        return nil
    }

    internal func NotifyAsync(inbound InboundJsonRpcMessage, token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        if let message = inbound.Classification as Notification {
            if let notify = hooks.OnNotification {
                return engine.InvokeWorkAsync(() -> notify.Invoke(message.Method, message.Message.Parameters, token))
            }
        }
        return Task.CompletedTask
    }

    internal async func InvokeCallbackAsync[T](connectionId uint32, method string, args JsonElement, sessionId string?,
        decode Func[JsonElement, T], fallback Func[CallbackFailure, T], token CancellationToken) Task[T] {
        let connection = engine.Process.FindConnection(connectionId)
        if connection == nil || !Object.ReferenceEquals(connection.Engine, engine) || !connection.IsOpen() {
            throw StructuredRequestException(RequestAdmission.Inactive(connectionId))
        }
        let (_, pending) = QueueCallback(connection, method, args, sessionId, token)
        let reply = await pending.ConfigureAwait(false)
        using let work = engine.EnterWork()
        switch reply {
            case result is CallbackResult {
                try { return decode(result.Value) }
                catch (ex JsonException) { return fallback(CallbackFailure(nil, ex)) }
            }
            case failure is CallbackFailed { return fallback(failure.Failure) }
            case _ { throw OutboundCallback.ClosedError() }
        }
    }

    internal func QueueCallback(connection ConnectionScope, method string, args JsonElement, sessionId string?,
                                token CancellationToken, target SessionAttachment? = nil) (bool, Task[CallbackReply]) {
        if !connection.PassesTokenGate {
            throw StructuredRequestException(RequestAdmission.AuthenticationRequired())
        }
        let route = engine.Router.FindOutboundRequest(method)
        if route == nil {
            throw StructuredRequestException(RequestAdmission.Unhandled(method))
        }
        if let refused = RequestAdmission.CheckExperimental(connection, route, args) {
            throw StructuredRequestException(refused)
        }
        if route.Scope == "clientSession" && (String.IsNullOrEmpty(sessionId) ||
            !(args.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined or JsonValueKind.Null)) {
            throw ArgumentException("Session callbacks require a session id and object parameters.")
        }
        return connection.QueueCallback(method, args, route.Scope == "clientSession" ? sessionId : nil, token, target)
    }

    private func CompleteDuplicate(request Request, outbound OutboundFrameWriter, dispatch RequestDispatch,
        retained InboundJsonRpcMessage?) {
        try {
            let error = RequestErrorEnvelope(RequestErrorCode.InvalidRequest, FramedJsonRpcConnection.DuplicateInFlightMessage, nil)
            let _ = outbound.TryEnqueueReply(dispatch.WriteReply(request.Message, default(JsonElement), error).Item1, retained, nil)
        } finally {
            Release(request, retained)
        }
    }

    private func Release(request Request, retained InboundJsonRpcMessage?) {
        if retained != nil { retained.Dispose() } else { request.Message.Dispose() }
    }

    private func RunScopedAsync(connection ConnectionScope, request Request, dispatch RequestDispatch,
        outbound OutboundFrameWriter, lifetime InboundRequestLifetime, id (JsonValueKind, string),
        admission CancellationToken, token CancellationToken, caller CancellationToken, retained InboundJsonRpcMessage?) Task {
        using let hostScope = engine.HostEvents.EnterOrigin()
        using let clientScope = RuntimeContext.CurrentClientRequest.Push(connection.Client)
        using let requestScope = RuntimeContext.Dispatch.Push(dispatch)
        let requestTask = RunAsync(connection, request, dispatch, outbound, lifetime, id, admission, token, caller, retained)
        return JoinEventGateCleanupAsync(requestTask, dispatch)
    }

    private async func JoinEventGateCleanupAsync(requestTask Task, dispatch RequestDispatch) Task {
        try {
            await requestTask.ConfigureAwait(false)
        } finally {
            if let cleanup = dispatch.AbandonedEventGateCleanup { await cleanup.ConfigureAwait(false) }
        }
    }

    private async func RunAsync(connection ConnectionScope, request Request, dispatch RequestDispatch,
        outbound OutboundFrameWriter, lifetime InboundRequestLifetime, id (JsonValueKind, string),
        admission CancellationToken, token CancellationToken, caller CancellationToken, retained InboundJsonRpcMessage?) Task {
        using let admitLink = caller.CanBeCanceled ? CancellationTokenSource.CreateLinkedTokenSource(admission, caller) : nil
        using let registration = NonblockingCancellationRegistration(caller.UnsafeRegister(_ -> lifetime.Cancel(), nil))
        let admissionToken = admitLink?.Token ?? admission
        var result = default(JsonElement)
        var error RequestErrorEnvelope? = nil
        if request.Method == SessionResume.Method {
            dispatch.ResumeReply = (value, frames) -> {
                let (body, encoded) = dispatch.WriteReply(request.Message, value, nil)
                // Fail the resume before it commits; the ordinary completion path sends the internal error.
                if !encoded { throw StructuredRequestException(dispatch.ReplyFailure(request.Message)) }
                return connection.FinishInbound(id, lifetime, outbound, body, retained, frames, nil, nil)
            }
            if let before = hooks.BeforeResumeReply { dispatch.BeforeResumeReply = ct -> before(request, ct) }
        }
        try {
            try {
                result = await InvokeOrderedAsync(connection, request, dispatch, lifetime, admissionToken, token).ConfigureAwait(false)
                let beforeReply = if dispatch.HandshakeReply != nil { hooks.BeforeHandshakeReply } else {
                    switch request.Method {
                        case SessionCreate.Method: hooks.BeforeCreateReply
                        case ExternalToolRpc.SetMethod: hooks.BeforeToolSetReply
                        default: nil
                    }
                }
                if beforeReply != nil {
                    await engine.InvokeWorkAsync(() -> beforeReply.Invoke(request, token)).ConfigureAwait(false)
                }
                await dispatch.DrainEventGatesAsync(token).ConfigureAwait(false)
            } catch (rejection RequestRejectedException) {
                error = rejection.Error
                hooks.OnRejected?.Invoke(RequestRejection(rejection.Stage, rejection.Error.Code))
            } catch (failure Exception) {
                if let cancel = failure as OperationCanceledException {
                    let cancelled = if lifetime.IsAdmitting {
                        cancel.CancellationToken == admissionToken && admissionToken.IsCancellationRequested
                    } else {
                        token.IsCancellationRequested ||
                            (request.Method == ServerShutdown.Method && connection.LifetimeToken.IsCancellationRequested) ||
                            (cancel.CancellationToken == lifetime.PeerToken && lifetime.PeerToken.IsCancellationRequested)
                    }
                    if cancelled {
                        let textIndex = if request.Method == FeatureFlagRpc.ReadMethod { 1 } else { 2 }
                        error = RequestErrorEnvelope(RequestErrorCode.RequestCancelled, InterfaceStrings.Format("SX-004", textIndex), nil)
                    }
                }
                if error == nil {
                    let finalized = RequestErrorFinalization.FromException(request.Method, failure)
                    error = finalized.Error
                    if finalized.Metric.Outcome != ErrorMetricOutcome.Structured {
                        hooks.OnRejected?.Invoke(RequestRejection(RequestStage.Finalization, error.Code))
                    }
                }
            }
            if dispatch.ResumeReplyAccepted { return }
            let onFlushed Action? = if error == nil && !connection.IsDirect &&
                request.Method == ServerShutdown.Method && engine.Queries != nil { engine.Shutdown.MarkReplyFlushed } else { nil }
            await dispatch.CompleteAsync(connection, request.Message, result, error,
                (body, notifications, handshakeReply) -> connection.FinishInbound(id, lifetime, outbound, body,
                    retained, notifications, onFlushed, handshakeReply),
                connection.LifetimeToken).ConfigureAwait(false)
        } finally {
            dispatch.ResolveExternalToolReply(connection, false)
            dispatch.DiscardEventGates()
            dispatch.SessionLease?.Dispose()
            connection.RemoveInbound(id, lifetime)
            Release(request, retained)
        }
    }

    private func InvokeOrderedAsync(connection ConnectionScope, request Request, dispatch RequestDispatch,
        lifetime InboundRequestLifetime, admission CancellationToken, token CancellationToken) Task[JsonElement] {
        if let slot = dispatch.ToolSetSlot {
            return slot.InvokeAsync[JsonElement](() -> InvokeAsync(connection, request, dispatch, lifetime, admission, token))
        }
        return InvokeAsync(connection, request, dispatch, lifetime, admission, token)
    }

    private func InvokeAsync(connection ConnectionScope, request Request, dispatch RequestDispatch, lifetime InboundRequestLifetime,
        admission CancellationToken, token CancellationToken) Task[JsonElement] {
        let method = request.Method
        let router = engine.Router
        if !Object.ReferenceEquals(connection.Engine, engine) ||
           (!connection.IsDirect && !Object.ReferenceEquals(engine.Process.FindConnection(connection.ConnectionId), connection)) ||
           !connection.IsOpen() || connection.Tasks.IsShuttingDown {
            throw RequestRejectedException(RequestStage.Admission, RequestAdmission.Inactive(connection.ConnectionId))
        }
        Reject(RequestStage.Admission, RequestAdmission.CheckToken(connection, request))
        Reject(RequestStage.Admission, hooks.TokenGate?.Invoke(connection, request))
        if method == ServerShutdown.Method {
            Reject(RequestStage.Admission, RequestAdmission.CheckShutdownCaller(connection))
        }
        let metadata = router.FindInbound(method)
        Reject(RequestStage.Admission, RequestAdmission.CheckAccess(connection, metadata))
        if metadata != nil && !connection.IsDirect {
            Reject(RequestStage.Admission, RequestAdmission.CheckExperimental(connection, metadata,
                request.Message.Parameters ?? default(JsonElement)))
            Reject(RequestStage.Admission, hooks.ExperimentalGate?.Invoke(connection, request, metadata))
        }
        Reject(RequestStage.Shutdown, RequestAdmission.CheckShutdown(engine.ShutdownPhase, connection, request))
        admission.ThrowIfCancellationRequested()

        var parameters = request.Message.Parameters ?? default(JsonElement)
        if method == "connect" {
            parameters = SessionPreparation.WithoutMember(parameters, "token")
        }
        if metadata?.EngineHandled == true {
            using let work = engine.EnterWork()
            lifetime.EnterHandler(token)
            if method == ServerQueries.StatusMethod && engine.Queries != nil {
                return engine.Queries.GetStatus(parameters, token)
            }
            if method == Handshake.Method && engine.Queries != nil && router.HasInboundBinding(method) {
                dispatch.HandshakeReply = Handshake.Connect(connection, parameters, token)
                return Task.FromResult(default(JsonElement))
            }
            if (method == SessionCreate.Method || method == SessionResume.Method) &&
                engine.Queries != nil && router.HasInboundBinding(method) {
                return InvokeResultAsync(connection.Dispatch(method, parameters, nil, token,
                    rawOptions: request.Message.RawParametersUtf8), method)
            }
            if SessionQueries.IsLifecycle(method) && router.HasInboundBinding(method) {
                return Task.FromResult(SessionQueries.Invoke(connection, method, parameters, token))
            }
            if let lifecycle = hooks.DispatchLifecycle {
                return engine.InvokeWorkAsync[JsonElement](() -> {
                    if let result = lifecycle.Invoke(connection, method, parameters, token) { return result.Response }
                    throw RequestRejectedException(RequestStage.Routing, RequestAdmission.Unhandled(method))
                })
            }
            throw RequestRejectedException(RequestStage.Routing, RequestAdmission.Unhandled(method))
        }
        if metadata == nil || !router.HasInboundBinding(method) {
            throw RequestRejectedException(RequestStage.Routing, RequestAdmission.Unhandled(method))
        }
        if metadata.Scope == "server" {
            lifetime.EnterHandler(token)
            if method == "connect" {
                return RecordClientAsync(connection, parameters, InvokeBodyAsync(connection, method, parameters, token))
            }
            return InvokeBodyAsync(connection, method, parameters, token)
        }
        return InvokeSessionAsync(connection, request, metadata, dispatch, lifetime, admission, token)
    }

    private func InvokeSessionAsync(connection ConnectionScope, request Request, metadata NativeContractRoute,
        dispatch RequestDispatch, lifetime InboundRequestLifetime, admission CancellationToken, token CancellationToken) Task[JsonElement] {
        let method = request.Method
        Reject(RequestStage.Admission, RequestAdmission.CheckAccess(connection, metadata))
        Reject(RequestStage.Shutdown, RequestAdmission.CheckShutdown(engine.ShutdownPhase, connection, request))
        let (publicId, bindingError) = SessionPreparation.ValidateBinding(method,
            request.Message.Parameters ?? default(JsonElement))
        Reject(RequestStage.Session, bindingError)
        var ownedSession SessionScope? = nil
        if metadata.Access.OwnerOnly {
            ownedSession = connection.FindOwningSession(publicId!!)
            if ownedSession == nil {
                throw RequestRejectedException(RequestStage.Routing, RequestAdmission.Unhandled(method))
            }
        }
        let preparation = SessionPreparation.Prepare(request, publicId!!, engine.FindSession, ownedSession, hooks.OnSessionPreparation)
        if let error = preparation.Error {
            throw RequestRejectedException(RequestStage.Session, error)
        }
        let session = preparation.Session!!
        return SessionDispatch.InvokeAsync[JsonElement](session.Scope, method, session.Parameters, admission, () -> {
            let (bound, admitted) = ResolveActiveSession(connection, request, metadata, session.Scope, admission)
            // A revision wait ends when the service is destroyed; it cannot pin session teardown.
            // A shutdown request waits for that teardown, so it must not hold a request lease either.
            if method is FeatureFlagRpc.ReadMethod or SessionShutdownRpc.Method { admitted.Dispose() }
            else { dispatch.SessionLease = admitted }
            lifetime.EnterHandler(token)
            return InvokeResultAsync(bound.Invoke(connection, session.Scope, session.Parameters, token,
                session.WrappedResponseSchema), method)
        }, hooks)
    }

    private func ResolveActiveSession(connection ConnectionScope, request Request, metadata NativeContractRoute,
                                      session SessionScope, token CancellationToken) (BoundRoute, IDisposable) {
        let method = request.Method
        lock engine.SessionGate {
            token.ThrowIfCancellationRequested()
            if !connection.IsOpen() {
                throw RequestRejectedException(RequestStage.Admission, RequestAdmission.Inactive(connection.ConnectionId))
            }
            Reject(RequestStage.Admission, RequestAdmission.CheckAccess(connection, metadata))
            Reject(RequestStage.Shutdown, RequestAdmission.CheckShutdown(engine.ShutdownPhase, connection, request))
            if !engine.IsSessionRequestVisibleLocked(session, method) {
                if metadata.Access.OwnerOnly {
                    throw RequestRejectedException(RequestStage.Routing, RequestAdmission.Unhandled(method))
                }
                throw RequestRejectedException(RequestStage.Session, SessionPreparation.UnknownSession(method, session.PublicId))
            }
            let bound = engine.Router.Resolve(connection, method, session)
            if bound == nil {
                throw RequestRejectedException(RequestStage.Routing, RequestAdmission.Unhandled(method))
            }
            session.TouchActivityLocked()
            let admitted = session.TryLeaseRequest(connection.MatchesSettlement(request)) ??
                throw RequestRejectedException(RequestStage.Shutdown, RequestAdmission.ShuttingDown())
            return (bound, admitted)
        }
    }

    private func InvokeBodyAsync(connection ConnectionScope, method string, args JsonElement, token CancellationToken) Task[JsonElement] ->
        InvokeResultAsync(connection.Dispatch(method, args, nil, token), method)

    private func InvokeResultAsync(dispatch NativeDispatch, method string) Task[JsonElement] {
        if let result = dispatch as NativeResult { return result.Response }
        throw RequestRejectedException(RequestStage.Routing, RequestAdmission.Unhandled(method))
    }

    private async func RecordClientAsync(connection ConnectionScope, parameters JsonElement, pending Task[JsonElement]) Task[JsonElement] {
        let result = await pending.ConfigureAwait(false)
        var info JsonElement? = nil
        if parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("clientInfo", out let value) &&
           value.ValueKind == JsonValueKind.Object {
            info = value
        }
        var tasksSupported = false
        if result.ValueKind == JsonValueKind.Object && result.TryGetProperty("taskKinds", out let kinds) &&
           kinds.ValueKind == JsonValueKind.Array {
            for kind in kinds.EnumerateArray() {
                if kind.ValueKind == JsonValueKind.String && kind.GetString() == "client" { tasksSupported = true }
            }
        }
        connection.RecordClient(info, tasksSupported, Handshake.RequestsOptIn(parameters))
        return result
    }

    private func Reject(stage RequestStage, error RequestErrorEnvelope?) {
        if error != nil { throw RequestRejectedException(stage, error) }
    }

    private class RequestRejectedException : Exception {
        internal let Stage RequestStage
        internal let Error RequestErrorEnvelope
        internal init(stage RequestStage, error RequestErrorEnvelope) {
            Stage = stage
            Error = error
        }
    }
}
