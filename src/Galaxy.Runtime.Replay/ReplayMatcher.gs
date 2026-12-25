package Galaxy.Runtime.Replay

import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import System
import System.Collections.Concurrent
import System.Collections.Frozen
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
        let live = ReplayRequestNormalizer.NormalizeJson(Redact(body), options)
        let messages = ProjectMessages(live, nil, ImmutableArray[RecordedMessage].Empty)
        let mappings = ReplayRenderMappings(options.WorkingDirectory, shellToolName, "read_$shellToolName", live.Mappings)
        let actualFormat = ReplayRequestComparer.NormalizeRecordingFormat(live.ResponseFormat)
        let fallbacks = List[ReplayMatch]()
        var closest ReplayClosest? = nil

        for i in 0 ... index.Recording.Conversations.Length {
            let conversation = index.Recording.Conversations[i]
            let recorded = NormalizeRecording(conversation, options)
            let expected = ProjectMessages(recorded, messages, conversation.Messages)
            let position = EqualPrefix(expected, messages)
            let exactFormat = recorded.HasResponseFormat == live.HasResponseFormat &&
                ReplayRequestComparer.ValuesEqual(ReplayRequestComparer.NormalizeRecordingFormat(recorded.ResponseFormat), actualFormat)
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

    private func Redact(body JsonObject) string -> filter.RedactJson(ReplayJson.WriteCompact(body))

    private func NormalizeRecording(conversation Conversation, options ReplayNormalizationOptions) NormalizedReplayRequest {
        let body = ReplayRequestInput.Parse(Redact(ToCanonicalBody(conversation))).Body
        let messages = body["messages"]!!.AsArray()
        let interruptions = HashSet[int32]()
        let interrupted = CatalogRecognizers.InterruptedToolText()
        for i in 0 ... messages.Count {
            let entry = conversation.Messages[i]
            if entry.Role == RecordedRole.Tool &&
               (entry.ToolInterrupted ?? (ReplayJson.GetStringOrEmpty(messages[i]!!.AsObject(), "content") == interrupted)) {
                let _ = interruptions.Add(i)
            }
        }
        return ReplayRequestNormalizer.NormalizeRecording(ReplayRequestInput(body, interruptions.ToFrozenSet()), options)
    }

    private func TryAnswer(answer ReplayMatch) bool {
        if answer is ReplayMatchedError error { return answered.TryAdd(error.Conversation, true) }
        if answer is ReplayMatchedHold hold { return answered.TryAdd(hold.Conversation, true) }
        return true
    }

    shared {
        private const userSeparator string = "\n\n\n"
        private const relocatedImageKey string = "relocatedToolImage"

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
                if entry.RelocatedToolImage { message[relocatedImageKey] = JsonValue.Create(true) }
                if let id = entry.ToolCallId { message["tool_call_id"] = JsonValue.Create(id) }
                if !entry.ToolCalls.IsEmpty {
                    let calls = JsonArray()
                    for call in entry.ToolCalls {
                        let custom = call.Kind == RecordedToolCallKind.Custom
                        let kind = if custom { "custom" } else { "function" }
                        let payload = JsonObject()
                        payload["name"] = JsonValue.Create(call.Name)
                        payload[if custom { "input" } else { "arguments" }] = JsonValue.Create(call.Payload)
                        let item = JsonObject()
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

        private func ProjectMessages(request NormalizedReplayRequest, live List[MatchMessage]?,
                                      original ImmutableArray[RecordedMessage]) List[MatchMessage] {
            let normalized = request.Messages
            let result = List[MatchMessage](normalized.Count)
            var assistantIndex = 0
            var i = 0
            while i < normalized.Count {
                let node = normalized[i]
                let role = Role(node)
                if role == "user" {
                    let liveNode = if live != nil { At(live, result.Count) } else { nil }
                    let parts = List[UserRunPart]()
                    while i < normalized.Count && Role(normalized[i]) == "user" {
                        let user = normalized[i]!!.AsObject()
                        let text = ReplayJson.GetStringOrEmpty(user, "content")
                        parts.Add(UserRunPart(user, text, live != nil && user.Remove(relocatedImageKey)))
                        i++
                    }
                    if let merged = FoldUserRun(parts, liveNode) {
                        result.Add(MatchMessage(merged, false, -1))
                    }
                    continue
                }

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

        private func FoldUserRun(parts List[UserRunPart], liveNode JsonNode?) JsonObject? {
            var firstRequired JsonObject? = nil
            var hasOptional = false
            let required = StringBuilder()
            for part in parts {
                if part.Optional {
                    hasOptional = true
                    continue
                }
                if firstRequired == nil {
                    firstRequired = part.Node
                } else {
                    let _ = required.Append(userSeparator)
                }
                let _ = required.Append(part.Text)
            }
            let requiredText = required.ToString()
            if hasOptional && Role(liveNode) == "user" {
                let liveText = ReplayJson.GetStringOrEmpty(liveNode!!.AsObject(), "content")
                if firstRequired == nil || requiredText != liveText {
                    if let first = AlignOptionalImages(parts, liveText) {
                        first["content"] = JsonValue.Create(liveText)
                        return first
                    }
                }
            }
            if firstRequired != nil { firstRequired["content"] = JsonValue.Create(requiredText) }
            return firstRequired
        }

        private func AlignOptionalImages(parts List[UserRunPart], liveText string) JsonObject? {
            var reachable = Dictionary[int32, JsonObject?]()
            var next = Dictionary[int32, JsonObject?]()
            // Equal offsets have the same possible continuations; -1 means no message was kept yet.
            reachable.Add(-1, nil)
            for part in parts {
                next.Clear()
                for prefix in reachable {
                    if part.Optional { let _ = next.TryAdd(prefix.Key, prefix.Value) }
                    var start = 0
                    if prefix.Key >= 0 {
                        if !liveText.AsSpan(prefix.Key).StartsWith(userSeparator.AsSpan(), StringComparison.Ordinal) { continue }
                        start = prefix.Key + userSeparator.Length
                    }
                    if liveText.AsSpan(start).StartsWith(part.Text.AsSpan(), StringComparison.Ordinal) {
                        let _ = next.TryAdd(start + part.Text.Length, prefix.Value ?? part.Node)
                    }
                }
                if next.Count == 0 { return nil }
                let previous = reachable
                reachable = next
                next = previous
            }
            return reachable.GetValueOrDefault(liveText.Length)
        }

        private func Role(node JsonNode?) string ->
            if node is JsonObject message { ReplayJson.GetStringOrEmpty(message, "role") } else { "" }
    }
}

internal data class MatchMessage(Node JsonNode?, Interrupted bool, OriginalAssistant int32)
internal data class UserRunPart(Node JsonObject, Text string, Optional bool)
