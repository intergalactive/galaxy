package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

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

internal enum HostEventWriterHandoff { NotRecipient, Queued, BeforeWriter, Expired, Cancelled }

internal class ConnectionScope : IDisposable {
    internal let Engine EngineScope
    internal let ConnectionId uint32
    internal prop IsDirect bool -> ConnectionId == 0U
    internal let Authenticated bool
    internal let IsExtension bool
    internal let Registry ConnectionRegistry = ConnectionRegistry()
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope
    private let attachments Dictionary[SessionScope, SessionAttachment] = Dictionary[SessionScope, SessionAttachment]()
    private let pendingHostEvents Queue[ReadOnlyMemory[uint8]] = Queue[ReadOnlyMemory[uint8]]()
    private let drained TaskCompletionSource[Task] =
        TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let closeDrain Task
    private var closed bool = false
    private var writer OutboundFrameWriter? = nil

    internal init(engine EngineScope, id uint32, authenticated bool, extension bool) {
        Engine = engine
        ConnectionId = id
        Authenticated = authenticated
        IsExtension = extension
        Tasks = engine.CreateOwnedTaskScope()
        closeDrain = drained.Task.Unwrap()
    }

    // Both front doors converge here after the caller has resolved the session.
    internal func Dispatch(method string, args JsonElement, session SessionScope?, token CancellationToken) NativeDispatch {
        if let route = Engine.Router.Resolve(this, method, session) {
            return route.Invoke(session, args, token)
        }
        return NativeUnknown(-32601)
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
        session.Attachments.Add(this)
        session.HostEvents.RoutingChanged()
        return handle
    }

    internal func HasOwningAttachment(session SessionScope) bool {
        lock Engine.SessionGate {
            return Authenticated && !IsExtension && !IsDirect &&
                attachments.TryGetValue(session, out let current) && !current.Borrowed && Engine.IsSessionLiveLocked(session)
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
                if attachments.Remove(session) {
                    session.Attachments.Remove(this)
                    session.HostEvents.RoutingChanged()
                }
            }
        }
    }

    internal func StartWriter(encoder IFrameEncoder, sink IOutboundFrameSink, onFatal Action[Exception]) OutboundFrameWriter {
        lock Engine.SessionGate {
            if closed || Engine.IsClosingLocked { throw ObjectDisposedException("ConnectionScope") }
            if IsDirect { throw InvalidOperationException("The direct connection has no outbound writer.") }
            if writer != nil { throw InvalidOperationException("The connection already has a writer.") }
            let created = HostEventWorkers.Start(() ->
                OutboundFrameWriter(Tasks, encoder, sink, onFatal, enterContext: Engine.HostEvents.EnterOrigin))
            Volatile.Write(ref writer, created)
            Engine.TrackConnectionWriterLocked(this, created)
            while pendingHostEvents.TryDequeue(out let body) {
                if !created.TryEnqueueBestEffort(body) {
                    pendingHostEvents.Clear()
                    break
                }
            }
            for session in attachments.Keys { session.HostEvents.RoutingChanged() }
            return created
        }
    }

    // Producer-side observation only; the pump rechecks under SessionGate.
    internal prop IsHostEventAddressLive bool -> !IsDirect && !Volatile.Read(in closed)

    internal prop CanReceiveHostEvents bool ->
        IsHostEventAddressLive && Volatile.Read(in writer)?.IsAccepting != false

    internal func EnqueueHostEvent(body ReadOnlyMemory[uint8]) {
        lock Engine.SessionGate {
            if IsDirect || closed || Engine.IsClosingLocked { return }
            if let current = writer {
                let _ = current.TryEnqueueBestEffort(body)
            } else {
                pendingHostEvents.Enqueue(body)
            }
        }
    }

    // Called with Engine.SessionGate held, so readiness and attachment are tested for the same recipient.
    internal func HandoffHostEventLocked(session SessionScope, body ReadOnlyMemory[uint8], clock TimeProvider?,
                                         start int64) HostEventWriterHandoff {
        if closed || !attachments.ContainsKey(session) { return HostEventWriterHandoff.NotRecipient }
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
        lock Engine.SessionGate {
            if closed {
                return
            }
            Volatile.Write(ref closed, true)
            pendingHostEvents.Clear()
            for session in attachments.Keys {
                session.Attachments.Remove(this)
                session.HostEvents.RoutingChanged()
            }
            attachments.Clear()
            Engine.TrackConnectionDrainLocked(closeDrain)
        }
        try {
            let completion = Tasks.RequestDisposal()
            if !IsDirect {
                Engine.Process.CloseConnection(this)
                lock Engine.SessionGate { Engine.Connections.Remove(this) }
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
