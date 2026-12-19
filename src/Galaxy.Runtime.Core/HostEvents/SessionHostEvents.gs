package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Channels

internal enum HostEventAcknowledgement { Pending, Accepted, Acknowledged, Disconnected }
internal enum SessionHostHandoff { Acknowledged, WaitingForWriter, Inactive, Failed }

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
    internal let BoundDelivery bool
    internal var Failed bool = false

    internal init(owner SessionHostEvents, boundDelivery bool, pullOffers bool) {
        this.owner = owner
        BoundDelivery = boundDelivery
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
        private let routingRecheckInterval TimeSpan = TimeSpan.FromSeconds(1)
    }

    private let gate object = Object()
    private let owner SessionScope
    private let subscriber EngineHostEvents
    private let scheduleDelivery Func[Action, bool]
    private let clock TimeProvider
    private let caller CancellationToken
    private let tasks OwnedTaskScope
    private let pending Queue[PendingEvent] = Queue[PendingEvent]()
    private var registration SessionHostRegistration? = nil
    private var deadline BudgetDeadline? = nil
    private var routingRetry RoutingRetry? = nil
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

    private class RoutingRetry(attempt DeliveryAttempt, blocker WeakReference[ConnectionScope]) {
        internal let Attempt DeliveryAttempt = attempt
        internal var Blocker WeakReference[ConnectionScope] = blocker
        internal var Deadline BudgetDeadline? = nil
        internal var Arming bool = true
        internal var FiredDuringArm bool = false
    }

    internal init(owner SessionScope, scheduleDelivery Func[Action, bool]) {
        this.owner = owner
        this.scheduleDelivery = scheduleDelivery
        subscriber = owner.Engine.HostEvents
        clock = owner.Engine.Clock
        caller = owner.CallerCancellation
        tasks = owner.Tasks
    }

    internal func TryEnqueue(event HostEvent) bool {
        if !object.ReferenceEquals(event.Session, owner) || !subscriber.CanPublishKind(event.Kind) ||
           !subscriber.IsAddressed { return false }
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

            let host = SessionHostRegistration(this, boundDelivery, pullOffers)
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
        ClearTimersLocked()
        host.CloseOffers()
    }

    private func FailLocked(host SessionHostRegistration) {
        host.Failed = true
        host.CloseOffers()
        if let delivery = offered {
            let _ = delivery.State.TryTransition(HostEventAcknowledgement.Disconnected)
        }
        ClearTimersLocked()
    }

    private func ClearTimersLocked() {
        let current = deadline
        deadline = nil
        let retry = TakeRoutingDeadlineLocked()
        DisposeTimer(current)
        DisposeTimer(retry)
    }

    private func TakeRoutingDeadlineLocked() BudgetDeadline? {
        let retry = routingRetry
        routingRetry = nil
        if retry == nil { return nil }
        let current = retry.Deadline
        retry.Deadline = nil
        return current
    }

    private func DisposeTimer(timer BudgetDeadline?) {
        try {
            timer?.Dispose()
        } catch (error Exception) {
            subscriber.ReportDeliveryFailure(error)
        }
    }

    private func ArmRoutingRetryLocked(attempt DeliveryAttempt, blocker WeakReference[ConnectionScope]) {
        if let current = routingRetry {
            current.Blocker = blocker
            return
        }
        let retry = RoutingRetry(attempt, blocker)
        routingRetry = retry
        try {
            let deadline = BudgetDeadline(clock, clock.GetTimestamp(), routingRecheckInterval,
                () -> RecheckRouting(retry), onCallbackFailure: error -> HandleRoutingRetryFailure(retry, error))
            retry.Deadline = deadline
            deadline.Arm()
        } catch (error Exception) {
            HandleRoutingRetryFailure(retry, error)
            return
        }
        // A clock advance during Arm can expire the retry before Arm returns.
        retry.Arming = false
        if retry.FiredDuringArm {
            let _ = scheduleDelivery(() -> {
                try {
                    RecheckRouting(retry)
                } catch (error Exception) {
                    HandleRoutingRetryFailure(retry, error)
                }
            })
        }
    }

    private func RecheckRouting(retry RoutingRetry) {
        lock gate {
            if !Object.ReferenceEquals(routingRetry, retry) || !Object.ReferenceEquals(offered, retry.Attempt) { return }
            if retry.Arming {
                retry.FiredDuringArm = true
                return
            }
            DisposeTimer(TakeRoutingDeadlineLocked())
            if !UpdateDeadlineLocked(retry.Attempt.Delivery.Host) { return }
            // A live writerless recipient still blocks the head; only GC needs this retry.
            if !retry.Blocker.TryGetTarget(out _) {
                ScheduleLocked()
            } else {
                ArmRoutingRetryLocked(retry.Attempt, retry.Blocker)
            }
        }
    }

    private func HandleRoutingRetryFailure(retry RoutingRetry, error Exception) {
        lock gate {
            if Object.ReferenceEquals(routingRetry, retry) { DisposeTimer(TakeRoutingDeadlineLocked()) }
        }
        subscriber.ReportDeliveryFailure(error)
    }

    private func OwnsPendingHeadLocked(host SessionHostRegistration, entry PendingEvent) bool ->
        Object.ReferenceEquals(registration, host) && pending.TryPeek(out let head) &&
        Object.ReferenceEquals(head, entry)

    private func CheckDeadline(host SessionHostRegistration, entry PendingEvent) {
        lock gate {
            if OwnsPendingHeadLocked(host, entry) {
                let _ = UpdateDeadlineLocked(host)
            }
        }
    }

    private func HandleDeadlineFailure(host SessionHostRegistration, entry PendingEvent, error Exception) {
        lock gate {
            if OwnsPendingHeadLocked(host, entry) && !host.Failed { FailLocked(host) }
        }
        subscriber.ReportDeliveryFailure(error)
    }

    private func UpdateDeadlineLocked(host SessionHostRegistration) bool {
        if CloseIfCancelledLocked() || host.Failed { return false }
        if host.BoundDelivery && pending.TryPeek(out let entry) {
            let start = Math.Max(entry.EnqueuedAt, registrationStart)
            let budget = Limits.SessionHostEventDeliveryDeadline
            let elapsed = clock.GetElapsedTime(start)
            if CloseIfCancelledLocked() { return false }
            if elapsed >= budget {
                FailLocked(host)
                return false
            }
            if deadline == nil {
                let timer = BudgetDeadline(clock, start, budget, () -> CheckDeadline(host, entry),
                    onCallbackFailure: error -> HandleDeadlineFailure(host, entry, error))
                deadline = timer
                try {
                    timer.Arm()
                } catch (error Exception) {
                    HandleDeadlineFailure(host, entry, error)
                }
                return !host.Failed && !closed && OwnsPendingHeadLocked(host, entry)
            }
        }
        return true
    }

    private func ScheduleLocked() {
        if let host = registration {
            if UpdateDeadlineLocked(host) && !offerScheduled && pending.Count > 0 &&
               (offered == nil || host.Offers == nil) {
                offerScheduled = scheduleDelivery(Offer)
            }
        }
    }

    internal func RoutingChanged() {
        try {
            lock gate { ScheduleLocked() }
        } catch (error Exception) {
            subscriber.ReportDeliveryFailure(error)
        }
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
        try {
            return HandoffCore(delivery)
        } catch (error Exception) {
            try {
                lock gate {
                    if let attempt = offered {
                        if Object.ReferenceEquals(attempt.Delivery, delivery) && UpdateDeadlineLocked(delivery.Host) {
                            let _ = attempt.State.TryTransition(HostEventAcknowledgement.Disconnected)
                            RetireHeadLocked()
                            return SessionHostHandoff.Failed
                        }
                    }
                }
                return SessionHostHandoff.Inactive
            } finally {
                subscriber.ReportDeliveryFailure(error)
            }
        }
    }

    private func HandoffCore(delivery SessionHostDelivery) SessionHostHandoff {
        lock gate {
            if !Object.ReferenceEquals(offered?.Delivery, delivery) || !UpdateDeadlineLocked(delivery.Host) {
                return SessionHostHandoff.Inactive
            }
        }
        let body = subscriber.Prepare(delivery.Event)
        let session = owner
        let engine = session.Engine
        // Never hold the delivery gate while waiting for routing. Timers and re-registration do not take routing locks.
        lock engine.SessionGate {
            if engine.IsClosingLocked || session.IsClosing { return SessionHostHandoff.Inactive }
            let recipients = if delivery.Event.Kind == "log" { nil } else { session.Attachments.Snapshot() }
            lock gate {
                let attempt = offered
                let host = delivery.Host
                if attempt == nil || !Object.ReferenceEquals(attempt.Delivery, delivery) || !UpdateDeadlineLocked(host) {
                    return SessionHostHandoff.Inactive
                }
                let entry = pending.Peek()
                let start = Math.Max(entry.EnqueuedAt, registrationStart)
                let deliveryClock = if host.BoundDelivery { clock } else { nil }
                var committed bool = false
                var waiting bool = false
                var blocker ConnectionScope? = nil
                if let connections = recipients {
                    for connection in connections {
                        if entry.Committed.TryGetValue(connection, out _) { continue }
                        switch connection.HandoffHostEventLocked(session, body, deliveryClock, start) {
                            case HostEventWriterHandoff.Queued {
                                entry.Committed.Add(connection, committedMarker)
                                committed = true
                            }
                            case HostEventWriterHandoff.BeforeWriter {
                                waiting = true
                                blocker = blocker ?? connection
                            }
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
                if waiting {
                    if host.Offers == nil && blocker != nil {
                        ArmRoutingRetryLocked(attempt, WeakReference[ConnectionScope](blocker))
                    }
                    return SessionHostHandoff.WaitingForWriter
                }
                let _ = attempt.State.TryTransition(HostEventAcknowledgement.Acknowledged)
                RetireHeadLocked()
                return SessionHostHandoff.Acknowledged
            }
        }
    }

    private func RetireHeadLocked() {
        let _ = pending.Dequeue()
        offered = nil
        ClearTimersLocked()
        ScheduleLocked()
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

    internal func ClosePreservingLogs() {
        lock gate {
            for entry in pending {
                if entry.Event.Kind == "log" {
                    let log = entry.Event
                    let _ = scheduleDelivery(() -> { let _ = subscriber.TryHandoffLog(log) })
                }
            }
            CloseLocked()
        }
    }

    public func Dispose() { lock gate { CloseLocked() } }
}
