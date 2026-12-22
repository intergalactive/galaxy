package Galaxy.Runtime.Core

import System
import System.Globalization

internal shared class ProviderModelWarnings {
    internal func IsKnown(model string) bool -> Preference(model) != nil

    internal func PrefersResponses(model string) bool {
        let preference = Preference(model)
        if preference != nil { return preference }
        if !model.StartsWith("gpt-", StringComparison.Ordinal) { return false }
        var end = 4
        while end < model.Length && model[end] >= '0' && model[end] <= '9' { end++ }
        return int32.TryParse(model.AsSpan(4, end - 4), NumberStyles.None, CultureInfo.InvariantCulture,
                              out let major) && major >= 5
    }

    // Only the static warning metadata is needed here, not routing or model capabilities.
    private func Preference(model string) bool? {
        return switch model {
            case "o3" or "o4-mini" or "codex-mini-latest" or "gpt-5" or "gpt-5-codex" or
                "gpt-5-nano" or "gpt-5-mini" or "gpt-5.1" or "gpt-5.1-codex" or "gpt-5.1-codex-max" or
                "gpt-5.1-codex-mini" or "gpt-5.2" or "gpt-5.2-codex" or "gpt-5.3-codex" or "gpt-5.4" or
                "gpt-5.4-mini" or "gpt-5.4-nano" or "gpt-5.5" or "gpt-5.6-luna" or "gpt-5.6-sol" or
                "gpt-5.6-terra" or "gpt-6-astra" or "gpt-6.1-sol" or "gpt-6.1-terra" or "gpt-6-sol" or
                "gpt-6-luna" or "gpt-6.2-astra" or "gpt-6.2-sol" or "grok-4.5" or "grok-4.6" or "grok-4.7" or
                "gpt-5.6-sol-fast": true
            case "claude-fable-5" or "claude-fable-5.1" or "claude-fable-5.2" or "claude-haiku-4.5" or "claude-haiku-5.5" or
                "claude-opus-4.5" or "claude-opus-4.6" or "claude-opus-4.6-fast" or "claude-opus-4.7" or "claude-opus-4.8" or
                "claude-opus-4.8-fast" or "claude-opus-5" or "claude-opus-5.5" or "claude-sonnet-4" or "claude-sonnet-4.5" or
                "claude-sonnet-4.6" or "claude-sonnet-5" or "claude-sonnet-5.5" or "claude-mythos-5" or "claude-mythos-5.1" or
                "claude-mythos-5.2" or "claude-3-opus-20240229" or "claude-3-sonnet-20240229" or "claude-3-haiku-20240307" or
                "claude-3-5-sonnet-20240620" or "claude-3-5-sonnet-20241022" or "claude-3-5-haiku-20241022" or
                "claude-3-7-sonnet-20250219" or "claude-opus-4" or "claude-opus-4-1" or "claude-haiku-4-5" or
                "claude-sonnet-4-5" or "claude-opus-4-5" or "claude-sonnet-4-20250514" or "gpt-3.5-turbo" or "gpt-4" or
                "gpt-4-turbo" or "gpt-4-turbo-preview" or "gpt-4o" or "gpt-4o-2024-05-13" or "gpt-4o-mini" or
                "gpt-4.1" or "gpt-4.1-2025-04-14" or "gpt-4.1-mini" or "gpt-4.1-nano" or "gpt-4.5-preview" or
                "gpt-chat-latest" or "chat-latest" or "gpt-5-chat-latest" or "gpt-5.1-chat-latest" or "gpt-5.2-chat-latest" or
                "gpt-5.3-chat-latest" or "o1" or "o3-mini" or "gemini-2.5-pro" or "gemini-3.1-pro-preview" or
                "gemini-3.5-flash" or "gemini-3.6-flash" or "gemini-3.7-flash" or "gemini-3.8-flash" or "gemini-3.5-flash-lite" or
                "gemini-4-carbon" or "gemini-4-argon" or "gemini-4-neon" or "gemini-4-hydrogen" or "kimi-k2.7-code" or
                "kimi-k3" or "deepseek-flash" or "deepseek-v4-pro" or "gpt-oss-20b" or "gpt-oss-120b" or
                "gemini-3-pro-preview" or "grok-code-fast-1" or "qwen3-coder-30b-a3b-instruct" or
                "qwen3-coder-480b-a35b-instruct" or "qwen3.8-27b" or "qwen35" or "gemma-4-26b" or "gemma-4-31b" or
                "llama-3.3-70b-instruct" or "mistral-small-2503" or "devstral-small-2505": false
            default: nil
        }
    }
}
