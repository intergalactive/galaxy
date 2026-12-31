package Galaxy.Base.Replay

import Galaxy.Base.IO
import Galaxy.Base.Yaml
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
import System.Numerics
import System.Text.Json

internal shared class RecordingReader {
    internal const MaxBytes int32 = 64 * 1024 * 1024
    // Every line needs at least one byte and every node at least two, so these budgets never reject a recording within the file limit.
    private let readLimits YamlReadLimits = YamlReadLimits(MaxScalarBytes: MaxBytes, MaxTotalScalarBytes: MaxBytes,
        MaxSourceLines: MaxBytes, MaxNodeRecords: MaxBytes / 2)

    internal func Read(path string) RecordingIndex? {
        try {
            var source = path
            if OperatingSystem.IsWindows() {
                let (resolved, _) = AtomicFileWriter.ResolveWindowsTarget(path)
                source = resolved
            } else {
                guard let resolved = AtomicFileWriter.ResolveUnixReadTarget(path) else { return nil }
                source = resolved
            }
            let snapshot = AtomicFileRead.Capture(source, MaxBytes)
            return if snapshot == nil { nil } else { RecordingIndex(Parse(snapshot.Bytes.Span)) }
        } catch (FileReadLimitException) {
            throw InvalidDataException("larger than 64 MiB")
        } catch (DirectoryNotFoundException) {
            return nil
        } catch (FileNotFoundException) {
            return nil
        }
    }

    internal func Parse(bytes ReadOnlySpan[byte]) Recording {
        let root = YamlNodeReader.Parse(bytes, MaxBytes, YamlConstructs.Recordings, readLimits)
        ValidateUniqueKeys(root)
        let fields = Fields(root)
        let version = Required(fields, "format", root)
        if version.ScalarKind != YamlScalarKind.Integer ||
            !BigInteger.TryParse(version.Value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let format) {
            throw Invalid(version, "'format' must be a decimal integer")
        }
        if format != BigInteger.One {
            throw InvalidDataException("unsupported format ${format.ToString(CultureInfo.InvariantCulture)}")
        }
        return Recording(1, Text(Required(fields, "runtimeVersion", root)),
            ReadArray(Get(fields, "models"), ReadModel), ReadArray(Get(fields, "conversations"), ReadConversation))
    }

    private func ValidateUniqueKeys(node YamlNode) {
        if let entries = node.Mapping {
            let keys = HashSet[string](StringComparer.Ordinal)
            for entry in entries {
                if !keys.Add(entry.Key) { throw InvalidKey(entry) }
                ValidateUniqueKeys(entry.Value)
            }
        } else if let items = node.Sequence {
            for item in items { ValidateUniqueKeys(item) }
        }
    }

    private func ReadModel(node YamlNode) ModelEntry {
        let fields = Fields(node)
        let limits = if let value = Optional(fields, "limits") {
            let data = Fields(value)
            ModelLimits(OptionalInteger(data, "contextWindow"), OptionalInteger(data, "maxPromptTokens"),
                OptionalInteger(data, "maxOutputTokens"), OptionalInteger(data, "servedWindow"))
        } else { nil }
        return ModelEntry(OptionalText(fields, "provider"), Text(Required(fields, "id", node)), limits)
    }

    private func ReadConversation(node YamlNode) Conversation {
        let fields = Fields(node)
        let response = if let value = Optional(fields, "responseFormat") { ReadResponseFormat(value) } else { nil }
        let error = if let value = Optional(fields, "error") { ReadError(value) } else { nil }
        let hold = OptionalBoolean(fields, "hold")
        return Conversation(ReadMessages(Required(fields, "messages", node)), response, error, hold)
    }

    private func ReadMessages(node YamlNode) ImmutableArray[RecordedMessage] {
        guard let items = node.Sequence else { throw Invalid(node, "expected an array") }
        let messages = ImmutableArray.CreateBuilder[RecordedMessage](items.Count)
        let origins = HashSet[RelocatedImageOrigin]()
        let callIds = List[string]()
        let resultIds = List[string]()
        let imageCounts = List[int32?]()
        var sourceOrder ([]int32)? = nil
        var previousWasTool = false
        for item in items {
            let message = ReadMessage(item)
            let isTool = message.Role == RecordedRole.Tool
            if isTool {
                if !previousWasTool {
                    resultIds.Clear()
                    imageCounts.Clear()
                    sourceOrder = nil
                    origins.Clear()
                }
                resultIds.Add(message.ToolCallId ?? "")
                imageCounts.Add(message.SourceImageCount)
            } else if let origin = message.RelocatedImage {
                if origin.ResultIndex >= resultIds.Count {
                    throw Invalid(item, "'relocatedImage.resultIndex' has no source in the preceding tool group")
                }
                let order = sourceOrder ?? OrderSourceResults(callIds, resultIds)
                sourceOrder = order
                guard let count = imageCounts[order[origin.ResultIndex]] else {
                    throw Invalid(item, "'relocatedImage' source result is missing 'sourceImageCount'")
                }
                if origin.ImageIndex >= count {
                    throw Invalid(item, "'relocatedImage.imageIndex' is outside the source result's image count")
                }
                if !origins.Add(origin) { throw Invalid(item, "duplicate 'relocatedImage' origin") }
            } else {
                resultIds.Clear()
                if message.Role == RecordedRole.Assistant {
                    callIds.Clear()
                    for call in message.ToolCalls { callIds.Add(call.Id) }
                }
            }
            previousWasTool = isTool
            messages.Add(message)
        }
        return messages.MoveToImmutable()
    }

    // This order is only for provenance. Format-1 tool text keeps its legacy ordering.
    private func OrderSourceResults(calls List[string], results List[string]) []int32 {
        let ranks = Dictionary[string, Queue[int32]](StringComparer.Ordinal)
        for i in 0 ... calls.Count {
            let id = calls[i]
            let queue = if ranks.TryGetValue(id, out let existing) { existing } else {
                let added = Queue[int32]()
                ranks.Add(id, added)
                added
            }
            queue.Enqueue(i)
        }
        let sorted = List[(int32, int32)](results.Count)
        for i in 0 ... results.Count {
            let rank = if ranks.TryGetValue(results[i], out let queue) && queue.TryDequeue(out let next) {
                next
            } else { int32.MaxValue }
            sorted.Add((rank, i))
        }
        sorted.Sort((a, b) -> {
            let difference = a.Item1.CompareTo(b.Item1)
            return if difference != 0 { difference } else { a.Item2.CompareTo(b.Item2) }
        })
        let positions = [results.Count]int32
        for i in 0 ... sorted.Count { positions[i] = sorted[i].Item2 }
        return positions
    }

    private func ReadMessage(node YamlNode) RecordedMessage {
        let fields = Fields(node)
        let roleNode = Required(fields, "role", node)
        let role = switch Text(roleNode) {
            case "system": RecordedRole.System
            case "user": RecordedRole.User
            case "assistant": RecordedRole.Assistant
            case "tool": RecordedRole.Tool
            default: throw Invalid(roleNode, "invalid message role")
        }
        let finish = if let value = Get(fields, "finishReason") {
            switch Text(value) {
                case "stop": RecordedFinishReason.Stop
                case "length": RecordedFinishReason.Length
                case "tool_calls": RecordedFinishReason.ToolCalls
                default: throw Invalid(value, "invalid finish reason")
            }
        } else { RecordedFinishReason.Stop }
        let usage = if let value = Optional(fields, "usage") { ReadUsage(value) } else { nil }
        let stamps = if let value = Optional(fields, "stamps") { ReadStamps(value) } else { nil }
        let content = if let value = Get(fields, "content") { Text(value) } else { "" }
        let relocatedImage = if let value = Get(fields, "relocatedImage") {
            if role != RecordedRole.User { throw Invalid(value, "'relocatedImage' requires a user message") }
            let origin = Fields(value)
            RelocatedImageOrigin(NonnegativeIndex(Required(origin, "resultIndex", value), "relocatedImage.resultIndex"),
                NonnegativeIndex(Required(origin, "imageIndex", value), "relocatedImage.imageIndex"))
        } else { nil }
        let sourceImageCount = if let value = Get(fields, "sourceImageCount") {
            if role != RecordedRole.Tool { throw Invalid(value, "'sourceImageCount' requires a tool message") }
            NonnegativeIndex(value, "sourceImageCount")
        } else { nil }
        var toolInterrupted bool? = nil
        if role == RecordedRole.Tool && Get(fields, "toolInterrupted") is YamlNode value {
            toolInterrupted = Boolean(value)
        }
        return RecordedMessage(role, content, ReadArray(Get(fields, "toolCalls"), ReadToolCall),
            OptionalText(fields, "toolCallId"), OptionalText(fields, "reasoning"), finish, usage, stamps,
            relocatedImage, toolInterrupted, sourceImageCount)
    }

    private func NonnegativeIndex(node YamlNode, key string) int32 {
        if node.ScalarKind == YamlScalarKind.Integer &&
           int32.TryParse(node.Value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let index) &&
           index >= 0 {
            return index
        }
        throw Invalid(node, "'$key' must be a nonnegative integer in range")
    }

    private func ReadToolCall(node YamlNode) RecordedToolCall {
        let fields = Fields(node)
        let id = Text(Required(fields, "id", node))
        let name = Text(Required(fields, "name", node))
        let arguments = Text(Required(fields, "arguments", node))
        if let kind = Get(fields, "type") {
            let type = Text(kind)
            if type == "custom" {
                return RecordedToolCall(id, name, RecordedToolCallKind.Custom, Text(Required(fields, "input", node)))
            }
            if type != "function" { throw Invalid(kind, "invalid tool call type") }
        }
        return RecordedToolCall(id, name, RecordedToolCallKind.Function, arguments)
    }

    private func ReadUsage(node YamlNode) RecordedUsage {
        let fields = Fields(node)
        return RecordedUsage(IntegerOrZero(fields, "inputTokens"), IntegerOrZero(fields, "outputTokens"),
            IntegerOrZero(fields, "cacheReadTokens"), IntegerOrZero(fields, "cacheWriteTokens"),
            IntegerOrZero(fields, "reasoningTokens"), OptionalNumber(fields, "costUsd"))
    }

    private func ReadStamps(node YamlNode) RecordedStamps {
        let fields = Fields(node)
        return RecordedStamps(OptionalText(fields, "system"), OptionalText(fields, "tools"),
            OptionalText(fields, "injected"), OptionalText(fields, "options"), OptionalText(fields, "model"),
            OptionalText(fields, "origin"), OptionalText(fields, "wire"))
    }

    private func ReadError(node YamlNode) ErrorReply {
        let fields = Fields(node)
        let statusNode = Required(fields, "status", node)
        let status = Integer(statusNode)
        if status < int32.MinValue || status > int32.MaxValue { throw Invalid(statusNode, "status is out of range") }
        return ErrorReply(int32(status), OptionalText(fields, "code"), Text(Required(fields, "message", node)),
            OptionalNumber(fields, "retryAfter"))
    }

    private func ReadResponseFormat(node YamlNode) JsonElement {
        if node.Mapping == nil { throw Invalid(node, "expected an object for 'responseFormat'") }
        let bytes = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(bytes)
        WriteJson(writer, node)
        writer.Flush()
        return JsonElement.Parse(bytes.WrittenMemory.Span)
    }

    private func WriteJson(writer Utf8JsonWriter, node YamlNode) {
        if node.Mapping != nil {
            let fields = Fields(node)
            let keys = List[string](fields.Keys)
            keys.Sort(StringComparer.Ordinal)
            writer.WriteStartObject()
            for key in keys {
                writer.WritePropertyName(key)
                WriteJson(writer, fields[key])
            }
            writer.WriteEndObject()
        } else if let items = node.Sequence {
            writer.WriteStartArray()
            for item in items { WriteJson(writer, item) }
            writer.WriteEndArray()
        } else {
            guard let kind = node.ScalarKind else { throw Invalid(node, "expected a JSON value") }
            switch kind {
                case YamlScalarKind.String: writer.WriteStringValue(Text(node))
                case YamlScalarKind.Null: writer.WriteNullValue()
                case YamlScalarKind.Boolean: writer.WriteBooleanValue(Boolean(node))
                case YamlScalarKind.Integer:
                    writer.WriteRawValue(DecimalInteger(node).ToString(CultureInfo.InvariantCulture))
                case YamlScalarKind.Float: {
                    let (negative, digits, exponent) = YamlNumbers.DecomposeDecimal(node.Value!!)
                    if exponent.Sign >= 0 {
                        let sign = if negative { "-" } else { "" }
                        writer.WriteRawValue(sign + digits + String('0', int32(exponent)))
                    } else {
                        writer.WriteRawValue(YamlNumbers.FormatDecimal(Number(node)))
                    }
                }
                default: throw Invalid(node, "expected a JSON value")
            }
        }
    }

    private func Fields(node YamlNode) Dictionary[string, YamlNode] {
        guard let entries = node.Mapping else { throw Invalid(node, "expected an object") }
        let fields = Dictionary[string, YamlNode](entries.Count, StringComparer.Ordinal)
        for entry in entries {
            if entry.KeyScalarKind != YamlScalarKind.String { throw InvalidKey(entry) }
            fields.Add(entry.Key, entry.Value)
        }
        return fields
    }

    private func ReadArray[T](node YamlNode?, read Func[YamlNode, T]) ImmutableArray[T] {
        if node == nil { return ImmutableArray[T].Empty }
        guard let items = node.Sequence else { throw Invalid(node, "expected an array") }
        let result = ImmutableArray.CreateBuilder[T](items.Count)
        for item in items { result.Add(read(item)) }
        return result.MoveToImmutable()
    }

    private func Get(fields Dictionary[string, YamlNode], key string) YamlNode? -> fields.GetValueOrDefault(key)
    private func Required(fields Dictionary[string, YamlNode], key string, node YamlNode) YamlNode ->
        Get(fields, key) ?? throw Invalid(node, "missing required field '$key'")

    private func Optional(fields Dictionary[string, YamlNode], key string) YamlNode? {
        let value = Get(fields, key)
        return if value?.ScalarKind == YamlScalarKind.Null { nil } else { value }
    }

    private func OptionalText(fields Dictionary[string, YamlNode], key string) string? ->
        if let value = Optional(fields, key) { Text(value) } else { nil }

    private func OptionalBoolean(fields Dictionary[string, YamlNode], key string) bool ->
        if let value = Get(fields, key) { Boolean(value) } else { false }

    private func Text(node YamlNode) string ->
        if node.ScalarKind == YamlScalarKind.String { node.Value!! } else { throw Invalid(node, "expected a string") }

    private func OptionalInteger(fields Dictionary[string, YamlNode], key string) int64? ->
        if let value = Optional(fields, key) { Integer(value) } else { nil }

    private func IntegerOrZero(fields Dictionary[string, YamlNode], key string) int64 ->
        if let value = Get(fields, key) { Integer(value) } else { 0L }

    private func Integer(node YamlNode) int64 {
        if node.ScalarKind == YamlScalarKind.Integer &&
            int64.TryParse(node.Value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let value) {
            return value
        }
        throw Invalid(node, "expected a decimal integer in range")
    }

    private func DecimalInteger(node YamlNode) BigInteger {
        if node.ScalarKind == YamlScalarKind.Integer &&
            BigInteger.TryParse(node.Value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let value) {
            return value
        }
        throw Invalid(node, "expected a decimal integer")
    }

    private func OptionalNumber(fields Dictionary[string, YamlNode], key string) float64? ->
        if let value = Optional(fields, key) { Number(value) } else { nil }

    private func Number(node YamlNode) float64 {
        if YamlNumbers.TryGetDecimal(node, out let value) { return value }
        throw Invalid(node, "expected a finite number")
    }

    private func Boolean(node YamlNode) bool {
        if node.ScalarKind == YamlScalarKind.Boolean { return bool.Parse(node.Value!!) }
        throw Invalid(node, "expected a boolean")
    }

    private func InvalidKey(entry YamlMappingEntry) InvalidDataException ->
        InvalidDataException("line ${entry.KeyLine}: expected a unique string key")

    private func Invalid(node YamlNode, reason string) InvalidDataException ->
        InvalidDataException("line ${node.Line}: $reason")
}
