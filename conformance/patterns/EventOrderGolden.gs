package Galaxy.Conformance.Patterns

import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading.Channels
import System.Threading.Tasks

public shared class EventOrderGolden {
    public const UpdateEnvironmentVariable string = "GALAXY_UPDATE_EVENT_GOLDENS"
    private const GoldenDepthLimit int32 = 1_024
    private let documentOptions JsonDocumentOptions = JsonDocumentOptions{MaxDepth: GoldenDepthLimit}

    // The scenario owns the typed subscription and stops emission before its
    // publication drain returns. No polling, timeout-based settling or replay.
    public async func CaptureAsync[T](snapshot IReadOnlyList[T], live ChannelReader[T],
                                      runAndDrain Func[Task], project Func[T, JsonElement]) Task[[]JsonElement] {
        let captured = List[JsonElement]()
        for record in snapshot { captured.Add(project(record)) }
        await runAndDrain().ConfigureAwait(false)
        while live.TryRead(out let record) { captured.Add(project(record)) }
        return captured.ToArray()
    }

    public func MatchesFile(path string, actual IEnumerable[JsonElement]) {
        using let document = JsonDocument.Parse(File.ReadAllText(path), documentOptions)
        Matches(path, document.RootElement, actual)
    }

    public func Matches(name string, expected JsonElement, actual IEnumerable[JsonElement]) {
        let entries = ParseEntries(expected)
        let observed = NormalizeAll(actual)
        let mismatch = SequenceMismatch()
        let endpoints = Match(entries, HashSet[int32]{0}, observed, mismatch)
        if endpoints.Contains(observed.Count) { return }
        for index in endpoints { mismatch.Note(index, "<end of sequence>", true) }
        let actualLine = if mismatch.Index < observed.Count { observed[mismatch.Index].GetRawText() } else { "<end of sequence>" }
        throw InvalidDataException("Event-order mismatch in '$name' at event ${mismatch.Index + 1}:\n- expected ${mismatch.Expected}\n+ actual   $actualLine")
    }

    public func UpdateRequested() bool -> Environment.GetEnvironmentVariable(UpdateEnvironmentVariable) == "1"

    public func UpdateFile(path string, actual IEnumerable[JsonElement]) {
        if !UpdateRequested() || !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("CI")) ||
           !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("GITHUB_ACTIONS")) {
            throw InvalidOperationException("Event goldens can only be updated by an explicit local update command.")
        }
        if File.Exists(path) {
            using let current = JsonDocument.Parse(File.ReadAllText(path), documentOptions)
            for entry in ParseEntries(current.RootElement) {
                if entry.Optional != nil {
                    // A recording cannot tell whether an observed group is optional.
                    Matches(path, current.RootElement, actual)
                    return
                }
            }
        }
        using let output = MemoryStream()
        using let writer = Utf8JsonWriter(output, JsonWriterOptions{Indented: true, NewLine: "\n", MaxDepth: GoldenDepthLimit})
        writer.WriteStartArray()
        for item in NormalizeAll(actual) { item.WriteTo(writer) }
        writer.WriteEndArray()
        writer.Flush()
        output.WriteByte(10)
        let _ = Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!!)
        File.WriteAllBytes(path, output.ToArray())
    }

    private class Entry(eventValue JsonElement, optional List[Entry]?) {
        internal let EventValue JsonElement = eventValue
        internal let Optional List[Entry]? = optional
    }

    private class SequenceMismatch {
        internal var Index int32 = 0
        internal var Expected string = "<event>"

        internal func Note(index int32, expected string, preferOnTie bool = false) {
            if index > Index || (index == Index && (Expected == "<event>" || preferOnTie)) {
                Index = index
                Expected = expected
            }
        }
    }

    private func ParseEntries(array JsonElement) List[Entry] {
        if array.ValueKind != JsonValueKind.Array { throw InvalidDataException("Expected a JSON event sequence array.") }
        let entries = List[Entry]()
        for item in array.EnumerateArray() {
            if item.ValueKind == JsonValueKind.Object && item.TryGetProperty("optional", out let group) {
                let count = item.GetPropertyCount()
                let children = ParseEntries(group)
                if count != 1 || children.Count == 0 { throw InvalidDataException("Expected a nonempty optional bracket.") }
                entries.Add(Entry(default(JsonElement), children))
            } else {
                entries.Add(Entry(Normalize(item), nil))
            }
        }
        return entries
    }

    private func Match(entries List[Entry], starts HashSet[int32], actual List[JsonElement],
                       mismatch SequenceMismatch) HashSet[int32] {
        var positions = starts
        for entry in entries {
            if positions.Count == 0 { break }
            if let optional = entry.Optional {
                // Preserve both paths: the next required event can also match
                // the start of this group.
                let withOptional = Match(optional, positions, actual, mismatch)
                withOptional.UnionWith(positions)
                positions = withOptional
            } else {
                let next = HashSet[int32]()
                for position in positions {
                    if position < actual.Count && JsonElement.DeepEquals(entry.EventValue, actual[position]) {
                        let _ = next.Add(position + 1)
                    } else {
                        mismatch.Note(position, entry.EventValue.GetRawText())
                    }
                }
                positions = next
            }
        }
        return positions
    }

    private func NormalizeAll(events IEnumerable[JsonElement]) List[JsonElement] {
        let result = List[JsonElement]()
        for eventValue in events { result.Add(Normalize(eventValue)) }
        return result
    }

    private func Normalize(eventValue JsonElement) JsonElement {
        if eventValue.ValueKind != JsonValueKind.Object || !eventValue.TryGetProperty("type", out let tag) ||
           tag.ValueKind != JsonValueKind.String || String.IsNullOrEmpty(tag.GetString()) {
            throw InvalidDataException("Expected an event object with a type.")
        }
        using let output = MemoryStream()
        using let writer = Utf8JsonWriter(output, JsonWriterOptions{MaxDepth: GoldenDepthLimit})
        writer.WriteStartObject()
        for field in eventValue.EnumerateObject() {
            switch field.Name {
                case "id", "timestamp", "parentId", "agentId": WriteMaskedField(writer, field)
                case "data": {
                    writer.WritePropertyName("data")
                    WriteData(writer, field.Value, tag.GetString()!!)
                }
                default: field.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
        writer.Flush()
        using let document = JsonDocument.Parse(output.ToArray(), documentOptions)
        return document.RootElement.Clone()
    }

    private func WriteData(writer Utf8JsonWriter, data JsonElement, tag string) {
        if data.ValueKind != JsonValueKind.Object {
            data.WriteTo(writer)
            return
        }
        writer.WriteStartObject()
        for field in data.EnumerateObject() {
            if IsCorrelationField(tag, field.Name) {
                WriteMaskedField(writer, field)
                continue
            }
            switch field.Name {
                case "toolRequests": {
                    if tag == "assistant.message" && field.Value.ValueKind == JsonValueKind.Array {
                        writer.WritePropertyName("toolRequests")
                        WriteToolRequests(writer, field.Value)
                    } else {
                        field.WriteTo(writer)
                    }
                }
                case "usage": {
                    if tag == "session.usage_record" && field.Value.ValueKind == JsonValueKind.Object {
                        writer.WritePropertyName("usage")
                        WriteUsageRecord(writer, field.Value)
                    } else {
                        field.WriteTo(writer)
                    }
                }
                default: field.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
    }

    private func IsCorrelationField(tag string, name string) bool {
        return switch tag {
            case "assistant.message": name == "messageId" || name == "originatingMessageId" ||
                name == "apiCallId" || name == "turnId" || name == "requestId"
            case "assistant.reasoning": name == "reasoningId" || name == "turnId" || name == "apiCallId"
            case "assistant.reasoning_delta": name == "reasoningId"
            case "assistant.usage": IsUsageCorrelationField(name)
            case "assistant.message_start", "session.remote_send": name == "messageId"
            case "assistant.message_delta": name == "messageId" || name == "parentToolCallId"
            case "user.message": name == "messageId" || name == "turnId"
            case "assistant.turn_start", "assistant.turn_retry", "assistant.model_routed", "model.call_finished": name == "turnId"
            case "assistant.turn_end", "model.call_start": name == "turnId" || name == "parentToolCallId"
            case "session.warning", "session.run_started", "session.run_ended": name == "originatingMessageId"
            case "session.error": name == "originatingMessageId" || name == "providerCallId"
            case "session.start":
                name == "sessionId" || name == "runtimeInstanceId" || name == "detachedFromSpawningParentSessionId"
            case "session.journal_link": name == "sessionId"
            case "session.resume", "session.holder_registered": name == "runtimeInstanceId"
            case "session.shutdown": name == "runtimeInstanceId" || name == "toolUsageRequestIds"
            case "session.compaction_start": name == "compactionAttemptId" || name == "fromEventId"
            case "session.compaction_summarized": name == "compactionAttemptId"
            case "session.compaction_complete":
                name == "requestId" || name == "clientRequestId" || name == "compactionAttemptId" || name == "fromEventId"
            case "tool.execution_start": name == "toolCallId" || name == "turnId" || name == "ownerNativeSessionId"
            case "tool.execution_complete":
                name == "toolCallId" || name == "turnId" || name == "ownerNativeSessionId" || name == "parentToolCallId"
            case "assistant.tool_call_delta", "tool.user_requested", "tool.shell_output", "tool.execution_progress",
                 "session.completion_checks", "session.completion_check_started", "program.execution",
                 "session.context_message", "subagent.completed", "subagent.failed": name == "toolCallId"
            case "subagent.started": name == "toolCallId" || name == "agentId"
            case "session.decision_record": name == "toolCallId" || name == "turnId"
            case "hook.start", "hook.end": name == "parentToolCallId"
            case "external_tool.requested": name == "requestId" || name == "sessionId" || name == "toolCallId"
            case "attention.opened": name == "requestId" || name == "toolCallId" || name == "agentId"
            case "elicitation.requested", "human_response.recorded", "permission.completed", "user_input.requested":
                name == "requestId" || name == "toolCallId"
            case "external_tool.completed", "ui.ephemeral_query", "session.autopilot_stopped", "permission.requested",
                 "user_input.completed", "elicitation.completed", "exit_plan_mode.requested", "exit_plan_mode.completed",
                 "attention.closed", "sampling.requested", "sampling.completed", "mcp.oauth_required", "mcp.oauth_completed",
                 "mcp.oauth_recovery_completed", "mcp.headers_refresh_required", "mcp.headers_refresh_completed",
                 "command.queued", "command.execute", "command.completed": name == "requestId"
            case "workflow.run_updated", "workflow.run_started", "workflow.run_settled": name == "runId"
            case "session.autopilot_objective_changed", "session.schedule_created",
                 "session.schedule_cancelled", "session.schedule_rearmed": name == "id"
            default: false
        }
    }

    private func IsUsageCorrelationField(name string) bool ->
        name == "apiCallId" || name == "providerCallId" || name == "parentToolCallId"

    private func WriteMaskedField(writer Utf8JsonWriter, field JsonProperty) {
        writer.WritePropertyName(field.Name)
        WriteMaskedValue(writer, field.Value)
    }

    private func WriteMaskedValue(writer Utf8JsonWriter, value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Array: {
                writer.WriteStartArray()
                for item in value.EnumerateArray() { WriteMaskedValue(writer, item) }
                writer.WriteEndArray()
            }
            case JsonValueKind.Null, JsonValueKind.Object: value.WriteTo(writer)
            default: writer.WriteStringValue("__id__")
        }
    }

    private func WriteUsageRecord(writer Utf8JsonWriter, usage JsonElement) {
        writer.WriteStartObject()
        for field in usage.EnumerateObject() {
            if IsUsageCorrelationField(field.Name) { WriteMaskedField(writer, field) }
            else { field.WriteTo(writer) }
        }
        writer.WriteEndObject()
    }

    private func WriteToolRequests(writer Utf8JsonWriter, requests JsonElement) {
        writer.WriteStartArray()
        for request in requests.EnumerateArray() {
            if request.ValueKind != JsonValueKind.Object {
                request.WriteTo(writer)
                continue
            }
            writer.WriteStartObject()
            for field in request.EnumerateObject() {
                if field.NameEquals("toolCallId") { WriteMaskedField(writer, field) }
                else { field.WriteTo(writer) }
            }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
    }
}
