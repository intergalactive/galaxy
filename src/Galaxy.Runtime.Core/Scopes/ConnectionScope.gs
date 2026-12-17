package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Threading

internal class ConnectionScope : IDisposable {
    internal let Engine EngineScope
    internal let ConnectionId uint32
    internal let State ScopeSlots = ScopeSlots()
    private let sessions HashSet[SessionScope] = HashSet[SessionScope]()
    private var closed bool = false

    internal init(engine EngineScope, id uint32) {
        if id == 0U {
            throw ArgumentOutOfRangeException("id")
        }
        Engine = engine
        ConnectionId = id
    }

    internal func OpenSession(caller CancellationToken) SessionScope {
        lock sessions {
            if closed {
                throw ObjectDisposedException("ConnectionScope")
            }
            let session = SessionScope(this, caller)
            let _ = sessions.Add(session)
            return session
        }
    }

    internal func Detach(session SessionScope) {
        lock sessions {
            let _ = sessions.Remove(session)
        }
    }

    public func Dispose() {
        let closing = List[SessionScope]()
        lock sessions {
            if closed {
                return
            }
            closed = true
            closing.AddRange(sessions)
            sessions.Clear()
        }
        Engine.Process.CloseConnection(this)
        for session in closing {
            session.Dispose()
        }
    }
}
