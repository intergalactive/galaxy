package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Ids
import System
import System.Text.Json

internal enum ConfigurationSlotKind { ModelEntry, VendorDefault, Default, Local }
internal data class ConfigurationSlot(Kind ConfigurationSlotKind, Key string? = nil, Vendor CatalogVendor = CatalogVendor.Unknown)

internal data class ResolvedModelPolicy(Slot ConfigurationSlot, Policy ModelPolicy, Capabilities ModelClientCapabilities,
                                       Reasoning ModelReasoningPolicy)

internal data class ModelClientCapabilities(
    AnthropicCacheControl bool, WebSocketResponsesDisabled bool, ProgrammaticToolCalling bool,
    ExplicitPromptCaching bool, CustomTools bool, ToolCallIds ToolCallIdStyle,
    HostedWebSearch bool, GenericToolSearch bool, ResponsesTextOptions JsonElement?,
    MidConversationSystemMessages bool = false, ChatMultipleSystemMessages bool = false,
    ChatMultimodalToolResults bool = false, ChatNativeToolReferences bool = false) {

    internal func AllowsHostedWebSearch(client string?) bool ->
        HostedWebSearch && client is (ClientKind.Responses or ClientKind.WebSocketResponses)

    shared {
        internal func Derive(id string, slot ConfigurationSlot, legacyProfile string?,
                             slotPolicy ModelPolicy?, policy ModelPolicy,
                             declaredCapabilities JsonElement = default(JsonElement)) ModelClientCapabilities {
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
                style, hosted, HasSupport(policy, "genericToolSearch"), text,
                AllowsMidConversationSystemMessages(declaredCapabilities, policy),
                ResolveSupport(declaredCapabilities, policy, "multiple_system_messages"),
                ResolveSupport(declaredCapabilities, policy, "multimodal_tool_results"),
                cache && ResolveSupport(declaredCapabilities, policy, "native_tool_search"))
        }

        private func ResolveSupport(declared JsonElement, policy ModelPolicy, name string) bool {
            let requested = ReasoningPolicy.Capability(declared, name)
            return if requested.ValueKind is (JsonValueKind.True or JsonValueKind.False) {
                requested.ValueKind == JsonValueKind.True
            } else { HasSupport(policy, name) }
        }

        private func AllowsMidConversationSystemMessages(declared JsonElement, policy ModelPolicy) bool {
            let canonical = ReasoningPolicy.Capability(declared, "mid_conversation_system_messages")
            if canonical.ValueKind is JsonValueKind.True or JsonValueKind.False { return canonical.ValueKind == JsonValueKind.True }
            let alias = ReasoningPolicy.Capability(declared, "midConversationSystemMessages")
            if alias.ValueKind is JsonValueKind.True or JsonValueKind.False { return alias.ValueKind == JsonValueKind.True }
            if declared.ValueKind == JsonValueKind.Object && declared.TryGetProperty("midConversationSystemMessages", out let flat) &&
                flat.ValueKind is (JsonValueKind.True or JsonValueKind.False) { return flat.ValueKind == JsonValueKind.True }
            if policy.Supports.TryGetValue("mid_conversation_system_messages", out let builtIn) {
                return builtIn.ValueKind == JsonValueKind.True
            }
            return HasSupport(policy, "midConversationSystemMessages")
        }

        private func IsGpt6(id string) bool -> id is ("gpt-6-astra" or "gpt-6-sol" or "gpt-6.1-sol" or
            "gpt-6.1-terra" or "gpt-6-luna" or "gpt-6.2-astra" or "gpt-6.2-sol")

        private func HasSupport(policy ModelPolicy?, name string) bool ->
            policy != nil && policy.Supports.TryGetValue(name, out let value) && value.ValueKind == JsonValueKind.True
    }
}
