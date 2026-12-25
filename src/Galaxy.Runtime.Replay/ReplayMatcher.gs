package Galaxy.Runtime.Replay

import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Base.Strings
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Text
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

    internal func Match(body JsonObject, options ReplayNormalizationOptions, shellToolName string) ReplayMatch {
        let live = Normalize(body, options)
        let messages = FoldUserRuns(live, nil, ImmutableArray[RecordedMessage].Empty)
        let mappings = ReplayRenderMappings(options.WorkingDirectory, shellToolName, "read_$shellToolName", live.Mappings)
        let actualFormat = live.ResponseFormat
        let fallbacks = List[ReplayMatch]()
        var closest ReplayClosest? = nil

        for i in 0 ... index.Recording.Conversations.Length {
            let conversation = index.Recording.Conversations[i]
            let recorded = Normalize(ToCanonicalBody(conversation), options)
            let expected = FoldUserRuns(recorded, messages, conversation.Messages)
            let position = EqualPrefix(expected, messages)
            let exactFormat = recorded.HasResponseFormat == live.HasResponseFormat &&
                ReplayRequestComparer.ValuesEqual(recorded.ResponseFormat, actualFormat)
            if position == messages.Count && (exactFormat || !recorded.HasResponseFormat) {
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
        return ReplayMatchMiss(messages.Count, closest)
    }

    private func Normalize(body JsonObject, options ReplayNormalizationOptions) NormalizedReplayRequest ->
        ReplayRequestNormalizer.NormalizeJson(filter.RedactJson(ReplayJson.WriteCompact(body)), options)

    private func TryAnswer(answer ReplayMatch) bool {
        if answer is ReplayMatchedError error { return answered.TryAdd(error.Conversation, true) }
        if answer is ReplayMatchedHold hold { return answered.TryAdd(hold.Conversation, true) }
        return true
    }

    shared {
        private let viewedImageResult string = InterfaceStrings.Format("S08-035")
        private const userSeparator string = "\n\n\n"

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
                  JsonNode.DeepEquals(expected[position].Node, actual[position].Node) {
                position++
            }
            return position
        }

        private func At(messages List[MatchMessage], position int32) JsonNode? ->
            if position < messages.Count { messages[position].Node } else { nil }

        private func ToCanonicalBody(conversation Conversation) JsonObject {
            let messages = JsonArray()
            for entry in conversation.Messages {
                let role = switch entry.Role {
                    case RecordedRole.System: "system"
                    case RecordedRole.User: "user"
                    case RecordedRole.Assistant: "assistant"
                    default: "tool"
                }
                let message = JsonObject()
                message["role"] = JsonValue.Create(role)
                message["content"] = JsonValue.Create(entry.Content)
                if let id = entry.ToolCallId { message["tool_call_id"] = JsonValue.Create(id) }
                if !entry.ToolCalls.IsEmpty {
                    let calls = JsonArray()
                    for call in entry.ToolCalls {
                        let function = JsonObject()
                        function["name"] = JsonValue.Create(call.Name)
                        function["arguments"] = JsonValue.Create(call.Arguments)
                        let item = JsonObject()
                        item["id"] = JsonValue.Create(call.Id)
                        item["type"] = JsonValue.Create("function")
                        item["function"] = function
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

        private func FoldUserRuns(request NormalizedReplayRequest, live List[MatchMessage]?,
                                  original ImmutableArray[RecordedMessage]) List[MatchMessage] {
            let normalized = request.Messages
            let result = List[MatchMessage](normalized.Count)
            let viewCalls = HashSet[string](StringComparer.Ordinal)
            var assistantIndex = 0
            var viewedImages = 0
            var i = 0
            while i < normalized.Count {
                let node = normalized[i]
                let role = Role(node)
                if role == "user" {
                    let liveNode = if live != nil { At(live, result.Count) } else { nil }
                    var liveText = if Role(liveNode) == "user" { ReplayJson.GetStringOrEmpty(liveNode!!.AsObject(), "content") } else { "" }
                    var merged JsonObject? = nil
                    let content = StringBuilder()
                    while i < normalized.Count && Role(normalized[i]) == "user" {
                        let user = normalized[i]!!.AsObject()
                        let text = ReplayJson.GetStringOrEmpty(user, "content")
                        i++
                        if viewedImages > 0 && IsRelocatedImageMessage(text) {
                            viewedImages--
                            if liveText == text {
                                liveText = ""
                            } else if liveText.StartsWith(text + userSeparator, StringComparison.Ordinal) {
                                liveText = liveText.Substring(text.Length + userSeparator.Length)
                            } else {
                                continue
                            }
                        } else {
                            // Only the leading relocated messages follow the tool block.
                            viewedImages = 0
                        }
                        if merged == nil {
                            merged = user
                        } else {
                            let _ = content.Append(userSeparator)
                        }
                        let _ = content.Append(text)
                    }
                    if merged != nil {
                        merged["content"] = JsonValue.Create(content.ToString())
                        result.Add(MatchMessage(merged, false, -1))
                    }
                    viewedImages = 0
                    continue
                }

                var originalIndex = -1
                if role == "assistant" && live != nil {
                    // The normalizer may remove user notices, but it does not remove or reorder assistants.
                    while original[assistantIndex].Role != RecordedRole.Assistant { assistantIndex++ }
                    originalIndex = assistantIndex
                    assistantIndex++
                    viewCalls.Clear()
                    if node!!.AsObject()["tool_calls"] is JsonArray calls {
                        for item in calls {
                            if item is JsonObject call && call["function"] is JsonObject function &&
                               ReplayJson.GetStringOrEmpty(function, "name") == "view" {
                                let _ = viewCalls.Add(ReplayJson.GetStringOrEmpty(call, "id"))
                            }
                        }
                    }
                }
                if role != "tool" {
                    viewedImages = 0
                }
                if node is JsonObject message {
                    if role == "tool" && ReplayJson.GetStringOrEmpty(message, "content") == viewedImageResult &&
                       viewCalls.Remove(ReplayJson.GetStringOrEmpty(message, "tool_call_id")) {
                        viewedImages++
                    }
                    if message["content"] == nil { message["content"] = JsonValue.Create("") }
                    if message["tool_calls"] is JsonArray calls && calls.Count == 0 {
                        let _ = message.Remove("tool_calls")
                    }
                }
                result.Add(MatchMessage(node, request.ToolInterruptions.Contains(i), originalIndex))
                i++
            }
            return result
        }

        private func Role(node JsonNode?) string ->
            if node is JsonObject message { ReplayJson.GetStringOrEmpty(message, "role") } else { "" }

        private func IsRelocatedImageMessage(text string) bool ->
            text == ReplayPlaceholders.Image ||
                (text.EndsWith("\n" + ReplayPlaceholders.Image, StringComparison.Ordinal) &&
                 !text.Contains(userSeparator, StringComparison.Ordinal))
    }
}

internal data class MatchMessage(Node JsonNode?, Interrupted bool, OriginalAssistant int32)
