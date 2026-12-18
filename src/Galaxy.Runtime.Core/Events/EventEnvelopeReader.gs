package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json
import System.Text.RegularExpressions

public enum EnvelopeStatus { Valid, Invalid }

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
            return Validate(record, position)
        } catch (InvalidOperationException) {
            // JsonDocument decodes escaped UTF-16 lazily, including lone surrogates.
            return EnvelopeReadResult("Invalid string encoding in the event envelope.")
        }
    }

    private func Validate(record JsonElement, position int64) EnvelopeReadResult {
        if record.ValueKind != JsonValueKind.Object { return EnvelopeReadResult("Expected an event object.") }
        for key in []string{"galaxyArchive", "galaxyTranscript", "galaxyTrajectory"} {
            if record.TryGetProperty(key, out _) { return EnvelopeReadResult("Reserved top-level member: $key.") }
        }
        let tag = StringField(record, "type")
        if tag == "" { return EnvelopeReadResult("Expected a non-empty type.") }
        if !record.TryGetProperty("data", out let data) || data.ValueKind != JsonValueKind.Object {
            return EnvelopeReadResult("Expected an object in data.")
        }
        let id = StringField(record, "id")
        if !IsUuid(id) { return EnvelopeReadResult("Expected a hyphenated UUID in id.") }
        let time = StringField(record, "timestamp")
        if !EventEnvelopeReader.timestamp.IsMatch(time) ||
           !DateOnly.TryParseExact(time.Substring(0, 10), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _) {
            return EnvelopeReadResult("Expected a calendar-valid timestamp with offset.")
        }
        if !record.TryGetProperty("parentId", out let parent) || (parent.ValueKind != JsonValueKind.Null &&
           (parent.ValueKind != JsonValueKind.String || !IsUuid(parent.GetString()!!))) {
            return EnvelopeReadResult("Expected parentId: UUID or null.")
        }
        var agentId string? = nil
        if record.TryGetProperty("agentId", out let agent) {
            if agent.ValueKind != JsonValueKind.String { return EnvelopeReadResult("Expected a string agentId.") }
            if agent.GetString() != "" { agentId = agent.GetString() }
        }
        if !OptionalFlag(record, "ephemeral", out let ephemeral) ||
           (SessionEventPersistence.IsAlwaysEphemeral(tag) && ephemeral != true) {
            return EnvelopeReadResult("Expected boolean ephemeral (true for always-ephemeral types).")
        }
        if !OptionalFlag(record, "checkpoint", out let checkpoint) {
            return EnvelopeReadResult("Expected boolean checkpoint.")
        }
        let envelope = SessionEventEnvelope{
            Type: tag, Data: data.Clone(), Ephemeral: ephemeral, AgentId: agentId,
            Id: id, Timestamp: time, ParentId: parent.GetString(), Checkpoint: checkpoint
        }
        if !cursors.TryAdd(id, position) { unique = false }
        return EnvelopeReadResult(envelope, cursors[id])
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
