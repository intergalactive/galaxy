package Galaxy.Runtime.Core.Providers

import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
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
    internal const ResponsesReasoningBoundary string = "responses_reasoning_boundary"

    shared {
        internal func IsKnown(role string) bool ->
            role == System || role == Developer || role == User || role == Assistant ||
            role == Tool || role == Function || role == SdkToolUpdate || role == ResponsesReasoningBoundary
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
    shared {
        internal func FromJson(block JsonElement) SystemBlock -> SystemBlock(block.Clone())

        internal func Create(content string, isStatic bool) SystemBlock {
            let text = JsonEncodedText.Encode(content)
            let flag = if isStatic { "true" } else { "false" }
            return SystemBlock(JsonElement.Parse("{\"content\":\"$text\",\"isStatic\":$flag}"))
        }
    }

    internal prop Content string ->
        ProjectionField.Text(Raw, "content") ?? throw JsonException("Canonical JSON requires 'content'.")
}

internal sealed class ContentPart(CacheControl JsonElement? = nil) {}

internal class TextPart(Text string, cacheControl JsonElement? = nil) : ContentPart(cacheControl) {}

internal class ImagePart(Url string, Detail string?, cacheControl JsonElement? = nil,
                         Description string? = nil, Screenshot bool = false,
                         SourceImageIndex int32? = nil) : ContentPart(cacheControl) {}

internal class FilePart(Filename string, FileData string, Title string? = nil, CitationsEnabled bool? = nil,
                        cacheControl JsonElement? = nil) : ContentPart(cacheControl) {}

internal class ToolReferencePart(ToolName string) : ContentPart {}

internal class ReasoningFamily {
    internal const OpenAiResponses string = "openai-responses"
    internal const AnthropicMessages string = "anthropic-messages"
    internal const GeminiInteractions string = "gemini-interactions"
    internal const OpenRouterChat string = "openrouter-chat"
}

internal data class ReasoningEnvelope(Provider string, Blocks IReadOnlyList[JsonElement],
                                      OrderedBlocks IReadOnlyList[JsonElement]? = nil, Raw JsonElement? = nil,
                                      SourceProviderType string? = nil) {
    internal prop IsSignatureBound bool ->
        Provider == ReasoningFamily.AnthropicMessages || Provider == ReasoningFamily.GeminiInteractions ||
        Provider == ReasoningFamily.OpenRouterChat

    internal func CanReplayTo(destinationFamily string, destinationProviderType string?) bool {
        if Provider != destinationFamily { return false }
        return switch Provider {
            case ReasoningFamily.OpenAiResponses or ReasoningFamily.AnthropicMessages or ReasoningFamily.OpenRouterChat: true
            case ReasoningFamily.GeminiInteractions: MatchesRecordedGeminiType(destinationProviderType)
            default: false
        }
    }

    private func MatchesRecordedGeminiType(destinationProviderType string?) bool {
        let source = if let raw = Raw { ProjectionField.Text(raw, "providerType") } else { SourceProviderType }
        return source is (ProviderType.Google or ProviderType.GoogleVertex) && source == destinationProviderType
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

internal data class SdkToolSetUpdate(Additions IReadOnlyList[ToolDefinition], Removals IReadOnlyList[string])

internal data class AssistantCoalesceKey(ApiCallId string, ProviderId string)

internal data class MessageSource(Kind string, Name string? = nil, PluginName string? = nil)

internal data class ResponsesReasoningBaseline(Model string, InitialEffort string, Effort string)

internal enum MessageDurability { Durable, RunRetained, RequestOnly }

internal data class CanonicalMessage(
    Role string,
    Content MessageContent? = nil,
    Name string? = nil,
    ToolCalls IReadOnlyList[ToolCall]? = nil,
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
    ToolSetUpdate SdkToolSetUpdate? = nil,
    EncryptedContent string? = nil,
    ReasoningWireField string? = nil,
    Citations JsonElement? = nil,
    OutputTokens int32? = nil,
    GalaxyInterruptedSeparator string? = nil,
    ResponsesReasoning ResponsesReasoningBaseline? = nil,
    Source MessageSource? = nil,
    Durability MessageDurability = MessageDurability.Durable,
    Caller ProgramCaller? = nil,
    Synthetic bool = false,
    ReplayPlaceholder bool = false,
    PairedCall ToolCall? = nil,
    PrecomputedPlaceholder bool = false,
    GalaxyCompactionInstruction bool = false,
    CrossedUserBoundary bool = false
) {
    internal prop Slot RequestSlot? { get; init; }
    internal prop RequestRun object? { get; init; }

    internal prop CoalesceKey AssistantCoalesceKey? ->
        if Role == MessageRole.Assistant && ApiCallId != nil && ApiCallId != "" && ProviderId != nil && ProviderId != "" {
            AssistantCoalesceKey(ApiCallId, ProviderId)
        } else { nil }
}
