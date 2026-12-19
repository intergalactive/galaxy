package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum ConnectionTransport { Tcp, WebSocket, Stdio, LocalSocket, InProcess }

internal data class ConnectedClient(ClientInfo JsonElement?, SupportsClientTasks bool) : IClientRequestContext

internal class SessionAttachment : IDisposable {
    private let connection ConnectionScope
    internal let Session SessionScope
    internal let Borrowed bool

    internal init(connection ConnectionScope, session SessionScope, borrowed bool) {
        this.connection = connection
        Session = session
        Borrowed = borrowed
    }

    internal prop IsAttached bool -> connection.IsAttached(this)

    public func Dispose() -> connection.DetachSession(Session, this)
}

internal class ConnectionScope : IDisposable {
    internal let Engine EngineScope
    internal let ConnectionId uint32
    internal prop IsDirect bool -> ConnectionId == 0U
    internal let Authenticated bool
    internal let IsExtension bool
    internal let Transport ConnectionTransport
    internal let SupervisedHost bool
    internal prop HasLocalAuthority bool -> !IsExtension &&
        (Transport is ConnectionTransport.Stdio or ConnectionTransport.LocalSocket or ConnectionTransport.InProcess)
    private var client ConnectedClient? = nil
    internal prop Client ConnectedClient? -> Volatile.Read(in client)
    internal let Registry ConnectionRegistry = ConnectionRegistry()
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope
    private let attachments Dictionary[SessionScope, SessionAttachment] = Dictionary[SessionScope, SessionAttachment]()
    private let settlements HashSet[SettlementRegistration] = HashSet[SettlementRegistration]()
    private let drained TaskCompletionSource[Task] =
        TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let closeDrain Task
    private var closed bool = false

    internal init(engine EngineScope, id uint32, authenticated bool, extension bool, transport ConnectionTransport,
                  supervisedHost bool = false) {
        Engine = engine
        ConnectionId = id
        Authenticated = authenticated
        IsExtension = extension
        Transport = transport
        SupervisedHost = supervisedHost
        Tasks = engine.CreateOwnedTaskScope()
        closeDrain = drained.Task.Unwrap()
    }

    internal func RecordClient(clientInfo JsonElement?, supportsClientTasks bool) {
        Volatile.Write(ref client, ConnectedClient(clientInfo?.Clone(), supportsClientTasks))
    }

    internal func IsOpen() bool {
        lock Engine.SessionGate { return !closed }
    }

    internal func RegisterSettlement(method string, sessionId string, requestId JsonElement) IDisposable {
        let id = ReadSettlementId(requestId) ?? throw ArgumentException("Expected a string or number request ID.", "requestId")
        lock Engine.SessionGate {
            if closed { throw ObjectDisposedException("ConnectionScope") }
            let registration = SettlementRegistration(this, method, sessionId, requestId.ValueKind, id)
            let _ = settlements.Add(registration)
            return registration
        }
    }

    internal func MatchesSettlement(request Request) bool {
        let parameters = request.Message.Parameters ?? default(JsonElement)
        if parameters.ValueKind != JsonValueKind.Object ||
           !parameters.TryGetProperty("sessionId", out let binding) || binding.ValueKind != JsonValueKind.String {
            return false
        }
        let sessionId = binding.GetString()
        let requestId = request.Message.Id
        let id = ReadSettlementId(requestId)
        if id == nil { return false }
        lock Engine.SessionGate {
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

    // Both front doors converge here after the caller has resolved the session.
    internal func Dispatch(method string, args JsonElement, session SessionScope?, token CancellationToken) NativeDispatch {
        if let route = Engine.Router.Resolve(this, method, session) {
            return route.Invoke(session, args, token)
        }
        return NativeUnknown(RequestErrorCode.MethodNotFound)
    }

    internal func AttachSession(session SessionScope, borrowed bool = false) SessionAttachment {
        ArgumentNullException.ThrowIfNull(session)
        lock Engine.SessionGate {
            RequireCanAttachLocked()
            Engine.RequireSessionLocked(session)
            return AddAttachmentLocked(session, borrowed)
        }
    }

    internal func RequireCanAttachLocked() {
        if IsDirect {
            throw InvalidOperationException("The direct connection does not attach to sessions.")
        }
        if closed {
            throw ObjectDisposedException("ConnectionScope")
        }
    }

    internal func AddAttachmentLocked(session SessionScope, borrowed bool) SessionAttachment {
        let handle = SessionAttachment(this, session, borrowed)
        if !attachments.TryAdd(session, handle) {
            throw InvalidOperationException("Session is already attached.")
        }
        return handle
    }

    internal func HasOwningAttachment(session SessionScope) bool {
        lock Engine.SessionGate {
            return CanOwnSessionLocked() &&
                attachments.TryGetValue(session, out let current) && !current.Borrowed && Engine.IsSessionLiveLocked(session)
        }
    }

    internal func FindOwningSession(publicId string) SessionScope? {
        lock Engine.SessionGate {
            if !CanOwnSessionLocked() { return nil }
            // A miss must not depend on whether another connection has this session.
            for entry in attachments {
                if !entry.Value.Borrowed && entry.Key.PublicId == publicId && Engine.IsSessionLiveLocked(entry.Key) {
                    return entry.Key
                }
            }
            return nil
        }
    }

    private func CanOwnSessionLocked() bool -> !closed && Authenticated && !IsExtension && !IsDirect

    internal func IsAttached(handle SessionAttachment) bool {
        lock Engine.SessionGate {
            return !handle.Session.IsClosing &&
                attachments.TryGetValue(handle.Session, out let current) && Object.ReferenceEquals(current, handle)
        }
    }

    internal func DetachSession(session SessionScope, expected SessionAttachment? = nil) {
        lock Engine.SessionGate {
            if expected == nil || (attachments.TryGetValue(session, out let current) && Object.ReferenceEquals(current, expected)) {
                let _ = attachments.Remove(session)
            }
        }
    }

    public func Dispose() {
        lock Engine.SessionGate {
            if closed {
                return
            }
            closed = true
            attachments.Clear()
            settlements.Clear()
            Engine.TrackConnectionDrainLocked(closeDrain)
        }
        try {
            let completion = Tasks.RequestDisposal()
            if !IsDirect {
                Engine.Process.CloseConnection(this)
            }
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

    private func ForgetDrain() -> Engine.RemoveConnectionDrain(closeDrain)
}
