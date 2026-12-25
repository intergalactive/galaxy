package Galaxy.Runtime.Core.Providers

import System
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
                var reasoningText = first.ReasoningText
                var reasoningWireField = first.ReasoningWireField
                var reasoning = first.ReasoningBlocks
                var hosted = first.ServerTools
                var phase = PhaseOrAbsent(first)
                var status = first.ResponsesMessageStatus
                var citations = first.Citations
                var outputTokens = first.OutputTokens
                // Ordered blocks describe the entire chunk's replay sequence.
                if key != nil && first.ReasoningBlocks?.OrderedBlocks == nil && !(first.Content is SegmentedSystemContent) &&
                   first.GalaxyInterruptedSeparator == nil {
                    while end < messages.Count {
                        let next = messages[end]
                        let nextPhase = PhaseOrAbsent(next)
                        if next.Role != MessageRole.Assistant || key.ApiCallId != next.ApiCallId ||
                           key.ProviderId != next.ProviderId || first.Name != next.Name || next.Content is SegmentedSystemContent ||
                           IsSigned(next) || next.GalaxyInterruptedSeparator != nil || next.EncryptedContent != nil ||
                           Conflicts(reasoningWireField, next.ReasoningWireField) ||
                           CitationsConflict(citations, next.Citations) ||
                           (outputTokens != nil && next.OutputTokens != nil && outputTokens != next.OutputTokens) ||
                           (hosted != nil && next.ServerTools != nil) ||
                           Conflicts(reasoningText, next.ReasoningText) || Conflicts(phase, nextPhase) ||
                           Conflicts(status, next.ResponsesMessageStatus) || EnvelopesConflict(reasoning, next.ReasoningBlocks) {
                            break
                        }
                        reasoningText = reasoningText ?? next.ReasoningText
                        reasoningWireField = reasoningWireField ?? next.ReasoningWireField
                        reasoning = reasoning ?? next.ReasoningBlocks
                        hosted = hosted ?? next.ServerTools
                        phase = phase ?? nextPhase
                        status = status ?? next.ResponsesMessageStatus
                        citations = citations ?? next.Citations
                        outputTokens = outputTokens ?? next.OutputTokens
                        end++
                    }
                }
                result.Add(if end == start + 1 { first } else {
                    MergeRun(messages, start, end, first with {
                        ReasoningText = reasoningText,
                        ReasoningWireField = reasoningWireField,
                        ReasoningBlocks = reasoning,
                        ServerTools = hosted,
                        Phase = phase,
                        ResponsesMessageStatus = status,
                        Citations = citations,
                        OutputTokens = outputTokens
                    })
                })
                start = end
            }
            return result.AsReadOnly()
        }

        private func MergeRun(messages IReadOnlyList[CanonicalMessage], start int32, end int32,
                              metadata CanonicalMessage) CanonicalMessage {
            var contentText StringBuilder? = nil
            var contentParts List[ContentPart]? = nil
            var nullContent MessageContent? = nil
            var calls List[ToolCall]? = nil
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
                calls = AppendItems[ToolCall](calls, message.ToolCalls)
                refusal = AppendText(refusal, message.Refusal)
            }
            return metadata with {
                Content = if contentParts != nil {
                    PartsContent(contentParts.AsReadOnly())
                } else if contentText != nil {
                    TextContent(contentText.ToString())
                } else { nullContent },
                ToolCalls = calls?.AsReadOnly(),
                Refusal = refusal?.ToString()
            }
        }

        // A signed payload can stay on the first chunk, but cannot move back from a later one.
        private func IsSigned(message CanonicalMessage) bool -> ReasoningReplay.IsMessageBound(message)

        private func PhaseOrAbsent(message CanonicalMessage) string? ->
            if message.Phase == "" { nil } else { message.Phase }

        private func Conflicts(first string?, next string?) bool ->
            first != nil && next != nil && first != next

        private func CitationsConflict(first JsonElement?, next JsonElement?) bool {
            if first is not JsonElement left || next is not JsonElement right { return false }
            if left.GetRawText() == right.GetRawText() { return false }
            // Distinct opaque payloads may not decode to strings for structural comparison.
            try { return !JsonElement.DeepEquals(left, right) }
            catch (InvalidOperationException) { return true }
            catch (JsonException) { return true }
        }

        private func EnvelopesConflict(first ReasoningEnvelope?, next ReasoningEnvelope?) bool ->
            first != nil && next != nil && !System.Object.ReferenceEquals(first, next) &&
            (first.Provider != next.Provider || first.Raw?.GetRawText() != next.Raw?.GetRawText() ||
                !SameBlocks(first.Blocks, next.Blocks) ||
                !SameBlocks(first.OrderedBlocks, next.OrderedBlocks))

        private func SameBlocks(first IReadOnlyList[JsonElement]?, next IReadOnlyList[JsonElement]?) bool {
            if System.Object.ReferenceEquals(first, next) { return true }
            if first == nil || next == nil || first.Count != next.Count { return false }
            for i in 0 ... first.Count {
                if !JsonElement.DeepEquals(first[i], next[i]) { return false }
            }
            return true
        }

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
