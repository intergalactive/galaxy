package Galaxy.Runtime.Core.Agent

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import System.Collections.Generic
import System.Text.Json

internal shared class ContinuationNudge {
    internal func ThinkingExhausted(interactionId string? = nil) EventEmission ->
        Build("thinking-exhausted-continuation", StringKeys.S18_024, interactionId)

    internal func ReasoningOnly(interactionId string? = nil) EventEmission ->
        Build("reasoning-only-continuation", StringKeys.S18_024, interactionId)

    internal func ReplaceExhaustedReasoning(interactionId string? = nil) EventEmission ->
        Build("thinking-exhausted-continuation", StringKeys.S18_025, interactionId, replacesLastAssistant: true)

    private func Build(source string, key string, interactionId string?, replacesLastAssistant bool = false) EventEmission {
        let fields = Dictionary[string, JsonElement]{
            ["kind"] = EventEmissionFields.StringValue("continuationNudge"),
            ["role"] = EventEmissionFields.StringValue("user"),
            ["content"] = EventEmissionFields.StringValue(InterfaceStrings.Format(key)),
            ["source"] = EventEmissionFields.StringValue(source)
        }
        if let id = interactionId { fields["interactionId"] = EventEmissionFields.StringValue(id) }
        if replacesLastAssistant { fields["replacesLastAssistant"] = JsonElement.Parse("true") }
        return EventEmission("session.context_message", EventEmissionFields.Payload(fields))
    }
}
