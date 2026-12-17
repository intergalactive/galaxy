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

    internal init(classification RecordClassification, reason string?) {
        Classification = classification
        Event = nil
        Envelope = nil
        ForwardCursor = nil
        Reason = reason
    }

    internal init(event SessionEvent, envelope SessionEventEnvelope, cursor int64) {
        Classification = RecordClassification.Keep
        Event = event
        Envelope = envelope
        ForwardCursor = cursor
        Reason = nil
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

// Validate the raw record before DTO binding: a missing parentId is not null,
// and an explicit null optional flag is not an absent flag.
public class EventEnvelopeReader {
    private let cursors Dictionary[string, int64] = Dictionary[string, int64](StringComparer.OrdinalIgnoreCase)
    private var unique bool = true
    public prop IdsUnique bool -> unique

    shared {
        // Do not round-trip through DateTimeOffset: it limits fractional precision
        // and changes the original offset representation.
        private let timestamp Regex = Regex(
            "\\A[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9])?" +
            "(?:\\.[0-9]+)?(?:Z|[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9])\\z",
            RegexOptions.CultureInvariant
        )
    }

    public func Read(record JsonElement, position int64) EnvelopeReadResult {
        try {
            let (envelope, error) = ValidateEnvelopeAndPayload(record)
            if envelope == nil {
                return EnvelopeReadResult(error!!)
            }
            return EnvelopeReadResult(envelope, RecordCursor(envelope.Id, position))
        } catch (InvalidOperationException) {
            // JsonDocument decodes escaped UTF-16 lazily, including lone surrogates.
            return EnvelopeReadResult("Invalid string encoding in the event envelope.")
        }
    }

    // Implements 03 §10.2 record classification in normative check order:
    // non-object/missing type -> Skip; unknown type -> Skip; invalid envelope
    // or invalid known-type payload -> Invalid; otherwise -> Keep.
    // The forward cursor index is updated ONLY after full classification succeeds.
    public func Classify(record JsonElement, position int64) RecordReadResult {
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
            let (envelope, error) = ValidateEnvelopeAndPayload(record)
            if envelope == nil {
                return RecordReadResult(RecordClassification.Invalid, error)
            }
            let wire = JsonSerializer.Serialize(envelope, SessionEventsJsonContext.Default.SessionEventEnvelope)
            let typed = JsonSerializer.Deserialize(wire, SessionEventsJsonContext.Default.SessionEvent)
                ?? throw JsonException("Failed to materialize event '$tag'.")
            let cursor = RecordCursor(envelope.Id, position)
            return RecordReadResult(typed, envelope, cursor)
        } catch (InvalidOperationException) {
            return RecordReadResult(RecordClassification.Invalid, "Invalid string encoding in event record.")
        } catch (e JsonException) {
            return RecordReadResult(RecordClassification.Invalid, e.Message)
        }
    }

    private func RecordCursor(id string, position int64) int64 {
        if !cursors.TryAdd(id, position) { unique = false }
        return cursors[id]
    }

    private func ValidateEnvelopeAndPayload(record JsonElement) (SessionEventEnvelope?, string?) {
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
        if !EventEnvelopeReader.timestamp.IsMatch(time) ||
           !DateOnly.TryParseExact(time.Substring(0, 10), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _) {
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
        let payloadValidation = SessionEventRecordValidator.ValidatePayload(tag, data)
        if payloadValidation.Status == SessionEventPayloadStatus.Invalid {
            return (nil, payloadValidation.Reason ?? "Invalid payload for event '$tag'.")
        }
        let envelope = SessionEventEnvelope{
            Type: tag, Data: data.Clone(), Ephemeral: ephemeral, AgentId: agentId,
            Id: id, Timestamp: time, ParentId: parent.GetString(), Checkpoint: checkpoint
        }
        return (envelope, nil)
    }

    private func StringField(record JsonElement, key string) string {
        if record.TryGetProperty(key, out let value) && value.ValueKind == JsonValueKind.String { return value.GetString()!! }
        return ""
    }

    private func IsUuid(value string) bool ->
        value.Length == 36 && Guid.TryParseExact(value, "D", out let uuid) &&
        string.Equals(value, uuid.ToString("D"), StringComparison.OrdinalIgnoreCase)

    private func OptionalFlag(record JsonElement, key string, out flag bool?) bool {
        flag = nil
        if !record.TryGetProperty(key, out let value) { return true }
        if value.ValueKind != JsonValueKind.True && value.ValueKind != JsonValueKind.False { return false }
        flag = value.GetBoolean()
        return true
    }
}
