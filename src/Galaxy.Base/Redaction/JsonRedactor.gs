package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

internal class RedactionLimitException : Exception {}

internal class MatchBudget {
    private var matches int32 = 0
    internal prop Total int32 -> matches

    internal func Count() {
        if matches >= 4096 {
            throw RedactionLimitException()
        }
        matches++
    }
}

internal class JsonRedactor {
    private let index PrefixIndex
    private let binaryFields HashSet[string] = HashSet[string](StringComparer.Ordinal){
        "base64", "dataBase64", "imageBase64", "attachmentBase64"
    }

    internal init(index PrefixIndex, fields IEnumerable[string]?) {
        this.index = index
        if let names = fields {
            binaryFields.UnionWith(names)
        }
    }

    internal func Redact(element JsonElement) string {
        return Encode(element, 0, nil)
    }

    private func Encode(element JsonElement, depth int32, budget MatchBudget?) string {
        using let bytes = MemoryStream()
        using let writer = Utf8JsonWriter(bytes)
        Write(writer, element, depth, budget, false)
        writer.Flush()
        return Encoding.UTF8.GetString(bytes.ToArray())
    }

    private func Is(element JsonElement, name string, expected string) bool {
        return element.TryGetProperty(name, out let value) && value.ValueKind == JsonValueKind.String &&
            value.ValueEquals(expected)
    }

    private func Write(writer Utf8JsonWriter, element JsonElement, depth int32, budget MatchBudget?, asset bool) {
        switch element.ValueKind {
            case JsonValueKind.Object {
                let envelope = Is(element, "type", "session.binary_asset")
                let binary = asset || envelope || Is(element, "type", "image") || Is(element, "type", "resource") ||
                    Is(element, "type", "attachment") || (element.TryGetProperty("mimeType", out let mime) &&
                    mime.ValueKind == JsonValueKind.String && mime.GetString()!!.Contains('/'))
                let encoded = Is(element, "encoding", "base64")
                writer.WriteStartObject()
                for field in element.EnumerateObject() {
                    writer.WritePropertyName(field.Name)
                    let payload = binaryFields.Contains(field.Name) || (field.Name == "data" && (binary || encoded)) ||
                        (field.Name == "content" && encoded)
                    if payload && field.Value.ValueKind == JsonValueKind.String {
                        field.Value.WriteTo(writer)
                    } else {
                        Write(writer, field.Value, depth, budget, envelope && field.Name == "data")
                    }
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                writer.WriteStartArray()
                for item in element.EnumerateArray() {
                    Write(writer, item, depth, budget, false)
                }
                writer.WriteEndArray()
            }
            case JsonValueKind.String {
                if let sharedBudget = budget {
                    writer.WriteStringValue(StringValue(element.GetString()!!, depth, sharedBudget))
                } else {
                    // A nested failure invalidates the outer string that owns
                    // the buffer, not the surrounding record or its siblings.
                    try {
                        writer.WriteStringValue(StringValue(element.GetString()!!, depth, MatchBudget()))
                    } catch (RedactionLimitException) {
                        writer.WriteStringValue(RedactionFilter.Marker)
                    } catch (InvalidOperationException) {
                        // JsonElement cannot decode isolated UTF-16 surrogates.
                        writer.WriteStringValue(RedactionFilter.Marker)
                    }
                }
            }
            default { element.WriteTo(writer) }
        }
    }

    private func StringValue(text string, depth int32, budget MatchBudget) string {
        var i = 0
        while i < text.Length && char.IsWhiteSpace(text[i]) {
            i++
        }
        if i < text.Length && (text[i] == '{' || text[i] == '[' || text[i] == '"') {
            // A registered credential can itself be a complete JSON document.
            if index.IsLiteral(text) {
                budget.Count()
                return RedactionFilter.Marker
            }
            try {
                using let nested = JsonDocument.Parse(text)
                if depth >= 8 {
                    throw RedactionLimitException()
                }
                let before = budget.Total
                let safe = Encode(nested.RootElement, depth + 1, budget)
                return if before == budget.Total { text } else { safe }
            } catch (JsonException) {
                // An ordinary log line can start with a bracket or quote.
            }
        }
        return index.Redact(text, budget)
    }
}
