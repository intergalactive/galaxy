package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import Galaxy.Base.Configuration
import System
import System.Text.Json

internal enum AdaptiveThinking { Unsupported, Optional, Required, AdaptiveOnly }

internal data class AnthropicThinkingPolicy(
    Adaptive AdaptiveThinking, SupportsBlockBinding bool, DisplayUpdates bool, NativeDefaultEffort CatalogEffort?,
    DropsPriorThinking bool, PreservesThinkingOnTruncation bool) {
    internal func UseBlockBinding(thinkingType string, rejectedInSession bool) bool ->
        SupportsBlockBinding && !rejectedInSession && thinkingType is ("enabled" or "adaptive")

    internal func IsInterruption(text string) bool -> DisplayUpdates && text == InterruptionSentinel

    shared {
        internal const InterruptionSentinel string = "This part of the response was interrupted before it finished."

        internal func Resolve(id string, declaration JsonElement, updates ModelUpdateEncoding,
                              flags FeatureFlagSnapshot?) AnthropicThinkingPolicy {
            let version = ModelCatalogLookup.ClaudeVersion(id)
            let family = version?.Family
            let major = version?.Major ?? 0
            let minor = version?.Minor ?? 0
            let opusOrSonnet = family is ("claude-opus" or "claude-sonnet")
            let haiku = family == "claude-haiku"
            let fable = family == "claude-fable"
            let opusOrSonnet55 = opusOrSonnet && major == 5 && minor is (5 or 6)
            let haiku55 = haiku && major == 5 && minor == 5
            let haiku45 = haiku && major == 4 && minor == 5
            let binding = (fable && AtLeast(major, minor, 5, 1)) ||
                ((opusOrSonnet || haiku) && AtLeast(major, minor, 5, 5))
            let progress = opusOrSonnet55 || (fable && major == 5 && minor is (0 or 1 or 2))
            let native CatalogEffort? = if updates != ModelUpdateEncoding.Anthropic { nil }
                else if (family == "claude-opus" && opusOrSonnet55) || haiku55 { CatalogEffort.Medium }
                else { CatalogEffort.High }
            return AnthropicThinkingPolicy(Normalize(StaticAdaptive(id, version, opusOrSonnet55, haiku55), declaration),
                binding, progress && flags?.IsEnabled(EnvironmentKnobRegistry.ThinkingDisplayUpdatesName) == true,
                native, haiku45, haiku45)
        }

        internal func Normalize(fallback AdaptiveThinking, declaration JsonElement) AdaptiveThinking ->
            switch declaration.ValueKind {
                case JsonValueKind.False: AdaptiveThinking.Unsupported
                case JsonValueKind.True:
                    if fallback is (AdaptiveThinking.Required or AdaptiveThinking.AdaptiveOnly) { fallback }
                    else { AdaptiveThinking.Optional }
                case JsonValueKind.String: switch declaration.GetString() {
                    case "unsupported": AdaptiveThinking.Unsupported
                    case "optional": AdaptiveThinking.Optional
                    case "required": AdaptiveThinking.Required
                    case "adaptive_only": AdaptiveThinking.AdaptiveOnly
                    default: fallback
                }
                default: fallback
            }

        private func StaticAdaptive(id string, version ModelCatalogLookup.ClaudeIdentity?, opusOrSonnet55 bool,
                                    haiku55 bool) AdaptiveThinking {
            if opusOrSonnet55 { return AdaptiveThinking.AdaptiveOnly }
            if haiku55 && version?.Fast != true { return AdaptiveThinking.Required }
            if !id.StartsWith("claude-", StringComparison.Ordinal) || id.StartsWith("claude-haiku-", StringComparison.Ordinal) {
                return AdaptiveThinking.Unsupported
            }
            if id.StartsWith("claude-sonnet-", StringComparison.Ordinal) || id.StartsWith("claude-opus-", StringComparison.Ordinal) {
                if let parsed = version {
                    if AtLeast(parsed.Major, parsed.Minor, 4, 7) { return AdaptiveThinking.Required }
                    if AtLeast(parsed.Major, parsed.Minor, 4, 6) { return AdaptiveThinking.Optional }
                }
                return AdaptiveThinking.Unsupported
            }
            if id.StartsWith("claude-fable-", StringComparison.Ordinal) { return AdaptiveThinking.AdaptiveOnly }
            return AdaptiveThinking.Optional
        }

        private func AtLeast(major int32, minor int32, minMajor int32, minMinor int32) bool ->
            major > minMajor || (major == minMajor && minor >= minMinor)
    }
}
