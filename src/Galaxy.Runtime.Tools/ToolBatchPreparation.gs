package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import Galaxy.Shared
import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Json
import System

internal data class PreparedToolCall(Original ToolCall, Dispatch ToolCall, Arguments JsonElement?,
                                     AliasNote string?, RepairNote string?, InvalidInput ToolResult?,
                                     Validate Func[ToolCall, ToolDispatchRequest, string?]? = nil)

internal shared class ToolBatchPreparation {
    internal func Prepare(planned PlannedToolCall, dispatch ToolDispatch, repair bool) PreparedToolCall {
        let original = planned.Call
        if planned.InvalidInput != nil {
            return PreparedToolCall(original, original, nil, nil, nil, planned.InvalidInput)
        }
        let name = original.Input.Name ?? throw InvalidOperationException("Expected a prepared tool name.")
        let alias = dispatch.SearchAlias(name)
        let effective = alias ?? name
        let aliasNote = if alias == nil { nil } else {
            InterfaceStrings.Format(StringKeys.S08_006, []StringSlot{StringSlot("from", name), StringSlot("to", effective)})
        }
        if original.Input is FunctionInput input {
            let (args, note) = if repair { Repair(input.Arguments, dispatch.Metadata(effective)) } else {
                (default(JsonElement?), default(string?))
            }
            let call = if alias != nil || note != nil {
                let raw = if note != nil { args?.GetRawText() ?? input.Arguments } else { input.Arguments }
                original with { Input = FunctionInput(effective, raw) }
            } else { original }
            return PreparedToolCall(original, call, args, aliasNote, note, nil)
        }
        if alias != nil && original.Input is CustomInput custom {
            return PreparedToolCall(original, original with { Input = CustomInput(effective, custom.Input) },
                nil, aliasNote, nil, nil)
        }
        return PreparedToolCall(original, original, nil, aliasNote, nil, nil)
    }

    private func Repair(raw string, metadata ToolMetadataEntry?) (JsonElement?, string?) {
        if metadata == nil || !metadata.Value.TryGetProperty("input_schema", out let schema) ||
            schema.ValueKind != JsonValueKind.Object || !schema.TryGetProperty("properties", out let properties) ||
            properties.ValueKind != JsonValueKind.Object { return (nil, nil) }
        var parsed = default(JsonElement)
        try { parsed = ToolArgumentJson.Parse(raw) } catch (JsonException) { return (nil, nil) }
        if parsed.ValueKind != JsonValueKind.Object { return (parsed, nil) }
        let notes = List[string]()
        let buffer = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for member in parsed.EnumerateObject() {
            let type = if properties.TryGetProperty(member.Name, out let property) && property.ValueKind == JsonValueKind.Object &&
                property.TryGetProperty("type", out let value) && value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
            if member.Value.ValueKind != JsonValueKind.String || type is not ("array" or "object") {
                member.WriteTo(writer)
                continue
            }
            let text = member.Value.GetString() ?? ""
            let array = type == "array"
            let (converted, trimmed) = ReadContainer(text, if array { JsonValueKind.Array } else { JsonValueKind.Object })
            var how = if array { if trimmed { 5 } else { 2 } } else { if trimmed { 6 } else { 4 } }
            if let container = converted {
                writer.WritePropertyName(member.Name)
                container.WriteTo(writer)
            } else if array && IsPlainString(text) {
                writer.WriteStartArray(member.Name)
                writer.WriteStringValue(text)
                writer.WriteEndArray()
                how = 3
            } else {
                member.WriteTo(writer)
                continue
            }
            notes.Add(InterfaceStrings.Format(StringKeys.S08_007, 1, []StringSlot{
                StringSlot("arg", member.Name), StringSlot("how", InterfaceStrings.Format(StringKeys.S08_007, how))
            }))
        }
        if notes.Count == 0 { return (parsed, nil) }
        writer.WriteEndObject()
        writer.Flush()
        let result = JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: JsonNesting.RuntimeLimit})
        return (result, InterfaceStrings.Format(StringKeys.S08_007) +
            string.Concat(notes) + InterfaceStrings.Format(StringKeys.S08_007, 7))
    }

    private func IsPlainString(text string) bool {
        let trimmed = text.TrimStart()
        return trimmed.Length == 0 || trimmed[0] is not ('[' or '{')
    }

    private func ReadContainer(text string, kind JsonValueKind) (JsonElement?, bool) {
        let bytes = Encoding.UTF8.GetBytes(ToolArgumentJson.ReplaceLoneSurrogates(text))
        var reader = Utf8JsonReader(bytes.AsSpan(), JsonReaderOptions{MaxDepth: JsonNesting.RuntimeLimit - 1})
        try {
            using let document = JsonDocument.ParseValue(ref reader)
            if document.RootElement.ValueKind != kind { return (nil, false) }
            var trimmed = false
            for index in int32(reader.BytesConsumed) ... bytes.Length {
                let next = bytes[index]
                if next is 32 or 9 or 10 or 13 { continue }
                if next is not (93 or 125) { return (nil, false) }
                trimmed = true
            }
            return (document.RootElement.Clone(), trimmed)
        } catch (JsonException) { return (nil, false) }
    }
}
