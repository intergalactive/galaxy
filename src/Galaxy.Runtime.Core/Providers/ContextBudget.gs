package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import System
import System.Globalization

internal shared class ContextBudget {
    internal func ForModel(entry ModelCatalogEntry, output float64, defaultPrompt float64,
                           contextTier string? = nil, applyServedWindow bool = false) float64 {
        let limits = entry.Capabilities?.Limits
        let tierLimit = if contextTier == ContextTier.LongContext && !entry.SupportedContextTiers.IsDefaultOrEmpty &&
            entry.SupportedContextTiers.Contains(ContextTier.LongContext) { LongContextLimit(entry) } else { 0L }
        let served = if applyServedWindow { limits?.ServedContextWindowTokens ?? 0L } else { 0L }
        return Effective(float64(limits?.MaxPromptTokens ?? 0L), float64(limits?.MaxContextWindowTokens ?? 0L), output,
            defaultPrompt, float64(limits?.MaxOutputTokens ?? 0L), contextTier, float64(tierLimit), float64(served))
    }

    private func LongContextLimit(entry ModelCatalogEntry) int64 {
        let configured = entry.ConfiguredLongContextPromptTokens ?? 0L
        if configured > 0L { return configured }
        if entry.SourceProviderType == ProviderType.GitHubCopilot {
            let catalog = entry.Billing?.LongContextPromptTokens ?? 0L
            if catalog > 0L { return catalog }
        }
        let staticLimit = entry.StaticLongContextPromptTokens ?? 0L
        return if staticLimit > 0L { staticLimit } else { 0L }
    }

    internal func Effective(prompt float64, context float64, output float64, defaultPrompt float64,
                            maxOutput float64 = 0.0, contextTier string? = nil, longContextPrompt float64 = 0.0,
                            servedWindow float64 = 0.0) float64 {
        Validate(prompt, nameof(prompt))
        Validate(context, nameof(context))
        Validate(output, nameof(output))
        Validate(defaultPrompt, nameof(defaultPrompt))
        Validate(maxOutput, nameof(maxOutput))
        Validate(longContextPrompt, nameof(longContextPrompt))
        Validate(servedWindow, nameof(servedWindow))
        let limit = if contextTier == ContextTier.LongContext && longContextPrompt != 0.0 { longContextPrompt }
            else if prompt != 0.0 { prompt }
            else if context != 0.0 { context }
            else { defaultPrompt }
        let window = if servedWindow == 0.0 { context }
            else if context == 0.0 { servedWindow }
            else { Math.Min(context, servedWindow) }
        if window != 0.0 && output >= window {
            throw ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.SX_019, 0,
                []StringSlot{Slot("output", output), Slot("context", window)}))
        }
        if maxOutput != 0.0 && output > maxOutput {
            throw ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.SX_019, 1,
                []StringSlot{Slot("output", output), Slot("maximum", maxOutput)}))
        }
        return if window == 0.0 { limit } else { Math.Min(limit, window - output) }
    }

    private func Validate(value float64, name string) {
        if !float64.IsFinite(value) || value < 0.0 { throw ArgumentOutOfRangeException(name) }
    }

    private func Slot(name string, value float64) StringSlot ->
        StringSlot(name, value.ToString(CultureInfo.InvariantCulture))
}
