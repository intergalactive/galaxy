package Galaxy.Runtime.Core.Providers

import System.Collections.Generic
import System.Linq
import System.Text.Json

internal class AssistantChunkCoalescer {
    shared {
        internal func Coalesce(messages IReadOnlyList[CanonicalMessage], clientKind string) IReadOnlyList[CanonicalMessage] {
            if clientKind == ClientKind.Responses || clientKind == ClientKind.WebSocketResponses { return messages }
            let result = List[CanonicalMessage](messages.Count)
            for message in messages {
                if result.Count > 0 && TryMerge(result[result.Count - 1], message) is CanonicalMessage merged {
                    result[result.Count - 1] = merged
                } else {
                    result.Add(message)
                }
            }
            return result.AsReadOnly()
        }

        private func TryMerge(first CanonicalMessage, next CanonicalMessage) CanonicalMessage? {
            let key = first.CoalesceKey
            let nextKey = next.CoalesceKey
            // Never change a signed envelope's owning message or the position of hosted blocks.
            if key == nil || nextKey == nil || key.ApiCallId != nextKey.ApiCallId || key.ProviderId != nextKey.ProviderId ||
               IsAnchored(first) || IsAnchored(next) ||
               Conflict(first.Name, next.Name) || Conflict(first.ToolCallId, next.ToolCallId) ||
               Conflict(first.Phase, next.Phase) || Conflict(first.ResponsesMessageStatus, next.ResponsesMessageStatus) ||
               Conflict(first.ReasoningOpaque, next.ReasoningOpaque) {
                return nil
            }
            var reasoning = first.ReasoningBlocks ?? next.ReasoningBlocks
            if let left = first.ReasoningBlocks {
                if let right = next.ReasoningBlocks {
                    reasoning = left with { Blocks = Join[JsonElement](left.Blocks, right.Blocks)!! }
                }
            }
            return first with {
                Content = JoinContent(first.Content, next.Content),
                Name = first.Name ?? next.Name,
                ToolCalls = Join[JsonElement](first.ToolCalls, next.ToolCalls),
                ToolCallId = first.ToolCallId ?? next.ToolCallId,
                ReasoningText = JoinText(first.ReasoningText, next.ReasoningText),
                ReasoningOpaque = first.ReasoningOpaque ?? next.ReasoningOpaque,
                ReasoningBlocks = reasoning,
                Phase = first.Phase ?? next.Phase,
                ResponsesMessageStatus = first.ResponsesMessageStatus ?? next.ResponsesMessageStatus,
                Refusal = JoinText(first.Refusal, next.Refusal)
            }
        }

        private func IsAnchored(message CanonicalMessage) bool ->
            message.ServerTools != nil || message.Content is SegmentedSystemContent ||
            (message.ReasoningBlocks != nil && (message.ReasoningBlocks.Provider != ReasoningFamily.OpenAiResponses ||
                message.ReasoningBlocks.OrderedBlocks != nil))

        private func Conflict(first string?, next string?) bool -> first != nil && next != nil && first != next

        private func JoinText(first string?, next string?) string? ->
            if first == nil { next } else { first + (next ?? "") }

        private func JoinContent(first MessageContent?, next MessageContent?) MessageContent? {
            if first == nil || first is NullContent { return next ?? first }
            if next == nil || next is NullContent { return first }
            if first is TextContent left && next is TextContent right { return TextContent(left.Value + right.Value) }
            return PartsContent(Join[ContentPart](AsParts(first), AsParts(next))!!)
        }

        private func AsParts(content MessageContent) IReadOnlyList[ContentPart] {
            if content is PartsContent parts { return parts.Value }
            return []ContentPart{TextPart((content as TextContent)!!.Value)}
        }

        private func Join[T](first IReadOnlyList[T]?, next IReadOnlyList[T]?) IReadOnlyList[T]? {
            if first == nil { return next }
            if next == nil { return first }
            return first.Concat(next).ToList().AsReadOnly()
        }
    }
}
