package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO.Pipelines
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum ConnectionTransport { Tcp, WebSocket, Stdio, LocalSocket, InProcess }
internal enum ConnectionCloseReason { Owner, WriterRefused, FatalFrame, PeerEof, TransportError }

internal data class ConnectedClient(ClientInfo JsonElement?, SupportsClientTasks bool, Purpose string? = nil,
    Experimental bool = false, SupportedTaskKinds IReadOnlyList[string]? = nil) : IClientRequestContext

internal class SessionEventRecipient {
    internal let Target WeakReference[SessionAttachment]
    internal let IsExtension bool
    internal let Streaming bool
    internal let IncludeSubAgentStreamingEvents bool

    internal init(target SessionAttachment, extension bool, streaming bool, includeSubAgentStreamingEvents bool) {
        Target = WeakReference[SessionAttachment](target)
        IsExtension = extension
        Streaming = streaming
        IncludeSubAgentStreamingEvents = includeSubAgentStreamingEvents
    }

    internal func IncludesEvent(envelope SessionEventEnvelope, owner SessionEventRecipient?, broadcast bool = false) bool {
        if envelope.Type == "external_tool.requested" {
            if owner == nil { return broadcast }
            return !owner.IsExtension || Object.ReferenceEquals(owner, this)
        }
        if envelope.Type is "assistant.message_delta" or "assistant.reasoning_delta" {
            return if envelope.AgentId != nil { IncludeSubAgentStreamingEvents } else { !IsExtension || Streaming }
        }
        return true
    }
}

internal class SessionAttachment : IDisposable {
    internal let Connection ConnectionScope
    internal let Session SessionScope
    internal let Borrowed bool
    internal prop EventRecipient SessionEventRecipient { get; private set; }
    internal prop CallbackFlags ImmutableHashSet[string] { get; private set; }
    internal var LastDeliveredSequence int64
    internal var ResumeGate CreateEventGate? = nil
    internal var ResumeJoining bool
    internal var ResumeOverflowed bool
    private var pendingClaims Dictionary[RequestDispatch, CreateEventGate]?
    // The reply batch preserves interleaving; this copy survives a rejected claim as observer traffic.
    private var committedLifecycle CreateEventGate?
    internal prop IsProvisional bool -> pendingClaims != nil || ResumeJoining

    internal init(connection ConnectionScope, session SessionScope, borrowed bool,
                  streaming bool, includeSubAgentStreamingEvents bool, callbackFlags ImmutableHashSet[string]? = nil) {
        Connection = connection
        Session = session
        Borrowed = borrowed
        CallbackFlags = callbackFlags ?? ImmutableHashSet[string].Empty
        LastDeliveredSequence = session.Route!!.Events.LastRecordedSequence
        EventRecipient = SessionEventRecipient(this, connection.IsExtension, streaming, includeSubAgentStreamingEvents)
    }

    internal func ClaimLocked(dispatch RequestDispatch) {
        let claims = pendingClaims ?? Dictionary[RequestDispatch, CreateEventGate]()
        if claims.ContainsKey(dispatch) { return }
        dispatch.RegisterEventGate(this)
        // An overlapping adoption can be the first reply to announce this ID.
        let staged = if Connection.ReceivesLifecycleLocked { Session.PendingCreateLifecycleLocked } else { nil }
        let queue = claims.Values.FirstOrDefault()?.Copy() ?? staged?.Copy() ?? CreateEventGate()
        claims.Add(dispatch, queue)
        pendingClaims = claims
        Session.PendingCreateClaimsLocked++
    }

    internal func ApplyResumeOptionsLocked(options JsonElement, callbacks ImmutableHashSet[string]) {
        let streaming = EventEmissionFields.BooleanOption(options, "streaming", EventRecipient.Streaming)
        let subagents = EventEmissionFields.BooleanOption(options, "includeSubAgentStreamingEvents",
            EventRecipient.IncludeSubAgentStreamingEvents)
        if streaming != EventRecipient.Streaming || subagents != EventRecipient.IncludeSubAgentStreamingEvents {
            EventRecipient = SessionEventRecipient(this, Connection.IsExtension, streaming, subagents)
        }
        let flags = CallbackFlags.ToBuilder()
        for flag in CallbackFlags {
            if options.TryGetProperty(flag, out _) { let _ = flags.Remove(flag) }
        }
        flags.UnionWith(callbacks)
        CallbackFlags = flags.ToImmutable()
    }

    internal func AppendClaimLocked(dispatch RequestDispatch, frames List[ReadOnlyMemory[uint8]]) {
        if IsAttached && pendingClaims?.TryGetValue(dispatch, out let queue) == true { queue.AppendTo(frames) }
    }

    internal func TryGateLocked(body ReadOnlyMemory[uint8], snapshot string? = nil, eventId string? = nil) bool {
        if let claims = pendingClaims {
            for queue in claims.Values {
                if !queue.TryAdd(body, snapshot, eventId) {
                    Session.EventDelivery.FailCreateGateLocked()
                    break
                }
            }
            return true
        }
        return false
    }

    internal func CommitClaimLocked(dispatch RequestDispatch) bool {
        if pendingClaims?.ContainsKey(dispatch) != true { return true }
        if !IsAttached { return false }
        Session.PendingCreateClaimsLocked -= pendingClaims!!.Count
        pendingClaims = nil
        committedLifecycle = nil
        Session.NotifyOwnershipChangedLocked()
        Session.EventDelivery.RoutingChangedLocked()
        return true
    }

    internal func ReleaseClaimLocked(dispatch RequestDispatch) bool {
        if pendingClaims?.Remove(dispatch) != true { return false }
        Session.PendingCreateClaimsLocked--
        return pendingClaims!!.Count == 0
    }

    internal func KeepCommittedLifecycleLocked(pending CreateEventGate) {
        committedLifecycle = pending.Copy()
    }

    internal func TryGateCommittedLifecycleLocked(body ReadOnlyMemory[uint8]) bool {
        if !IsProvisional { return false }
        let notices = committedLifecycle ??= CreateEventGate()
        if !notices.TryAdd(body) { Session.EventDelivery.FailCreateGateLocked() }
        return TryGateLocked(body)
    }

    internal func ReleaseCommittedLifecycleLocked(output OutboundFrameWriter?) {
        if output != nil { committedLifecycle?.EnqueueTo(output) }
        committedLifecycle = nil
    }

    internal prop IsAttached bool -> Connection.IsAttached(this)

    public func Dispose() -> Connection.DetachSession(Session, this)
}

internal enum HostEventWriterHandoff { NotRecipient, Queued, BeforeWriter, Expired, Cancelled }

internal class ConnectionScope : IDisposable {
    internal let Engine EngineScope
    internal let ConnectionId uint32
    internal let ExternalToolOwnerId string = Guid.NewGuid().ToString("N")
    internal prop IsDirect bool -> ConnectionId == 0U
    internal prop Authenticated bool {
        get { lock Engine.SessionGate { return authenticated } }
    }
    private var authenticated bool
    internal let TokenRequired bool
    private prop PassesTokenGateLocked bool -> !TokenRequired || authenticated
    internal prop PassesTokenGate bool {
        get { lock Engine.SessionGate { return PassesTokenGateLocked } }
    }
    internal prop PassesShutdownTokenGate bool {
        get {
            if !TokenRequired { return true }
            lock Engine.SessionGate { return handshakeCompleted && authenticated }
        }
    }
    internal let IsExtension bool
    internal let Transport ConnectionTransport
    internal let SupervisedHost bool
    internal prop HasLocalAuthority bool -> !IsExtension &&
        (Transport is ConnectionTransport.Stdio or ConnectionTransport.LocalSocket or ConnectionTransport.InProcess)
    private var client ConnectedClient? = nil
    internal prop Client ConnectedClient? {
        get { lock Engine.SessionGate { return client } }
    }
    private var handshakeCompleted bool
    internal prop HasExperimentalOptIn bool -> Client?.Experimental == true
    internal prop WireFraming string {
        get {
            lock Engine.SessionGate {
                if Transport == ConnectionTransport.WebSocket { return ConnectFraming.Websocket }
                if framedKind == FramingKind.Ndjson { return ConnectFraming.Ndjson }
                return ConnectFraming.ContentLength
            }
        }
    }
    internal let Registry ConnectionRegistry = ConnectionRegistry()
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope
    internal let HandshakeReplyGate object = Object()
    internal let LifetimeToken CancellationToken
    private let lifetime CancellationTokenSource = CancellationTokenSource()
    private var lifetimeStop Task = Task.CompletedTask
    private var lifetimeCompletion Task = Task.CompletedTask
    private var transportClock TimeProvider?
    private var teardownReport Action[TeardownDiagnostic]?
    private let attachments Dictionary[SessionScope, SessionAttachment] = Dictionary[SessionScope, SessionAttachment]()
    private let directToolSessions List[WeakReference[SessionScope]] = List[WeakReference[SessionScope]]()
    private let releasingSessions HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let closingOwners Dictionary[SessionScope, OrphanRetirementClaim?] = Dictionary[SessionScope, OrphanRetirementClaim?]()
    private let pendingHostEvents Queue[ReadOnlyMemory[uint8]] = Queue[ReadOnlyMemory[uint8]]()
    private let settlements HashSet[SettlementRegistration] = HashSet[SettlementRegistration]()
    private let inbound Dictionary[(JsonValueKind, string), InboundRequestLifetime] =
        Dictionary[(JsonValueKind, string), InboundRequestLifetime]()
    private let callbackIssueGate object = Object()
    private let callbacks Dictionary[int64, TaskCompletionSource[CallbackReply]] =
        Dictionary[int64, TaskCompletionSource[CallbackReply]]()
    private var callbackId int64
    private var writer OutboundFrameWriter?
    private var transportTasks OwnedTaskScope?
    private var transportStarted bool
    private var framedKind FramingKind
    private var framedWriterBound bool
    private let readStop CancellationTokenSource = CancellationTokenSource()
    private var callbackInputClosed bool
    private var closeReason ConnectionCloseReason?
    private let drained TaskCompletionSource[Task] =
        TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let closeDrain Task
    internal prop CloseCompletion Task -> closeDrain
    private var cleanupCompletion Task = Task.CompletedTask
    private var orphanRetirement Task = Task.CompletedTask
    private var phaseValue int32 = int32(ConnectionPhase.Open)
    private prop phase ConnectionPhase -> ConnectionPhase(Volatile.Read(in phaseValue))
    private prop closed bool -> phase is ConnectionPhase.Closing or ConnectionPhase.Closed

    internal init(engine EngineScope, id uint32, authenticated bool, extension bool, transport ConnectionTransport,
                  supervisedHost bool = false) {
        Engine = engine
        ConnectionId = id
        TokenRequired = !extension && (transport == ConnectionTransport.WebSocket ||
            (transport == ConnectionTransport.Tcp && engine.Token != nil))
        this.authenticated = authenticated && !TokenRequired
        IsExtension = extension
        Transport = transport
        SupervisedHost = supervisedHost
        MoveTo(TokenRequired ? ConnectionPhase.Unauthenticated : ConnectionPhase.Active)
        Tasks = engine.CreateOwnedTaskScope()
        LifetimeToken = lifetime.Token
        closeDrain = drained.Task.Unwrap()
    }

    internal func RecordClient(info JsonElement?, supportsClientTasks bool, optIn bool, purpose string? = nil,
                               kinds IReadOnlyList[string]? = nil) {
        lock Engine.SessionGate {
            if closed { throw StructuredRequestException(RequestAdmission.Inactive(ConnectionId)) }
            let experimental = optIn || client?.Experimental == true
            client = ConnectedClient(info?.Clone(), supportsClientTasks, purpose, experimental, kinds)
        }
    }

    internal func IsOpen() bool {
        lock Engine.SessionGate { return !closed }
    }

    internal prop Phase ConnectionPhase {
        get { lock Engine.SessionGate { return phase } }
    }

    // A close claim can fence callbacks before the phase changes during fatal drain. A reliable encode
    // failure seals the writer, and may close callback input, while the connection is still Active.
    internal prop CanRouteHostCapabilityLocked bool ->
        phase == ConnectionPhase.Active && closeReason == nil && !callbackInputClosed && writer?.IsAccepting != false

    internal func MarkAuthenticated() {
        lock Engine.SessionGate {
            if phase == ConnectionPhase.Unauthenticated && closeReason == nil {
                Volatile.Write(ref authenticated, true)
                MoveTo(ConnectionPhase.Active)
                if CanOwnForCleanupLocked() {
                    for entry in attachments {
                        if !entry.Value.Borrowed && !entry.Value.ResumeJoining && Engine.IsSessionLiveLocked(entry.Key) {
                            let reference = Engine.Routes.TryReference(entry.Key.Route!!.Key)
                            entry.Key.Attachments.SetReference(this, reference)
                            if reference != nil { entry.Key.OwnerAttachedLocked() }
                        }
                    }
                }
            }
        }
    }

    private func MoveTo(next ConnectionPhase) {
        if !ConnectionLifecycle.Allows(phase, next) { throw InvalidOperationException("Invalid connection transition.") }
        Volatile.Write(ref phaseValue, int32(next))
        if next == ConnectionPhase.Closing {
            for session in attachments.Keys { let _ = ReleaseOwnerLocked(session) }
        }
    }

    internal prop CloseReason ConnectionCloseReason? {
        get { lock Engine.SessionGate { return closeReason } }
    }

    internal prop PendingCallbacks int32 {
        get { lock Engine.SessionGate { return callbacks.Count } }
    }

    internal prop RequestOutput OutboundFrameWriter {
        get { lock Engine.SessionGate { return writer!! } }
    }

    internal func RunFramedAsync(input PipeReader, framing FramingKind, sink IOutboundFrameSink, clock TimeProvider,
        closeTransport Action, token CancellationToken, budget RetainedBytesBudget? = nil,
        report Action[TeardownDiagnostic]? = nil, onInputEnd Action? = nil, onWriter Action[OutboundFrameWriter]? = nil,
        tracked bool = false, onQuiesced Action? = nil, quiescence Task? = nil, onFinalFrameLost Action? = nil) Task {
        ArgumentNullException.ThrowIfNull(sink)
        var transport FramedJsonRpcConnection
        lock Engine.SessionGate {
            if closed { throw ObjectDisposedException("ConnectionScope") }
            if transportStarted || writer != nil { throw InvalidOperationException("The connection already has a writer or running transport.") }
            // The pumps own I/O, not engine work. Each client invocation has its own work frame.
            let infrastructure = OwnedTaskScope(clock, Tasks.Token)
            try {
                transport = FramedJsonRpcConnection(input, framing, EngineFrameSink(Engine, sink), infrastructure, clock, closeTransport,
                    budget: budget, tryAcceptResponse: MayAcceptReply, mayAcceptResponse: MayAcceptReply)
            } catch (Exception) {
                infrastructure.Dispose()
                rethrow
            }
            transportTasks = infrastructure
            transportStarted = true
            framedKind = framing
            transportClock = clock
            teardownReport = report
        }
        return RunTransportAsync(transport, token, report, onInputEnd, onWriter, tracked, onQuiesced, quiescence,
            onFinalFrameLost)
    }

    // A named method keeps the async-discipline suppression key stable as lambdas change.
    private func DispatchInbound(message InboundJsonRpcMessage, requestToken CancellationToken) {
        switch message.Classification {
            case request is Request {
                let _ = Engine.Requests.Start(this, request, RequestOutput, requestToken, retained: message)
            }
            case _ {
                using let owned = message
                ReceiveReply(owned.Classification)
            }
        }
    }

    private async func RunTransportAsync(transport FramedJsonRpcConnection, token CancellationToken,
        report Action[TeardownDiagnostic]?, onInputEnd Action?, onWriter Action[OutboundFrameWriter]?,
        tracked bool, onQuiesced Action?, quiescence Task?, onFinalFrameLost Action?) Task {
        using let reader = CancellationTokenSource.CreateLinkedTokenSource(token, readStop.Token)
        try {
            await transport.RunDispatchedAsync(DispatchInbound, () -> PassesTokenGate, message -> Engine.Requests.PrepareNotification(this, message), Engine.Requests.NotifyAsync,
                output -> {
                    BindWriter(output)
                    onWriter?.Invoke(output)
                }, IsDuplicateInbound, () -> { onInputEnd?.Invoke() }, ConnectionTeardown{
                    Begin: clean -> {
                        BeginTransportClose(clean)
                        onInputEnd?.Invoke()
                    },
                    ClaimFatalClose: BeginFatalDrain,
                    WriterFailed: ClaimWriterFailure,
                    Cleanup: CleanupAsync, CreateCleanupOwner: Engine.CreateOwnedTaskScope,
                    OwnCleanup: completion -> { cleanupCompletion = completion },
                    RejectCallbacks: CloseCallbackInput, Tracked: tracked,
                    StdioHalfClose: Transport == ConnectionTransport.Stdio,
                    Complete: () -> FinishTransportClose(tracked, quiescence), Quiesced: onQuiesced,
                    FinalFrameLost: onFinalFrameLost,
                    Report: report, EnterWriterContext: Engine.HostEvents.EnterOrigin,
                    ReportBestEffortFailure: Engine.HostEvents.ReportOutboundFailure
                }, reader.Token).ConfigureAwait(false)
        } finally {
            FinishTransportClose(tracked, quiescence)
        }
    }

    private func BindWriter(output OutboundFrameWriter) {
        lock Engine.SessionGate {
            if closed || Engine.IsClosingLocked { throw ObjectDisposedException("ConnectionScope") }
            InstallWriterLocked(output)
            framedWriterBound = true
        }
    }

    internal func IssueCallback(method string, args JsonElement, sessionId string?, token CancellationToken) Task[CallbackReply] {
        let (_, reply) = QueueCallback(method, args, sessionId, token, nil)
        return reply
    }

    internal func QueueCallback(method string, args JsonElement, sessionId string?, token CancellationToken,
                                target SessionAttachment?) (bool, Task[CallbackReply]) {
        var closeWriter = false
        var queued bool
        var id int64
        let waiter = TaskCompletionSource[CallbackReply](TaskCreationOptions.RunContinuationsAsynchronously)
        lock callbackIssueGate {
            lock Engine.SessionGate {
                if closeReason != nil || callbackInputClosed || !framedWriterBound {
                    throw StructuredRequestException(RequestAdmission.Inactive(ConnectionId))
                }
                if phase == ConnectionPhase.Unauthenticated {
                    throw StructuredRequestException(RequestAdmission.AuthenticationRequired())
                }
            }
            token.ThrowIfCancellationRequested()
            if callbackId == int64.MaxValue { throw InvalidOperationException("Callback request ids exhausted.") }
            id = callbackId + 1L
            let body = OutboundCallback.Encode(id, method, args, sessionId)
            lock Engine.SessionGate {
                if closeReason != nil || callbackInputClosed {
                    throw StructuredRequestException(RequestAdmission.Inactive(ConnectionId))
                }
                if target != nil && (!object.ReferenceEquals(target.Connection, this) ||
                    !target.IsAttached || !Engine.IsSessionLiveLocked(target.Session)) {
                    throw OutboundCallback.ClosedError()
                }
                callbackId = id
                callbacks.Add(id, waiter)
                if target != nil { Registry.PendingCallbackOwnership.Add(id, target.Session) }
                queued = writer!!.TryEnqueue(body)
                if !queued {
                    let _ = callbacks.Remove(id)
                    let _ = Registry.PendingCallbackOwnership.Remove(id)
                    waiter.SetResult(CallbackClosed())
                    closeWriter = RefuseCallbackWriterLocked()
                } else {
                    // A dispatched session callback counts as session activity for the idle sweep.
                    target?.Session.TouchActivityLocked()
                }
            }
        }
        if closeWriter { StopInput() }
        return (queued, queued ? WaitForReplyAsync(id, waiter.Task, token) : waiter.Task)
    }

    private async func WaitForReplyAsync(id int64, reply Task[CallbackReply], token CancellationToken) Task[CallbackReply] {
        using let cancel = NonblockingCancellationRegistration(token.UnsafeRegister(_ -> CancelCallback(id, token), nil))
        return await reply.ConfigureAwait(false)
    }

    private func CancelCallback(id int64, token CancellationToken) {
        let frame = OutboundCallback.Encode(id, "$/cancelRequest", default(JsonElement), nil)
        var closeWriter = false
        lock Engine.SessionGate {
            if closeReason == nil && callbacks.Remove(id, out let waiter) {
                let _ = Registry.PendingCallbackOwnership.Remove(id)
                waiter.SetCanceled(token)
                if !writer!!.TryEnqueue(frame) { closeWriter = RefuseCallbackWriterLocked() }
            }
        }
        if closeWriter { StopInput() }
    }

    private func RefuseCallbackWriterLocked() bool {
        if writer!!.HasReliableEncodeFailure {
            // Let the writer finish flushing earlier frames and report its encode failure.
            CloseCallbackInputLocked()
            return false
        }
        return ClaimCloseLocked(ConnectionCloseReason.WriterRefused)
    }

    private func MayAcceptReply(id JsonRpcIdToken) bool {
        if !id.TryGetPositiveInt64(out let number) { return false }
        lock Engine.SessionGate { return closeReason == nil && callbacks.ContainsKey(number) }
    }

    private func ReceiveReply(classification JsonRpcClassification) {
        var message JsonRpcMessage
        var error bool
        if let result = classification as Response {
            message = result.Message
            error = false
        } else if let failure = classification as ErrorResponse {
            message = failure.Message
            error = true
        } else { return }
        let id = JsonRpcIdToken(JsonTokenType.Number, message.RawIdUtf8)
        if id.TryGetPositiveInt64(out let number) {
            let reply = if error { CallbackFailed(CallbackFailure(message.Body.GetProperty("error").Clone(), nil)) }
                        else { CallbackResult(message.Body.GetProperty("result").Clone()) }
            SettleReply(number, reply)
        }
    }

    private func SettleReply(id int64, reply CallbackReply) {
        lock Engine.SessionGate {
            if closeReason == nil && callbacks.Remove(id, out let waiter) {
                let _ = Registry.PendingCallbackOwnership.Remove(id)
                waiter.SetResult(reply)
            }
        }
    }

    private func CloseCallbackInput() {
        lock Engine.SessionGate { CloseCallbackInputLocked() }
    }

    private func CloseCallbackInputLocked() {
        callbackInputClosed = true
        for waiter in callbacks.Values { waiter.SetResult(CallbackClosed()) }
        callbacks.Clear()
        Registry.PendingCallbackOwnership.Clear()
    }

    internal func TryRegisterInbound(id (JsonValueKind, string), request InboundRequestLifetime) bool {
        lock Engine.SessionGate {
            // Closed connections still get the normal admission verdict, without a new entry.
            return closed || inbound.TryAdd(id, request)
        }
    }

    internal func FindInbound(id JsonElement) InboundRequestLifetime? {
        if let key = InboundRequestId.Read(id) {
            lock Engine.SessionGate { return inbound.GetValueOrDefault(key) }
        }
        return nil
    }

    private func IsDuplicateInbound(id JsonRpcIdToken) bool ->
        FindInbound(JsonElement.Parse(JsonSurrogateRepair.Repair(id.RawUtf8).Span)) != nil

    internal func FinishInbound(id (JsonValueKind, string), request InboundRequestLifetime,
        output OutboundFrameWriter, body ReadOnlyMemory[uint8], retained InboundJsonRpcMessage?,
        notifications IReadOnlyList[ReadOnlyMemory[uint8]]?, onFlushed Action?, handshakeClient ConnectedClient?) bool {
        request.Settle()
        lock Engine.SessionGate {
            RemoveInboundLocked(id, request)
            let afterFlush Action? = if handshakeClient != nil && Transport == ConnectionTransport.Stdio &&
                Engine.PowerShellPrewarmEnabled { Engine.StartPowerShellPrewarm } else { onFlushed }
            let queued = output.TryEnqueueReply(body, retained, notifications, afterFlush)
            if queued && handshakeClient != nil && closeReason == nil {
                RecordClient(handshakeClient.ClientInfo, handshakeClient.SupportsClientTasks, handshakeClient.Experimental,
                    handshakeClient.Purpose, handshakeClient.SupportedTaskKinds)
                handshakeCompleted = true
                MarkAuthenticated()
            }
            return queued
        }
    }

    internal func RemoveInbound(id (JsonValueKind, string), request InboundRequestLifetime) {
        request.Settle()
        lock Engine.SessionGate { RemoveInboundLocked(id, request) }
    }

    private func RemoveInboundLocked(id (JsonValueKind, string), request InboundRequestLifetime) {
        if Object.ReferenceEquals(inbound.GetValueOrDefault(id), request) { let _ = inbound.Remove(id) }
    }

    internal func RegisterSettlement(method string, sessionId string, requestId JsonElement) IDisposable {
        let id = ReadSettlementId(requestId) ?? throw ArgumentException("Expected a string or number request ID.", "requestId")
        lock Engine.SessionGate {
            RequireRegistrationOpenLocked()
            let registration = SettlementRegistration(this, method, sessionId, requestId.ValueKind, id)
            let _ = settlements.Add(registration)
            return registration
        }
    }

    internal func MatchesSettlement(request Request) bool {
        lock Engine.SessionGate {
            if settlements.Count == 0 { return false }
            let parameters = request.Message.Parameters ?? default(JsonElement)
            if parameters.ValueKind != JsonValueKind.Object ||
               !parameters.TryGetProperty("sessionId", out let binding) || binding.ValueKind != JsonValueKind.String {
                return false
            }
            let sessionId = binding.GetString()
            let requestId = request.Message.Id
            let id = ReadSettlementId(requestId)
            if id == nil { return false }
            for entry in settlements {
                if entry.Method == request.Method && entry.SessionId == sessionId &&
                   entry.IdKind == requestId.ValueKind && entry.Id == id { return true }
            }
            return false
        }
    }

    private func ReadSettlementId(id JsonElement) string? ->
        switch id.ValueKind {
            case JsonValueKind.String: id.GetString()
            case JsonValueKind.Number: id.GetRawText()
            default: nil
        }

    private class SettlementRegistration : IDisposable {
        private let connection ConnectionScope
        internal let Method string
        internal let SessionId string
        internal let IdKind JsonValueKind
        internal let Id string

        internal init(connection ConnectionScope, method string, sessionId string, idKind JsonValueKind, id string) {
            this.connection = connection
            Method = method
            SessionId = sessionId
            IdKind = idKind
            Id = id
        }

        public func Dispose() {
            lock connection.Engine.SessionGate {
                let _ = connection.settlements.Remove(this)
            }
        }
    }

    internal func Dispatch(method string, args JsonElement, session SessionScope?, token CancellationToken,
                           rawOptions ReadOnlyMemory[uint8] = default(ReadOnlyMemory[uint8])) NativeDispatch {
        if session != nil && Engine.Router.FindInbound(method)?.Scope != "server" {
            return DispatchResolvedSession(method, args, session, token)
        }
        if IsDirect {
            if !IsOpen() { throw StructuredRequestException(RequestAdmission.Inactive(ConnectionId)) }
            if let error = RequestAdmission.CheckShutdown(Engine.ShutdownPhase, this, method) {
                throw StructuredRequestException(error)
            }
        }
        if let route = Engine.Router.Resolve(this, method, session) {
            if method == SessionCreate.Method && route.Metadata?.EngineHandled == true && Engine.Queries != nil {
                return NativeResult(Engine.InvokeWorkAsync[JsonElement](() -> SessionCreate.CreateAsync(this, args, token,
                    rawOptions: rawOptions)))
            }
            if SessionQueries.IsLifecycle(method) && route.Metadata?.EngineHandled == true {
                return NativeResult(Task.FromResult(SessionQueries.Invoke(this, method, args, token)))
            }
            if method == SessionResume.Method && route.Metadata?.EngineHandled == true && Engine.Queries != nil {
                return NativeResult(Engine.InvokeWorkAsync[JsonElement](() -> SessionResume.ResumeAsync(this, args, token, rawOptions)))
            }
            return route.Invoke(this, session, args, token)
        }
        return NativeUnknown(RequestErrorCode.MethodNotFound)
    }

    private func DispatchResolvedSession(method string, args JsonElement, session SessionScope, token CancellationToken) NativeDispatch {
        var bound BoundRoute
        lock Engine.SessionGate {
            token.ThrowIfCancellationRequested()
            if closed { throw StructuredRequestException(RequestAdmission.Inactive(ConnectionId)) }
            if let error = RequestAdmission.CheckShutdown(Engine.ShutdownPhase, this, method) {
                throw StructuredRequestException(error)
            }
            let route = Engine.Router.Resolve(this, method, session)
            if route == nil || !Engine.IsSessionLiveLocked(session) {
                return NativeUnknown(RequestErrorCode.MethodNotFound)
            }
            if let error = RequestAdmission.CheckAccess(this, route.Metadata) {
                throw StructuredRequestException(error)
            }
            if route.Handler == nil { return NativeEngine(route.Metadata!!) }
            bound = route
        }
        let invoke Func[Task[JsonElement]] = () -> SessionDispatch.InvokeAsync[JsonElement](session, method, args, token,
            () -> InvokeLeasedAsync(bound.Metadata?.Access.OwnerOnly == true, method, session, args, token))
        return NativeResult(if method == ExternalToolRpc.SetMethod {
            Engine.Requests.ReserveToolSet(session.PublicId).InvokeAsync[JsonElement](invoke)
        } else { invoke() })
    }

    private async func InvokeLeasedAsync(ownerOnly bool, method string, session SessionScope, args JsonElement,
                                        token CancellationToken) Task[JsonElement] {
        var bound BoundRoute
        var lease IDisposable
        lock Engine.SessionGate {
            token.ThrowIfCancellationRequested()
            if closed { throw StructuredRequestException(RequestAdmission.Inactive(ConnectionId)) }
            if let error = RequestAdmission.CheckShutdown(Engine.ShutdownPhase, this, method) {
                throw StructuredRequestException(error)
            }
            if !Engine.IsSessionRequestVisibleLocked(session, method) {
                if ownerOnly { throw StructuredRequestException(RequestAdmission.Unhandled(method)) }
                throw StructuredRequestException(SessionPreparation.UnknownSession(method, session.PublicId))
            }
            bound = Engine.Router.Resolve(this, method, session) ??
                throw StructuredRequestException(RequestAdmission.Unhandled(method))
            session.TouchActivityLocked()
            lease = session.TryLeaseRequest(false) ?? throw StructuredRequestException(RequestAdmission.ShuttingDown())
        }
        using let held = if method is FeatureFlagRpc.ReadMethod or SessionShutdownRpc.Method {
            lease.Dispose()
            default(IDisposable?)
        } else { lease }
        let result = (bound.Invoke(this, session, args, token) as NativeResult)!!
        return await result.Response.ConfigureAwait(false)
    }

    internal func AttachSession(session SessionScope, borrowed bool = false, dispatch RequestDispatch? = nil,
                                streaming bool = false, includeSubAgentStreamingEvents bool = true) SessionAttachment {
        ArgumentNullException.ThrowIfNull(session)
        lock Engine.SessionGate {
            if IsDirect { throw InvalidOperationException("The direct connection does not attach to sessions.") }
            RequireRegistrationOpenLocked()
            Engine.RequireSessionLocked(session)
            return AddAttachmentLocked(session, borrowed, dispatch: dispatch, streaming: streaming,
                includeSubAgentStreamingEvents: includeSubAgentStreamingEvents)
        }
    }

    internal func RequireRegistrationOpenLocked() {
        if phase == ConnectionPhase.Closed { throw ObjectDisposedException("ConnectionScope") }
        if closeReason != nil {
            throw StructuredRequestException(RequestAdmission.Inactive(ConnectionId))
        }
    }

    internal func AddAttachmentLocked(session SessionScope, borrowed bool, constructing bool = false,
                                      dispatch RequestDispatch? = nil, streaming bool = false,
                                      includeSubAgentStreamingEvents bool = true,
                                      callbackFlags ImmutableHashSet[string]? = nil, deferOwnership bool = false) SessionAttachment {
        if session.AttachmentCloseClaimed { throw ObjectDisposedException(nameof(SessionScope)) }
        if attachments.ContainsKey(session) {
            throw InvalidOperationException("Session is already attached.")
        }
        let handle = SessionAttachment(this, session, borrowed, streaming, includeSubAgentStreamingEvents, callbackFlags)
        if dispatch != nil { handle.ClaimLocked(dispatch) }
        let owns = !borrowed && !deferOwnership && CanOwnForCleanupLocked()
        let reference = if !owns { nil } else {
            Engine.Routes.TryReference(session.Route!!.Key, constructing: constructing) ?? throw ObjectDisposedException("SessionScope")
        }
        attachments.Add(session, handle)
        session.Attachments.Add(this, reference)
        if owns {
            session.OwnerAttachedLocked()
        }
        session.HostEvents.RoutingChanged()
        return handle
    }

    internal func HasOwningAttachment(session SessionScope) bool -> FindOwningAttachment(session) != nil

    internal func FindAttachmentLocked(session SessionScope) SessionAttachment? ->
        if attachments.TryGetValue(session, out let current) { current } else { nil }

    internal func CanSetExternalToolsLocked(session SessionScope) bool ->
        IsExternalToolOwnerLiveLocked && CanRouteHostCapabilityLocked && PassesTokenGateLocked && (IsDirect || attachments.ContainsKey(session))

    internal prop IsExternalToolOwnerLiveLocked bool -> !closed && closeReason == nil

    internal func TrackDirectExternalToolsLocked(session SessionScope, registered bool) {
        if !IsDirect { return }
        let _ = directToolSessions.RemoveAll(item -> !item.TryGetTarget(out let target) || target == session)
        if registered { directToolSessions.Add(WeakReference[SessionScope](session)) }
    }

    internal func AddCreatedAttachmentLocked(session SessionScope, options JsonElement?, dispatch RequestDispatch?,
                                             constructing bool = false, callbackFlags ImmutableHashSet[string]? = nil) {
        let _ = AddAttachmentLocked(session, false, constructing: constructing, dispatch: dispatch,
            streaming: EventEmissionFields.BooleanOption(options, "streaming", false),
            includeSubAgentStreamingEvents: EventEmissionFields.BooleanOption(options, "includeSubAgentStreamingEvents", true),
            callbackFlags: callbackFlags)
    }

    internal func AttachCreatedSessionLocked(session SessionScope, settings SessionCreatePlan) {
        let dispatch = settings.Dispatch
        if !attachments.TryGetValue(session, out let current) {
            AddCreatedAttachmentLocked(session, settings.Options, dispatch, callbackFlags: settings.CallbackFlags)
        } else if dispatch != nil && (current.IsProvisional || session.CreateGenerationLocked == CreateGeneration.AwaitingReply) {
            current.ClaimLocked(dispatch)
        }
    }

    internal func StageResumeLocked(session SessionScope, options JsonElement, cursor int64) (SessionAttachment?, bool) {
        if IsDirect { return (nil, false) }
        let exists = attachments.TryGetValue(session, out let current)
        let target = current ?? AddAttachmentLocked(session, false,
            streaming: EventEmissionFields.BooleanOption(options, "streaming", false),
            includeSubAgentStreamingEvents: EventEmissionFields.BooleanOption(options, "includeSubAgentStreamingEvents", true),
            deferOwnership: true)
        if target.IsProvisional || target.ResumeGate != nil {
            throw InvalidOperationException("Session attachment is awaiting its open response.")
        }
        target.ResumeGate = CreateEventGate()
        target.ResumeJoining = !exists
        target.ResumeOverflowed = false
        if !exists { target.LastDeliveredSequence = cursor }
        return (target, !exists)
    }

    internal func ReserveResumeOwnerLocked(target SessionAttachment?) SessionRouteReference? {
        if target?.ResumeJoining != true || !CanOwnForCleanupLocked() { return nil }
        return Engine.Routes.TryReference(target.Session.Route!!.Key) ??
            throw ObjectDisposedException(nameof(SessionScope))
    }

    internal func RequiresResumeOwnerLocked(target SessionAttachment?) bool ->
        target?.ResumeJoining == true && CanOwnForCleanupLocked()

    internal func CommitResumeLocked(target SessionAttachment, options JsonElement, callbacks ImmutableHashSet[string],
                                     replied bool, reference SessionRouteReference?) {
        if !replied && writer != nil { target.ResumeGate?.EnqueueTo(writer!!) }
        target.ApplyResumeOptionsLocked(options, callbacks)
        if reference != nil {
            target.Session.Attachments.SetReference(this, reference)
            target.Session.OwnerAttachedLocked()
        }
        target.ResumeGate = nil
        target.ResumeJoining = false
    }

    internal func AbortResume(target SessionAttachment, isNew bool) {
        lock Engine.SessionGate {
            let buffered = target.ResumeGate
            if !isNew && !target.ResumeOverflowed {
                target.ResumeGate = nil
                if buffered != nil && writer != nil && IsEventRecipientLocked(target) { buffered.EnqueueTo(writer!!) }
                return
            }
        }
        DetachSession(target.Session, target)
        lock Engine.SessionGate { target.ResumeGate = nil }
    }

    internal func AttachLiveSessionLocked(session SessionScope) SessionAttachment {
        if IsDirect { throw InvalidOperationException("The direct connection does not attach to sessions.") }
        if !attachments.TryGetValue(session, out let current) { return AddAttachmentLocked(session, false) }
        if current.IsProvisional || current.ResumeGate != nil {
            throw InvalidOperationException("Session attachment is awaiting its open response.")
        }
        WithdrawSessionEventsLocked(current)
        let handle = SessionAttachment(this, session, current.Borrowed, current.EventRecipient.Streaming,
            current.EventRecipient.IncludeSubAgentStreamingEvents, current.CallbackFlags)
        attachments[session] = handle
        session.EventDelivery.RoutingChangedLocked()
        return handle
    }

    internal func FindOwningAttachment(session SessionScope) SessionAttachment? {
        lock Engine.SessionGate {
            if authenticated && CanOwnForCleanupLocked() && attachments.TryGetValue(session, out let current) &&
               !current.Borrowed && !current.ResumeJoining && Engine.IsSessionLiveLocked(session) { return current }
            return nil
        }
    }

    internal func FindOwningSession(publicId string) SessionScope? {
        lock Engine.SessionGate {
            if !authenticated || !CanOwnForCleanupLocked() { return nil }
            // A miss must not depend on whether another connection has this session.
            for entry in attachments {
                if !entry.Value.Borrowed && !entry.Value.ResumeJoining && entry.Key.PublicId == publicId && Engine.IsSessionLiveLocked(entry.Key) {
                    return entry.Key
                }
            }
            return nil
        }
    }

    private func CanOwnForCleanupLocked() bool ->
        phase == ConnectionPhase.Active && (!TokenRequired || authenticated) && !IsExtension && !IsDirect

    internal func IsAttached(handle SessionAttachment) bool {
        lock Engine.SessionGate {
            return !handle.Session.IsClosing &&
                attachments.TryGetValue(handle.Session, out let current) && Object.ReferenceEquals(current, handle)
        }
    }

    internal async func ReleaseSessionAttachmentAsync(id string, kind SessionShutdownKind,
                                                      token CancellationToken) Task[bool] {
        var target SessionAttachment? = nil
        lock Engine.SessionGate {
            if releasingSessions.Contains(id) { return false }
            for entry in attachments {
                if entry.Key.PublicId == id {
                    target = entry.Value
                    break
                }
            }
            if target == nil { return kind == SessionShutdownKind.LastOwnerDetached }
            let _ = releasingSessions.Add(id)
        }
        let attachment = target!!
        try {
            let pending = attachment.Session.ReleaseAttachmentAsync(attachment, kind, token)
            return await pending.ConfigureAwait(false)
        } finally {
            lock Engine.SessionGate { let _ = releasingSessions.Remove(id) }
        }
    }

    internal func HasAttachmentLocked(target SessionAttachment) bool ->
        attachments.TryGetValue(target.Session, out let current) && Object.ReferenceEquals(current, target)

    internal func IsProvisionalOwnerLocked(session SessionScope) bool ->
        attachments.TryGetValue(session, out let attachment) && attachment.IsProvisional

    internal func DetachSession(session SessionScope, expected SessionAttachment? = nil) {
        let _ = DetachSessionCore(session, expected, nil, out let orphaned)
        if orphaned { NotifyOrphaned(session) }
    }

    internal func DiscardAttachmentClaimAsync(attachment SessionAttachment, dispatch RequestDispatch) Task {
        let retire = DetachSessionCore(attachment.Session, attachment, dispatch, out let orphaned)
        if orphaned { NotifyOrphaned(attachment.Session) }
        return if retire { attachment.Session.CloseAfterRejectedCreateAsync() } else { Task.CompletedTask }
    }

    internal func DetachLifecycleAttachmentLocked(target SessionAttachment) bool {
        let _ = DetachSessionCore(target.Session, target, nil, out let orphaned)
        return orphaned
    }

    private func DetachSessionCore(session SessionScope, expected SessionAttachment?, failedClaim RequestDispatch?,
                                   out orphaned bool) bool {
        orphaned = false
        var retireCreate = false
        lock Engine.SessionGate {
            if failedClaim != nil {
                let claimed = expected!!
                if !claimed.ReleaseClaimLocked(failedClaim) { return false }
                claimed.ReleaseCommittedLifecycleLocked(if ReceivesLifecycleLocked { writer } else { nil })
            }
            if expected == nil || (attachments.TryGetValue(session, out let current) && Object.ReferenceEquals(current, expected)) {
                if attachments.Remove(session, out let removed) {
                    WithdrawSessionEventsLocked(removed)
                    RejectOwnedCallbacksLocked(session)
                    if ReleaseOwnerLocked(session) { orphaned = ClaimOrphanNoticeLocked(session) }
                    session.Attachments.Remove(this)
                    session.HostEvents.RoutingChanged()
                    RemoveExternalLocked(session)
                }
            }
            if failedClaim != nil { retireCreate = session.TryClaimFailedCreateReplyLocked() }
        }
        return retireCreate
    }

    private func RejectOwnedCallbacksLocked(session SessionScope) {
        for entry in Registry.PendingCallbackOwnership {
            if !Object.ReferenceEquals(entry.Value, session) { continue }
            let _ = Registry.PendingCallbackOwnership.Remove(entry.Key)
            if callbacks.Remove(entry.Key, out let waiter) { waiter.SetResult(CallbackClosed()) }
        }
    }

    internal func StartWriter(encoder IFrameEncoder, sink IOutboundFrameSink, onFatal Action[Exception]) OutboundFrameWriter {
        lock Engine.SessionGate {
            if closed || Engine.IsClosingLocked { throw ObjectDisposedException("ConnectionScope") }
            if IsDirect { throw InvalidOperationException("The direct connection has no outbound writer.") }
            if writer != nil || transportStarted { throw InvalidOperationException("The connection already has a writer or running transport.") }
            let created = OutboundFrameWriter(Tasks, encoder, sink, onFatal, CancellationToken.None,
                Engine.HostEvents.EnterOrigin, Engine.HostEvents.ReportOutboundFailure)
            InstallWriterLocked(created)
            return created
        }
    }

    private func InstallWriterLocked(output OutboundFrameWriter) {
        Volatile.Write(ref writer, output)
        Engine.TrackConnectionWriterLocked(this, output)
        while pendingHostEvents.TryDequeue(out let body) {
            if !output.TryEnqueueBestEffort(body) {
                pendingHostEvents.Clear()
                break
            }
        }
        for session in attachments.Keys {
            session.HostEvents.RoutingChanged()
            session.EventDelivery.RoutingChangedLocked()
        }
    }

    internal func FindEventRecipientLocked(session SessionScope, record RecordedSessionEvent, envelope SessionEventEnvelope,
                                           owner SessionEventRecipient?, broadcast bool = false) SessionEventRecipient? {
        if IsDirect || closeReason != nil || !PassesTokenGateLocked ||
           !attachments.TryGetValue(session, out let target) || record.Ordinal <= target.LastDeliveredSequence {
            return nil
        }
        if record.ResumeReplyConnection == ConnectionId { return nil }
        return if target.EventRecipient.IncludesEvent(envelope, owner, broadcast) { target.EventRecipient } else { nil }
    }

    private func WithdrawSessionEventsLocked(target SessionAttachment) {
        if closeReason == nil && PassesTokenGateLocked { target.Session.EventDelivery.WithdrawLocked(target) }
    }

    internal func IsEventRecipientLocked(target SessionAttachment) bool ->
        closeReason == nil && PassesTokenGateLocked && writer?.IsAccepting != false &&
        attachments.TryGetValue(target.Session, out let current) && Object.ReferenceEquals(current, target)

    internal func HandoffSessionEventLocked(target SessionAttachment, ordinal int64, body []uint8,
                                            id string, type string, ephemeral bool, clock TimeProvider?, start int64,
                                            configuration bool = false) bool {
        if !IsEventRecipientLocked(target) || ordinal <= target.LastDeliveredSequence { return true }
        if TryGateResumeLocked(target, ReadOnlyMemory[uint8](body)) {
            target.LastDeliveredSequence = ordinal
            return true
        }
        if target.IsProvisional {
            if configuration || CreateEventGate.Survives(type, ephemeral) {
                let _ = target.TryGateLocked(ReadOnlyMemory[uint8](body), CreateEventGate.SnapshotKey(type, ephemeral), id)
            }
            target.LastDeliveredSequence = ordinal
            return true
        }
        let output = writer
        if output == nil { return false }
        switch output.TryEnqueueForDelivery(ReadOnlyMemory[uint8]((body.Clone() as []uint8)!!), clock, start,
            Limits.SessionHostEventDeliveryDeadline, CancellationToken.None, CancellationToken.None) {
            case OutboundEnqueueResult.Queued { target.LastDeliveredSequence = ordinal }
            case OutboundEnqueueResult.Expired {
                target.Session.EventDelivery.FailAtDeadlineLocked()
                return false
            }
            default {}
        }
        return true
    }

    internal prop ReceivesLifecycleLocked bool -> !IsDirect && authenticated && closeReason == nil

    internal func StageLifecycleForClaimLocked(session SessionScope, body ReadOnlyMemory[uint8]) {
        if ReceivesLifecycleLocked && attachments.TryGetValue(session, out let target) {
            let _ = target.TryGateLocked(body)
        }
    }

    internal func HandoffLifecycleLocked(session SessionScope, body ReadOnlyMemory[uint8]) {
        if !ReceivesLifecycleLocked { return }
        if attachments.TryGetValue(session, out let target) &&
            (TryGateResumeLocked(target, body) || target.TryGateCommittedLifecycleLocked(body)) { return }
        if let output = writer { let _ = output.TryEnqueue(body) }
    }

    private func TryGateResumeLocked(target SessionAttachment, body ReadOnlyMemory[uint8]) bool {
        guard let resume = target.ResumeGate else { return false }
        if !target.ResumeOverflowed && !resume.TryAdd(body) { target.ResumeOverflowed = true }
        return true
    }

    internal func CommitObservedLifecycleLocked(session SessionScope, pending CreateEventGate) {
        if !ReceivesLifecycleLocked { return }
        let attachment = attachments.GetValueOrDefault(session)
        if attachment?.ResumeGate != nil {
            let frames = List[ReadOnlyMemory[uint8]]()
            pending.AppendTo(frames)
            for body in frames { let _ = TryGateResumeLocked(attachment, body) }
        } else if attachment?.IsProvisional == true {
            attachment.KeepCommittedLifecycleLocked(pending)
        } else if let output = writer { pending.EnqueueTo(output) }
    }

    // Producers hold the bus lock, so these checks must not take SessionGate.
    // The pump rechecks authoritatively under SessionGate.
    internal prop IsHostEventAddressLive bool -> !IsDirect && !closed

    internal prop CanReceiveHostEvents bool ->
        IsHostEventAddressLive && (!TokenRequired || Volatile.Read(in authenticated)) &&
            Volatile.Read(in writer)?.IsAccepting != false

    internal func EnqueueHostEvent(body ReadOnlyMemory[uint8]) {
        lock Engine.SessionGate {
            if IsDirect || closed || Engine.IsClosingLocked || !PassesTokenGateLocked { return }
            if let current = writer {
                let _ = current.TryEnqueueBestEffort(body)
            } else {
                pendingHostEvents.Enqueue(body)
            }
        }
    }

    internal func EnqueueReplayDecision(body ReadOnlyMemory[uint8]) {
        var closeWriter = false
        lock Engine.SessionGate {
            if let output = writer {
                if ReceivesLifecycleLocked && !output.TryEnqueue(body) { closeWriter = RefuseCallbackWriterLocked() }
            }
        }
        if closeWriter { StopInput() }
    }

    // Called with Engine.SessionGate held, so readiness and attachment are tested for the same recipient.
    internal func HandoffHostEventLocked(session SessionScope, body ReadOnlyMemory[uint8], clock TimeProvider?,
                                         start int64) HostEventWriterHandoff {
        if closed || !PassesTokenGateLocked || !attachments.ContainsKey(session) { return HostEventWriterHandoff.NotRecipient }
        let current = writer
        if current == nil { return HostEventWriterHandoff.BeforeWriter }
        if !current.IsAccepting { return HostEventWriterHandoff.NotRecipient }
        return switch current.TryEnqueueForDelivery(body, clock, start, Limits.SessionHostEventDeliveryDeadline,
                                                     session.CallerCancellation, session.Tasks.Token, bestEffort: true) {
            case OutboundEnqueueResult.Queued: HostEventWriterHandoff.Queued
            case OutboundEnqueueResult.Closed: HostEventWriterHandoff.NotRecipient
            case OutboundEnqueueResult.Cancelled: HostEventWriterHandoff.Cancelled
            default: HostEventWriterHandoff.Expired
        }
    }

    public func Dispose() {
        var framed bool
        lock Engine.SessionGate {
            if !ClaimCloseLocked(ConnectionCloseReason.Owner) { return }
            framed = transportStarted
            MoveTo(ConnectionPhase.Closing)
            SignalLifetimeLocked()
        }
        if framed {
            StopInput()
        } else {
            CleanupRegistrations()
            CloseCallbackInput()
            FinishTransportClose()
        }
    }

    private func StopInput() {
        let stop = readStop.CancelAsync()
        stop.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = stop.Exception })
    }

    private func BeginFatalDrain() {
        // Refuse callbacks before sealing; decoded requests can still pass admission during the flush.
        lock Engine.SessionGate { let _ = ClaimCloseLocked(ConnectionCloseReason.FatalFrame) }
    }

    private func ClaimWriterFailure() {
        lock Engine.SessionGate { let _ = ClaimCloseLocked(ConnectionCloseReason.TransportError) }
    }

    private func BeginTransportClose(clean bool) {
        lock Engine.SessionGate {
            if closed { return }
            let _ = ClaimCloseLocked(clean ? ConnectionCloseReason.PeerEof : ConnectionCloseReason.TransportError)
            MoveTo(ConnectionPhase.Closing)
        }
    }

    private func FinishTransportClose(tracked bool = false, quiescence Task? = nil) {
        var output OutboundFrameWriter?
        lock Engine.SessionGate {
            if phase == ConnectionPhase.Closed { return }
            BeginTransportClose(false)
            SignalLifetimeLocked()
            MoveTo(ConnectionPhase.Closed)
            CloseCallbackInputLocked()
            inbound.Clear()
            output = writer
            Volatile.Write[OutboundFrameWriter?](ref writer, nil)
            framedWriterBound = false
            if !IsDirect { Engine.Connections.Remove(this) }
        }
        if !IsDirect { Engine.Process.CloseConnection(this) }
        if !IsDirect {
            using let work = Engine.EnterCloseHook()
            try { Engine.Process.SessionHost.ConnectionClosed(this) }
            catch (error Exception) { Engine.HostEvents.ReportDeliveryFailure(error) }
        }
        if tracked && output != nil {
            output.OnCompleted(() -> FinishClose(quiescence))
        } else { FinishClose(quiescence) }
    }

    private func ClaimCloseLocked(reason ConnectionCloseReason) bool {
        if closeReason != nil { return false }
        // Fence registrations without closing request admission during fatal drain.
        for attachment in attachments.Values { WithdrawSessionEventsLocked(attachment) }
        closeReason = reason
        Engine.ClearForegroundLocked(this)
        Engine.TrackConnectionDrainLocked(closeDrain)
        return true
    }

    private func CleanupAsync(token CancellationToken) Task {
        CleanupRegistrations()
        return Task.WhenAll(lifetimeCompletion, Engine.Requests.HandleConnectionClose(this, token))
    }

    private func CleanupRegistrations() {
        let orphaned = List[SessionScope]()
        let candidates = List[KeyValuePair[SessionScope, OrphanRetirementClaim]]()
        let toolSessions = List[SessionScope]()
        let detached = List[SessionAttachment]()
        lock Engine.SessionGate {
            SignalLifetimeLocked()
            for tracked in directToolSessions {
                if tracked.TryGetTarget(out let session) {
                    RemoveExternalLocked(session)
                    toolSessions.Add(session)
                }
            }
            directToolSessions.Clear()
            let former = List[SessionAttachment](attachments.Values)
            for entry in former { toolSessions.Add(entry.Session) }
            detached.AddRange(former)
            attachments.Clear()
            pendingHostEvents.Clear()
            for entry in former {
                try {
                    // Fatal-frame cleanup can release references before the phase changes.
                    let _ = ReleaseOwnerLocked(entry.Session)
                    entry.Session.Attachments.Remove(this)
                    entry.Session.HostEvents.RoutingChanged()
                    RemoveExternalLocked(entry.Session)
                } catch (error Exception) {
                    Engine.HostEvents.ReportDeliveryFailure(error)
                }
            }
            settlements.Clear()
            Registry.ExternalTools.Clear()
            Registry.Commands.Clear()
            Registry.Workflows.Clear()
            Registry.Providers.Clear()
            Registry.CallbackFlags.Clear()
            Registry.PendingCallbackOwnership.Clear()
            let reap = !SupervisedHost && Engine.ShutdownPhase == RequestShutdownPhase.Running &&
                Engine.LaunchConfiguration.KeepOwnerlessSessions <= TimeSpan.Zero
            for entry in closingOwners {
                let session = entry.Key
                if !IsOrphanedLocked(session) { continue }
                // Pruning may release the last peer after our own reference is already gone.
                let claim = if session.Attachments.LastOwnerWasCollected { session.ClaimOrphanRetirementLocked() } else { entry.Value }
                if claim == nil || claim.Token.IsCancellationRequested { continue }
                if ClaimOrphanNoticeLocked(session) { orphaned.Add(session) }
                if reap { candidates.Add(KeyValuePair[SessionScope, OrphanRetirementClaim](session, claim)) }
            }
            closingOwners.Clear()
        }
        using let independent = LockOwnerScope.ResetForIndependentWork()
        // Owned tool calls are rejected before an orphaned session can retire with a different reason.
        orphanRetirement = Task.WhenAll(toolSessions.Select(session -> RejectOwnedToolRequestsAsync(session))
            .Concat(detached.Select(entry -> ResolveDetachedPromptsAsync(entry)))
            .Concat(candidates.Select(claim -> claim.Key.RetireOrphanAsync(claim.Value))))
        for session in orphaned { NotifyOrphaned(session) }
    }

    // A closed owner can never answer, so its waiting external tool calls fail now.
    private func RejectOwnedToolRequestsAsync(session SessionScope) Task ->
        session.PendingRequests.CancelResponderAsync(PendingRequestResponder(ConnectionId, ExternalToolOwnerId),
            ExternalToolPendingRequest.OwnerGoneReason)

    // Prompts this connection was answering are re-resolved to the remaining attachments.
    private func ResolveDetachedPromptsAsync(entry SessionAttachment) Task {
        try {
            return Engine.InvokeWorkAsync(() -> Engine.Process.SessionHost.ResolveDetachedPromptsAsync(entry))
        } catch (error Exception) {
            return Task.FromException(error)
        }
    }

    private func ReleaseOwnerLocked(session SessionScope) bool {
        if !session.Attachments.ReleaseReference(this) { return false }
        session.NotifyOwnershipChangedLocked()
        let orphaned = session.CreateGenerationLocked == CreateGeneration.Committed &&
            Engine.IsSessionLiveLocked(session) && !session.Attachments.HasOwners
        if closeReason != nil {
            closingOwners[session] = if orphaned { session.ClaimOrphanRetirementLocked() } else { nil }
        }
        return orphaned
    }

    private func RemoveExternalLocked(session SessionScope) {
        try {
            if let route = session.Route { route.Tools.RemoveExternalLocked(route, this) }
        } catch (error Exception) {
            Engine.HostEvents.ReportDeliveryFailure(error)
        }
    }

    private func IsOrphanedLocked(session SessionScope) bool {
        if session.CreateGenerationLocked != CreateGeneration.Committed || !Engine.IsSessionLiveLocked(session) { return false }
        session.Attachments.PruneCollected()
        return !session.Attachments.HasOwners
    }

    private func ClaimOrphanNoticeLocked(session SessionScope) bool {
        if session.OrphanNotifiedLocked { return false }
        session.OrphanNotifiedLocked = true
        return true
    }

    internal func NotifyOrphaned(session SessionScope) {
        using let work = Engine.EnterWork()
        try { Engine.Process.SessionHost.SessionOrphaned(session) }
        catch (error Exception) { Engine.HostEvents.ReportDeliveryFailure(error) }
    }

    private func SignalLifetimeLocked() {
        if LifetimeToken.IsCancellationRequested { return }
        lifetimeStop = lifetime.CancelAsync()
        lifetimeCompletion = ObserveLifetimeStopAsync(lifetimeStop, transportClock ?? Engine.Clock, teardownReport)
    }

    private async func ObserveLifetimeStopAsync(stopping Task, clock TimeProvider, report Action[TeardownDiagnostic]?) Task {
        try { await stopping.WaitAsync(Limits.ConnectionCloseCleanupTimeout, clock).ConfigureAwait(false) }
        catch (TimeoutException) {
            // CancelAsync wraps callback faults in AggregateException.
            QueueLifetimeTimeoutWarning(report)
        }
        catch (Exception) {
            // Lifetime callbacks must not fault the engine's close join.
        }
    }

    private func QueueLifetimeTimeoutWarning(report Action[TeardownDiagnostic]?) {
        let _ = ThreadPool.UnsafeQueueUserWorkItem((_ object?) -> {
            try {
                if report != nil { report.Invoke(TeardownDiagnostic("lifetime_callbacks_timed_out", true)) }
                else {
                    for listener in Trace.Listeners {
                        (listener as TraceListener)?.TraceEvent(nil, "Galaxy.Runtime.Core", TraceEventType.Warning, 0,
                            "Connection lifetime callbacks exceeded the cleanup deadline.")
                    }
                }
            } catch (Exception) {
                // A diagnostics subscriber cannot interrupt teardown.
            }
        }, nil)
    }

    private func FinishClose(quiescence Task?) {
        try {
            let completion = Task.WhenAll(Tasks.RequestDisposal(), transportTasks?.RequestDisposal() ?? Task.CompletedTask,
                JoinRegistrationCleanupAsync(), lifetimeCompletion, quiescence ?? Task.CompletedTask)
            drained.SetResult(completion)
            if completion.IsCompleted {
                ForgetDrain()
            } else {
                completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(ForgetDrain)
            }
        } catch (ex Exception) {
            drained.SetException(ex)
            let _ = drained.Task.Exception
            rethrow
        }
    }

    private async func JoinRegistrationCleanupAsync() Task {
        try {
            await cleanupCompletion.ConfigureAwait(false)
        } finally {
            // Framed cleanup must let callback rejection proceed while retirement is pending.
            await orphanRetirement.ConfigureAwait(false)
        }
    }

    private func ForgetDrain() {
        let stopping = lifetimeStop
        let source = lifetime
        stopping.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            let _ = stopping.Exception
            source.Dispose()
        })
        Engine.RemoveConnectionDrain(closeDrain)
    }

    private sealed class EngineFrameSink(engine EngineScope, sink IOutboundFrameSink) : IOutboundFrameSink {
        public async func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            using let work = engine.EnterWork()
            let writing = sink.WriteFrameAsync(frame, cancellationToken)
            await writing.ConfigureAwait(false)
        }

        public async func FlushAsync(cancellationToken CancellationToken) ValueTask {
            using let work = engine.EnterWork()
            let flushing = sink.FlushAsync(cancellationToken)
            await flushing.ConfigureAwait(false)
        }
    }
}
