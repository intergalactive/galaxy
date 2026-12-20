package Galaxy.Base.Configuration

import System
import System.Buffers
import System.Text.Json

internal shared class SettingsInput {
    internal func IsPrototypeKey(key string) bool ->
        key == "__proto__" || key == "constructor" || key == "prototype"

    internal func Prepare(value JsonElement, repository bool) JsonElement {
        if value.ValueKind != JsonValueKind.Object && value.ValueKind != JsonValueKind.Array { return value }
        return Encode(writer -> WritePrepared(writer, value, repository))
    }

    private func WritePrepared(writer Utf8JsonWriter, value JsonElement, repository bool) {
        switch value.ValueKind {
            case JsonValueKind.Object: {
                writer.WriteStartObject()
                for member in PersistenceJson.CopyObject(value) {
                    if repository && IsPrototypeKey(member.Key) { continue }
                    writer.WritePropertyName(member.Key)
                    WritePrepared(writer, member.Value, repository)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array: {
                writer.WriteStartArray()
                for item in value.EnumerateArray() { WritePrepared(writer, item, repository) }
                writer.WriteEndArray()
            }
            default: WriteRaw(writer, value)
        }
    }

    internal func WriteRaw(writer Utf8JsonWriter, value JsonElement) {
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }

    internal func Encode(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan,
            JsonDocumentOptions{CommentHandling: JsonCommentHandling.Skip, AllowTrailingCommas: true})
    }
}
