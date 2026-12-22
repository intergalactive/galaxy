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
                case "id", "timestamp", "parentId", "agentId": {}
                case "data": {
                    writer.WritePropertyName("data")
                    WriteData(writer, field.Value, tag)
                }
                default: field.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
        writer.Flush()
        using let document = JsonDocument.Parse(output.ToArray(), documentOptions)
        return document.RootElement.Clone()
    }

    private func WriteData(writer Utf8JsonWriter, data JsonElement, tag JsonElement) {
        if data.ValueKind != JsonValueKind.Object {
            data.WriteTo(writer)
            return
        }
        writer.WriteStartObject()
        for field in data.EnumerateObject() {
            switch field.Name {
                case "id", "timestamp", "agentId", "sessionId", "messageId", "originatingMessageId",
                     "runId", "turnId", "reasoningId", "toolCallId", "parentToolCallId", "providerCallId",
                     "requestId", "runtimeInstanceId", "ownerNativeSessionId": {}
                case "apiCallId": {
                    if !tag.ValueEquals("assistant.message") && !tag.ValueEquals("assistant.reasoning") &&
                       !tag.ValueEquals("assistant.usage") { field.WriteTo(writer) }
                }
                case "toolRequests": {
                    if tag.ValueEquals("assistant.message") && field.Value.ValueKind == JsonValueKind.Array {
                        writer.WritePropertyName("toolRequests")
                        WriteToolRequests(writer, field.Value)
                    } else {
                        field.WriteTo(writer)
                    }
                }
                case "usage": {
                    if tag.ValueEquals("session.usage_record") && field.Value.ValueKind == JsonValueKind.Object {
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

    private func WriteUsageRecord(writer Utf8JsonWriter, usage JsonElement) {
        writer.WriteStartObject()
        for field in usage.EnumerateObject() {
            if !field.NameEquals("apiCallId") && !field.NameEquals("providerCallId") { field.WriteTo(writer) }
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
                if !field.NameEquals("toolCallId") { field.WriteTo(writer) }
            }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
    }
}
