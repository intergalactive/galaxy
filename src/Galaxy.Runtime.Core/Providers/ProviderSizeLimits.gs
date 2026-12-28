package Galaxy.Runtime.Core.Providers

import System

internal shared class ProviderSizeLimits {
    internal const CheckedOn string = "2026-11-23"
    internal const Megabyte int32 = 1_000_000
    internal const Mebibyte int32 = 1_048_576

    internal const AnthropicDirectBytes int32 = 128 * Megabyte
    internal const AnthropicHostedBytes int32 = 32 * Megabyte
    internal const VertexBytes int32 = 30 * Megabyte
    internal const BedrockBytes int32 = 20 * Megabyte
    internal const AnthropicImages int32 = 600
    internal const AnthropicImages200k int32 = 100
    internal const AnthropicImageBase64Bytes int32 = 10 * Megabyte
    internal const AnthropicImagePixelsPerSide int32 = 8_000
    internal const AnthropicStricterImageDimensionsAfter int32 = 20
    internal const AnthropicPdfPages int32 = 600
    internal const AnthropicPdfPagesBelow1M int32 = 100

    internal const ResponsesToolOutputCharacters int32 = 10_485_760
    internal const ResponsesImages int32 = 1_500
    internal const ResponsesRequestBytes int32 = 512 * Megabyte
    internal const ResponsesPatchesPerImage int32 = 30_000
    internal const OpenAiFileBytes int32 = 50 * Megabyte
    internal const ResponsesZstdBytes int32 = 128 * Mebibyte

    internal const GeminiInlineBytes int32 = 100 * Megabyte
    internal const GeminiPdfBytes int32 = 50 * Megabyte
    internal const GeminiPdfPages int32 = 1_000
    internal const GeminiImages int32 = 3_600
    internal const GeminiFilesApiBytes int64 = 2_000_000_000L

    internal const CopilotChatBytes int32 = 5 * Mebibyte
    internal const CopilotResponsesAndMessagesBytes int32 = 32 * Mebibyte

    internal func PreSendBytes(kind ProviderKind, wire string?, target Uri) int32? {
        if kind == ProviderKind.GitHubCopilot && wire == ClientKind.Chat { return CopilotChatBytes }
        if wire != ClientKind.Anthropic { return nil }
        return switch kind {
            case ProviderKind.Anthropic when target.Host == "api.anthropic.com": AnthropicDirectBytes
            case ProviderKind.Anthropic when IsAnthropicHosted(target.Host): AnthropicHostedBytes
            case ProviderKind.AnthropicVertex: VertexBytes
            case ProviderKind.AnthropicBedrock: BedrockBytes
            case ProviderKind.GitHubCopilot: CopilotResponsesAndMessagesBytes
            default: nil
        }
    }

    private func IsAnthropicHosted(host string) bool {
        if host == "claude.googleapis.com" || host.EndsWith(".services.ai.azure.com", StringComparison.OrdinalIgnoreCase) {
            return true
        }
        let prefix = "aws-external-anthropic."
        let suffix = ".api.aws"
        return host.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) &&
            host.EndsWith(suffix, StringComparison.OrdinalIgnoreCase) &&
            host.IndexOf('.', prefix.Length) == host.Length - suffix.Length &&
            host.Length > prefix.Length + suffix.Length
    }
}
