package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Text.Json

internal data class AnthropicThinkingRequest(Type string? = nil, Effort string? = nil, Display string? = nil,
                                             Budget int32? = nil) {
    internal func Write(writer Utf8JsonWriter, policy AnthropicThinkingPolicy?, rejectedBinding bool,
                        betas List[string]?) {
        guard let kind = Type else { return }
        writer.WriteStartObject("thinking")
        writer.WriteString("type", kind)
        if let display = Display { writer.WriteString("display", display) }
        if let budget = Budget { writer.WriteNumber("budget_tokens", budget) }
        if HasBinding(policy, rejectedBinding) {
            writer.WriteStartObject("block_binding")
            writer.WriteString("prefix_mismatch_behavior", "drop_block")
            writer.WriteEndObject()
        }
        if betas != nil { AddBetas(betas, policy, rejectedBinding) }
        writer.WriteEndObject()
    }

    internal func AddBetas(betas List[string], policy AnthropicThinkingPolicy?, rejectedBinding bool) {
        if HasBinding(policy, rejectedBinding) { betas.Add("thinking-binding-controls-2026-08-01") }
        if Display == "updates" { betas.Add("thinking-display-updates-2026-08-18") }
    }

    private func HasBinding(policy AnthropicThinkingPolicy?, rejectedBinding bool) bool ->
        Type != nil && policy?.UseBlockBinding(Type, rejectedBinding) == true

    shared {
        internal func Resolve(request JsonElement, options ProviderWireOptions, maxTokens float64) AnthropicThinkingRequest {
            if !options.AnthropicGeneration { return AnthropicThinkingRequest() }
            let thinking = ProjectionField.Member(request, "thinking")
            let explicitType = ProjectionField.Text(thinking, "type")
            let requestOptions = ProjectionField.Member(request, "requestOptions")
            let explicitBudget = ReadBudget(thinking, "budget_tokens") ?? ReadBudget(request, "thinkingBudget") ??
                ReadBudget(requestOptions, "thinkingBudget")
            let budget = explicitBudget ?? options.AnthropicThinkingBudget
            let mode = ProjectionField.Flag(request, "thinkingMode") ?? ProjectionField.Flag(requestOptions, "thinkingMode") ??
                (if explicitType is ("enabled" or "adaptive") { true } else { nil })
            let effort = options.ReasoningEffort
            let disabled = options.AnthropicThinkingDisabled || explicitType == "disabled"
            let requested = (budget ?? 0) != 0 || mode == true || effort != nil
            let adaptive = options.AnthropicThinking?.Adaptive ?? AdaptiveThinking.Unsupported
            let display = if options.AnthropicThinking?.DisplayUpdates == true { "updates" }
                          else if options.Summary == ReasoningSummary.None { "omitted" }
                          else { "summarized" }
            if adaptive == AdaptiveThinking.AdaptiveOnly {
                return AnthropicThinkingRequest("adaptive",
                    if effort == CatalogEffort.None || disabled || mode == false { "low" } else { WireEffort(effort) }, display)
            }
            if effort == CatalogEffort.None { return AnthropicThinkingRequest("disabled") }
            if disabled {
                guard let selected = effort else { return AnthropicThinkingRequest("disabled") }
                return AnthropicThinkingRequest("disabled",
                    if selected == CatalogEffort.XHigh || selected == CatalogEffort.Max { "high" } else { WireEffort(selected) })
            }
            if adaptive is (AdaptiveThinking.Optional or AdaptiveThinking.Required) &&
                ((adaptive == AdaptiveThinking.Required && requested) || (budget == nil && mode != false)) {
                return AnthropicThinkingRequest("adaptive", WireEffort(effort), display)
            }
            if adaptive == AdaptiveThinking.Required && mode == false { return AnthropicThinkingRequest("disabled") }
            if requested {
                if RequestToolOptions.ReadForcedChoice(ProjectionField.Member(request, "tool_choice")) != nil {
                    if mode == true || (explicitBudget ?? 0) != 0 || options.AnthropicEffortRequested {
                        throw RequestToolOptions.Unsatisfiable()
                    }
                    return AnthropicThinkingRequest()
                }
                let manual = budget ?? EffortBudget(effort)
                // Clamp before narrowing: max_tokens can come from a larger configured limit.
                let upper = Math.Max(1024.0, maxTokens - 1.0)
                return AnthropicThinkingRequest("enabled", Display: display,
                    Budget: int32(Math.Min(float64(Math.Max(1024, manual)), upper)))
            }
            return AnthropicThinkingRequest()
        }

        internal func MaxTokens(request JsonElement, cap float64?) float64 ->
            Number(request, "max_tokens") ?? Number(ProjectionField.Member(request, "requestOptions"), "max_tokens") ??
            cap ?? 8192.0

        private func Number(value JsonElement, key string) float64? {
            let field = ProjectionField.Member(value, key)
            return if field.ValueKind == JsonValueKind.Number && field.TryGetDouble(out let count) &&
                float64.IsFinite(count) { count } else { nil }
        }

        private func ReadBudget(value JsonElement, key string) int32? {
            let field = ProjectionField.Member(value, key)
            return if field.ValueKind == JsonValueKind.Number && field.TryGetInt32(out let count) { count } else { nil }
        }

        private func EffortBudget(effort CatalogEffort?) int32 {
            if effort == CatalogEffort.Low { return 1024 }
            if effort == CatalogEffort.Medium { return 2048 }
            if effort == CatalogEffort.XHigh || effort == CatalogEffort.Max { return 32000 }
            return 4096
        }

        private func WireEffort(effort CatalogEffort?) string? {
            if effort == nil || effort == CatalogEffort.None { return nil }
            if effort == CatalogEffort.Low { return "low" }
            if effort == CatalogEffort.Medium { return "medium" }
            if effort == CatalogEffort.XHigh { return "xhigh" }
            if effort == CatalogEffort.Max { return "max" }
            return "high"
        }
    }
}
