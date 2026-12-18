package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.Globalization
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
    private let binaryPaths HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal init(index PrefixIndex, paths IEnumerable[string]?) {
        this.index = index
        if let pointers = paths {
            for path in pointers {
                if !path.StartsWith("/", StringComparison.Ordinal) {
                    throw ArgumentException("Trusted binary fields require absolute JSON Pointers.")
                }
                let _ = binaryPaths.Add(path)
            }
        }
    }

    internal func Redact(element JsonElement) string {
        return Encode(element, 0, nil)
    }

    private func Encode(element JsonElement, depth int32, budget MatchBudget?) string {
        using let bytes = MemoryStream()
        using let writer = Utf8JsonWriter(bytes)
        // Trust is granted by a producer for one document, never inherited
        // by encoded JSON received as text inside that document.
        let root = if depth == 0 && binaryPaths.Count != 0 { "" } else { nil }
        Write(writer, element, depth, budget, root)
        writer.Flush()
        return Encoding.UTF8.GetString(bytes.ToArray())
    }

    private func Write(writer Utf8JsonWriter, element JsonElement, depth int32, budget MatchBudget?, path string?) {
        switch element.ValueKind {
            case JsonValueKind.Object {
                writer.WriteStartObject()
                for field in element.EnumerateObject() {
                    writer.WritePropertyName(field.Name)
                    var child string? = nil
                    if let parent = path {
                        child = parent + "/" + field.Name.Replace("~", "~0").Replace("/", "~1")
                    }
                    Write(writer, field.Value, depth, budget, child)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                writer.WriteStartArray()
                var i = 0
                for item in element.EnumerateArray() {
                    var child string? = nil
                    if let parent = path {
                        child = parent + "/" + i.ToString(CultureInfo.InvariantCulture)
                    }
                    Write(writer, item, depth, budget, child)
                    i++
                }
                writer.WriteEndArray()
            }
            case JsonValueKind.String {
                if path != nil && binaryPaths.Contains(path) {
                    element.WriteTo(writer)
                } else if let sharedBudget = budget {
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
            try {
                using let nested = JsonDocument.Parse(text)
                if depth >= 8 || index.SpansJsonSyntax(text) {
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
