package Galaxy.Runtime.Core.Providers

import System.Collections.Generic
import System.Text
import System.Text.Json

internal class MessageRole {
    internal const System string = "system"
    internal const Developer string = "developer"
    internal const User string = "user"
    internal const Assistant string = "assistant"
    internal const Tool string = "tool"
    internal const Function string = "function"
    internal const SdkToolUpdate string = "sdk_tool_update"

    shared {
        internal func IsKnown(role string) bool ->
            role == System || role == Developer || role == User || role == Assistant ||
            role == Tool || role == Function || role == SdkToolUpdate
    }
}

internal sealed class MessageContent {}

internal class NullContent : MessageContent {}

internal class TextContent(Value string) : MessageContent {}

internal class PartsContent(Value IReadOnlyList[ContentPart]) : MessageContent {}

internal class SegmentedSystemContent(Blocks IReadOnlyList[SystemBlock]) : MessageContent {
    internal func Flatten() string {
        let text = StringBuilder()
        for i in 0 ... Blocks.Count {
            if i != 0 { let _ = text.Append("\n\n") }
            let _ = text.Append(Blocks[i].Content)
        }
        return text.ToString()
    }
}

// Keep block metadata with its text (e.g. cache markers).
internal data class SystemBlock(Raw JsonElement) {
    internal prop Content string -> Raw.GetProperty("content").GetString()!!
}

internal sealed class ContentPart {}

internal class TextPart(Text string) : ContentPart {}

internal class ImagePart(Url string, Detail string?) : ContentPart {}

internal class FilePart(Filename string, FileData string) : ContentPart {}

internal class ToolReferencePart(ToolName string) : ContentPart {}

internal class ReasoningFamily {
    internal const OpenAiResponses string = "openai-responses"
    internal const AnthropicMessages string = "anthropic-messages"
    internal const GeminiInteractions string = "gemini-interactions"
    internal const OpenRouterChat string = "openrouter-chat"
}

internal data class ReasoningEnvelope(Provider string, Blocks IReadOnlyList[JsonElement],
                                      OrderedBlocks IReadOnlyList[JsonElement]? = nil) {
    internal prop IsSignatureBound bool ->
        Provider == ReasoningFamily.AnthropicMessages || Provider == ReasoningFamily.GeminiInteractions ||
        Provider == ReasoningFamily.OpenRouterChat

    internal func CanReplayTo(destinationFamily string, sourceProviderType string?, destinationProviderType string?) bool ->
        Provider == destinationFamily &&
        switch Provider {
            case ReasoningFamily.OpenAiResponses or ReasoningFamily.AnthropicMessages or ReasoningFamily.OpenRouterChat: true
            case ReasoningFamily.GeminiInteractions:
                (sourceProviderType == ProviderType.Google || sourceProviderType == ProviderType.GoogleVertex) &&
                sourceProviderType == destinationProviderType
            default: false
        }
}

internal data class ServerToolsEnvelope(Provider string, Model string, Items IReadOnlyList[JsonElement]? = nil,
                                       RawContentBlocks IReadOnlyList[JsonElement]? = nil) {
    internal func ForReplay(targetProvider string, targetModel string) ServerToolsEnvelope? {
        if Provider != targetProvider { return nil }
        let items = Items
        if Model == targetModel || items == nil { return this }
        let kept = List[JsonElement](items.Count)
        for item in items {
            if item.ValueKind == JsonValueKind.Object && item.TryGetProperty("type", out let typeValue) &&
               typeValue.ValueKind == JsonValueKind.String &&
               (typeValue.ValueEquals("program") || typeValue.ValueEquals("program_output")) {
                continue
            }
            kept.Add(item)
        }
        return if kept.Count == items.Count { this } else { this with { Items = kept.AsReadOnly() } }
    }
}

// Additions retain the canonical request's tool-definition JSON.
internal data class SdkToolSetUpdate(Additions IReadOnlyList[JsonElement], Removals IReadOnlyList[string])

internal data class AssistantCoalesceKey(ApiCallId string, ProviderId string)

internal data class CanonicalMessage(
    Role string,
    Content MessageContent? = nil,
    Name string? = nil,
    ToolCalls IReadOnlyList[JsonElement]? = nil,
    ToolCallId string? = nil,
    ReasoningText string? = nil,
    ReasoningOpaque string? = nil,
    ReasoningBlocks ReasoningEnvelope? = nil,
    ServerTools ServerToolsEnvelope? = nil,
    ApiCallId string? = nil,
    ProviderId string? = nil,
    Phase string? = nil,
    ResponsesMessageStatus string? = nil,
    Refusal string? = nil,
    ToolSetUpdate SdkToolSetUpdate? = nil
) {
    internal prop CoalesceKey AssistantCoalesceKey? ->
        if Role == MessageRole.Assistant && ApiCallId != nil && ApiCallId != "" && ProviderId != nil && ProviderId != "" {
            AssistantCoalesceKey(ApiCallId, ProviderId)
        } else { nil }
}
