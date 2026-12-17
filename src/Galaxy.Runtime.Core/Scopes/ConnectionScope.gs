package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import System
import System.Collections.Generic

internal class SessionAttachment : IDisposable {
    private let connection ConnectionScope
    internal let Session SessionScope

    internal init(connection ConnectionScope, session SessionScope) {
        this.connection = connection
        Session = session
    }

    internal prop IsAttached bool -> connection.IsAttached(this)

    public func Dispose() -> connection.DetachSession(Session, this)
}

internal enum HostEventWriterHandoff { NotRecipient, Queued, Unavailable, Expired, Cancelled }

internal class ConnectionScope : IDisposable {
    internal let Engine EngineScope
    internal let ConnectionId uint32
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope = OwnedTaskScope()
    private let attachments Dictionary[SessionScope, SessionAttachment] = Dictionary[SessionScope, SessionAttachment]()
    private var closed bool = false
    private var writer OutboundFrameWriter? = nil

    internal init(engine EngineScope, id uint32) {
        if id == 0U {
            throw ArgumentOutOfRangeException("id")
        }
        Engine = engine
        ConnectionId = id
    }

    internal func AttachSession(session SessionScope) SessionAttachment {
        ArgumentNullException.ThrowIfNull(session)
        lock Engine.SessionGate {
            if closed {
                throw ObjectDisposedException("ConnectionScope")
            }
            Engine.RequireSessionLocked(session)
            let handle = SessionAttachment(this, session)
            if !attachments.TryAdd(session, handle) {
                throw InvalidOperationException("Session is already attached.")
            }
            return handle
        }
    }

    internal func IsAttached(handle SessionAttachment) bool {
        lock Engine.SessionGate {
            return attachments.TryGetValue(handle.Session, out let current) && Object.ReferenceEquals(current, handle)
        }
    }

    internal func DetachSession(session SessionScope, expected SessionAttachment? = nil) {
        lock Engine.SessionGate {
            if expected == nil || (attachments.TryGetValue(session, out let current) && Object.ReferenceEquals(current, expected)) {
                if attachments.Remove(session) { session.HostEvents.RoutingChanged() }
            }
        }
    }

    internal func StartWriter(encoder IFrameEncoder, sink IOutboundFrameSink, onFatal Action[Exception]) OutboundFrameWriter {
        lock Engine.SessionGate {
            if closed { throw ObjectDisposedException("ConnectionScope") }
            if writer != nil { throw InvalidOperationException("The connection already has a writer.") }
            let created = OutboundFrameWriter(Tasks, encoder, sink, onFatal)
            writer = created
            for session in attachments.Keys { session.HostEvents.RoutingChanged() }
            return created
        }
    }

    internal func EnqueueHostEvent(body ReadOnlyMemory[uint8]) {
        lock Engine.SessionGate {
            if !closed {
                let _ = writer?.TryEnqueue(body)
            }
        }
    }

    // Called with Engine.SessionGate held, so readiness and attachment are tested for the same recipient.
    internal func HandoffHostEventLocked(session SessionScope, body ReadOnlyMemory[uint8], clock TimeProvider?,
                                         start int64) HostEventWriterHandoff {
        if closed || !attachments.ContainsKey(session) { return HostEventWriterHandoff.NotRecipient }
        let current = writer
        if current == nil { return HostEventWriterHandoff.Unavailable }
        return switch current.TryEnqueueForDelivery(body, clock, start, Limits.SessionHostEventDeliveryDeadline,
                                                     session.CallerCancellation, session.Tasks.Token) {
            case OutboundEnqueueResult.Queued: HostEventWriterHandoff.Queued
            case OutboundEnqueueResult.Closed: HostEventWriterHandoff.Unavailable
            case OutboundEnqueueResult.Cancelled: HostEventWriterHandoff.Cancelled
            default: HostEventWriterHandoff.Expired
        }
    }

    public func Dispose() {
        lock Engine.SessionGate {
            if closed {
                return
            }
            closed = true
            for session in attachments.Keys { session.HostEvents.RoutingChanged() }
            attachments.Clear()
        }
        Tasks.Dispose()
        Engine.Process.CloseConnection(this)
    }
}
