package Spike.S2.Json

import System
import System.Buffers
import System.Text.Json
import System.Text.Json.Serialization

// AOT-safe string converter that preserves unpaired UTF-16 surrogates (\uD800..\uDFFF)
// without throwing in System.Text.Json's JsonReaderHelper.TryUnescape or JavaScriptEncoder.
public class LoneSurrogateSafeStringConverter : JsonConverter[string] {
    public override func Read(
        ref reader Utf8JsonReader,
        typeToConvert Type,
        options JsonSerializerOptions
    ) string? {
        if reader.TokenType == JsonTokenType.Null {
            return nil
        }
        if reader.TokenType != JsonTokenType.String {
            throw JsonException("Expected a JSON string token, got ${reader.TokenType}.")
        }

        if !reader.ValueIsEscaped {
            return reader.GetString()
        }

        if !reader.HasValueSequence {
            let span = reader.ValueSpan
            if !JsonFidelityCodec.ContainsLoneSurrogateEscapeUnquoted(span) {
                return reader.GetString()
            }
            return JsonFidelityCodec.UnescapeJsonUtf8StringToUtf16(span)
        }

        let copied = BuffersExtensions.ToArray(reader.ValueSequence)
        let copiedSpan = ReadOnlySpan[uint8](copied)
        if !JsonFidelityCodec.ContainsLoneSurrogateEscapeUnquoted(copiedSpan) {
            return reader.GetString()
        }
        return JsonFidelityCodec.UnescapeJsonUtf8StringToUtf16(copiedSpan)
    }

    public override func Write(
        writer Utf8JsonWriter,
        value string,
        options JsonSerializerOptions
    ) {
        JsonFidelityCodec.WriteStringWithLoneSurrogateSupport(writer, value)
    }
}

// AOT-safe JsonElement converter that handles explicit JSON null (HandleNull = true)
// and emits already-validated raw JSON verbatim so opaque JsonElement payloads
// (unknown-event data and tool arguments) retain whitespace, escape spellings,
// lone UTF-16 surrogate escapes (\uD800..\uDFFF), and 64-bit integer literals.
public class LoneSurrogateSafeJsonElementConverter : JsonConverter[JsonElement] {
    public override prop HandleNull bool -> true

    public override func Read(
        ref reader Utf8JsonReader,
        typeToConvert Type,
        options JsonSerializerOptions
    ) JsonElement {
        return JsonElement.ParseValue(ref reader)
    }

    public override func Write(
        writer Utf8JsonWriter,
        value JsonElement,
        options JsonSerializerOptions
    ) {
        if value.ValueKind == JsonValueKind.Undefined {
            value.WriteTo(writer)
            return
        }
        writer.WriteRawValue(value.GetRawText(), true)
    }
}
