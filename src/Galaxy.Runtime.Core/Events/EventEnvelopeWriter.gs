package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import System
import System.Collections.Frozen
import System.Collections.Generic
import System.Globalization
import System.Runtime.CompilerServices
import System.Security.Cryptography
import System.Text
import System.Text.Json

// One writer per log, called in emission order. The live envelope can be queued
// before the durable writer decides to omit its parent.
public class EventEnvelopeWriter {
    shared {
        internal let BridgeDurableTypes FrozenSet[string] = FrozenSet.ToFrozenSet([]string{
            "system.message", "user.message", "assistant.message", "tool.execution_start",
            "tool.execution_complete", "skill.invoked", "skill.invoked_ref",
            "skill.context_delivered", "skill.context_delivered_ref", "hook.start", "hook.end",
            "session.binary_asset", "session.permission_recovery", "subagent.selected", "subagent.deselected", "subagent.started",
            "subagent.configured", "subagent.completed", "subagent.failed", "session.info",
            "session.warning", "session.error", "assistant.reasoning", "session.model_change",
            "session.truncation", "assistant.turn_start", "assistant.turn_end",
            "abort", "session.context_cleared", "session.compaction_start", "session.compaction_complete"
        }, StringComparer.Ordinal)

        internal func RequirePayload(tag string, data JsonElement, parameter string) {
            ContractValidation.RequireWriterPayload(tag, data, parameter)
            if let reason = EventEnvelopeReader.InvalidAssistantToolRequest(tag, data) {
                throw EventEmissionException(reason)
            }
        }
    }

    private const LinkLimit int32 = 1024
    private const TimestampFormat string = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'"
    private let clock TimeProvider
    private var latest EventParentLink? = nil
    private var omissionCount int32 = 0
    private let emissions ConditionalWeakTable[SessionEventEnvelope, EventOccurrence] =
        ConditionalWeakTable[SessionEventEnvelope, EventOccurrence]()
    private let prompts Dictionary[Tuple[string?, string?, string?], string] = Dictionary[Tuple[string?, string?, string?], string]()

    public init(clock TimeProvider) {
        ArgumentNullException.ThrowIfNull(clock)
        this.clock = clock
    }

    public func Create(tag string, data JsonElement) SessionEventEnvelope -> Create(tag, data, nil, nil)

    public func Create(tag string, data JsonElement, id string?, ephemeral bool?) SessionEventEnvelope ->
        Emit(tag, data, id, ephemeral, nil)

    internal func PrepareLive(emission EventEmission) SessionEventEnvelope {
        let envelope = BuildEnvelope(emission.Type, emission.Data, emission.Id, emission.Ephemeral,
            if String.IsNullOrEmpty(emission.AgentId) { nil } else { emission.AgentId })
        if let timestamp = emission.Timestamp {
            if !DateTime.TryParseExact(timestamp, TimestampFormat, CultureInfo.InvariantCulture, DateTimeStyles.None, out let parsed) ||
               parsed.ToString(TimestampFormat, CultureInfo.InvariantCulture) != timestamp {
                throw EventEmissionException("Invalid event timestamp.")
            }
            envelope.Timestamp = timestamp
        }
        if let parent = emission.ParentId {
            if !EventEnvelopeReader.IsUuid(parent) { throw EventEmissionException("Invalid event parentId.") }
        }
        return envelope
    }

    internal func RequireLiveParent(emission EventEmission, expected string?) {
        if (emission.HasParent || emission.ParentId != nil) && emission.ParentId != expected {
            throw EventEmissionException("Event parentId does not match the public durable chain.")
        }
    }

    internal func AdmitLive(envelope SessionEventEnvelope) {
        envelope.ParentId = latest?.Id
        Admit(envelope)
    }

    internal func LiveParent() string? -> latest?.Id

    internal func CanParent(envelope SessionEventEnvelope) bool ->
        envelope.Ephemeral != true && !SessionEventPersistence.IsInternal(envelope.Type)

    public func CreateEvent(builder SessionEventBuilder) SessionEvent -> CreateEvent(builder, nil, nil)

    public func CreateEvent(builder SessionEventBuilder, id string?, ephemeral bool?) SessionEvent {
        ArgumentNullException.ThrowIfNull(builder)
        let envelope = BuildEnvelope(builder.EventType, builder.BuildRawData(), id, ephemeral, nil)
        let event = SessionEvent.FromEnvelope(envelope)
        Admit(envelope)
        return event
    }

    public func Bridge(child SessionEventEnvelope, agentId string) SessionEventEnvelope {
        ArgumentException.ThrowIfNullOrWhiteSpace(agentId)
        // Admission and payload adjustments belong to the bridge; only the
        // bridge-durable set can retain the child's durability in this log.
        let durable = BridgeDurableTypes.Contains(child.Type)
        return Emit(child.Type, child.Data, nil, if durable { child.Ephemeral } else { true }, agentId)
    }

    private func Emit(tag string, data JsonElement, id string?, ephemeral bool?, agentId string?) SessionEventEnvelope {
        let envelope = BuildEnvelope(tag, data, id, ephemeral, agentId)
        Admit(envelope)
        return envelope
    }

    private func BuildEnvelope(tag string, data JsonElement, id string?, ephemeral bool?, agentId string?) SessionEventEnvelope {
        let payload = EventEnvelopeReader.RecoverMissingToolNames(tag, data)
        RequirePayload(tag, payload, "data")
        let eventId = id ?? Guid.NewGuid().ToString("D")
        if id != nil && (!Guid.TryParseExact(eventId, "D", out let uuid) || uuid.ToString("D") != eventId ||
                         eventId[14] != '4' || !"89ab".Contains(eventId[19])) {
            throw ArgumentException("Expected a lowercase UUIDv4 event ID.", "id")
        }
        return SessionEventEnvelope{
            Type: tag, Data: payload.Clone(), Ephemeral: if NeverPersist(tag) { true } else { ephemeral }, AgentId: agentId,
            Id: eventId, Timestamp: clock.GetUtcNow().UtcDateTime.ToString(TimestampFormat, CultureInfo.InvariantCulture),
            ParentId: latest?.Id
        }
    }

    private func Admit(envelope SessionEventEnvelope) {
        let occurrence = EventOccurrence(envelope, latest)
        emissions.Add(envelope, occurrence)
        envelope.persistenceOrigin = envelope
        if CanParent(envelope) {
            latest = occurrence.Link
        }
    }

    // Null means no disk record. Resolve the parent occurrence, not its UUID:
    // a transformed copy retains its origin, but a reused UUID does not.
    public func PrepareForPersistence(event SessionEventEnvelope) SessionEventEnvelope? {
        let origin = event.persistenceOrigin ?? event
        let occurrence EventOccurrence? = if emissions.TryGetValue(origin, out let admitted) { admitted } else { nil }
        occurrence?.RequireAdmissionMetadata(event)
        if event.Ephemeral == true || NeverPersist(event.Type) { return nil }
        if occurrence == nil { return event }
        // Both admitted originals and copies expose mutable properties.
        RequirePayload(event.Type, event.Data, "event")
        let parent = occurrence.Parent?.Id
        if event.Type == "system.message" {
            let digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(event.Data.GetRawText())))
            if let prepared = occurrence.PreparedPrompt {
                if prepared != digest {
                    throw InvalidOperationException("Cannot change a prompt after preparing its occurrence for persistence.")
                }
            } else {
                // The raw bytes cover role and name; admission freezes AgentId.
                occurrence.PreparedPrompt = digest
                if omissionCount < LinkLimit &&
                   TrySlotField(event.Data, "role", out let role) && TrySlotField(event.Data, "name", out let name) {
                    let slot = Tuple.Create(event.AgentId, role, name)
                    if prompts.TryGetValue(slot, out let last) && last == digest {
                        occurrence.Link.Id = parent
                        occurrence.Omitted = true
                        omissionCount++
                    } else {
                        prompts[slot] = digest
                    }
                }
            }
        }
        if occurrence.Omitted { return nil }
        if parent == event.ParentId { return event }
        let repaired = event.CopyForRecord(event.Type, event.Data)
        repaired.ParentId = parent
        return repaired
    }

    private func NeverPersist(tag string) bool ->
        SessionEventPersistence.IsAlwaysEphemeral(tag) || tag == "assistant.reasoning" || Externalizer.IsScratch(tag)

    private func TrySlotField(data JsonElement, key string, out slot string?) bool {
        slot = nil
        try {
            if data.TryGetProperty(key, out let value) && value.ValueKind == JsonValueKind.String {
                slot = value.GetString()
            }
            return true
        } catch (InvalidOperationException) {
            return false
        }
    }

    internal class EventParentLink {
        internal var Id string?

        internal init(id string) {
            Id = id
        }
    }

    internal class EventOccurrence {
        internal let Link EventParentLink
        internal let Parent EventParentLink?
        internal var Omitted bool = false
        internal var PreparedPrompt string? = nil
        private let id string
        private let tag string
        private let agentId string?
        private let timestamp string
        private let ephemeral bool?

        internal init(envelope SessionEventEnvelope, parent EventParentLink?) {
            id = envelope.Id
            tag = envelope.Type
            agentId = envelope.AgentId
            timestamp = envelope.Timestamp
            ephemeral = envelope.Ephemeral
            Link = EventParentLink(id)
            Parent = parent
        }

        internal func RequireAdmissionMetadata(event SessionEventEnvelope) {
            if event.Id != id || event.Type != tag || event.AgentId != agentId ||
               event.Timestamp != timestamp || event.Ephemeral != ephemeral {
                throw InvalidOperationException("Cannot change event metadata after admission.")
            }
        }
    }
}
