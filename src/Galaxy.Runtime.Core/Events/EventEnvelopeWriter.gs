package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Globalization
import System.Runtime.CompilerServices
import System.Security.Cryptography
import System.Text
import System.Text.Json

// One writer per log, called in emission order. The live envelope can be queued
// before the durable writer decides to omit its parent.
public class EventEnvelopeWriter {
    private const LinkLimit int32 = 1024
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
        let durable = switch child.Type {
            case "system.message" or "user.message" or "assistant.message" or "tool.execution_start" or
                 "tool.execution_complete" or "tool.shell_output" or "skill.invoked" or "skill.invoked_ref" or
                 "skill.context_delivered" or "skill.context_delivered_ref" or "hook.start" or "hook.end" or
                 "session.binary_asset" or "subagent.selected" or "subagent.deselected" or "subagent.started" or
                 "subagent.configured" or "subagent.completed" or "subagent.failed" or "session.info" or
                 "session.warning" or "session.error" or "assistant.reasoning" or "session.model_change" or
                 "session.truncation" or "session.usage_info" or "assistant.turn_start" or "assistant.turn_end" or
                 "abort" or "session.context_cleared" or "session.compaction_start" or "session.compaction_complete": true
            default: false
        }
        return Emit(child.Type, child.Data, nil, if durable { child.Ephemeral } else { true }, agentId)
    }

    private func Emit(tag string, data JsonElement, id string?, ephemeral bool?, agentId string?) SessionEventEnvelope {
        let envelope = BuildEnvelope(tag, data, id, ephemeral, agentId)
        Admit(envelope)
        return envelope
    }

    private func BuildEnvelope(tag string, data JsonElement, id string?, ephemeral bool?, agentId string?) SessionEventEnvelope {
        ContractValidation.RequireWriterPayload(tag, data, "data")
        let eventId = id ?? Guid.NewGuid().ToString("D")
        if id != nil && (!Guid.TryParseExact(eventId, "D", out let uuid) || uuid.ToString("D") != eventId ||
                         eventId[14] != '4' || !"89ab".Contains(eventId[19])) {
            throw ArgumentException("Expected a lowercase UUIDv4 event ID.", "id")
        }
        return SessionEventEnvelope{
            Type: tag, Data: data.Clone(), Ephemeral: if NeverPersist(tag) { true } else { ephemeral }, AgentId: agentId,
            Id: eventId, Timestamp: clock.GetUtcNow().UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
            ParentId: latest?.Id
        }
    }

    private func Admit(envelope SessionEventEnvelope) {
        let occurrence = EventOccurrence(envelope, latest)
        emissions.Add(envelope, occurrence)
        envelope.persistenceOrigin = envelope
        if envelope.Ephemeral != true && !SessionEventPersistence.IsInternal(envelope.Type) {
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
        ContractValidation.RequireWriterPayload(event.Type, event.Data, "event")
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
        SessionEventPersistence.IsAlwaysEphemeral(tag) || tag == "assistant.reasoning"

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
