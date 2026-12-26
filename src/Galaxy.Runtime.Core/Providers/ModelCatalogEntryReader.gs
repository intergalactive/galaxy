package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Immutable
import System.Globalization
import System.Text.Json

internal shared class ModelCatalogEntryReader {
    private const LongContextLimit string = "max_long_context_prompt_tokens"

    internal func ReadList(list JsonElement, providerType string? = nil, planUsage bool = false) ImmutableArray[ModelCatalogEntry] {
        let entries = ImmutableArray.CreateBuilder[ModelCatalogEntry]()
        if list.ValueKind == JsonValueKind.Array {
            for value in list.EnumerateArray() {
                if let entry = ReadObject[ModelCatalogEntry?](value, item -> ReadEntry(item, providerType, planUsage)) {
                    entries.Add(entry)
                }
            }
        }
        return entries.ToImmutable()
    }

    private func ReadEntry(item JsonElement, providerType string?, planUsage bool) ModelCatalogEntry {
        let id = StringField(item, "id")
        let name = StringField(item, "name")
        if string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(name) {
            throw JsonException("A model entry requires an id and name.")
        }
        let providerId = StringField(item, "modelProviderId")
        let nativeId = if providerId != nil && id.StartsWith(providerId + "/", StringComparison.Ordinal) {
            id.Substring(providerId.Length + 1)
        } else { id }
        let catalog = ModelCatalog.BuiltIn
        let behaviorId = catalog.ProviderBehaviorId(nativeId, providerType)
        let (row, match) = catalog.FindBehaviorMatch(behaviorId, providerType)
        let copilot = providerType == ProviderType.GitHubCopilot
        let metadata = Field(item, "metadata")
        let capabilities = Field(item, "capabilities")
        let billing = Field(item, "billing")
        return ModelCatalogEntry(id, name, StringField(item, "vendor"), BoolField(item, "preview"),
            ReadCapabilities(capabilities, ModelCatalogSynthesis.AdaptiveDefault(behaviorId, row, match)),
            Strings(item, "supported_endpoints"), BoolField(item, "model_picker_enabled"),
            if copilot { ReadObject[ModelCatalogProviderPolicy?](Field(item, "policy"), ReadPolicy) } else { nil },
            if copilot { ReadObject[ModelCatalogBilling?](billing, ReadBilling, allowUndecodableNames: true) } else { nil },
            if copilot || planUsage { nil }
            else { ReadObject[ModelCatalogPrices?](Field(item, "prices"), ReadPrices) },
            if metadata.ValueKind == JsonValueKind.Object { metadata.Clone() } else { default(JsonElement) },
            Choice(item, "tier", ModelTier.Small, ModelTier.Standard, ModelTier.Frontier), providerId,
            Ordering(item), Strings(item, "supportedContextTiers"), row?.Limits.LongContextPromptTokens,
            CatalogLongContextPromptTokens: if copilot { ReadCopilotLongContextLimit(capabilities, billing) } else { nil })
    }

    internal func ReadCapabilities(value JsonElement, adaptive AdaptiveThinking) ModelCatalogCapabilities? ->
        ReadObject[ModelCatalogCapabilities?](value, item -> ModelCatalogCapabilities(
            StringField(item, "family"),
            ReadObject[ModelCatalogSupports?](Field(item, "supports"), field -> ReadSupports(field, adaptive)),
            ReadObject[ModelCatalogLimits?](Field(item, "limits"), ReadLimits, allowUndecodableNames: true)),
            allowUndecodableNames: true)

    internal func ReadConfiguredLongContextLimit(capabilities JsonElement) int64? {
        if capabilities.ValueKind != JsonValueKind.Object { return nil }
        let limits = Field(capabilities, "limits")
        if limits.ValueKind != JsonValueKind.Object { return nil }
        try { return ReadTierLimit(limits, LongContextLimit) }
        catch (JsonException) {
            throw ProviderHttpConfigurationException("capabilities.limits.$LongContextLimit must be a whole number from 0 to 4294967295.")
        }
    }

    internal func ReadDeclaredOutputLimit(capabilities JsonElement) int64? {
        if capabilities.ValueKind != JsonValueKind.Object { return nil }
        let limits = Field(capabilities, "limits")
        if limits.ValueKind != JsonValueKind.Object || Field(limits, "max_output_tokens").ValueKind == JsonValueKind.Null {
            return nil
        }
        return ReadConfiguredCount(limits, "max_output_tokens", "capabilities.limits")
    }

    internal func ReadConfiguredLimits(capabilities JsonElement) ModelCatalogLimits {
        if capabilities.ValueKind == JsonValueKind.Undefined { return ModelCatalogLimits() }
        let limits = ConfiguredObject(capabilities, "limits", "capabilities")
        if limits.ValueKind == JsonValueKind.Undefined { return ModelCatalogLimits() }
        let path = "capabilities.limits"
        let vision = ConfiguredObject(limits, "vision", path)
        try {
            return ModelCatalogLimits(ReadConfiguredCount(limits, "max_context_window_tokens", path),
                ReadConfiguredCount(limits, "max_prompt_tokens", path), ReadConfiguredCount(limits, "max_output_tokens", path),
                ReadConfiguredCount(limits, "served_context_window_tokens", path),
                Choice(limits, "servedWindowSource", "props", "ps", "show", "models"),
                if vision.ValueKind == JsonValueKind.Undefined { nil } else {
                    ModelCatalogVision(Strings(vision, "supported_media_types"),
                        ReadConfiguredCount(vision, "max_prompt_images", "$path.vision"),
                        ReadConfiguredCount(vision, "max_prompt_image_size", "$path.vision"))
                }, ReadConfiguredCount(limits, LongContextLimit, path))
        } catch (JsonException) {
            throw ProviderHttpConfigurationException("Invalid capabilities.limits in model configuration.")
        }
    }

    private func ConfiguredObject(parent JsonElement, name string, path string) JsonElement {
        let value = Field(parent, name)
        if value.ValueKind is JsonValueKind.Object or JsonValueKind.Undefined { return value }
        throw ProviderHttpConfigurationException("$path.$name must be an object.")
    }

    internal func ReadConfiguredCount(row JsonElement, name string, path string? = nil) int64? {
        try {
            let count = ReadTierLimit(row, name)
            return if count == 0L { nil } else { count }
        } catch (JsonException) {
            let field = if path == nil { name } else { "$path.$name" }
            throw ProviderHttpConfigurationException("$field must be a whole number from 0 to 4294967295.")
        }
    }

    internal func ReadConfiguredPrices(prices JsonElement) ModelCatalogPrices {
        try {
            for field in []string{"cacheRead", "cacheWrite", "cacheWrite1h"} {
                if Field(prices, field).ValueKind == JsonValueKind.Null { throw JsonException("Invalid price.") }
            }
            return ReadPrices(prices)
        } catch (JsonException) {
            throw ProviderHttpConfigurationException("Invalid model prices.")
        }
    }

    private func ReadSupports(item JsonElement, adaptive AdaptiveThinking) ModelCatalogSupports {
        let toolCalls = BoolField(item, "tool_calls") ?? BoolField(item, "toolCalls")
        let declaration = Field(item, "adaptive_thinking")
        if declaration.ValueKind == JsonValueKind.String {
            let _ = Choice(item, "adaptive_thinking", "unsupported", "optional", "required", "adaptive_only")
        } else if declaration.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null or
                                                 JsonValueKind.True or JsonValueKind.False) {
            throw JsonException("Invalid adaptive_thinking.")
        }
        return ModelCatalogSupports(BoolField(item, "streaming"), toolCalls, BoolField(item, "vision"),
            AnthropicThinkingPolicy.Normalize(adaptive, declaration), Strings(item, "reasoning_effort"))
    }

    private func ReadLimits(item JsonElement) ModelCatalogLimits ->
        ModelCatalogLimits(Count(item, "max_context_window_tokens"), Count(item, "max_prompt_tokens"),
            Count(item, "max_output_tokens"), Count(item, "served_context_window_tokens"),
            Choice(item, "servedWindowSource", "props", "ps", "show", "models"),
            ReadObject[ModelCatalogVision?](Field(item, "vision"), ReadVision), TryReadTierLimit(item, LongContextLimit))

    private func TryReadTierLimit(item JsonElement, name string) int64? {
        if item.ValueKind != JsonValueKind.Object { return nil }
        try { return ReadTierLimit(item, name) }
        catch (JsonException) { return nil }
    }

    private func ReadTierLimit(item JsonElement, name string) int64? {
        let value = Field(item, name)
        if value.ValueKind == JsonValueKind.Undefined { return nil }
        if value.ValueKind == JsonValueKind.Number {
            if value.TryGetUInt32(out let integer) { return int64(integer) }
            if let count = Count(item, name) {
                // Decimal parsing can round a fractional JSON number to a whole number.
                if JsonElement.DeepEquals(value, JsonElement.Parse(count.ToString(CultureInfo.InvariantCulture))) {
                    return count
                }
            }
        }
        throw JsonException("Invalid $name.")
    }

    private func ReadVision(item JsonElement) ModelCatalogVision ->
        ModelCatalogVision(Strings(item, "supported_media_types"), Count(item, "max_prompt_images"),
            Count(item, "max_prompt_image_size"))

    private func ReadPolicy(item JsonElement) ModelCatalogProviderPolicy ->
        ModelCatalogProviderPolicy(Choice(item, "state", "enabled", "disabled"), StringField(item, "terms"))

    private func ReadCopilotLongContextLimit(capabilities JsonElement, billing JsonElement) int64? {
        if capabilities.ValueKind == JsonValueKind.Object {
            let capability = TryReadTierLimit(Field(capabilities, "limits"), LongContextLimit)
            if (capability ?? 0L) > 0L { return capability }
        }
        if billing.ValueKind != JsonValueKind.Object { return nil }
        let prices = Field(billing, "token_prices")
        if prices.ValueKind != JsonValueKind.Object { return nil }
        let billed = TryReadTierLimit(Field(prices, ContextTier.LongContext), "max_prompt_tokens")
        return if (billed ?? 0L) > 0L { billed } else { nil }
    }

    private func ReadBilling(item JsonElement) ModelCatalogBilling ->
        ModelCatalogBilling(NumberField(item, "multiplier"), Strings(item, "restricted_to"))

    private func ReadPrices(item JsonElement) ModelCatalogPrices ->
        ModelCatalogPrices(NumberField(item, "input") ?? throw JsonException("Missing input price."),
            NumberField(item, "output") ?? throw JsonException("Missing output price."),
            NumberField(item, "cacheRead"), NumberField(item, "cacheWrite"), NumberField(item, "cacheWrite1h"))

    private func ReadObject[T](value JsonElement, parse Func[JsonElement, T], allowUndecodableNames bool = false) T {
        if value.ValueKind != JsonValueKind.Object { return default(T) }
        try {
            if !allowUndecodableNames { ValidatePropertyNames(value) }
            return parse(value)
        }
        catch (JsonException) { return default(T) }
    }

    private func ValidatePropertyNames(item JsonElement) {
        try {
            for property in item.EnumerateObject() { let _ = property.Name }
        } catch (error InvalidOperationException) {
            throw JsonException("Invalid catalog property name.", error)
        }
    }

    private func Field(item JsonElement, name string) JsonElement {
        var found = default(JsonElement)
        for property in item.EnumerateObject() {
            if MemberName(property) == name { found = property.Value }
        }
        return found
    }

    private func MemberName(property JsonProperty) string? {
        try { return property.Name }
        catch (InvalidOperationException) { return nil }
    }

    private func StringField(item JsonElement, name string) string? {
        let value = Field(item, name)
        return switch value.ValueKind {
            case JsonValueKind.String: DecodeString(value, name)
            case JsonValueKind.Undefined or JsonValueKind.Null: nil
            default: throw JsonException("Invalid $name.")
        }
    }

    private func DecodeString(value JsonElement, name string) string {
        try { return value.GetString()!! }
        catch (error InvalidOperationException) { throw JsonException("Invalid string in $name.", error) }
    }

    private func Choice(item JsonElement, name string, allowed ...string) string? {
        let value = StringField(item, name)
        if value == nil { return nil }
        for choice in allowed {
            if value == choice { return value }
        }
        throw JsonException("Invalid $name.")
    }

    private func BoolField(item JsonElement, name string) bool? -> switch Field(item, name).ValueKind {
        case JsonValueKind.True: true
        case JsonValueKind.False: false
        case JsonValueKind.Undefined or JsonValueKind.Null: nil
        default: throw JsonException("Invalid $name.")
    }

    private func NumberField(item JsonElement, name string) float64? {
        let value = Field(item, name)
        if value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null { return nil }
        if value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out let number) &&
            double.IsFinite(number) && number >= 0.0 { return number }
        throw JsonException("Invalid $name.")
    }

    private func Count(item JsonElement, name string) int64? {
        let value = Field(item, name)
        if value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null { return nil }
        if value.ValueKind == JsonValueKind.Number && value.TryGetDecimal(out let number) &&
            number >= 0m && number <= uint32.MaxValue && number == decimal.Truncate(number) { return int64(number) }
        throw JsonException("Invalid $name.")
    }

    private func Ordering(item JsonElement) int32? {
        let value = Field(item, "modelProviderOrdering")
        if value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null { return nil }
        if value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let order) { return order }
        throw JsonException("Invalid modelProviderOrdering.")
    }

    private func Strings(item JsonElement, name string) ImmutableArray[string] {
        let value = Field(item, name)
        if value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null {
            return default(ImmutableArray[string])
        }
        if value.ValueKind == JsonValueKind.Array {
            let values = ImmutableArray.CreateBuilder[string]()
            for member in value.EnumerateArray() {
                if member.ValueKind != JsonValueKind.String { throw JsonException("Invalid $name.") }
                values.Add(DecodeString(member, name))
            }
            return values.ToImmutable()
        }
        throw JsonException("Invalid $name.")
    }
}
