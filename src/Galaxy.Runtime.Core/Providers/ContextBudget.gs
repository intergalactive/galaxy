package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import System
import System.Globalization

internal shared class ContextBudget {
    internal func ForModel(entry ModelCatalogEntry, output float64, defaultPrompt float64,
                           contextTier string? = nil) float64 {
        let limits = entry.Capabilities?.Limits
        let longContext = entry.Billing?.LongContextPromptTokens ?? limits?.LongContextPromptTokens
        return Effective(float64(limits?.MaxPromptTokens ?? 0L), float64(limits?.MaxContextWindowTokens ?? 0L), output,
            defaultPrompt, float64(limits?.MaxOutputTokens ?? 0L), contextTier, float64(longContext ?? 0L))
    }

    internal func Effective(prompt float64, context float64, output float64, defaultPrompt float64,
                            maxOutput float64 = 0.0, contextTier string? = nil, longContextPrompt float64 = 0.0) float64 {
        Validate(prompt, nameof(prompt))
        Validate(context, nameof(context))
        Validate(output, nameof(output))
        Validate(defaultPrompt, nameof(defaultPrompt))
        Validate(maxOutput, nameof(maxOutput))
        Validate(longContextPrompt, nameof(longContextPrompt))
        if context != 0.0 && output >= context {
            throw ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.SX_019, 0,
                []StringSlot{Slot("output", output), Slot("context", context)}))
        }
        if maxOutput != 0.0 && output > maxOutput {
            throw ProviderHttpConfigurationException(InterfaceStrings.Format(StringKeys.SX_019, 1,
                []StringSlot{Slot("output", output), Slot("maximum", maxOutput)}))
        }
        let limit = if contextTier == ContextTier.LongContext && longContextPrompt != 0.0 { longContextPrompt }
            else if prompt != 0.0 { prompt }
            else if context != 0.0 { context }
            else { defaultPrompt }
        return if context == 0.0 { limit } else { Math.Min(limit, context - output) }
    }

    private func Validate(value float64, name string) {
        if !float64.IsFinite(value) || value < 0.0 { throw ArgumentOutOfRangeException(name) }
    }

    private func Slot(name string, value float64) StringSlot ->
        StringSlot(name, value.ToString(CultureInfo.InvariantCulture))
}
