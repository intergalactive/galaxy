package Galaxy.Runtime.Replay

import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import System
import System.Collections.Concurrent
import System.Collections.Frozen
import System.Collections.Generic
import System.Collections.Immutable
import System.Text
import System.Text.Json
import System.Text.Json.Nodes

internal abstract class ReplayMatch {}

internal data class ReplayRenderMappings(WorkingDirectory string, ShellToolName string,
                                        ReadShellToolName string, Normalization ReplayNormalizationMappings)
internal data class ReplayClosest(Conversation int32, Position int32, Expected JsonNode?, Actual JsonNode?)

internal sealed class ReplayMatchedReply(conversation int32, replyIndex int32, reply RecordedMessage,
                                       mappings ReplayRenderMappings) : ReplayMatch {
    internal let Conversation int32 = conversation
    internal let ReplyIndex int32 = replyIndex
    internal let Reply RecordedMessage = reply
    internal let Mappings ReplayRenderMappings = mappings
}

internal sealed class ReplayMatchedError(conversation int32, error ErrorReply, mappings ReplayRenderMappings) : ReplayMatch {
    internal let Conversation int32 = conversation
    internal let Error ErrorReply = error
    internal let Mappings ReplayRenderMappings = mappings
}

internal sealed class ReplayMatchedHold(conversation int32, mappings ReplayRenderMappings) : ReplayMatch {
    internal let Conversation int32 = conversation
    internal let Mappings ReplayRenderMappings = mappings
}

internal sealed class ReplayMatchMiss(messages int32, closest ReplayClosest?) : ReplayMatch {
    internal let Messages int32 = messages
    internal let Closest ReplayClosest? = closest
}

// One matcher per replay run; the immutable startup recording can be shared across runs.
internal sealed class ReplayMatcher(index RecordingIndex, filter RedactionFilter) {
    private let answered ConcurrentDictionary[int32, bool] = ConcurrentDictionary[int32, bool]()

    internal func Match(body JsonObject, options ReplayNormalizationOptions, shellToolName string,
                        relocatedImages IReadOnlyDictionary[int32, RelocatedImageOrigin]? = nil,
                        missOnly bool = false) ReplayMatch {
        guard let live = NormalizeLive(body, options, relocatedImages) else { return ReplayMatchMiss(0, nil) }
        let liveNodes = live.Messages
        let liveRelocations = ToolRelocations(liveNodes, live.RelocatedImages)
        let messages = ProjectMessages(live, liveNodes, nil, ImmutableArray[RecordedMessage].Empty)
        let mappings = ReplayRenderMappings(options.WorkingDirectory, shellToolName, "read_$shellToolName", live.Mappings)
        let actualFormat = ReplayRequestComparer.NormalizeRecordingFormat(live.ResponseFormat)
        let fallbacks = List[ReplayMatch]()
        var closest ReplayClosest? = nil

        for i in 0 ... index.Recording.Conversations.Length {
            let conversation = index.Recording.Conversations[i]
            let recorded = NormalizeRecording(conversation, options)
            let expected = ProjectMessages(recorded, recorded.Messages, liveRelocations, conversation.Messages)
            let position = EqualPrefix(expected, messages)
            let exactFormat = recorded.HasResponseFormat == live.HasResponseFormat &&
                ReplayRequestComparer.ValuesEqual(ReplayRequestComparer.NormalizeRecordingFormat(recorded.ResponseFormat), actualFormat)
            // A miss-only comparison counts and finds the closest candidate without answering or consuming one.
            if !missOnly && position == messages.Count && (exactFormat || !recorded.HasResponseFormat) {
                let candidate = FindReply(conversation, i, position, expected, mappings)
                if candidate != nil {
                    if exactFormat {
                        if TryAnswer(candidate) { return candidate }
                    } else {
                        fallbacks.Add(candidate)
                    }
                }
            }
            if closest == nil || position > closest.Position {
                closest = ReplayClosest(i, position, At(expected, position), At(messages, position))
            }
        }

        for fallback in fallbacks {
            if TryAnswer(fallback) { return fallback }
        }
        return ReplayMatchMiss(liveNodes.Count, closest)
    }

    private func Redact(body JsonObject) string -> filter.RedactJson(ReplayJson.WriteCompact(body))

    // A live request the matcher cannot normalize is a miss with no count or candidate, so no partial input leaks.
    private func NormalizeLive(body JsonObject, options ReplayNormalizationOptions,
                               relocatedImages IReadOnlyDictionary[int32, RelocatedImageOrigin]?) NormalizedReplayRequest? {
        try {
            let redacted = ReplayRequestInput.Parse(Redact(body)).Body
            return ReplayRequestNormalizer.Normalize(ReplayRequestInput(redacted, nil, relocatedImages), options)
        } catch (ArgumentException) {
            return nil
        } catch (InvalidOperationException) {
            return nil
        } catch (JsonException) {
            return nil
        }
    }

    private func NormalizeRecording(conversation Conversation, options ReplayNormalizationOptions) NormalizedReplayRequest {
        let body = ReplayRequestInput.Parse(Redact(ToCanonicalBody(conversation))).Body
        let messages = body["messages"]!!.AsArray()
        let interruptions = HashSet[int32]()
        let relocations = Dictionary[int32, RelocatedImageOrigin]()
        let interrupted = CatalogRecognizers.InterruptedToolText()
        for i in 0 ... messages.Count {
            let entry = conversation.Messages[i]
            if let origin = entry.RelocatedImage { relocations.Add(i, origin) }
            if entry.Role == RecordedRole.Tool &&
               (entry.ToolInterrupted ?? (ReplayJson.GetStringOrEmpty(messages[i]!!.AsObject(), "content") == interrupted)) {
                let _ = interruptions.Add(i)
            }
        }
        return ReplayRequestNormalizer.NormalizeRecording(ReplayRequestInput(body, interruptions.ToFrozenSet(), relocations), options)
    }

    private func TryAnswer(answer ReplayMatch) bool {
        if answer is ReplayMatchedError error { return answered.TryAdd(error.Conversation, true) }
        if answer is ReplayMatchedHold hold { return answered.TryAdd(hold.Conversation, true) }
        return true
    }

    shared {
        private func FindReply(conversation Conversation, number int32, position int32,
                               expected List[MatchMessage], mappings ReplayRenderMappings) ReplayMatch? {
            if position == expected.Count {
                if let error = conversation.Error { return ReplayMatchedError(number, error, mappings) }
                if conversation.Hold { return ReplayMatchedHold(number, mappings) }
            } else if expected[position].OriginalAssistant >= 0 {
                let replyIndex = expected[position].OriginalAssistant
                return ReplayMatchedReply(number, replyIndex, conversation.Messages[replyIndex], mappings)
            }
            return nil
        }

        private func EqualPrefix(expected List[MatchMessage], actual List[MatchMessage]) int32 {
            let limit = Math.Min(expected.Count, actual.Count)
            var position = 0
            while position < limit && expected[position].Interrupted == actual[position].Interrupted &&
                  SameRelocations(expected[position].Relocations, actual[position].Relocations) &&
                  JsonNode.DeepEquals(expected[position].FoldedNode(), actual[position].FoldedNode()) {
                position++
            }
            return position
        }

        private func SameRelocations(expected Dictionary[RelocatedImageOrigin, string]?,
                                     actual Dictionary[RelocatedImageOrigin, string]?) bool {
            if expected == nil { return actual == nil }
            if actual == nil || expected.Count != actual.Count { return false }
            for pair in expected {
                if !actual.TryGetValue(pair.Key, out let text) || pair.Value != text { return false }
            }
            return true
        }

        private func At(messages List[MatchMessage], position int32) JsonNode? ->
            if position < messages.Count { messages[position].FoldedNode() } else { nil }

        private func ToCanonicalBody(conversation Conversation) JsonObject {
            let messages = JsonArray()
            for entry in conversation.Messages {
                let role = switch entry.Role {
                    case RecordedRole.System: "system"
                    case RecordedRole.User: "user"
                    case RecordedRole.Assistant: "assistant"
                    default: "tool"
                }
                let message JsonNode = JsonObject()
                message["role"] = JsonValue.Create(role)
                message["content"] = JsonValue.Create(entry.Content)
                if let id = entry.ToolCallId { message["tool_call_id"] = JsonValue.Create(id) }
                if !entry.ToolCalls.IsEmpty {
                    let calls = JsonArray()
                    for call in entry.ToolCalls {
                        let custom = call.Kind == RecordedToolCallKind.Custom
                        let kind = if custom { "custom" } else { "function" }
                        let payload = JsonObject()
                        payload["name"] = JsonValue.Create(call.Name)
                        payload[if custom { "input" } else { "arguments" }] = JsonValue.Create(call.Payload)
                        let item JsonNode = JsonObject()
                        item["id"] = JsonValue.Create(call.Id)
                        item["type"] = JsonValue.Create(kind)
                        item[kind] = payload
                        calls.Add(item)
                    }
                    message["tool_calls"] = calls
                }
                messages.Add(message)
            }
            let body = JsonObject()
            body["messages"] = messages
            if let format = conversation.ResponseFormat {
                body["response_format"] = JsonNode.Parse(format.GetRawText())
            }
            return body
        }

        private func ToolRelocations(messages JsonArray,
                                     origins FrozenDictionary[int32, RelocatedImageOrigin]) List[HashSet[RelocatedImageOrigin]] {
            let groups = List[HashSet[RelocatedImageOrigin]]()
            var toolCount = 0
            var previousWasTool = false
            for i in 0 ... messages.Count {
                let role = Role(messages[i])
                if role == "tool" {
                    if !previousWasTool {
                        groups.Add(HashSet[RelocatedImageOrigin]())
                        toolCount = 0
                    }
                    toolCount++
                } else if toolCount > 0 && role == "user" && origins.TryGetValue(i, out let origin) {
                    if origin.ResultIndex >= 0 && origin.ResultIndex < toolCount && origin.ImageIndex >= 0 {
                        let _ = groups[groups.Count - 1].Add(origin)
                    }
                } else {
                    toolCount = 0
                }
                previousWasTool = role == "tool"
            }
            return groups
        }

        private func ProjectMessages(request NormalizedReplayRequest, normalized JsonArray,
                                      live List[HashSet[RelocatedImageOrigin]]?,
                                      original ImmutableArray[RecordedMessage]) List[MatchMessage] {
            let result = List[MatchMessage](normalized.Count)
            var assistantIndex = 0
            var toolGroup = -1
            var i = 0
            while i < normalized.Count {
                let node = normalized[i]
                let role = Role(node)
                if role == "user" {
                    var first JsonObject? = nil
                    var relocations Dictionary[RelocatedImageOrigin, string]? = nil
                    let parts = List[string]()
                    while i < normalized.Count && Role(normalized[i]) == "user" {
                        let messageIndex = i
                        let user = normalized[i]!!.AsObject()
                        i++
                        let content = ReplayJson.GetStringOrEmpty(user, "content")
                        if request.RelocatedImages.TryGetValue(messageIndex, out let origin) {
                            if live != nil && toolGroup >= 0 && toolGroup < live.Count &&
                               !live[toolGroup].Contains(origin) { continue }
                            relocations ??= Dictionary[RelocatedImageOrigin, string]()
                            relocations.Add(origin, content)
                        }
                        let _ = user.Remove("relocatedImage")
                        if first == nil { first = user }
                        parts.Add(content)
                    }
                    if first != nil {
                        result.Add(MatchMessage(first, false, -1, relocations, parts))
                    }
                    continue
                }

                if role == "tool" && (i == 0 || Role(normalized[i - 1]) != "tool") { toolGroup++ }
                var originalIndex = -1
                if role == "assistant" && live != nil {
                    // The normalizer may remove user notices, but it does not remove or reorder assistants.
                    while original[assistantIndex].Role != RecordedRole.Assistant { assistantIndex++ }
                    originalIndex = assistantIndex
                    assistantIndex++
                }
                if node is JsonObject message {
                    if message["content"] == nil { message["content"] = JsonValue.Create("") }
                    if role == "tool" && message["content"] is JsonArray parts {
                        if let text = JoinToolTextParts(parts) { message["content"] = JsonValue.Create(text) }
                    }
                    if message["tool_calls"] is JsonArray calls && calls.Count == 0 {
                        let _ = message.Remove("tool_calls")
                    }
                }
                result.Add(MatchMessage(node, request.ToolInterruptions.Contains(i), originalIndex))
                i++
            }
            return result
        }

        private func JoinToolTextParts(parts JsonArray) string? {
            let text = StringBuilder()
            for i in 0 ... parts.Count {
                if !(parts[i] is JsonObject part) || ReplayJson.GetStringOrEmpty(part, "type") != "text" ||
                   !ReplayJson.TryGetString(part["text"], out let value) { return nil }
                if i > 0 { let _ = text.Append('\n') }
                let _ = text.Append(value)
            }
            return text.ToString()
        }

        private func Role(node JsonNode?) string ->
            if node is JsonObject message { ReplayJson.GetStringOrEmpty(message, "role") } else { "" }
    }
}

internal sealed class MatchMessage(node JsonNode?, interrupted bool, originalAssistant int32,
                                  relocations Dictionary[RelocatedImageOrigin, string]? = nil,
                                  userParts List[string]? = nil) {
    internal let Interrupted bool = interrupted
    internal let OriginalAssistant int32 = originalAssistant
    internal let Relocations Dictionary[RelocatedImageOrigin, string]? = relocations
    private var unmergedUserParts List[string]? = userParts

    internal func FoldedNode() JsonNode? {
        if let parts = unmergedUserParts {
            node!!.AsObject()["content"] = JsonValue.Create(string.Join("\n\n\n", parts))
            unmergedUserParts = nil
        }
        return node
    }
}
