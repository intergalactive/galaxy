package Galaxy.Base.Configuration

import System
import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Json

internal shared class SettingsInput {
    internal func IsPrototypeKey(key string) bool ->
        key == "__proto__" || key == "constructor" || key == "prototype"

    internal func PrepareRepository(value JsonElement) JsonElement {
        if value.ValueKind != JsonValueKind.Object && value.ValueKind != JsonValueKind.Array { return value }
        let output = StringBuilder()
        WriteRepository(output, value)
        return ParseProjection(output)
    }

    internal func PrepareUserSchema(value JsonElement, root SettingsNode) JsonElement {
        if value.ValueKind != JsonValueKind.Object { return value }
        let output = StringBuilder()
        WriteUserShape(output, value, root)
        return ParseProjection(output)
    }

    private func WriteUserShape(output StringBuilder, value JsonElement, node SettingsNode?) {
        let leaf = node?.Leaf
        if value.ValueKind != JsonValueKind.Object || node == nil ||
            (node.Path.Length != 0 && node.Description == nil) ||
            (leaf != nil && leaf.Kind != SettingKind.BooleanMap) {
            let _ = output.Append(value.GetRawText())
            return
        }
        // Only schema-declared object fields and dictionary entries affect validation.
        let _ = output.Append('{')
        var first = true
        for member in PersistenceJson.CopyObject(value) {
            WriteName(output, member.Key, first)
            first = false
            WriteUserShape(output, member.Value, if leaf == nil { node.Find(member.Key) } else { nil })
        }
        let _ = output.Append('}')
    }

    private func WriteRepository(output StringBuilder, value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Object: {
                let _ = output.Append('{')
                var first = true
                for member in PersistenceJson.CopyObject(value) {
                    if IsPrototypeKey(member.Key) { continue }
                    WriteName(output, member.Key, first)
                    first = false
                    WriteRepository(output, member.Value)
                }
                let _ = output.Append('}')
            }
            case JsonValueKind.Array: {
                let _ = output.Append('[')
                var first = true
                for item in value.EnumerateArray() {
                    if !first { let _ = output.Append(',') }
                    first = false
                    WriteRepository(output, item)
                }
                let _ = output.Append(']')
            }
            default: { let _ = output.Append(value.GetRawText()) }
        }
    }

    internal func WriteRaw(writer Utf8JsonWriter, value JsonElement) {
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }

    internal func EncodeObject(values IEnumerable[KeyValuePair[string, JsonElement]]) JsonElement {
        let output = StringBuilder().Append('{')
        var first = true
        for entry in values {
            WriteName(output, entry.Key, first)
            first = false
            let _ = output.Append(entry.Value.GetRawText())
        }
        let _ = output.Append('}')
        return ParseProjection(output)
    }

    private func WriteName(output StringBuilder, name string, first bool) {
        if !first { let _ = output.Append(',') }
        // Utf8JsonWriter would replace isolated UTF-16 code units in a property name.
        PersistenceJson.Quote(output, name)
        let _ = output.Append(':')
    }

    private func ParseProjection(output StringBuilder) JsonElement ->
        JsonElement.Parse(output.ToString(),
            JsonDocumentOptions{CommentHandling: JsonCommentHandling.Skip, AllowTrailingCommas: true, MaxDepth: 64})

    internal func Encode(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan,
            JsonDocumentOptions{CommentHandling: JsonCommentHandling.Skip, AllowTrailingCommas: true})
    }
}
