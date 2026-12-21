package Galaxy.Runtime.Core.Providers

import System.Collections.Generic
import System.Text
import System.Text.Json

internal class AssistantChunkCoalescer {
    shared {
        internal func Coalesce(messages IReadOnlyList[CanonicalMessage], clientKind string) IReadOnlyList[CanonicalMessage] {
            if clientKind == ClientKind.Responses || clientKind == ClientKind.WebSocketResponses { return messages }
            let result = List[CanonicalMessage](messages.Count)
            var start = 0
            while start < messages.Count {
                let first = messages[start]
                let key = first.CoalesceKey
                var end = start + 1
                if key != nil && !IsAnchored(first) {
                    while end < messages.Count && CanMerge(first, key, messages[end]) { end++ }
                }
                result.Add(if end == start + 1 { first } else { MergeRun(messages, start, end) })
                start = end
            }
            return result.AsReadOnly()
        }

        private func CanMerge(first CanonicalMessage, key AssistantCoalesceKey, next CanonicalMessage) bool ->
            next.Role == MessageRole.Assistant && key.ApiCallId == next.ApiCallId && key.ProviderId == next.ProviderId &&
            !IsAnchored(next) && first.Name == next.Name && first.ToolCallId == next.ToolCallId &&
            first.Phase == next.Phase && first.ResponsesMessageStatus == next.ResponsesMessageStatus &&
            first.ReasoningOpaque == next.ReasoningOpaque

        private func MergeRun(messages IReadOnlyList[CanonicalMessage], start int32, end int32) CanonicalMessage {
            var contentText StringBuilder? = nil
            var contentParts List[ContentPart]? = nil
            var nullContent MessageContent? = nil
            var calls List[JsonElement]? = nil
            var reasoningText StringBuilder? = nil
            var reasoningEnvelope ReasoningEnvelope? = nil
            var reasoningBlocks List[JsonElement]? = nil
            var refusal StringBuilder? = nil
            for i in start ... end {
                let message = messages[i]
                if message.Content is TextContent text {
                    if contentParts == nil {
                        contentText = AppendText(contentText, text.Value)
                    } else {
                        contentParts.Add(TextPart(text.Value))
                    }
                } else if message.Content is PartsContent parts {
                    if contentParts == nil && contentText != nil {
                        // Only the leading plain-text run is joined before conversion to parts.
                        contentParts = List[ContentPart](){TextPart(contentText.ToString())}
                        contentText = nil
                    }
                    contentParts = AppendItems[ContentPart](contentParts, parts.Value)
                } else if message.Content is NullContent {
                    nullContent = message.Content
                }
                calls = AppendItems[JsonElement](calls, message.ToolCalls)
                reasoningText = AppendText(reasoningText, message.ReasoningText)
                if let envelope = message.ReasoningBlocks {
                    reasoningEnvelope = reasoningEnvelope ?? envelope
                    reasoningBlocks = AppendItems[JsonElement](reasoningBlocks, envelope.Blocks)
                }
                refusal = AppendText(refusal, message.Refusal)
            }
            if reasoningEnvelope != nil {
                reasoningEnvelope = reasoningEnvelope with { Blocks = reasoningBlocks!!.AsReadOnly() }
            }
            return messages[start] with {
                Content = if contentParts != nil {
                    PartsContent(contentParts.AsReadOnly())
                } else if contentText != nil {
                    TextContent(contentText.ToString())
                } else { nullContent },
                ToolCalls = calls?.AsReadOnly(),
                ReasoningText = reasoningText?.ToString(),
                ReasoningBlocks = reasoningEnvelope,
                Refusal = refusal?.ToString()
            }
        }

        // Never change a signed envelope's owning message or the position of hosted blocks.
        private func IsAnchored(message CanonicalMessage) bool ->
            message.ServerTools != nil || message.Content is SegmentedSystemContent ||
            (message.ReasoningBlocks != nil && (message.ReasoningBlocks.Provider != ReasoningFamily.OpenAiResponses ||
                message.ReasoningBlocks.OrderedBlocks != nil))

        private func AppendText(buffer StringBuilder?, value string?) StringBuilder? {
            if value == nil { return buffer }
            return (buffer ?? StringBuilder()).Append(value)
        }

        private func AppendItems[T](buffer List[T]?, values IReadOnlyList[T]?) List[T]? {
            if values == nil { return buffer }
            let result = buffer ?? List[T](values.Count)
            result.AddRange(values)
            return result
        }
    }
}
