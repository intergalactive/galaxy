package Galaxy.Runtime.Core.Events

import Galaxy.Base.Concurrency
import Galaxy.Base.Redaction
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SessionEventCore : IDisposable {
    private data class Prepared(Input EventEmission, Envelope SessionEventEnvelope, Controls UserMessageControls?)
    private let key RegistryKey
    private let writeLock RecursiveReadWriteLock
    private let publicationLock object = Object()
    private let stateLock object = Object()
    private let envelopes EventEnvelopeWriter
    private let clock TimeProvider
    private let redaction RedactionFilter?
    private let completion MessageCompletionTracker = MessageCompletionTracker()
    private let selection Func[EventModelSelection?]?
    private let stamp Func[EventEmission, JsonElement]?
    private let applyProjection Action[RecordedSessionEvent]?
    private let durable List[RecordedSessionEvent] = List[RecordedSessionEvent]()
    private let positions Dictionary[string, int32] = Dictionary[string, int32](StringComparer.Ordinal)
    private let ordinals Dictionary[string, int64] = Dictionary[string, int64](StringComparer.Ordinal)
    private let ephemeralEvents Queue[RecordedSessionEvent] = Queue[RecordedSessionEvent]()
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
    private var modifiedAt DateTimeOffset
    private var lastSteeringMessageId string?

    internal init(key RegistryKey, writeLock RecursiveReadWriteLock, clock TimeProvider, isCurrent Func[bool],
                  publisher RecordedEventPublisher? = nil,
                  trackCompletion Action[RecordedSessionEvent]? = nil,
                  queueWarning Action[int32]? = nil, reportFault Action[Exception]? = nil,
                  admit Func[AdmissionLease?]? = nil, isRegistered Func[bool]? = nil,
                  workerScope OwnedTaskScope? = nil, redaction RedactionFilter? = nil,
                  selection Func[EventModelSelection?]? = nil, stamp Func[EventEmission, JsonElement]? = nil,
                  followUp Func[RecordedSessionEvent, CancellationToken, Task]? = nil,
                  applyProjection Action[RecordedSessionEvent]? = nil) {
        this.key = key
        this.writeLock = writeLock
        this.isCurrent = isCurrent
        this.admit = admit
        this.trackCompletion = trackCompletion
        this.reportFault = reportFault
        this.clock = clock
        this.redaction = redaction
        this.selection = selection
        this.stamp = stamp
        this.applyProjection = applyProjection
        modifiedAt = clock.GetUtcNow()
        envelopes = EventEnvelopeWriter(clock)
        sequencer = PublicationSequencer(clock, isRegistered ?? isCurrent, publisher ?? RecordedEventPublisher(),
            queueWarning, reportFault, workerScope, followUp)
    }

    internal func EmitAsync(sessionId string, type string, payload JsonElement, ephemeral bool?, agentId string?,
                            token CancellationToken) Task[RecordedSessionEvent] ->
        EmitAsync(sessionId, EventEmission(type, payload, ephemeral, agentId), token)

    internal async func EmitAsync(sessionId string, emission EventEmission, token CancellationToken,
                                  receipt EventEmission? = nil) Task[RecordedSessionEvent] {
        RejectListenerReentry()
        if sessionId != key.Id { throw EventEmissionException("Event session id does not match its owner.") }
        using let admission = if admit == nil { nil } else { admit() ?? throw ObjectDisposedException(nameof(SessionEventCore)) }
        using let owner = LockOwnerScope.Enter()
        let write = await writeLock.AcquireWriteAsync("record session event", token).ConfigureAwait(false)
        var reservation PublicationTicket? = nil
        try {
            let (record, batch) = RecordAndRelease(write, emission, receipt, token, ref reservation)
            reservation?.Release(batch)
            return record
        } finally {
            reservation?.Dispose()
        }
    }

    private func RecordAndRelease(write WriteLockGuard, emission EventEmission, receipt EventEmission?,
                                  token CancellationToken, ref reservation PublicationTicket?)
                                  (RecordedSessionEvent, []RecordedSessionEvent) {
        using let held = write
        token.ThrowIfCancellationRequested()
        lock publicationLock {
            if closed { throw ObjectDisposedException(nameof(SessionEventCore)) }
            let trigger = Prepare(emission)
            let envelope = trigger.Envelope
            let next = if trigger.Input.Type == "session.idle" && envelope.AgentId == nil {
                Prepare(SettleFor(trigger.Input.Data))
            } else if receipt != nil { Prepare(receipt) } else { nil }
            let count = if next == nil { 1L } else { 2L }
            modifiedAt = clock.GetUtcNow()
            if ordinals.TryGetValue(envelope.Id, out let previous) {
                let existing = if positions.TryGetValue(envelope.Id, out let position) { durable[position] }
                    else { ephemeralEvents.FirstOrDefault(item -> item.Ordinal == previous) }
                return (existing ?? RecordedSessionEvent(key, previous, envelope, nil, trigger.Controls),
                    []RecordedSessionEvent{})
            }
            if ordinal > int64.MaxValue - count { throw OverflowException("Session event sequence exhausted.") }
            let ticket = sequencer.Reserve()
            reservation = ticket
            let records = List[RecordedSessionEvent]()
            let record = Record(trigger, ticket)
            records.Add(record)
            if next != nil && !ordinals.ContainsKey(next.Envelope.Id) {
                records.Add(Record(next, ticket))
            }
            return (record, records.ToArray())
        }
    }

    private func Record(prepared Prepared, ticket PublicationTicket) RecordedSessionEvent {
        let input = prepared.Input
        let envelope = prepared.Envelope
        envelopes.AdmitLive(envelope, input)
        let record = RecordedSessionEvent(key, ordinal + 1L, envelope, ticket, prepared.Controls)
        ordinals.Add(record.Id, record.Ordinal)
        lock stateLock {
            if record.Ephemeral {
                if ephemeralEvents.Count == EventCoreLimits.BroadcastCapacity { let _ = ephemeralEvents.Dequeue() }
                ephemeralEvents.Enqueue(record)
            } else {
                positions.Add(record.Id, durable.Count)
                durable.Add(record)
            }
            ordinal = record.Ordinal
        }
        if envelope.AgentId == nil && input.Type == "user.message" &&
            EventEmissionFields.Text(input.Data, "delivery") == "steering" {
            lastSteeringMessageId = EventEmissionFields.Text(input.Data, "messageId")
        }
        completion.Observe(record, input.Data)
        Notify(trackCompletion, record)
        for listener in listeners { Notify(listener, record) }
        broadcast.Offer(record)
        Notify(applyProjection, record)
        return record
    }

    private func Prepare(emission EventEmission) Prepared {
        if String.IsNullOrEmpty(emission.Type) || emission.Data.ValueKind != JsonValueKind.Object {
            throw EventEmissionException("Expected a non-empty event type and object data.")
        }
        let (processed, controls) = Preprocess(emission)
        let input = processed with { Data = stamp?.Invoke(processed) ?? processed.Data }
        if input.Data.ValueKind != JsonValueKind.Object { throw EventEmissionException("Expected an object in event data.") }
        try {
            let ephemeral = EventEmissionFields.Ephemeral(input.Type, input.Data, input.Ephemeral)
            let envelope = envelopes.PrepareLive(input with { Ephemeral = ephemeral })
            if redaction != nil { envelope.Data = redaction.RedactLogFields(envelope.Data) }
            return Prepared(input, envelope, controls)
        } catch (error ArgumentException) {
            if error is EventEmissionException { rethrow }
            throw EventEmissionException("Invalid event envelope or data.", error)
        } catch (error JsonException) {
            throw EventEmissionException("Invalid event data.", error)
        }
    }

    private func SettleFor(idle JsonElement) EventEmission {
        let builder = SessionRunSettledEventBuilder()
        if idle.TryGetProperty("aborted", out let aborted) { let _ = builder.WithAborted(aborted.GetBoolean()) }
        let _ = builder.WithMode(EventEmissionFields.Text(idle, "mode"))
        return EventEmission(builder.EventType, builder.BuildRawData(), false)
    }

    internal func EmitAssistantIdleAsync(aborted bool?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(AssistantIdleEventBuilder().WithAborted(aborted), token)

    internal func EmitSessionIdleAsync(aborted bool?, mode string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionIdleEventBuilder().WithAborted(aborted).WithMode(mode), token)

    internal func EmitRunSettledAsync(aborted bool?, mode string?, cut bool?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionRunSettledEventBuilder().WithAborted(aborted).WithMode(mode).WithCut(cut), token)

    internal func EmitErrorAsync(errorType string, message string, origin string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionErrorEventBuilder(SessionErrorType(errorType), message).WithOriginatingMessageId(origin), token)

    internal func EmitWarningAsync(warningType string, message string, origin string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionWarningEventBuilder(SessionWarningType(warningType), message).WithOriginatingMessageId(origin), token)

    internal func EmitInfoAsync(infoType string, message string, origin string?, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitBuilderAsync(SessionInfoEventBuilder(SessionInfoType(infoType), message).WithOriginatingMessageId(origin), token)

    private func EmitBuilderAsync(builder SessionEventBuilder, token CancellationToken) Task[RecordedSessionEvent] ->
        EmitAsync(key.Id, EventEmission(builder.EventType, builder.BuildRawData(), if builder.IsAlwaysEphemeral { true } else { nil }), token)

    private func Preprocess(emission EventEmission) (EventEmission, UserMessageControls?) {
        let user = emission.Type == "user.message"
        let model = if String.IsNullOrEmpty(emission.AgentId) &&
            emission.Type is "session.start" or "session.resume" or "session.model_change" { selection?.Invoke() } else { nil }
        if !user && model == nil { return (emission, nil) }
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        for property in emission.Data.EnumerateObject() { fields[property.Name] = property.Value }
        var controls UserMessageControls? = nil
        if user {
            let origin = EventEmissionFields.Text(emission.Data, EventEmissionFields.OriginatingMessageId)
            let hadCount = fields.Remove(EventEmissionFields.ContinuationCount, out let count)
            let hadLease = fields.Remove(EventEmissionFields.ContinuationLease, out let lease)
            let hadOrigin = fields.Remove(EventEmissionFields.OriginatingMessageId)
            if hadCount || hadLease || hadOrigin { controls = UserMessageControls(count.Clone(), lease.Clone(), origin) }
        }
        if model != nil {
            Set(fields, if emission.Type == "session.model_change" { "newModel" } else { "selectedModel" }, model.Model)
            Set(fields, "providerId", model.ProviderId)
            Set(fields, "reasoningEffortModel", model.ReasoningEffortModel)
            Set(fields, "reasoningEffortManaged", model.ReasoningEffortManaged)
            Set(fields, "contextTierManaged", model.ContextTierManaged)
            Set(fields, "sessionWasActive", model.SessionWasActive)
        }
        return (emission with { Data = EventEmissionFields.Payload(fields) }, controls)
    }

    private func Set(fields Dictionary[string, JsonElement], name string, value string?) {
        if value == nil { let _ = fields.Remove(name) } else { fields[name] = EventEmissionFields.StringValue(value) }
    }

    private func Set(fields Dictionary[string, JsonElement], name string, value bool?) {
        if value == nil { let _ = fields.Remove(name) }
        else { fields[name] = JsonElement.Parse(if value.Value { "true" } else { "false" }) }
    }

    internal func WaitForMessageAsync(messageId string, token CancellationToken) Task[RecordedSessionEvent] ->
        completion.WaitAsync(messageId, token)

    internal func ModifiedAt() DateTimeOffset {
        lock publicationLock { return modifiedAt }
    }

    internal func LastSteeringMessageId() string? {
        lock publicationLock { return lastSteeringMessageId }
    }

    internal func TailEphemeral() []RecordedSessionEvent {
        lock stateLock { return ephemeralEvents.ToArray() }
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
            completion.Dispose()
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
