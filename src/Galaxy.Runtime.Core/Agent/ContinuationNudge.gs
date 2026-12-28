package Galaxy.Runtime.Core.Agent

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Text.Json

internal shared class ContinuationNudge {
    private let exhaustedReasoningText string = InterfaceStrings.Format(StringKeys.S18_025)

    internal func IsExhaustedReasoningReplacement(text string) bool ->
        string.Equals(text, exhaustedReasoningText, StringComparison.Ordinal)

    internal func ThinkingExhausted(interactionId string? = nil) EventEmission ->
        Build("thinking-exhausted-continuation", InterfaceStrings.Format(StringKeys.S18_024), interactionId)

    internal func ReasoningOnly(interactionId string? = nil) EventEmission ->
        Build("reasoning-only-continuation", InterfaceStrings.Format(StringKeys.S18_024), interactionId)

    internal func ReplaceExhaustedReasoning(interactionId string? = nil) EventEmission ->
        Build("thinking-exhausted-continuation", exhaustedReasoningText, interactionId)

    private func Build(source string, text string, interactionId string?) EventEmission {
        let fields = Dictionary[string, JsonElement]{
            ["kind"] = EventEmissionFields.StringValue("continuationNudge"),
            ["role"] = EventEmissionFields.StringValue("user"),
            ["content"] = EventEmissionFields.StringValue(text),
            ["source"] = EventEmissionFields.StringValue(source)
        }
        if let id = interactionId { fields["interactionId"] = EventEmissionFields.StringValue(id) }
        if IsExhaustedReasoningReplacement(text) { fields["replacesLastAssistant"] = JsonElement.Parse("true") }
        return EventEmission("session.context_message", EventEmissionFields.Payload(fields))
    }
}
