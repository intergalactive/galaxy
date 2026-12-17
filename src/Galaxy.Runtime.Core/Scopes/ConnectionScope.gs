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
                let _ = attachments.Remove(session)
            }
        }
    }

    internal func StartWriter(encoder IFrameEncoder, sink IOutboundFrameSink, onFatal Action[Exception]) OutboundFrameWriter {
        lock Engine.SessionGate {
            if closed { throw ObjectDisposedException("ConnectionScope") }
            if writer != nil { throw InvalidOperationException("The connection already has a writer.") }
            let created = OutboundFrameWriter(Tasks, encoder, sink, onFatal)
            writer = created
            return created
        }
    }

    internal func EnqueueHostEvent(session SessionScope?, body ReadOnlyMemory[uint8]) {
        lock Engine.SessionGate {
            if !closed && (session == nil || (!session.Tasks.IsShuttingDown && attachments.ContainsKey(session))) {
                let _ = writer?.TryEnqueue(body)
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
        }
        Tasks.Dispose()
        Engine.Process.CloseConnection(this)
    }
}
