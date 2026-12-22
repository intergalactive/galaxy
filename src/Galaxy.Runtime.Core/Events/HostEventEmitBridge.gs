package Galaxy.Runtime.Core.Events

import Galaxy.Base.Protocol
import System
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class HostEventEmitBridge {
    internal func EmitAsync(core SessionEventCore, raw ReadOnlyMemory[uint8],
                            token CancellationToken) Task[RecordedSessionEvent] {
        using let document = JsonDocument.Parse(JsonSurrogateRepair.Repair(raw),
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        let value = document.RootElement
        let sessionId = RequiredString(value, "sessionId")
        let eventType = RequiredString(value, "eventType")
        let data = value.GetProperty("data").Clone()
        let ephemeral bool? = if value.TryGetProperty("ephemeral", out let flag) { flag.GetBoolean() } else { nil }
        let agentId = if value.TryGetProperty("agentId", out let agent) { agent.GetString() } else { nil }
        return core.EmitAsync(sessionId, eventType, data, ephemeral, agentId, token)
    }

    internal func EmitAsync(core SessionEventCore, value JsonElement,
                            token CancellationToken) Task[RecordedSessionEvent] ->
        EmitAsync(core, ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(value.GetRawText())), token)

    private func RequiredString(value JsonElement, name string) string {
        let field = value.GetProperty(name).GetString()
        if String.IsNullOrEmpty(field) { throw JsonException() }
        return field
    }
}
