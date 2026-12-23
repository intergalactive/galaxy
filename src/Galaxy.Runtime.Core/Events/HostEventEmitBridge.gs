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
                            token CancellationToken, fromExtension bool = false) Task[RecordedSessionEvent] {
        let (sessionId, emission) = Parse(raw, fromExtension)
        return core.EmitFromBridgeAsync(sessionId, emission, token)
    }

    private func Parse(raw ReadOnlyMemory[uint8], fromExtension bool) (string, EventEmission) {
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
            let type = RequiredString(value, "eventType")
            if fromExtension && type != "session.custom_notification" {
                throw EventEmissionException("Extensions may emit only session.custom_notification.")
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
            for name in []string{"id", "timestamp", "parentId", "checkpoint", "galaxyArchive", "galaxyTranscript", "galaxyTrajectory"} {
                if value.TryGetProperty(name, out _) { throw EventEmissionException("Unexpected event field: $name.") }
            }
            let agentId = OptionalString(value, "agentId")
            if fromExtension && (ephemeral == false || agentId != nil) {
                throw EventEmissionException("Extension notifications must be ephemeral and have no agentId.")
            }
            let emission = EventEmission(type, data.Clone(), if fromExtension { true } else { ephemeral }, agentId)
            return (sessionId, emission)
        } catch (error JsonException) {
            throw EventEmissionException("Expected a valid event object.", error)
        }
    }

    internal func EmitAsync(core SessionEventCore, value JsonElement,
                            token CancellationToken, fromExtension bool = false) Task[RecordedSessionEvent] {
        if value.ValueKind == JsonValueKind.Undefined { throw EventEmissionException("Expected an event object.") }
        return EmitAsync(core, ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(value.GetRawText())), token, fromExtension)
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
