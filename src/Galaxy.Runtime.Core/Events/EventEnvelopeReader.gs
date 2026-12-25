package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json
import System.Text.RegularExpressions

public enum EnvelopeStatus { Valid, Invalid }

public enum RecordClassification { Keep, Skip, Invalid }

public class RecordReadResult {
    public let Classification RecordClassification
    public let Event SessionEvent?
    public let Envelope SessionEventEnvelope?
    public let ForwardCursor int64?
    public let Reason string?
    // Rejected records never enter the conversation or the cursor index.
    internal let RejectedTools RejectedAssistantTools?

    internal init(classification RecordClassification, reason string?, rejectedTools RejectedAssistantTools? = nil) {
        Classification = classification
        Event = nil
        Envelope = nil
        ForwardCursor = nil
        Reason = reason
        RejectedTools = rejectedTools
    }

    internal init(event SessionEvent?, envelope SessionEventEnvelope, cursor int64) {
        Classification = RecordClassification.Keep
        Event = event
        Envelope = envelope
        ForwardCursor = cursor
        Reason = nil
        RejectedTools = nil
    }
}

public class EnvelopeReadResult {
    public let Envelope SessionEventEnvelope?
    public let ForwardCursor int64?
    public let Reason string?
    public prop Status EnvelopeStatus -> if Envelope == nil { EnvelopeStatus.Invalid } else { EnvelopeStatus.Valid }

    internal init(reason string) {
        Envelope = nil
        ForwardCursor = nil
        Reason = reason
    }

    internal init(envelope SessionEventEnvelope, cursor int64) {
        Envelope = envelope
        ForwardCursor = cursor
        Reason = nil
    }
}

internal class EventCursorIndex {
    private let cursors Dictionary[string, int64] = Dictionary[string, int64](StringComparer.OrdinalIgnoreCase)
    private var unique bool = true
    internal prop IdsUnique bool -> unique

    internal func Record(id string, position int64) int64 {
        if !cursors.TryAdd(id, position) { unique = false }
        return cursors[id]
    }
}

// Validate the raw record before DTO binding: a missing parentId is not null,
// and an explicit null optional flag is not an absent flag.
public class EventEnvelopeReader {
    private let envelopeIndex EventCursorIndex = EventCursorIndex()
    private let typedIndex EventCursorIndex = EventCursorIndex()
    private var typedRead bool = false
    // Uniqueness describes the index used by the most recent read operation.
    public prop IdsUnique bool -> if typedRead { typedIndex.IdsUnique } else { envelopeIndex.IdsUnique }

    shared {
        // Do not round-trip through DateTimeOffset: it limits fractional precision
        // and changes the original offset representation.
        private let timestamp Regex = Regex(
            "\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?" +
            "(?:\\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9])\\z",
            RegexOptions.CultureInvariant
        )

        internal func IsTimestamp(value string) bool ->
            timestamp.IsMatch(value) &&
            DateOnly.TryParseExact(value.Substring(0, 10), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _)

        internal func IsUuid(value string) bool ->
            value.Length == 36 && Guid.TryParseExact(value, "D", out let uuid) &&
            string.Equals(value, uuid.ToString("D"), StringComparison.OrdinalIgnoreCase)

        internal func InvalidAssistantToolRequest(tag string, data JsonElement) string? {
            if tag != "assistant.message" { return nil }
            let requests = ProjectionField.Member(data, "toolRequests")
            if requests.ValueKind != JsonValueKind.Array { return nil }
            for request in requests.EnumerateArray() {
                if ProjectionField.Text(request, "toolCallId") == "" {
                    return "Invalid params: assistant toolCallId must not be empty."
                }
            }
            return nil
        }

        internal func RecoverMissingToolNames(tag string, data JsonElement) JsonElement {
            if tag != "assistant.message" { return data }
            let requests = ProjectionField.Member(data, "toolRequests")
            if requests.ValueKind != JsonValueKind.Array { return data }
            var missing = false
            for request in requests.EnumerateArray() {
                if request.ValueKind == JsonValueKind.Object && !request.TryGetProperty("name", out _) {
                    missing = true
                    break
                }
            }
            if !missing || ContractValidation.HasDuplicateMembers(data, ContractWire.EventNestingLimit) { return data }

            // The wire field remains required; an empty name preserves the malformed call for projection.
            let emptyName = JsonElement.Parse("\"\"")
            let normalized = List[string]()
            for request in requests.EnumerateArray() {
                let item = if request.ValueKind == JsonValueKind.Object && !request.TryGetProperty("name", out _) {
                    ContractWire.ReplacePropertyRaw(request, "name", emptyName, ContractWire.EventNestingLimit)
                } else { request }
                normalized.Add(item.GetRawText())
            }
            let normalizedRequests = JsonElement.Parse("[" + string.Join(",", normalized) + "]",
                JsonDocumentOptions{MaxDepth: ContractWire.EventNestingLimit})
            return ContractWire.ReplacePropertyRaw(data, "toolRequests", normalizedRequests, ContractWire.EventNestingLimit)
        }
    }

    public func Read(record JsonElement, position int64) EnvelopeReadResult {
        typedRead = false
        try {
            let (envelope, error) = ValidateEnvelope(record)
            if envelope == nil {
                return EnvelopeReadResult(error!!)
            }
            if let reason = InvalidPayload(envelope.Type, envelope.Data, durable: false) {
                return EnvelopeReadResult(reason)
            }
            return EnvelopeReadResult(envelope, envelopeIndex.Record(envelope.Id, position))
        } catch (InvalidOperationException) {
            // JsonDocument decodes escaped UTF-16 lazily, including lone surrogates.
            return EnvelopeReadResult("Invalid string encoding in the event envelope.")
        }
    }

    // Implements 03 §10.2 record classification in normative check order:
    // non-object/missing type -> Skip; unknown type -> Skip; invalid envelope
    // or invalid known-type payload -> Invalid; otherwise -> Keep.
    // The forward cursor index is updated ONLY after full classification succeeds.
    public func Classify(record JsonElement, position int64) RecordReadResult ->
        ClassifyRecord(record, position, durable: false)

    internal func ClassifyDurable(record JsonElement, position int64) RecordReadResult ->
        ClassifyRecord(record, position, durable: true)

    private func ClassifyRecord(record JsonElement, position int64, durable bool) RecordReadResult {
        typedRead = true
        try {
            if record.ValueKind != JsonValueKind.Object {
                return RecordReadResult(RecordClassification.Skip, "Record is not a JSON object.")
            }
            if !record.TryGetProperty("type", out let typeProp) || typeProp.ValueKind != JsonValueKind.String {
                return RecordReadResult(RecordClassification.Skip, "Missing or non-string event type.")
            }
            let tag = typeProp.GetString()!!
            if tag == "" {
                return RecordReadResult(RecordClassification.Skip, "Empty event type.")
            }
            if !SessionEventRecordValidator.IsKnownType(tag) {
                return RecordReadResult(RecordClassification.Skip, "Unknown event type '$tag'.")
            }
            let internalEvent = SessionEventPersistence.IsInternal(tag)
            if internalEvent && !durable {
                return RecordReadResult(RecordClassification.Skip, "Internal event type '$tag'.")
            }
            let (envelope, error) = ValidateEnvelope(record)
            if envelope == nil {
                return RecordReadResult(RecordClassification.Invalid, error)
            }
            if tag == "user.message" && HasUnknownAttachment(envelope.Data) {
                return RecordReadResult(RecordClassification.Skip, "Unknown user message attachment type.")
            }
            if let reason = InvalidPayload(tag, envelope.Data, durable) {
                let rejected = if durable && tag == "assistant.message" &&
                    envelope.Ephemeral != true && string.IsNullOrEmpty(envelope.AgentId) {
                    RejectedAssistantTools.Read(envelope.Data, ProjectionField.Items(envelope.Data, "toolRequests"))
                } else { nil }
                return RecordReadResult(RecordClassification.Invalid, reason, rejected)
            }

            let typed = if internalEvent { nil } else { SessionEvent.FromEnvelope(envelope) }
            let cursor = typedIndex.Record(envelope.Id, position)
            return RecordReadResult(typed, envelope, cursor)
        } catch (InvalidOperationException) {
            return RecordReadResult(RecordClassification.Invalid, "Invalid string encoding in event record.")
        } catch (e JsonException) {
            return RecordReadResult(RecordClassification.Invalid, e.Message)
        }
    }

    private func HasUnknownAttachment(data JsonElement) bool {
        let attachments = ProjectionField.Member(data, "attachments")
        if attachments.ValueKind != JsonValueKind.Array { return false }
        for attachment in attachments.EnumerateArray() {
            if let tag = ProjectionField.Text(attachment, "type") {
                if tag != "" && !MessageAttachment.IsKnownType(tag) { return true }
            }
        }
        return false
    }

    private func ValidateEnvelope(record JsonElement) (SessionEventEnvelope?, string?) {
        if record.ValueKind != JsonValueKind.Object { return (nil, "Expected an event object.") }
        for key in []string{"galaxyArchive", "galaxyTranscript", "galaxyTrajectory"} {
            if record.TryGetProperty(key, out _) { return (nil, "Reserved top-level member: $key.") }
        }
        let tag = StringField(record, "type")
        if tag == "" { return (nil, "Expected a non-empty type.") }
        if !record.TryGetProperty("data", out let data) || data.ValueKind != JsonValueKind.Object {
            return (nil, "Expected an object in data.")
        }
        let id = StringField(record, "id")
        if !IsUuid(id) { return (nil, "Expected a hyphenated UUID in id.") }
        let time = StringField(record, "timestamp")
        if !IsTimestamp(time) {
            return (nil, "Expected a calendar-valid timestamp with offset.")
        }
        if !record.TryGetProperty("parentId", out let parent) || (parent.ValueKind != JsonValueKind.Null &&
           (parent.ValueKind != JsonValueKind.String || !IsUuid(parent.GetString()!!))) {
            return (nil, "Expected parentId: UUID or null.")
        }
        var agentId string? = nil
        if record.TryGetProperty("agentId", out let agent) {
            if agent.ValueKind != JsonValueKind.String { return (nil, "Expected a string agentId.") }
            if agent.GetString() != "" { agentId = agent.GetString() }
        }
        if !OptionalFlag(record, "ephemeral", out let ephemeral) ||
           (SessionEventPersistence.IsAlwaysEphemeral(tag) && ephemeral != true) {
            return (nil, "Expected boolean ephemeral (true for always-ephemeral types).")
        }
        if !OptionalFlag(record, "checkpoint", out let checkpoint) {
            return (nil, "Expected boolean checkpoint.")
        }
        let envelope = SessionEventEnvelope{
            Type: tag, Data: RecoverMissingToolNames(tag, data).Clone(), Ephemeral: ephemeral, AgentId: agentId,
            Id: id, Timestamp: time, ParentId: parent.GetString(), Checkpoint: checkpoint
        }
        return (envelope, nil)
    }

    private func InvalidPayload(tag string, data JsonElement, durable bool) string? {
        let validation = if durable { SessionEventRecordValidator.ValidatePayload(tag, data) }
            else { SessionEventRecordValidator.ValidatePublicPayload(tag, data) }
        return if validation.Status == SessionEventPayloadStatus.Invalid {
            validation.Reason ?? "Invalid payload for event '$tag'."
        } else { InvalidAssistantToolRequest(tag, data) }
    }

    private func StringField(record JsonElement, key string) string {
        if record.TryGetProperty(key, out let value) && value.ValueKind == JsonValueKind.String { return value.GetString()!! }
        return ""
    }

    private func OptionalFlag(record JsonElement, key string, out flag bool?) bool {
        flag = nil
        if !record.TryGetProperty(key, out let value) { return true }
        if value.ValueKind != JsonValueKind.True && value.ValueKind != JsonValueKind.False { return false }
        flag = value.GetBoolean()
        return true
    }
}
