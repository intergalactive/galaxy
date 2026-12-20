package Galaxy.Base.Configuration

import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json

internal shared class SettingsInput {
    internal func IsPrototypeKey(key string) bool ->
        key == "__proto__" || key == "constructor" || key == "prototype"

    internal func PrepareRepository(value JsonElement) JsonElement {
        if value.ValueKind != JsonValueKind.Object && value.ValueKind != JsonValueKind.Array { return value }
        return Encode(writer -> WriteRepository(writer, value))
    }

    internal func PrepareUserSchema(value JsonElement, root SettingsNode) JsonElement {
        if value.ValueKind != JsonValueKind.Object { return value }
        return Encode(writer -> WriteUserShape(writer, value, root))
    }

    private func WriteUserShape(writer Utf8JsonWriter, value JsonElement, node SettingsNode?) {
        let leaf = node?.Leaf
        if value.ValueKind != JsonValueKind.Object || node == nil ||
            (node.Path.Length != 0 && node.Description == nil) ||
            (leaf != nil && leaf.Kind != SettingKind.BooleanMap) {
            WriteRaw(writer, value)
            return
        }
        // Only schema-declared object fields and dictionary entries affect validation.
        writer.WriteStartObject()
        for member in PersistenceJson.CopyObject(value) {
            writer.WritePropertyName(member.Key)
            WriteUserShape(writer, member.Value, if leaf == nil { node.Find(member.Key) } else { nil })
        }
        writer.WriteEndObject()
    }

    private func WriteRepository(writer Utf8JsonWriter, value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Object: {
                writer.WriteStartObject()
                for member in PersistenceJson.CopyObject(value) {
                    if IsPrototypeKey(member.Key) { continue }
                    writer.WritePropertyName(member.Key)
                    WriteRepository(writer, member.Value)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array: {
                writer.WriteStartArray()
                for item in value.EnumerateArray() { WriteRepository(writer, item) }
                writer.WriteEndArray()
            }
            default: WriteRaw(writer, value)
        }
    }

    internal func WriteRaw(writer Utf8JsonWriter, value JsonElement) {
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }

    internal func EncodeObject(values IEnumerable[KeyValuePair[string, JsonElement]]) JsonElement ->
        Encode(writer -> {
            writer.WriteStartObject()
            for entry in values {
                writer.WritePropertyName(entry.Key)
                WriteRaw(writer, entry.Value)
            }
            writer.WriteEndObject()
        })

    internal func Encode(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan,
            JsonDocumentOptions{CommentHandling: JsonCommentHandling.Skip, AllowTrailingCommas: true})
    }
}
