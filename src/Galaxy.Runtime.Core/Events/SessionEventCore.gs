package Galaxy.Runtime.Core.Events

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SessionEventCore : IDisposable {
    private let key RegistryKey
    private let writeLock RecursiveReadWriteLock
    private let publicationLock object = Object()
    private let stateLock object = Object()
    private let envelopes EventEnvelopeWriter
    private let durable List[RecordedSessionEvent] = List[RecordedSessionEvent]()
    private let positions Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
    private let broadcast BroadcastEventFanout = BroadcastEventFanout()
    private let listeners List[Action[RecordedSessionEvent]] = List[Action[RecordedSessionEvent]]()
    private let trackCompletion Action[RecordedSessionEvent]?
    private let reportFault Action[Exception]?
    private let isCurrent Func[bool]
    private let admit Func[AdmissionLease?]?
    private let sequencer PublicationSequencer
    private var ordinal int64
    private var handlerNumber int64
    private var closed bool
    private var hostDeliveryStarted int32

    internal init(key RegistryKey, writeLock RecursiveReadWriteLock, clock TimeProvider, isCurrent Func[bool],
                  publisher RecordedEventPublisher? = nil,
                  trackCompletion Action[RecordedSessionEvent]? = nil,
                  queueWarning Action[int32]? = nil, reportFault Action[Exception]? = nil,
                  admit Func[AdmissionLease?]? = nil, isRegistered Func[bool]? = nil,
                  workerScope OwnedTaskScope? = nil) {
        this.key = key
        this.writeLock = writeLock
        this.isCurrent = isCurrent
        this.admit = admit
        this.trackCompletion = trackCompletion
        this.reportFault = reportFault
        envelopes = EventEnvelopeWriter(clock)
        sequencer = PublicationSequencer(clock, isRegistered ?? isCurrent, publisher ?? RecordedEventPublisher(),
            queueWarning, reportFault, workerScope)
    }

    internal async func EmitAsync(sessionId string, type string, payload JsonElement, ephemeral bool?, agentId string?,
                                  token CancellationToken) Task[RecordedSessionEvent] {
        RejectListenerReentry()
        if sessionId != key.Id { throw ArgumentException("Event session id does not match its owner.", nameof(sessionId)) }
        using let admission = if admit == nil { nil } else { admit() ?? throw ObjectDisposedException(nameof(SessionEventCore)) }
        using let owner = LockOwnerScope.Enter()
        let write = await writeLock.AcquireWriteAsync("record session event", token).ConfigureAwait(false)
        var reservation PublicationTicket? = nil
        try {
            let record = RecordAndRelease(write, type, payload, ephemeral, agentId, token, ref reservation)
            // From here on, only the ticket owns publication. The caller's token
            // no longer participates, even if a listener cancelled it.
            reservation!!.Release(record)
            return record
        } finally {
            reservation?.Dispose()
        }
    }

    private func RecordAndRelease(write WriteLockGuard, type string, payload JsonElement, ephemeral bool?,
                                  agentId string?, token CancellationToken,
                                  ref reservation PublicationTicket?) RecordedSessionEvent {
        using let held = write
        token.ThrowIfCancellationRequested()
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            if ordinal == int64.MaxValue { throw OverflowException("Session event sequence exhausted.") }
            let ticket = sequencer.Reserve()
            reservation = ticket
            let envelope = envelopes.CreateLive(type, payload, ephemeral, agentId)
            let record = RecordedSessionEvent(key, ordinal + 1L, envelope, ticket)
            lock stateLock {
                if !record.Ephemeral {
                    let _ = positions.TryAdd(record.Id, durable.Count)
                    durable.Add(record)
                }
                ordinal = record.Ordinal
            }
            Notify(trackCompletion, record)
            for listener in listeners { Notify(listener, record) }
            broadcast.Offer(record)
            return record
        }
    }

    internal func Read(after string?, limit int32) []RecordedSessionEvent {
        ArgumentOutOfRangeException.ThrowIfNegative(limit)
        lock stateLock {
            var start = 0
            if after != nil {
                if !positions.TryGetValue(after, out let position) { throw KeyNotFoundException() }
                start = position + 1
            }
            return durable.GetRange(start, Math.Min(limit, durable.Count - start)).ToArray()
        }
    }

    internal func Tail(limit int32) []RecordedSessionEvent {
        ArgumentOutOfRangeException.ThrowIfNegative(limit)
        lock stateLock {
            let count = Math.Min(limit, durable.Count)
            return durable.GetRange(durable.Count - count, count).ToArray()
        }
    }

    internal func Listen(listener Action[RecordedSessionEvent]) IDisposable {
        RejectListenerReentry()
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            let registration = EventListener(() -> RemoveListener(listener))
            listeners.Add(listener)
            return registration
        }
    }

    internal func SubscribeBroadcast() BroadcastEventSubscription -> broadcast.Subscribe()
    internal func SubscribeRecorded() EventSubscription -> sequencer.Subscribe()

    internal func SubscribeTyped(eventType string = "*", includeSubAgents bool? = nil,
                                 afterSnapshotForTest Action[object]? = nil) TypedEventSubscription {
        RejectListenerReentry()
        ArgumentException.ThrowIfNullOrWhiteSpace(eventType)
        let filter = EventFilter(eventType, includeSubAgents)
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            // Recorded events up to this ordinal are already in the durable
            // snapshot or were ephemeral, even if their tickets haven't published.
            let snapshot = durable.Where(filter.Matches).ToArray()
            afterSnapshotForTest?.Invoke(publicationLock)
            return TypedEventSubscription(snapshot, sequencer.Subscribe(ordinal, filter))
        }
    }

    internal func SubscribeHandler(eventType string, target EventHandlerTarget, includeSubAgents bool? = nil,
                                   hostOwnerToken string? = nil) HandlerEventSubscription {
        RejectListenerReentry()
        ArgumentException.ThrowIfNullOrWhiteSpace(eventType)
        let filter = EventFilter(eventType, includeSubAgents)
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            if handlerNumber == int64.MaxValue { throw OverflowException("Session event handler sequence exhausted.") }
            handlerNumber++
            let handle = "event-handler-" + handlerNumber.ToString(CultureInfo.InvariantCulture)
            return HandlerEventSubscription(handle, eventType, filter.IncludeSubAgents, target, hostOwnerToken,
                sequencer.Subscribe(ordinal, filter))
        }
    }

    internal func DrainAsync() Task -> sequencer.DrainAsync()

    // Transport supplies the actual round trip. No emitter waits for this
    // consumer; every invocation completes before the next one starts.
    internal func StartDetachedHostDelivery(tasks OwnedTaskScope,
                                            deliver Func[RecordedSessionEvent, CancellationToken, Task]) OwnedTaskHandle {
        if Interlocked.Exchange(ref hostDeliveryStarted, 1) != 0 {
            throw InvalidOperationException("Detached host delivery already started.")
        }
        let subscription = SubscribeRecorded()
        try {
            return tasks.Spawn(token -> DeliverHostAsync(subscription, deliver, token))
        } catch {
            subscription.Dispose()
            rethrow
        }
    }

    public func Dispose() {
        RejectListenerReentry()
        lock publicationLock {
            closed = true
            listeners.Clear()
            broadcast.Close()
            sequencer.Dispose()
        }
    }

    private async func DeliverHostAsync(subscription EventSubscription,
                                      deliver Func[RecordedSessionEvent, CancellationToken, Task],
                                      token CancellationToken) Task {
        using let lifetime = subscription
        let reader = subscription.Reader
        while await reader.WaitToReadAsync(token).ConfigureAwait(false) {
            while reader.TryRead(out let record) {
                token.ThrowIfCancellationRequested()
                if !isCurrent() { return }
                await DeliverOneAsync(record, deliver, token).ConfigureAwait(false)
            }
        }
    }

    private async func DeliverOneAsync(record RecordedSessionEvent,
                                       deliver Func[RecordedSessionEvent, CancellationToken, Task],
                                       token CancellationToken) Task {
        try {
            await deliver(record, token).ConfigureAwait(false)
        } catch (error Exception) {
            if token.IsCancellationRequested { rethrow }
            Report(error)
        }
    }

    private func Notify(listener Action[RecordedSessionEvent]?, record RecordedSessionEvent) {
        try { listener?.Invoke(record) } catch (error Exception) { Report(error) }
    }

    private func Report(error Exception) {
        try { reportFault?.Invoke(error) } catch (Exception) {}
    }

    private func RejectListenerReentry() {
        if Monitor.IsEntered(publicationLock) { throw InvalidOperationException("Event listeners cannot reenter the event core.") }
    }

    private func RemoveListener(listener Action[RecordedSessionEvent]) {
        RejectListenerReentry()
        lock publicationLock { let _ = listeners.Remove(listener) }
    }

    private class EventListener(remove Action) : IDisposable {
        private var unregister Action? = remove
        public func Dispose() { Interlocked.Exchange(ref unregister, nil)?.Invoke() }
    }
}
