package Galaxy.Runtime.Core.Events

import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class HostEventEmitBridge {
    internal func EmitAsync(core SessionEventCore, raw ReadOnlyMemory[uint8],
                            token CancellationToken) Task[RecordedSessionEvent] {
        let (sessionId, emission) = Parse(raw)
        return core.EmitAsync(sessionId, emission, token)
    }

    private func Parse(raw ReadOnlyMemory[uint8]) (string, EventEmission) {
        try {
            using let document = JsonDocument.Parse(JsonSurrogateRepair.Repair(raw),
                JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
            let value = document.RootElement
            if value.ValueKind != JsonValueKind.Object { throw EventEmissionException("Expected an event object.") }
            let names = HashSet[string](StringComparer.Ordinal)
            for property in value.EnumerateObject() {
                if !names.Add(property.Name) { throw EventEmissionException("Duplicate event envelope field.") }
            }
            let sessionId = RequiredString(value, "sessionId")
            let type = if value.TryGetProperty("type", out _) { RequiredString(value, "type") }
                else { RequiredString(value, "eventType") }
            if value.TryGetProperty("eventType", out _) && RequiredString(value, "eventType") != type {
                throw EventEmissionException("Conflicting event type fields.")
            }
            if !value.TryGetProperty("data", out let data) || data.ValueKind != JsonValueKind.Object {
                throw EventEmissionException("Expected an object in event data.")
            }
            var ephemeral bool? = nil
            if value.TryGetProperty("ephemeral", out let flag) {
                if !(flag.ValueKind is JsonValueKind.True or JsonValueKind.False) {
                    throw EventEmissionException("Expected boolean event ephemeral.")
                }
                ephemeral = flag.GetBoolean()
            }
            for name in []string{"checkpoint", "galaxyArchive", "galaxyTranscript", "galaxyTrajectory"} {
                if value.TryGetProperty(name, out _) { throw EventEmissionException("Unexpected event field: $name.") }
            }
            let hasParent = value.TryGetProperty("parentId", out let parent)
            let emission = EventEmission(type, data.Clone(), ephemeral, OptionalString(value, "agentId"),
                OptionalString(value, "id"), OptionalString(value, "timestamp"),
                if hasParent && parent.ValueKind != JsonValueKind.Null { RequiredString(value, "parentId") } else { nil },
                hasParent)
            return (sessionId, emission)
        } catch (error JsonException) {
            throw EventEmissionException("Expected a valid event object.", error)
        }
    }

    internal func EmitAsync(core SessionEventCore, value JsonElement,
                            token CancellationToken) Task[RecordedSessionEvent] {
        if value.ValueKind == JsonValueKind.Undefined { throw EventEmissionException("Expected an event object.") }
        return EmitAsync(core, ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(value.GetRawText())), token)
    }

    private func RequiredString(value JsonElement, name string) string {
        let field = OptionalString(value, name)
        if String.IsNullOrEmpty(field) { throw EventEmissionException("Expected non-empty event $name.") }
        return field
    }

    private func OptionalString(value JsonElement, name string) string? {
        if !value.TryGetProperty(name, out let field) { return nil }
        if field.ValueKind != JsonValueKind.String { throw EventEmissionException("Expected string event $name.") }
        return field.GetString()
    }
}
