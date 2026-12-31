package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import Galaxy.Runtime.Core.PromptPreparation
import System
import System.Collections.Generic
import System.IO
import System.Text.Json

internal data class EventEmission(Type string, Data JsonElement, Ephemeral bool? = nil, AgentId string? = nil,
                                  Id string? = nil, Timestamp string? = nil, ParentId string? = nil,
                                  HasParent bool = false) {
    internal prop UserSlot RequestSlot? { get; init; }
    internal prop ResumeReplyConnection uint32? { get; init; }
    internal prop ExternalToolReply ExternalToolReplyGate? { get; init; }
    internal prop JoinedActiveWork bool { get; init; }
    internal prop ResumeSelection EventModelSelection? { get; init; }
    internal prop UseExplicitDurability bool { get; init; }
}

internal data class PendingMessageChange[T](Result T, Apply Action? = nil, SuppressPreview bool = false,
                                             TryApply Func[bool]? = nil) {
    internal func Commit() bool {
        if let apply = TryApply { return apply() }
        Apply?.Invoke()
        return true
    }
}

internal class EventEmissionException(message string, cause Exception? = nil) : ArgumentException(message, cause) {}

internal data class UserMessageControls(ContinuationCount JsonElement, ContinuationLease JsonElement,
                                        OriginatingMessageId string?)

internal data class EventModelSelection(Model string?, ProviderId string?, ReasoningEffortModel string?,
                                        ReasoningEffortManaged bool?, ContextTierManaged bool?, SessionWasActive bool?,
                                        ReasoningEffort string? = nil, ReasoningSummary string? = nil,
                                        Verbosity string? = nil, ContextTier JsonElement = default(JsonElement))

internal shared class EventEmissionFields {
    private data class DurabilityRule(Type string, Field string?, Category string?, Ephemeral bool)

    private let rules []DurabilityRule = []DurabilityRule{
        DurabilityRule("assistant.reasoning", nil, nil, true),
        DurabilityRule("session.info", "infoType", SessionInfoType.Cancellation, true),
        DurabilityRule("session.info", "infoType", SessionInfoType.Persistence, true),
        DurabilityRule("session.warning", "warningType", SessionWarningType.PolicyBlocked, true),
        DurabilityRule("session.error", "errorType", SessionErrorType.Persistence, true),
        DurabilityRule("session.error", nil, nil, false)
    }

    internal let ContinuationCount string = "__galaxyNonObjectiveContinuationCount"
    internal let ContinuationLease string = "__galaxyContinuationLease"
    internal let OriginatingMessageId string = "__galaxyOriginatingMessageId"

    internal func Text(data JsonElement, name string) string? ->
        ProjectionField.Text(data, name)

    internal func BooleanOption(data JsonElement?, name string, fallback bool) bool {
        guard let options = data else { return fallback }
        return if options.ValueKind == JsonValueKind.Object && options.TryGetProperty(name, out let value) &&
            (value.ValueKind is JsonValueKind.True or JsonValueKind.False) { value.GetBoolean() } else { fallback }
    }

    internal func StringValue(value string) JsonElement -> JsonElement.Parse("\"" + JsonEncodedText.Encode(value).ToString() + "\"")

    internal func Payload(fields Dictionary[string, JsonElement]) JsonElement {
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for field in fields {
            writer.WritePropertyName(field.Key)
            writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true)
        }
        writer.WriteEndObject()
        writer.Flush()
        using let document = JsonDocument.Parse(ReadOnlyMemory[uint8](buffer.ToArray()),
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        return document.RootElement.Clone()
    }

    internal func Ephemeral(type string, data JsonElement, requested bool?) bool? {
        if type == "session.error" && Text(data, "errorType") == SessionLogBridge.Category { return requested }
        for rule in rules {
            if rule.Type == type {
                let field = rule.Field
                if field == nil || Text(data, field) == rule.Category { return rule.Ephemeral }
            }
        }
        return requested
    }
}
