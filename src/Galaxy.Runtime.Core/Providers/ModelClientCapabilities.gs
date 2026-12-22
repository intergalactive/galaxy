package Galaxy.Runtime.Core.Providers

import System
import System.Text.Json
import System.Text.Json.Nodes

internal enum ConfigurationSlotKind { ModelEntry, VendorDefault, Default, Local }
internal data class ConfigurationSlot(Kind ConfigurationSlotKind, Key string? = nil, Vendor CatalogVendor = CatalogVendor.Unknown)

internal data class ResolvedModelPolicy(Slot ConfigurationSlot, Policy ModelPolicy, Capabilities ModelClientCapabilities)

internal data class ModelClientCapabilities(
    AnthropicCacheControl bool, WebSocketResponsesDisabled bool, ProgrammaticToolCalling bool,
    ExplicitPromptCaching bool, CustomTools bool, ToolCallIds ToolCallIdStyle,
    HostedWebSearch bool, GenericToolSearch bool, ResponsesTextOptions JsonElement?) {

    internal func AllowsHostedWebSearch(client string?) bool ->
        HostedWebSearch && client is (ClientKind.Responses or ClientKind.WebSocketResponses)

    internal func ResponsesText(verbosity string?) JsonElement? {
        if verbosity == nil { return ResponsesTextOptions }
        let text = if let options = ResponsesTextOptions { JsonNode.Parse(options.GetRawText())!!.AsObject() }
                   else { JsonObject() }
        text["verbosity"] = JsonValue.Create(verbosity)
        return JsonElement.Parse(text.ToJsonString())
    }

    shared {
        internal func Derive(id string, slot ConfigurationSlot, legacyProfile string?,
                             slotPolicy ModelPolicy?, policy ModelPolicy) ModelClientCapabilities {
            let key = slot.Key ?? ""
            let gpt = key.StartsWith("gpt-5", StringComparison.Ordinal) || IsGpt6(key)
            let kimi = key.StartsWith("kimi", StringComparison.Ordinal)
            let openAiDefault = slot.Vendor == CatalogVendor.OpenAI
            let cache = key.StartsWith("claude", StringComparison.Ordinal) || slot.Vendor == CatalogVendor.Anthropic
            let programmatic = IsGpt6(key) || key is ("gpt-5.6-sol" or "gpt-5.6-terra") ||
                key.StartsWith("gpt-5.6-sol-", StringComparison.Ordinal) || key.StartsWith("gpt-5.6-terra-", StringComparison.Ordinal)
            let explicitCaching = IsGpt6(id) || id == "gpt-5.6" || id.StartsWith("gpt-5.6-", StringComparison.Ordinal)
            let custom = openAiDefault || (gpt && !kimi &&
                slotPolicy?.Profile is not ("gpt-legacy" or "gpt-legacy-text" or "o-series" or "o-series-text"))
            let style = if key == "kimi-k3" { ToolCallIdStyle.NameIndexed }
                        else if kimi || slot.Vendor == CatalogVendor.MoonshotAi { ToolCallIdStyle.FunctionIndexed }
                        else { ToolCallIdStyle.Standard }
            let hosted = openAiDefault || (if legacyProfile != nil { HasSupport(slotPolicy, "webSearch") } else { gpt })
            let text JsonElement? = if slot.Kind == ConfigurationSlotKind.ModelEntry &&
                policy.ClientOptions.TryGetValue("responsesTextConfig", out let options) &&
                options.ValueKind == JsonValueKind.Object { options } else { nil }
            return ModelClientCapabilities(cache, key == "gpt-5-mini", programmatic, explicitCaching, custom,
                style, hosted, HasSupport(policy, "genericToolSearch"), text)
        }

        private func IsGpt6(id string) bool -> id is ("gpt-6-astra" or "gpt-6-sol" or "gpt-6.1-sol" or
            "gpt-6.1-terra" or "gpt-6-luna" or "gpt-6.2-astra" or "gpt-6.2-sol")

        private func HasSupport(policy ModelPolicy?, name string) bool ->
            policy != nil && policy.Supports.TryGetValue(name, out let value) && value.ValueKind == JsonValueKind.True
    }
}
