package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import System.Collections.Generic
import System.Text.Json

// The reducer owns streaming; the converter receives its final wire response.
// Converters share the tool, replay, and argument policies.
internal interface IProviderConverter {
    func ToWireRequest(canonicalRequest JsonElement, options ProviderWireOptions) JsonElement;
    func FromWireResponse(wireResponse JsonElement) CanonicalCompletion;
}

internal data class ProviderWireOptions(MaxOutputTokens float64?, AnthropicThinkingBudget int32?,
                                       Capabilities ModelClientCapabilities)

internal data class ProviderTurn(Route ProviderRoute, Model ModelIdentity, MaxOutputTokens float64?,
                                 Converter IProviderConverter, Client ProviderHttpClient, Policy ResolvedModelPolicy,
                                 Origin ProviderOrigin) {
    private prop AnthropicThinkingBudget int32? ->
        if Route.ClientKind == ClientKind.Anthropic && Policy.Policy.ClientOptions.TryGetValue("thinkingBudget", out let budget) {
            budget.GetInt32()
        } else { nil }

    internal func SerializeRequest(canonicalRequest JsonElement) []uint8 -> SerializeRequest(canonicalRequest, nil, false)

    internal func SerializeRequest(canonicalRequest JsonElement, verbosity string?, hostedWebSearch bool) []uint8 {
        let request = if Route.ClientKind == ClientKind.Chat {
            ChatRequestOptions.ApplyOutputLimit(canonicalRequest, MaxOutputTokens)
        } else { canonicalRequest }
        let wire = Converter.ToWireRequest(request, ProviderWireOptions(MaxOutputTokens, AnthropicThinkingBudget, Policy.Capabilities))
        return ProviderRequestJson.Serialize(ResponsesRequestOptions.Apply(
            wire, Route.ClientKind, Policy.Capabilities, verbosity, hostedWebSearch))
    }
}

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
                                          ReasoningTokens int64? = nil) {
    internal func Write(writer Utf8JsonWriter) {
        writer.WriteStartObject()
        WriteCount(writer, "inputTokens", InputTokens)
        WriteCount(writer, "outputTokens", OutputTokens)
        WriteCount(writer, "cacheReadTokens", CacheReadTokens)
        WriteCount(writer, "cacheWriteTokens", CacheWriteTokens)
        WriteCount(writer, "reasoningTokens", ReasoningTokens)
        writer.WriteEndObject()
    }

    private func WriteCount(writer Utf8JsonWriter, key string, count int64?) {
        if let value = count { writer.WriteNumber(key, value) }
    }
}
