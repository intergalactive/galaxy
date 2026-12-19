package Galaxy.Conformance.Patterns

import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

public shared class ConformanceJson {
    private let utf8 UTF8Encoding = UTF8Encoding(false, true)

    public func Parse(text string, maxDepth int32) JsonElement {
        return ParseBytes(utf8.GetBytes(text), maxDepth)
    }

    public func ParseBytes(raw []uint8, maxDepth int32) JsonElement {
        let _ = utf8.GetCharCount(raw)
        return ParseTyped(JsonSurrogateRepair.Repair(raw), maxDepth)
    }

    public func ParseWire(raw []uint8, maxDepth int32) (JsonElement, string?) {
        let _ = utf8.GetCharCount(raw)
        let repaired = JsonSurrogateRepair.Repair(raw)
        let value = ParseTyped(repaired, maxDepth)
        if Object.ReferenceEquals(raw, repaired) || value.ValueKind != JsonValueKind.Object {
            return (value, nil)
        }
        var reader = Utf8JsonReader(ReadOnlySpan[uint8](repaired), JsonReaderOptions{MaxDepth: maxDepth})
        while reader.Read() {
            if reader.CurrentDepth == 1 && reader.TokenType == JsonTokenType.PropertyName && reader.ValueTextEquals("id") {
                let _ = reader.Read()
                if reader.TokenType == JsonTokenType.String {
                    let start = int32(reader.TokenStartIndex)
                    return (value, utf8.GetString(raw, start, int32(reader.BytesConsumed) - start))
                }
                break
            }
        }
        return (value, nil)
    }

    // Schema engines can misclassify exponent or decimal spellings of exact integers.
    // Keep the original value for comparisons, forwarding, and wire serialization.
    public func WithCanonicalIntegers(value JsonElement, maxDepth int32) JsonElement {
        let rewrites = Dictionary[string, string](StringComparer.Ordinal)
        FindIntegerRewrites(value, rewrites)
        if rewrites.Count == 0 {
            return value
        }
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: maxDepth})
        WriteSchemaValue(writer, value, rewrites)
        writer.Flush()
        return ParseTyped(buffer.ToArray(), maxDepth)
    }

    private func FindIntegerRewrites(value JsonElement, rewrites Dictionary[string, string]) {
        switch value.ValueKind {
        case JsonValueKind.Object {
            for property in value.EnumerateObject() {
                FindIntegerRewrites(property.Value, rewrites)
            }
        }
        case JsonValueKind.Array {
            for item in value.EnumerateArray() {
                FindIntegerRewrites(item, rewrites)
            }
        }
        case JsonValueKind.Number {
            let raw = value.GetRawText()
            if (raw.Contains('.') || raw.Contains('e') || raw.Contains('E')) && !rewrites.ContainsKey(raw) &&
               ExactJsonNumber.TryGetIntegerKey(value, out let integer) {
                rewrites[raw] = if ExactJsonNumber.TryGetInt64(value, out let bounded) {
                    bounded.ToString(System.Globalization.CultureInfo.InvariantCulture)
                } else { integer }
            }
        }
        default {}
        }
    }

    private func WriteSchemaValue(writer Utf8JsonWriter, value JsonElement, rewrites Dictionary[string, string]) {
        switch value.ValueKind {
        case JsonValueKind.Object {
            writer.WriteStartObject()
            for property in value.EnumerateObject() {
                writer.WritePropertyName(property.Name)
                WriteSchemaValue(writer, property.Value, rewrites)
            }
            writer.WriteEndObject()
        }
        case JsonValueKind.Array {
            writer.WriteStartArray()
            for item in value.EnumerateArray() {
                WriteSchemaValue(writer, item, rewrites)
            }
            writer.WriteEndArray()
        }
        default {
            if value.ValueKind == JsonValueKind.Number && rewrites.TryGetValue(value.GetRawText(), out let integer) {
                writer.WriteRawValue(integer)
            } else {
                value.WriteTo(writer)
            }
        }
        }
    }

    private func ParseTyped(bytes []uint8, maxDepth int32) JsonElement {
        return JsonElement.Parse(ReadOnlySpan[uint8](bytes), JsonDocumentOptions{MaxDepth: maxDepth, AllowDuplicateProperties: false})
    }
}
