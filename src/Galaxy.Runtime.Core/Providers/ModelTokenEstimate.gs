package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Tokens
import System
import System.Collections.Generic
import System.Text
import System.Text.Json

internal data class ModelTokenPolicy(StartingRatio decimal, MessageOverhead decimal, Claude bool) {
    shared {
        internal func Resolve(behaviorId string, providerType string) ModelTokenPolicy {
            let (row, _) = ModelCatalog.BuiltIn.FindBehaviorMatch(behaviorId, providerType)
            let overhead = switch row?.Id {
                case "claude-sonnet-5.5" or "claude-sonnet-5.6": 1.4m
                case "claude-sonnet-4.6" or "claude-opus-4.6": 1.17m
                case "claude-opus-4.7" or "claude-opus-4.8" or "claude-haiku-5.5" or "claude-sonnet-5" or
                     "claude-opus-5" or "claude-opus-5.5" or "claude-opus-5.6" or "claude-fable-5" or
                     "claude-fable-5.1" or "claude-fable-5.2": 1.2m
                default: 1m
            }
            return ModelTokenPolicy(1m, overhead, row?.Line == CatalogVendor.Anthropic ||
                behaviorId.StartsWith("claude-", StringComparison.OrdinalIgnoreCase))
        }
    }
}

internal data class ModelTokenEstimate(BaseCount TokenCount, Estimate int64, UncalibratedEstimate int64)

internal sealed class ModelTokenEstimator(cache SessionTokenCounts, provider ProviderKey, wireModel string,
                                          policy ModelTokenPolicy) {
    shared {
        private let gate object = Object()
        private let ratios Dictionary[(ProviderKey, string), decimal] = Dictionary[(ProviderKey, string), decimal]()
    }

    internal func Count(canonicalRequest JsonElement, sampleBudget int32 = 0) ModelTokenEstimate {
        let tally = PromptTokenTally(cache, policy.MessageOverhead, policy.Claude, sampleBudget)
        if canonicalRequest.TryGetProperty("messages", out let messages) {
            for value in messages.EnumerateArray() { AddMessage(tally, CanonicalMessageJson.Read(value)) }
        }
        if canonicalRequest.TryGetProperty("tools", out let tools) && tools.ValueKind == JsonValueKind.Array &&
            tools.GetArrayLength() > 0 {
            tally.AddToolDefinitions(tools.GetRawText(), true)
        }
        return Estimate(tally.Result)
    }

    internal func Estimate(count TokenCount) ModelTokenEstimate {
        var ratio decimal
        lock gate { ratio = ratios.GetValueOrDefault((provider, wireModel), policy.StartingRatio) }
        return ModelTokenEstimate(count, int64(decimal.Ceiling(count.Tokens * ratio)),
            int64(decimal.Ceiling(count.Tokens * policy.StartingRatio)))
    }

    internal func Observe(count TokenCount, inputTokens int64?, providerSubInference bool = false) {
        if providerSubInference || inputTokens == nil || count.Tokens <= 0m { return }
        let sample = decimal(inputTokens) / count.Tokens
        if sample < 0.5m || sample > 2m { return }
        let key = (provider, wireModel)
        lock gate { ratios[key] = 0.8m * ratios.GetValueOrDefault(key, policy.StartingRatio) + 0.2m * sample }
    }

    private func AddMessage(tally PromptTokenTally, message CanonicalMessage) {
        tally.AddMessage(message.Role == MessageRole.Tool,
            if message.Role == MessageRole.Assistant { message.ToolCalls?.Count ?? 0 } else { 0 }, message.Name)
        tally.AddText(message.ReasoningText, reasoning: true)
        if let content = message.Content {
            switch content {
                case text is TextContent: tally.AddText(text.Value)
                case system is SegmentedSystemContent: tally.AddText(system.Flatten())
                case parts is PartsContent: {
                    for part in parts.Value {
                        switch part {
                            case text is TextPart: tally.AddText(text.Text)
                            case image is ImagePart: tally.AddImage(image.Detail)
                            case file is FilePart: tally.AddFileBytes(FileUnits(file.FileData), file.Filename)
                            case reference is ToolReferencePart: tally.AddText(reference.ToolName)
                        }
                    }
                }
            }
        }
        if let calls = message.ToolCalls {
            for call in calls {
                tally.AddText(call.Input.Name)
                switch call.Input {
                    case function is FunctionInput: tally.AddText(function.Arguments)
                    case custom is CustomInput: tally.AddText(custom.Input)
                }
            }
        }
    }

    private func FileUnits(payload string) int64 {
        let delimiter = payload.IndexOf(',')
        if delimiter < 5 || !payload.StartsWith("data:", StringComparison.OrdinalIgnoreCase) { return payload.Length }
        let header = payload.AsSpan(5, delimiter - 5)
        let base64 = header.EndsWith(";base64".AsSpan(), StringComparison.OrdinalIgnoreCase)
        let parameters = header.IndexOf(';')
        let mediaType = if parameters < 0 { header } else { header.Slice(0, parameters) }
        if mediaType.IsEmpty || mediaType.StartsWith("text/".AsSpan(), StringComparison.OrdinalIgnoreCase) ||
            mediaType.Equals("application/json".AsSpan(), StringComparison.OrdinalIgnoreCase) ||
            mediaType.Equals("application/xml".AsSpan(), StringComparison.OrdinalIgnoreCase) ||
            mediaType.EndsWith("+json".AsSpan(), StringComparison.OrdinalIgnoreCase) ||
            mediaType.EndsWith("+xml".AsSpan(), StringComparison.OrdinalIgnoreCase) {
            let decoded = Uri.UnescapeDataString(payload.Substring(delimiter + 1))
            if !base64 { return decoded.Length }
            try { return Encoding.UTF8.GetCharCount(Convert.FromBase64String(decoded)) }
            catch (FormatException) { return payload.Length }
        }
        if base64 {
            var symbols = 0L
            var padding = 0L
            for i in delimiter + 1 ... payload.Length {
                let ch = payload[i]
                if ch is (' ' or '\t' or '\r' or '\n') { continue }
                if ch == '=' { padding++ }
                else if padding != 0L || !(ch is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or
                    (>= '0' and <= '9') or '+' or '/') { return payload.Length }
                symbols++
            }
            return if padding <= 2L && symbols % 4L == 0L { symbols / 4L * 3L - padding } else { payload.Length }
        }
        var units = 0L
        for var i = delimiter + 1; i < payload.Length; i++ {
            if payload[i] == '%' && i < payload.Length - 2 && Uri.IsHexDigit(payload[i + 1]) && Uri.IsHexDigit(payload[i + 2]) {
                i += 2
            }
            units++
        }
        return units
    }
}
