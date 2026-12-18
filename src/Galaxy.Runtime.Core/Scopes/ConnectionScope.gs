package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Threading.Tasks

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

internal class ConnectionDrain(owner OwnedTaskScope, completion Task) {
    internal prop Completion Task -> completion

    internal func ThrowIfReentrantShutdown() -> owner.ThrowIfReentrantShutdown()
}

internal class ConnectionScope : IDisposable {
    internal let Engine EngineScope
    internal let ConnectionId uint32
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope = OwnedTaskScope()
    private let attachments Dictionary[SessionScope, SessionAttachment] = Dictionary[SessionScope, SessionAttachment]()
    private let drained TaskCompletionSource[Task] =
        TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let closeDrain ConnectionDrain
    private var closed bool = false

    internal init(engine EngineScope, id uint32) {
        if id == 0U {
            throw ArgumentOutOfRangeException("id")
        }
        Engine = engine
        ConnectionId = id
        closeDrain = ConnectionDrain(Tasks, drained.Task.Unwrap())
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
            Engine.TrackConnectionDrainLocked(closeDrain)
        }
        try {
            let completion = Tasks.RequestDisposal()
            Engine.Process.CloseConnection(this)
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
