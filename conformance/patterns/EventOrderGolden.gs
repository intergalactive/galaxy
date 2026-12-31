package Galaxy.Conformance.Patterns

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text.Json
import System.Threading.Channels
import System.Threading.Tasks

public shared class EventOrderGolden {
    public const UpdateEnvironmentVariable string = "GALAXY_UPDATE_EVENT_GOLDENS"
    private const GoldenDepthLimit int32 = 1_024
    private let documentOptions JsonDocumentOptions = JsonDocumentOptions{MaxDepth: GoldenDepthLimit}

    // The scenario owns a lossless test feed registered with the snapshot
    // and stops emission before its publication drain returns.
    public async func CaptureAsync[T](snapshot IReadOnlyList[T], live ChannelReader[T],
                                      runAndDrain Func[Task], project Func[T, JsonElement]) Task[[]JsonElement] {
        let captured = List[JsonElement]()
        for record in snapshot { captured.Add(project(record)) }
        await runAndDrain().ConfigureAwait(false)
        while live.TryRead(out let record) { captured.Add(project(record)) }
        return captured.ToArray()
    }

    public func MatchesFile(path string, actual IEnumerable[JsonElement], runtime bool = false) {
        using let document = JsonDocument.Parse(File.ReadAllText(path), documentOptions)
        Matches(path, document.RootElement, actual, runtime)
    }

    public func Matches(name string, expected JsonElement, actual IEnumerable[JsonElement], runtime bool = false) {
        let entries = ParseEntries(expected)
        let observed = NormalizeAll(actual, runtime)
        let mismatch = SequenceMismatch()
        let endpoints = Match(entries, List[MatchPosition]{MatchPosition(0, IdPlaceholders())}, observed, mismatch, runtime)
        if endpoints.Any(position -> position.Index == observed.Count) { return }
        for position in endpoints { mismatch.Note(position.Index, "<end of sequence>", true) }
        let actualLine = if mismatch.Index < observed.Count { observed[mismatch.Index].GetRawText() } else { "<end of sequence>" }
        throw InvalidDataException("Event-order mismatch in '$name' at event ${mismatch.Index + 1}:\n- expected ${mismatch.Expected}\n+ actual   $actualLine")
    }

    public func UpdateRequested() bool -> Environment.GetEnvironmentVariable(UpdateEnvironmentVariable) == "1"

    public func UpdateFile(path string, actual IEnumerable[JsonElement], runtime bool = false) {
        if !UpdateRequested() || !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("CI")) ||
           !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("GITHUB_ACTIONS")) {
            throw InvalidOperationException("Event goldens can only be updated by an explicit local update command.")
        }
        if File.Exists(path) {
            using let current = JsonDocument.Parse(File.ReadAllText(path), documentOptions)
            for entry in ParseEntries(current.RootElement) {
                if entry.Optional != nil {
                    // A recording cannot tell whether an observed group is optional.
                    Matches(path, current.RootElement, actual, runtime)
                    return
                }
            }
        }
        using let output = MemoryStream()
        using let writer = Utf8JsonWriter(output, JsonWriterOptions{Indented: true, NewLine: "\n", MaxDepth: GoldenDepthLimit})
        writer.WriteStartArray()
        for item in NormalizeAll(actual, runtime) { item.WriteTo(writer) }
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

    private data class MatchPosition(Index int32, Ids IdPlaceholders)

    private let positionComparer MatchPositionComparer = MatchPositionComparer()

    private class MatchPositionComparer : IEqualityComparer[MatchPosition] {
        public func Equals(left MatchPosition?, right MatchPosition?) bool {
            if Object.ReferenceEquals(left, right) { return true }
            return left != nil && right != nil && left.Index == right.Index && left.Ids.SameBindings(right.Ids)
        }

        public func GetHashCode(position MatchPosition) int32 ->
            HashCode.Combine(position.Index, position.Ids.BindingHash)
    }

    private class IdPlaceholders {
        private let values Dictionary[string, string]
        private var bindingHash int32
        internal prop BindingHash int32 -> bindingHash

        internal init() { values = Dictionary[string, string](StringComparer.Ordinal) }
        private init(source IdPlaceholders) {
            values = Dictionary[string, string](source.values, StringComparer.Ordinal)
            bindingHash = source.bindingHash
        }

        internal func Copy() IdPlaceholders -> IdPlaceholders(this)

        internal func SameBindings(other IdPlaceholders) bool {
            if values.Count != other.values.Count { return false }
            for entry in values {
                if !other.values.TryGetValue(entry.Key, out let value) || entry.Value != value { return false }
            }
            return true
        }

        internal func Write(writer Utf8JsonWriter, field JsonProperty) {
            writer.WritePropertyName(field.Name)
            WriteValue(writer, field.Value)
        }

        internal func WriteValue(writer Utf8JsonWriter, value JsonElement) {
            if value.ValueKind != JsonValueKind.String {
                value.WriteTo(writer)
                return
            }
            let id = value.GetString()!!
            if values.TryGetValue(id, out let placeholder) {
                writer.WriteStringValue(placeholder)
            } else {
                let next = "__id_" + (values.Count + 1).ToString(CultureInfo.InvariantCulture) + "__"
                values.Add(id, next)
                // Equal bindings first saw their IDs in the same order.
                bindingHash = HashCode.Combine(bindingHash, StringComparer.Ordinal.GetHashCode(id))
                writer.WriteStringValue(next)
            }
        }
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
                let _ = ReadTag(item)
                entries.Add(Entry(item, nil))
            }
        }
        return entries
    }

    private func Match(entries List[Entry], starts List[MatchPosition], actual List[JsonElement],
                       mismatch SequenceMismatch, runtime bool) List[MatchPosition] {
        var positions = starts
        for entry in entries {
            if positions.Count == 0 { break }
            if let optional = entry.Optional {
                // IDs in a skipped bracket must not consume placeholder numbers.
                let take = positions.Select(position -> MatchPosition(position.Index, position.Ids.Copy())).ToList()
                positions.AddRange(Match(optional, take, actual, mismatch, runtime))
            } else {
                let next = List[MatchPosition]()
                for position in positions {
                    let expected = Normalize(entry.EventValue, position.Ids, runtime)
                    if position.Index < actual.Count && JsonElement.DeepEquals(expected, actual[position.Index]) {
                        next.Add(MatchPosition(position.Index + 1, position.Ids))
                    } else {
                        mismatch.Note(position.Index, expected.GetRawText())
                    }
                }
                positions = next
            }
            // All states are at the same pattern position here. Coalesce only
            // equal bindings, before the next entry can extend them.
            if positions.Count > 1 { positions = positions.Distinct(positionComparer).ToList() }
        }
        return positions
    }

    private func NormalizeAll(events IEnumerable[JsonElement], runtime bool) List[JsonElement] {
        let result = List[JsonElement]()
        let ids = IdPlaceholders()
        let chunks = List[JsonElement]()
        for eventValue in events {
            if runtime {
                let tag = ReadTag(eventValue)
                if (tag is "assistant.message_delta" or "assistant.streaming_delta") &&
                   eventValue.TryGetProperty("ephemeral", out let ephemeral) && ephemeral.ValueKind == JsonValueKind.True {
                    // Coalesce only contiguous chunks with the same type and correlation links.
                    let shape = Normalize(eventValue, nil, true, omitId: true)
                    if chunks.Any(chunk -> JsonElement.DeepEquals(chunk, shape)) { continue }
                    chunks.Add(shape)
                } else {
                    chunks.Clear()
                }
            }
            result.Add(Normalize(eventValue, ids, runtime))
        }
        return result
    }

    private func ReadTag(eventValue JsonElement) string {
        if eventValue.ValueKind != JsonValueKind.Object || !eventValue.TryGetProperty("type", out let tag) ||
           tag.ValueKind != JsonValueKind.String || String.IsNullOrEmpty(tag.GetString()) {
            throw InvalidDataException("Expected an event object with a type.")
        }
        return tag.GetString()!!
    }

    private func Normalize(eventValue JsonElement, ids IdPlaceholders?, runtime bool, omitId bool = false) JsonElement {
        let tag = ReadTag(eventValue)
        using let output = MemoryStream()
        using let writer = Utf8JsonWriter(output, JsonWriterOptions{MaxDepth: GoldenDepthLimit})
        writer.WriteStartObject()
        for field in eventValue.EnumerateObject().OrderBy(field -> field.Name, StringComparer.Ordinal) {
            switch field.Name {
                case "timestamp": {}
                case "id", "parentId": {
                    if !omitId || field.Name != "id" { WriteIdentifier(writer, field, ids) }
                }
                case "agentId": {
                    if runtime { WriteIdentifier(writer, field, ids) } else { WriteMaskedField(writer, field) }
                }
                case "data": {
                    writer.WritePropertyName("data")
                    if runtime { WriteRuntimeData(writer, field.Value, ids) }
                    else { WriteData(writer, field.Value, tag, ids!!) }
                }
                default: field.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
        writer.Flush()
        using let document = JsonDocument.Parse(output.ToArray(), documentOptions)
        return document.RootElement.Clone()
    }

    private func WriteIdentifier(writer Utf8JsonWriter, field JsonProperty, ids IdPlaceholders?) {
        if ids == nil { field.WriteTo(writer) }
        else {
            writer.WritePropertyName(field.Name)
            WriteRuntimeId(writer, field.Value, ids)
        }
    }

    private func WriteRuntimeId(writer Utf8JsonWriter, value JsonElement, ids IdPlaceholders) {
        if value.ValueKind == JsonValueKind.Array {
            writer.WriteStartArray()
            for item in value.EnumerateArray() { WriteRuntimeId(writer, item, ids) }
            writer.WriteEndArray()
        } else {
            ids.WriteValue(writer, value)
        }
    }

    private func IsIdentifier(name string) bool ->
        name.EndsWith("Id", StringComparison.Ordinal) || name.EndsWith("Ids", StringComparison.Ordinal)

    private func HasRuntimeIds(value JsonElement) bool {
        return switch value.ValueKind {
            case JsonValueKind.Object: value.EnumerateObject().Any(field -> IsIdentifier(field.Name) || HasRuntimeIds(field.Value))
            case JsonValueKind.Array: value.EnumerateArray().Any(HasRuntimeIds)
            default: false
        }
    }

    private func WriteRuntimeData(writer Utf8JsonWriter, value JsonElement, ids IdPlaceholders?) {
        switch value.ValueKind {
            case JsonValueKind.Object: {
                writer.WriteStartObject()
                for field in value.EnumerateObject().OrderBy(field -> field.Name, StringComparer.Ordinal) {
                    if IsIdentifier(field.Name) { WriteIdentifier(writer, field, ids) }
                    else if HasRuntimeIds(field.Value) {
                        writer.WritePropertyName(field.Name)
                        WriteRuntimeData(writer, field.Value, ids)
                    }
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array: {
                writer.WriteStartArray()
                for item in value.EnumerateArray() { WriteRuntimeData(writer, item, ids) }
                writer.WriteEndArray()
            }
            default: writer.WriteNullValue()
        }
    }

    private func WriteData(writer Utf8JsonWriter, data JsonElement, tag string, ids IdPlaceholders) {
        if data.ValueKind != JsonValueKind.Object {
            data.WriteTo(writer)
            return
        }
        writer.WriteStartObject()
        for field in data.EnumerateObject().OrderBy(field -> field.Name, StringComparer.Ordinal) {
            if IsCorrelationField(tag, field.Name) {
                if field.Name is "requestId" or "toolCallId" or "interactionId" or "messageId" or "turnId" {
                    ids.Write(writer, field)
                } else {
                    WriteMaskedField(writer, field)
                }
                continue
            }
            switch field.Name {
                case "workingDirectory": {
                    if tag == "external_tool.requested" && field.Value.ValueKind == JsonValueKind.String {
                        writer.WriteString(field.Name, "__cwd__")
                    } else {
                        field.WriteTo(writer)
                    }
                }
                case "toolRequests": {
                    if tag == "assistant.message" && field.Value.ValueKind == JsonValueKind.Array {
                        writer.WritePropertyName("toolRequests")
                        WriteToolRequests(writer, field.Value, ids)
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
        // Only schema-defined interaction IDs are links, not arbitrary event data.
        if name == "interactionId" {
            return tag is "assistant.message" or "user.message" or "system.message" or
                "assistant.turn_start" or "session.run_started" or "tool.execution_complete"
        }
        return switch tag {
            case "assistant.message": name == "messageId" || name == "originatingMessageId" ||
                name == "apiCallId" || name == "turnId" || name == "requestId"
            case "assistant.reasoning": name == "reasoningId" || name == "turnId" || name == "apiCallId"
            case "assistant.reasoning_delta": name == "reasoningId"
            case "assistant.usage": IsUsageCorrelationField(name)
            case "assistant.message_start", "session.remote_send": name == "messageId"
            case "assistant.message_delta": name == "messageId" || name == "parentToolCallId"
            case "user.message": name == "messageId" || name == "turnId"
            case "assistant.turn_start", "assistant.turn_retry", "assistant.model_routed", "model.call_finished":
                name == "turnId"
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

    private func WriteToolRequests(writer Utf8JsonWriter, requests JsonElement, ids IdPlaceholders) {
        writer.WriteStartArray()
        for request in requests.EnumerateArray() {
            if request.ValueKind != JsonValueKind.Object {
                request.WriteTo(writer)
                continue
            }
            writer.WriteStartObject()
            for field in request.EnumerateObject() {
                if field.NameEquals("toolCallId") { ids.Write(writer, field) }
                else { field.WriteTo(writer) }
            }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
    }
}
