package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Immutable
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks

internal shared class ModelQueries {
    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterServerWithConnection("models.list", ListServer)
        registry.RegisterSessionWithScope("session.model.list", ListSession)
        registry.RegisterSessionWithScope("session.model.getCurrent", GetCurrent)
    }

    private func ListServer(connection ConnectionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        ValidateListOptions(args, "streamerMode")
        token.ThrowIfCancellationRequested()
        using let registry = connection.Engine.OpenServerProviderRegistry()
        return ListModels(registry, "models", token)
    }

    private func ListSession(session SessionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
        ValidateListOptions(args, "skipCache")
        return ListModels(session.Providers, "list", token)
    }

    private func GetCurrent(session SessionScope, _ JsonElement, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let result = JsonObject()
        if let model = session.ModelSelection.Model { result["modelId"] = JsonValue.Create(model) }
        if let key = session.ModelSelection.Identity?.Provider { result["providerId"] = JsonValue.Create(key.Id) }
        let initial = session.Route?.Model.InitialSelection
        if let effort = initial?.ReasoningEffort { result["reasoningEffort"] = JsonValue.Create(effort) }
        if let tier = initial?.ContextTier {
            if tier.ValueKind == JsonValueKind.String { result["contextTier"] = JsonValue.Create(tier.GetString()) }
        }
        return Task.FromResult(JsonElement.Parse(result.ToJsonString()))
    }

    private func ValidateListOptions(args JsonElement, flag string) {
        if args.ValueKind == JsonValueKind.Undefined { return }
        if args.ValueKind != JsonValueKind.Object {
            throw SessionProviderOptions.Invalid("Model list parameters must be an object.")
        }
        if args.TryGetProperty(flag, out let value) && value.ValueKind is not (JsonValueKind.True or JsonValueKind.False) {
            throw SessionProviderOptions.Invalid("$flag must be a boolean.")
        }
    }

    private func ListModels(registry ProviderRegistry, field string, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let list = JsonArray()
        for model in registry.ListModels() {
            token.ThrowIfCancellationRequested()
            list.Insert(list.Count, Project(model.Entry))
        }
        let result = JsonObject()
        result[field] = list
        return Task.FromResult(JsonElement.Parse(result.ToJsonString()))
    }

    private func Project(entry ModelCatalogEntry) JsonObject {
        let model = JsonObject()
        model["id"] = JsonValue.Create(entry.Id)
        model["name"] = JsonValue.Create(entry.Name)
        if let vendor = entry.Vendor { model["vendor"] = JsonValue.Create(vendor) }
        if let preview = entry.Preview { model["preview"] = JsonValue.Create(preview) }
        if let capabilities = entry.Capabilities {
            model["capabilities"] = Capabilities(capabilities, ContextBudget.LongContextLimit(entry))
        }
        if !entry.SupportedEndpoints.IsDefaultOrEmpty { model["supported_endpoints"] = Names(entry.SupportedEndpoints) }
        if let picker = entry.ModelPickerEnabled { model["model_picker_enabled"] = JsonValue.Create(picker) }
        if let prices = entry.Prices {
            let price = JsonObject()
            price["input"] = JsonValue.Create(prices.Input)
            price["output"] = JsonValue.Create(prices.Output)
            if let value = prices.CacheRead { price["cacheRead"] = JsonValue.Create(value) }
            if let value = prices.CacheWrite { price["cacheWrite"] = JsonValue.Create(value) }
            if let value = prices.CacheWrite1h { price["cacheWrite1h"] = JsonValue.Create(value) }
            model["prices"] = price
        }
        if entry.Metadata.ValueKind == JsonValueKind.Object { model["metadata"] = JsonNode.Parse(entry.Metadata.GetRawText()) }
        if let tier = entry.Tier { model["tier"] = JsonValue.Create(tier) }
        if let id = entry.ModelProviderId { model["modelProviderId"] = JsonValue.Create(id) }
        if let ordering = entry.ModelProviderOrdering { model["modelProviderOrdering"] = JsonValue.Create(ordering) }
        if !entry.SupportedContextTiers.IsDefaultOrEmpty { model["supportedContextTiers"] = Names(entry.SupportedContextTiers) }
        return model
    }

    private func Capabilities(capabilities ModelCatalogCapabilities, longContextLimit int64) JsonObject {
        let result = JsonObject()
        if let family = capabilities.Family { result["family"] = JsonValue.Create(family) }
        if let supports = capabilities.Supports {
            let node = JsonObject()
            if let value = supports.Streaming { node["streaming"] = JsonValue.Create(value) }
            if let value = supports.ToolCalls { node["tool_calls"] = JsonValue.Create(value) }
            if let value = supports.Vision { node["vision"] = JsonValue.Create(value) }
            if let value = supports.AdaptiveThinking {
                node["adaptive_thinking"] = JsonValue.Create(switch value {
                    case AdaptiveThinking.Required: "required"
                    case AdaptiveThinking.Optional: "optional"
                    case AdaptiveThinking.AdaptiveOnly: "adaptive_only"
                    default: "unsupported"
                })
            }
            if !supports.ReasoningEffort.IsDefaultOrEmpty { node["reasoning_effort"] = Names(supports.ReasoningEffort) }
            result["supports"] = node
        }
        if let limits = capabilities.Limits {
            let node = JsonObject()
            if let value = limits.MaxContextWindowTokens { node["max_context_window_tokens"] = JsonValue.Create(value) }
            if let value = limits.MaxPromptTokens { node["max_prompt_tokens"] = JsonValue.Create(value) }
            if let value = limits.MaxOutputTokens { node["max_output_tokens"] = JsonValue.Create(value) }
            if longContextLimit > 0L { node["max_long_context_prompt_tokens"] = JsonValue.Create(longContextLimit) }
            if let value = limits.ServedContextWindowTokens { node["served_context_window_tokens"] = JsonValue.Create(value) }
            if let source = limits.ServedWindowSource { node["servedWindowSource"] = JsonValue.Create(source) }
            if let vision = limits.Vision {
                let visionNode = JsonObject()
                if !vision.SupportedMediaTypes.IsDefaultOrEmpty { visionNode["supported_media_types"] = Names(vision.SupportedMediaTypes) }
                if let value = vision.MaxPromptImages { visionNode["max_prompt_images"] = JsonValue.Create(value) }
                if let value = vision.MaxPromptImageSize { visionNode["max_prompt_image_size"] = JsonValue.Create(value) }
                node["vision"] = visionNode
            }
            result["limits"] = node
        }
        return result
    }

    private func Names(values ImmutableArray[string]) JsonArray {
        let result = JsonArray()
        for value in values { result.Insert(result.Count, JsonValue.Create(value)) }
        return result
    }
}
