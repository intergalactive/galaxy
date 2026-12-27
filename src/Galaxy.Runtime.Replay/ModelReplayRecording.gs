package Galaxy.Runtime.Replay

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json
import System.Text.Json.Nodes

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime")

internal sealed class ModelReplayRecording : IModelReplay {
    private let path string
    private let mode ReplayMode
    private let filter RedactionFilter
    private let gate object = Object()
    private let answered ConcurrentDictionary[int32, bool] = ConcurrentDictionary[int32, bool]()
    private let used HashSet[int32] = HashSet[int32]()
    private let firstUse List[int32] = List[int32]()
    private var recording Recording
    private var flushed bool
    private var matcher ReplayMatcher?

    private init(path string, mode ReplayMode, initial RecordingIndex?, filter RedactionFilter) {
        this.path = path
        this.mode = mode
        this.filter = filter
        recording = initial?.Recording ??
            Recording(1, BuildIdentity.Version, ImmutableArray[ModelEntry].Empty, ImmutableArray[Conversation].Empty)
        matcher = if initial != nil { ReplayMatcher(initial, filter, answered) } else { nil }
    }

    public func Find(request JsonElement, images RequestImageOrigins?, workingDirectory string) ModelReplayReply? {
        if mode == ReplayMode.Rerecord || !request.TryGetProperty("messages", out let messages) ||
           messages.ValueKind != JsonValueKind.Array { return nil }
        lock gate {
            guard let active = matcher else { return nil }
            let result = active.Match(ReplayRequestInput.Parse(request.GetRawText()).Body,
                ReplayNormalizationOptions(workingDirectory: workingDirectory), ShellName(), images?.Relocations)
            if result is ReplayMatchedReply reply {
                Remember(reply.Conversation)
                return ModelReplayReply(Message: reply.Reply)
            }
            if result is ReplayMatchedError failure {
                Remember(failure.Conversation)
                return ModelReplayReply(Error: failure.Error)
            }
            if result is ReplayMatchedHold hold {
                Remember(hold.Conversation)
                return ModelReplayReply(Hold: true)
            }
            return nil
        }
    }

    public func Capture(request JsonElement, images RequestImageOrigins?, workingDirectory string, reply ModelReplayReply) {
        if mode == ReplayMode.Replay { return }
        let body = ReplayRequestInput.Parse(filter.RedactJson(request.GetRawText())).Body
        if body["messages"] is not JsonArray messages { return }
        if let assistant = reply.Message {
            let raw = ReplayJson.WriteCompact(ReplayMatcher.ToCanonicalMessage(assistant))
            messages.Add(JsonNode.Parse(filter.RedactJson(raw)))
        }
        let normalized = ReplayRequestNormalizer.Normalize(ReplayRequestInput(body, nil, images?.Relocations, images?.SourceCounts),
            ReplayNormalizationOptions(workingDirectory: workingDirectory))
        let nodes = normalized.Messages
        let recorded = ImmutableArray.CreateBuilder[RecordedMessage](nodes.Count)
        for i in 0 ... nodes.Count {
            let node = nodes[i]!!.AsObject()
            let role RecordedRole? = switch ReplayJson.GetStringOrEmpty(node, "role") {
                case "system": RecordedRole.System
                case "user": RecordedRole.User
                case "assistant": RecordedRole.Assistant
                case "tool": RecordedRole.Tool
                default: nil
            }
            guard let messageRole = role else { return }
            let assistant = if i == nodes.Count - 1 { reply.Message } else { nil }
            let content = if node["content"] is JsonArray parts {
                guard let text = ReplayMatcher.JoinToolTextParts(parts) else { return }
                text
            } else { ReplayJson.GetStringOrEmpty(node, "content") }
            let calls = ImmutableArray.CreateBuilder[RecordedToolCall]()
            if node["tool_calls"] is JsonArray entries {
                for item in entries {
                    let call = item.AsObject()
                    let custom = ReplayJson.GetStringOrEmpty(call, "type") == "custom"
                    let payload = call[if custom { "custom" } else { "function" }]!!.AsObject()
                    calls.Add(RecordedToolCall(ReplayJson.GetStringOrEmpty(call, "id"), ReplayJson.GetStringOrEmpty(payload, "name"),
                        if custom { RecordedToolCallKind.Custom } else { RecordedToolCallKind.Function },
                        ReplayJson.GetStringOrEmpty(payload, if custom { "input" } else { "arguments" })))
                }
            }
            let id = if node["tool_call_id"] is JsonValue value { value.GetValue[string]() } else { nil }
            let origin RelocatedImageOrigin? = if normalized.RelocatedImages.TryGetValue(i, out let marker) { marker } else { nil }
            let count int32? = if normalized.SourceImageCounts.TryGetValue(i, out let size) { size } else { nil }
            let reasoning = if let summary = assistant?.Reasoning { filter.Redact(summary) } else { nil }
            recorded.Add(RecordedMessage(messageRole, content, calls.ToImmutable(), id, reasoning,
                assistant?.FinishReason ?? RecordedFinishReason.Stop, assistant?.Usage, nil, origin,
                if messageRole == RecordedRole.Tool { normalized.ToolInterruptions.Contains(i) } else { nil }, count))
        }
        let canonicalFormat = ReplayRequestComparer.NormalizeRecordingFormat(normalized.ResponseFormat)
        let format = if canonicalFormat != nil { JsonElement.Parse(ReplayJson.WriteCompact(canonicalFormat)) } else { nil }
        let error = if let failure = reply.Error {
            ErrorReply(failure.Status, if let code = failure.Code { filter.Redact(code) } else { nil },
                filter.Redact(failure.Message), failure.RetryAfter)
        } else { nil }
        let conversation = Conversation(recorded.MoveToImmutable(), format, error, reply.Hold)
        lock gate {
            if flushed { return }
            let position = recording.Conversations.Length
            Remember(position)
            if error != nil || reply.Hold { let _ = answered.TryAdd(position, true) }
            recording = recording with { Conversations = recording.Conversations.Add(conversation) }
            matcher = ReplayMatcher(RecordingIndex(recording), filter, answered)
        }
    }

    public func Flush() {
        if mode == ReplayMode.Replay { return }
        lock gate {
            if flushed || firstUse.Count == 0 { return }
            let ordered = ImmutableArray.CreateBuilder[Conversation](recording.Conversations.Length)
            for position in firstUse { ordered.Add(recording.Conversations[position]) }
            for i in 0 ... recording.Conversations.Length {
                if !used.Contains(i) { ordered.Add(recording.Conversations[i]) }
            }
            RecordingWriter.Write(path, recording with { RuntimeVersion = BuildIdentity.Version, Conversations = ordered.MoveToImmutable() })
            flushed = true
        }
    }

    private func Remember(position int32) {
        if mode != ReplayMode.Replay && used.Add(position) { firstUse.Add(position) }
    }

    private func ShellName() string -> if OperatingSystem.IsWindows() { "powershell" } else { "bash" }

    shared {
        internal func Open(launch LaunchConfiguration, filter RedactionFilter) IModelReplay? {
            guard let path = launch.ReplayRecordingPath else { return nil }
            let index = if launch.ReplayMode == ReplayMode.Rerecord { nil }
                else if launch.Parsed { launch.ReplayIndex }
                else { launch.ReplayIndex ?? RecordingReader.Read(path) }
            return ModelReplayRecording(path, launch.ReplayMode, index, filter)
        }
    }
}
