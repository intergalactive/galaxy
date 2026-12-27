package Galaxy.Runtime.Core.Providers

import System.Collections.Generic
import System.Text.Json

internal enum SystemMessageKind { Unspecified, Multiple, Single }

// The reducer owns streaming; the converter receives its final wire response.
// Converters share the tool, replay, and argument policies.
internal interface IProviderConverter {
    prop SystemMessages SystemMessageKind { get; }
    func ToWireRequest(canonicalRequest JsonElement, options ProviderWireOptions) JsonElement;
    func FromWireResponse(wireResponse JsonElement) CanonicalCompletion;
}

internal data class ProviderWireOptions(MaxOutputTokens float64?, AnthropicThinkingBudget int32?,
                                       Capabilities ModelClientCapabilities, ReasoningEffort CatalogEffort? = nil,
                                       Summary ReasoningSummary = ReasoningSummary.Detailed,
                                       AnthropicThinking AnthropicThinkingPolicy? = nil,
                                       ToolResultDocumentTypes IReadOnlySet[string]? = nil,
                                       AnthropicCacheControl bool? = nil, AnthropicThinkingDisabled bool = false,
                                       AnthropicGeneration bool = true, AnthropicBindingRejected bool = false,
                                       AnthropicBetas List[string]? = nil, AnthropicEffortRequested bool = false)

internal data class CompletionChoice(Index int32, Message CanonicalMessage, FinishReason string?)

internal data class CanonicalCompletion(Id string, Model string, Created int64,
                                        Choices IReadOnlyList[CompletionChoice], Usage JsonElement?,
                                        ProviderReportedUsage ProviderReportedUsage) {
    internal func Write(writer Utf8JsonWriter) {
        writer.WriteStartObject()
        writer.WriteString("object", "chat.completion")
        writer.WriteString("id", Id)
        writer.WriteString("model", Model)
        writer.WriteNumber("created", Created)
        writer.WriteStartArray("choices")
        for choice in Choices {
            writer.WriteStartObject()
            writer.WriteNumber("index", choice.Index)
            writer.WritePropertyName("message")
            CanonicalMessageJson.Write(writer, choice.Message)
            writer.WriteString("finish_reason", choice.FinishReason)
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
        if let usage = Usage {
            writer.WritePropertyName("usage")
            usage.WriteTo(writer)
        }
        writer.WritePropertyName("providerReportedUsage")
        ProviderReportedUsage.Write(writer)
        writer.WriteEndObject()
    }
}

internal data class ProviderReportedUsage(InputTokens int64? = nil, OutputTokens int64? = nil,
                                          CacheReadTokens int64? = nil, CacheWriteTokens int64? = nil,
                                          ReasoningTokens int64? = nil, Timings ProviderTimings? = nil) {
    internal func Write(writer Utf8JsonWriter) {
        writer.WriteStartObject()
        WriteCount(writer, "inputTokens", InputTokens)
        WriteCount(writer, "outputTokens", OutputTokens)
        WriteCount(writer, "cacheReadTokens", CacheReadTokens)
        WriteCount(writer, "cacheWriteTokens", CacheWriteTokens)
        WriteCount(writer, "reasoningTokens", ReasoningTokens)
        writer.WriteEndObject()
    }

    internal data class ProviderTimings(PrefillMs float64? = nil, DecodeMs float64? = nil)

    private func WriteCount(writer Utf8JsonWriter, key string, count int64?) {
        if let value = count { writer.WriteNumber(key, value) }
    }
}
