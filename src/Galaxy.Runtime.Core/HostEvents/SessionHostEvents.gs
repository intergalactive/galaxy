package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Channels

internal enum HostEventAcknowledgement { Pending, Accepted, Acknowledged, Disconnected }
internal enum SessionHostHandoff { Acknowledged, WaitingForWriter, Inactive }

internal class HostEventAcknowledgementState {
    private let gate object = Object()
    private var state HostEventAcknowledgement = HostEventAcknowledgement.Pending

    internal prop Current HostEventAcknowledgement {
        get { lock gate { return state } }
    }

    internal func TryTransition(next HostEventAcknowledgement) bool {
        lock gate {
            if (state == HostEventAcknowledgement.Pending &&
                (next == HostEventAcknowledgement.Accepted || next == HostEventAcknowledgement.Acknowledged ||
                 next == HostEventAcknowledgement.Disconnected)) ||
                (state == HostEventAcknowledgement.Accepted && next == HostEventAcknowledgement.Acknowledged) {
                state = next
                return true
            }
            return false
        }
    }
}

internal class SessionHostRegistration : IDisposable {
    private let owner SessionHostEvents
    private let mailbox Channel[SessionHostDelivery]?
    internal var Timer ITimer? = nil
    internal var Failed bool = false

    internal init(owner SessionHostEvents, pullOffers bool) {
        this.owner = owner
        if pullOffers {
            let options = BoundedChannelOptions(1)
            options.AllowSynchronousContinuations = false
            mailbox = Channel.CreateBounded[SessionHostDelivery](options)
        }
    }

    internal prop Offers ChannelReader[SessionHostDelivery]? -> mailbox?.Reader
    internal prop HasFailed bool -> owner.HasFailed(this)
    internal func Offer(delivery SessionHostDelivery) bool -> mailbox?.Writer.TryWrite(delivery) ?? false

    internal func CloseOffers() {
        if let queue = mailbox {
            let _ = queue.Writer.TryComplete()
            let _ = queue.Reader.TryRead(out _)
        }
    }

    public func Dispose() -> owner.Unregister(this)
}

internal class SessionHostDelivery {
    private let owner SessionHostEvents
    internal let Host SessionHostRegistration
    internal let Event HostEvent
    private let acknowledgement HostEventAcknowledgementState

    internal init(owner SessionHostEvents, host SessionHostRegistration, event HostEvent,
                  acknowledgement HostEventAcknowledgementState) {
        this.owner = owner
        Host = host
        Event = event
        this.acknowledgement = acknowledgement
    }

    internal func TryAccept() bool -> owner.TryAccept(this)
    internal func Handoff() SessionHostHandoff -> owner.Handoff(this)
    internal prop State HostEventAcknowledgement -> acknowledgement.Current
}

internal class SessionHostEvents : IDisposable {
    shared {
        private let committedMarker object = Object()
    }

    private let gate object = Object()
    private let subscriber EngineHostEvents
    private let clock TimeProvider
    private let caller CancellationToken
    private let tasks OwnedTaskScope
    private let pending Queue[PendingEvent] = Queue[PendingEvent]()
    private var registration SessionHostRegistration? = nil
    private var offered DeliveryAttempt? = nil
    private var registrationStart int64 = 0L
    private var offerScheduled bool = false
    private var closed bool = false

    private class PendingEvent {
        internal let Event HostEvent
        internal let EnqueuedAt int64
        // A live instance can reattach, but a pending event must not keep a retired connection alive.
        internal let Committed ConditionalWeakTable[ConnectionScope, object] = ConditionalWeakTable[ConnectionScope, object]()

        internal init(event HostEvent, enqueuedAt int64) {
            Event = event
            EnqueuedAt = enqueuedAt
        }
    }

    private class DeliveryAttempt {
        internal let State HostEventAcknowledgementState = HostEventAcknowledgementState()
        internal let Delivery SessionHostDelivery

        internal init(owner SessionHostEvents, host SessionHostRegistration, event HostEvent) {
            Delivery = SessionHostDelivery(owner, host, event, State)
        }
    }

    internal init(subscriber EngineHostEvents, clock TimeProvider, caller CancellationToken, tasks OwnedTaskScope) {
        this.subscriber = subscriber
        this.clock = clock
        this.caller = caller
        this.tasks = tasks
    }

    internal func TryEnqueue(event HostEvent) bool {
        lock gate {
            if CloseIfCancelledLocked() { return false }
            pending.Enqueue(PendingEvent(event, clock.GetTimestamp()))
            if pending.Count == 1 {
                ScheduleLocked()
            }
            return true
        }
    }

    internal func Register(boundDelivery bool, pullOffers bool = false) SessionHostRegistration {
        lock gate {
            if CloseIfCancelledLocked() { throw ObjectDisposedException("SessionHostEvents") }
            if let current = registration {
                if UpdateDeadlineLocked(current) { throw InvalidOperationException("The session already has a live host.") }
                if closed { throw ObjectDisposedException("SessionHostEvents") }
                DisconnectLocked(current)
            }

            let host = SessionHostRegistration(this, pullOffers)
            if boundDelivery {
                host.Timer = clock.CreateTimer(_ -> CheckDeadline(host), nil, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
            }
            registrationStart = clock.GetTimestamp()
            registration = host
            ScheduleLocked()
            if closed { throw ObjectDisposedException("SessionHostEvents") }
            return host
        }
    }

    internal prop CanReportIdle bool {
        get {
            lock gate {
                if CloseIfCancelledLocked() { return false }
                if let host = registration {
                    return !host.Failed && pending.Count == 0
                }
                return false
            }
        }
    }

    internal func HasFailed(host SessionHostRegistration) bool {
        lock gate {
            if Object.ReferenceEquals(registration, host) { let _ = UpdateDeadlineLocked(host) }
            return host.Failed
        }
    }

    internal func Unregister(host SessionHostRegistration) {
        lock gate {
            if Object.ReferenceEquals(registration, host) { DisconnectLocked(host) }
        }
    }

    private func DisconnectLocked(host SessionHostRegistration) {
        if let delivery = offered {
            let _ = delivery.State.TryTransition(HostEventAcknowledgement.Disconnected)
        }
        offered = nil
        registration = nil
        host.Timer?.Dispose()
        host.CloseOffers()
    }

    private func FailLocked(host SessionHostRegistration) {
        host.Failed = true
        host.Timer?.Dispose()
        host.CloseOffers()
        if let delivery = offered {
            let _ = delivery.State.TryTransition(HostEventAcknowledgement.Disconnected)
        }
    }

    private func CheckDeadline(host SessionHostRegistration) {
        lock gate {
            if Object.ReferenceEquals(registration, host) { let _ = UpdateDeadlineLocked(host) }
        }
    }

    private func UpdateDeadlineLocked(host SessionHostRegistration) bool {
        if CloseIfCancelledLocked() || host.Failed { return false }
        if let timer = host.Timer {
            if pending.TryPeek(out let entry) {
                let elapsed = clock.GetElapsedTime(Math.Max(entry.EnqueuedAt, registrationStart))
                if CloseIfCancelledLocked() { return false }
                let remaining = Limits.SessionHostEventDeliveryDeadline - elapsed
                if remaining <= TimeSpan.Zero {
                    FailLocked(host)
                    return false
                }
                let _ = timer.Change(remaining, Timeout.InfiniteTimeSpan)
            } else {
                let _ = timer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
            }
        }
        return true
    }

    private func ScheduleLocked() {
        if let host = registration {
            if UpdateDeadlineLocked(host) && !offerScheduled && pending.Count > 0 &&
               (offered == nil || host.Offers == nil) {
                offerScheduled = subscriber.TryPost(Offer)
            }
        }
    }

    internal func RoutingChanged() {
        lock gate { ScheduleLocked() }
    }

    private func Offer() {
        var delivery SessionHostDelivery? = nil
        lock gate {
            offerScheduled = false
            if let host = registration {
                if pending.TryPeek(out let entry) && UpdateDeadlineLocked(host) {
                    if offered == nil {
                        let attempt = DeliveryAttempt(this, host, entry.Event)
                        offered = attempt
                        if host.Offers != nil && !host.Offer(attempt.Delivery) { FailLocked(host) }
                    }
                    if host.Offers == nil { delivery = offered?.Delivery }
                }
            }
        }
        if let current = delivery {
            let _ = Handoff(current)
        }
    }

    internal func TryAccept(delivery SessionHostDelivery) bool {
        lock gate {
            if let attempt = offered {
                return Object.ReferenceEquals(attempt.Delivery, delivery) && UpdateDeadlineLocked(delivery.Host) &&
                    attempt.State.TryTransition(HostEventAcknowledgement.Accepted)
            }
            return false
        }
    }

    internal func Handoff(delivery SessionHostDelivery) SessionHostHandoff {
        lock gate {
            if !Object.ReferenceEquals(offered?.Delivery, delivery) || !UpdateDeadlineLocked(delivery.Host) {
                return SessionHostHandoff.Inactive
            }
        }
        let body = subscriber.Prepare(delivery.Event)
        let session = delivery.Event.Session!!
        let engine = session.Engine
        // Never hold the delivery gate while waiting for routing. Timers and re-registration do not take routing locks.
        lock engine.SessionGate {
            let recipients = if delivery.Event.Kind == "log" { nil } else { engine.Process.SnapshotConnections(engine) }
            lock gate {
                let attempt = offered
                let host = delivery.Host
                if attempt == nil || !Object.ReferenceEquals(attempt.Delivery, delivery) || !UpdateDeadlineLocked(host) {
                    return SessionHostHandoff.Inactive
                }
                let entry = pending.Peek()
                let start = Math.Max(entry.EnqueuedAt, registrationStart)
                let deliveryClock = if host.Timer == nil { nil } else { clock }
                var committed bool = false
                var waiting bool = false
                if let connections = recipients {
                    for connection in connections {
                        if entry.Committed.TryGetValue(connection, out _) { continue }
                        switch connection.HandoffHostEventLocked(session, body, deliveryClock, start) {
                            case HostEventWriterHandoff.Queued {
                                entry.Committed.Add(connection, committedMarker)
                                committed = true
                            }
                            case HostEventWriterHandoff.Unavailable { waiting = true }
                            case HostEventWriterHandoff.Expired {
                                if CloseIfCancelledLocked() { return SessionHostHandoff.Inactive }
                                FailLocked(host)
                                return SessionHostHandoff.Inactive
                            }
                            case HostEventWriterHandoff.Cancelled {
                                CloseLocked()
                                return SessionHostHandoff.Inactive
                            }
                            default { }
                        }
                    }
                } else {
                    if CloseIfCancelledLocked() { return SessionHostHandoff.Inactive }
                    waiting = !subscriber.TryHandoffLog(delivery.Event)
                    committed = !waiting
                }
                if (waiting || !committed) && !UpdateDeadlineLocked(host) { return SessionHostHandoff.Inactive }
                if waiting { return SessionHostHandoff.WaitingForWriter }
                let _ = attempt.State.TryTransition(HostEventAcknowledgement.Acknowledged)
                let _ = pending.Dequeue()
                offered = nil
                ScheduleLocked()
                return SessionHostHandoff.Acknowledged
            }
        }
    }

    private func CloseIfCancelledLocked() bool {
        if !closed && (caller.IsCancellationRequested || tasks.IsShuttingDown) { CloseLocked() }
        return closed
    }

    private func CloseLocked() {
        closed = true
        if let host = registration { DisconnectLocked(host) }
        pending.Clear()
    }

    public func Dispose() { lock gate { CloseLocked() } }
}
