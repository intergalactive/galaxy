package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Immutable
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class ModelQueries {
    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterServerWithConnection("models.list", ListServer)
        registry.RegisterSessionWithScope("session.model.list", ListSession)
        registry.RegisterSessionWithScope("session.model.getCurrent", GetCurrent)
    }

    // Model rows carry opaque client metadata, so their results must be written without re-encoding.
    internal func CarriesOpaqueJson(method string) bool -> method is "models.list" or "session.model.list"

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
        return Task.FromResult(Build(writer -> {
            writer.WriteStartObject()
            if let model = session.ModelSelection.Model { writer.WriteString("modelId", model) }
            if let key = session.ModelSelection.Identity?.Provider { writer.WriteString("providerId", key.Id) }
            let initial = session.Route?.Model.InitialSelection
            if let effort = initial?.ReasoningEffort { writer.WriteString("reasoningEffort", effort) }
            if let tier = initial?.ContextTier {
                if tier.ValueKind == JsonValueKind.String { writer.WriteString("contextTier", tier.GetString()) }
            }
            writer.WriteEndObject()
        }))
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
        return Task.FromResult(Build(writer -> {
            writer.WriteStartObject()
            writer.WriteStartArray(field)
            for model in registry.ListModels() {
                token.ThrowIfCancellationRequested()
                Project(writer, model.Entry)
            }
            writer.WriteEndArray()
            writer.WriteEndObject()
        }))
    }

    private func Build(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
    }

    private func Project(writer Utf8JsonWriter, entry ModelCatalogEntry) {
        writer.WriteStartObject()
        writer.WriteString("id", entry.Id)
        writer.WriteString("name", entry.Name)
        if let vendor = entry.Vendor { writer.WriteString("vendor", vendor) }
        if let preview = entry.Preview { writer.WriteBoolean("preview", preview) }
        if let capabilities = entry.Capabilities {
            writer.WritePropertyName("capabilities")
            Capabilities(writer, capabilities, ContextBudget.LongContextLimit(entry))
        }
        if !entry.SupportedEndpoints.IsDefaultOrEmpty { Names(writer, "supported_endpoints", entry.SupportedEndpoints) }
        if let picker = entry.ModelPickerEnabled { writer.WriteBoolean("model_picker_enabled", picker) }
        if let prices = entry.Prices {
            writer.WriteStartObject("prices")
            writer.WriteNumber("input", prices.Input)
            writer.WriteNumber("output", prices.Output)
            if let value = prices.CacheRead { writer.WriteNumber("cacheRead", value) }
            if let value = prices.CacheWrite { writer.WriteNumber("cacheWrite", value) }
            if let value = prices.CacheWrite1h { writer.WriteNumber("cacheWrite1h", value) }
            writer.WriteEndObject()
        }
        if entry.Metadata.ValueKind == JsonValueKind.Object {
            // Client metadata is opaque: copy its original bytes instead of re-encoding them.
            writer.WritePropertyName("metadata")
            writer.WriteRawValue(entry.Metadata.GetRawText(), skipInputValidation: true)
        }
        if let tier = entry.Tier { writer.WriteString("tier", tier) }
        if let id = entry.ModelProviderId { writer.WriteString("modelProviderId", id) }
        if let ordering = entry.ModelProviderOrdering { writer.WriteNumber("modelProviderOrdering", ordering) }
        if !entry.SupportedContextTiers.IsDefaultOrEmpty { Names(writer, "supportedContextTiers", entry.SupportedContextTiers) }
        writer.WriteEndObject()
    }

    private func Capabilities(writer Utf8JsonWriter, capabilities ModelCatalogCapabilities, longContextLimit int64) {
        writer.WriteStartObject()
        if let family = capabilities.Family { writer.WriteString("family", family) }
        if let supports = capabilities.Supports {
            writer.WriteStartObject("supports")
            if let value = supports.Streaming { writer.WriteBoolean("streaming", value) }
            if let value = supports.ToolCalls { writer.WriteBoolean("tool_calls", value) }
            if let value = supports.Vision { writer.WriteBoolean("vision", value) }
            if let value = supports.AdaptiveThinking {
                writer.WriteString("adaptive_thinking", switch value {
                    case AdaptiveThinking.Required: "required"
                    case AdaptiveThinking.Optional: "optional"
                    case AdaptiveThinking.AdaptiveOnly: "adaptive_only"
                    default: "unsupported"
                })
            }
            if !supports.ReasoningEffort.IsDefaultOrEmpty { Names(writer, "reasoning_effort", supports.ReasoningEffort) }
            writer.WriteEndObject()
        }
        if let limits = capabilities.Limits {
            writer.WriteStartObject("limits")
            if let value = limits.MaxContextWindowTokens { writer.WriteNumber("max_context_window_tokens", value) }
            if let value = limits.MaxPromptTokens { writer.WriteNumber("max_prompt_tokens", value) }
            if let value = limits.MaxOutputTokens { writer.WriteNumber("max_output_tokens", value) }
            if longContextLimit > 0L { writer.WriteNumber("max_long_context_prompt_tokens", longContextLimit) }
            if let value = limits.ServedContextWindowTokens { writer.WriteNumber("served_context_window_tokens", value) }
            if let source = limits.ServedWindowSource { writer.WriteString("servedWindowSource", source) }
            if let vision = limits.Vision {
                writer.WriteStartObject("vision")
                if !vision.SupportedMediaTypes.IsDefaultOrEmpty { Names(writer, "supported_media_types", vision.SupportedMediaTypes) }
                if let value = vision.MaxPromptImages { writer.WriteNumber("max_prompt_images", value) }
                if let value = vision.MaxPromptImageSize { writer.WriteNumber("max_prompt_image_size", value) }
                writer.WriteEndObject()
            }
            writer.WriteEndObject()
        }
        writer.WriteEndObject()
    }

    private func Names(writer Utf8JsonWriter, name string, values ImmutableArray[string]) {
        writer.WriteStartArray(name)
        for value in values { writer.WriteStringValue(value) }
        writer.WriteEndArray()
    }
}
