package Galaxy.Base.Redaction

import Galaxy.Base.Configuration
import Galaxy.Shared
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json

internal class RedactionLimitException : Exception {}

internal class MatchBudget {
    private let limit int32
    private var matches int32 = 0
    internal prop Total int32 -> matches

    internal init(limit int32 = 4096) {
        this.limit = limit
    }

    internal func Count() {
        if matches >= limit {
            throw RedactionLimitException()
        }
        matches++
    }
}

internal class JsonRedactor {
    private const JsonDepthLimit int32 = 64
    private let index MatcherSnapshot
    private let logFields bool
    private let preserveStructure bool
    private let binaryPaths HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal init(index MatcherSnapshot, paths IEnumerable[string]?, logFields bool = false,
                  preserveStructure bool = false) {
        this.index = index
        this.logFields = logFields
        this.preserveStructure = preserveStructure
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

    internal func RedactLogText(text string) string {
        try {
            return StringValue(text, 0, MatchBudget())
        } catch (RedactionLimitException) {
            return RedactionFilter.Marker
        } catch (InvalidOperationException) {
            return RedactionFilter.Marker
        }
    }

    private func Encode(element JsonElement, depth int32, budget MatchBudget?, proxyValue bool = false) string {
        using let bytes = MemoryStream()
        using let writer = Utf8JsonWriter(bytes)
        // Trust is granted by a producer for one document, never inherited
        // by encoded JSON received as text inside that document.
        let root = if depth == 0 && binaryPaths.Count != 0 { "" } else { nil }
        Write(writer, element, depth, budget, root, proxyValue)
        writer.Flush()
        return Encoding.UTF8.GetString(bytes.ToArray())
    }

    private func Write(writer Utf8JsonWriter, element JsonElement, depth int32, budget MatchBudget?, path string?,
                       proxyValue bool = false) {
        // JSON nested inside a string stays on the string-value redaction path.
        let rejectStructuralMatches = preserveStructure && depth == 0
        switch element.ValueKind {
            case JsonValueKind.Object {
                if rejectStructuralMatches && HasOpaqueName(element) {
                    WriteOpaqueObject(writer, element, depth, budget)
                    return
                }
                writer.WriteStartObject()
                for field in element.EnumerateObject() {
                    if rejectStructuralMatches {
                        let name = field.Name
                        let encoded = JsonEncodedText.Encode(name)
                        RequireSafeStructuralText(name)
                        let serialized = encoded.ToString()
                        if serialized != name { RequireSafeStructuralText(serialized) }
                        writer.WritePropertyName(encoded)
                    } else if logFields && !preserveStructure {
                        let name = SafeName(field.Name, budget ?? MatchBudget())
                        writer.WritePropertyName(name)
                    } else {
                        writer.WritePropertyName(field.Name)
                    }
                    var child string? = nil
                    if let parent = path {
                        child = parent + "/" + field.Name.Replace("~", "~0").Replace("/", "~1")
                    }
                    let proxy = logFields && ProxyLogRedaction.IsProxyField(field.Name)
                    Write(writer, field.Value, depth, budget, child, proxy)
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
                    Write(writer, item, depth, budget, child, proxyValue)
                    i++
                }
                writer.WriteEndArray()
            }
            case JsonValueKind.String {
                if path != nil && binaryPaths.Contains(path) {
                    element.WriteTo(writer)
                } else if let sharedBudget = budget {
                    WriteString(writer, element, depth, sharedBudget, proxyValue)
                } else {
                    // A nested failure invalidates the outer string that owns
                    // the buffer, not the surrounding record or its siblings.
                    try {
                        WriteString(writer, element, depth, MatchBudget(), proxyValue)
                    } catch (RedactionLimitException) {
                        writer.WriteStringValue(RedactionFilter.Marker)
                    } catch (InvalidOperationException) {
                        // JsonElement cannot decode isolated UTF-16 surrogates.
                        writer.WriteStringValue(RedactionFilter.Marker)
                    }
                }
            }
            case JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null {
                if rejectStructuralMatches { RequireSafeStructuralText(element.GetRawText()) }
                if logFields && !preserveStructure && index.HasMatch(element.GetRawText()) {
                    writer.WriteStringValue(RedactionFilter.Marker)
                } else {
                    element.WriteTo(writer)
                }
            }
            default { element.WriteTo(writer) }
        }
    }

    private func ReadName(field JsonProperty) string? {
        try { return field.Name }
        catch (InvalidOperationException) { return nil }
    }

    private func HasOpaqueName(element JsonElement) bool {
        for field in element.EnumerateObject() {
            if ReadName(field) == nil { return true }
        }
        return false
    }

    private func WriteOpaqueObject(writer Utf8JsonWriter, element JsonElement, depth int32, budget MatchBudget?) {
        // The writer cannot write an opaque name separately. Rebuild the object
        // from checked names and recursively redacted values, never raw values.
        let output = StringBuilder("{")
        for field in element.EnumerateObject() {
            let name = ReadName(field)
            var body string
            if name == nil {
                var reader = Utf8JsonReader(Encoding.UTF8.GetBytes("{" + field.ToString() + "}"))
                let _ = reader.Read()
                let _ = reader.Read()
                body = Encoding.UTF8.GetString(reader.ValueSpan)
                let decoded = JsonStringCodeUnits.Read(JsonElement.Parse("\"" + body + "\""))!!
                RequireSafeStructuralText(decoded)
            } else {
                RequireSafeStructuralText(name)
                body = JsonEncodedText.Encode(name).ToString()
            }
            RequireSafeStructuralText(body)
            if output.Length > 1 { let _ = output.Append(',') }
            let _ = output.Append('"').Append(body).Append("\":").Append(
                Encode(field.Value, depth, budget, name != nil && logFields && ProxyLogRedaction.IsProxyField(name)))
        }
        let _ = output.Append('}')
        writer.WriteRawValue(output.ToString(), skipInputValidation: true)
    }

    private func RequireSafeStructuralText(text string) {
        if index.ScanRegistered(text) {
            throw JsonException("A registered secret cannot be redacted without changing the JSON structure.")
        }
    }

    private func SafeName(name string, budget MatchBudget) string {
        try {
            let safe = LogValue(name, budget, false)
            if index.HasMatch(JsonEncodedText.Encode(safe).ToString()) {
                budget.Count()
                return RedactionFilter.Marker
            }
            return safe
        } catch (RedactionLimitException) {
            budget.Count()
            return RedactionFilter.Marker
        }
    }

    private func WriteString(writer Utf8JsonWriter, element JsonElement, depth int32, budget MatchBudget, proxyValue bool) {
        let decoded = element.GetString()!!
        let safe = StringValue(decoded, depth, budget, proxyValue)
        CheckOriginalBody(element.GetRawText(), decoded, safe)
        let encoded = JsonEncodedText.Encode(safe)
        let serialized = encoded.ToString()
        if serialized != safe && index.HasMatch(serialized) {
            throw RedactionLimitException()
        }
        writer.WriteStringValue(encoded)
    }

    private func CheckOriginalBody(raw string, decoded string, safe string) {
        if !raw.Contains('\\') {
            return
        }
        // Render original matches at their source offsets. A decoded rewrite
        // is safe only if it accounts for those masks, not merely because it
        // changed some other part of the string.
        let sourceBudget = MatchBudget()
        let mapped = index.Redact(raw.Substring(1, raw.Length - 2), sourceBudget)
        if sourceBudget.Total == 0 {
            return
        }
        if safe != decoded {
            try {
                using let document = JsonDocument.Parse("\"" + mapped + "\"")
                if document.RootElement.GetString() == safe {
                    return
                }
            } catch (e Exception) when (e is JsonException or ArgumentException) {
                // A source match can cut through an escape or surrogate pair.
            }
        }
        throw RedactionLimitException()
    }

    private func StringValue(text string, depth int32, budget MatchBudget, proxyValue bool = false) string {
        var i = 0
        while i < text.Length && char.IsWhiteSpace(text[i]) {
            i++
        }
        if i < text.Length && (text[i] == '{' || text[i] == '[' || text[i] == '"') {
            try {
                var options = JsonDocumentOptions()
                options.MaxDepth = JsonDepthLimit
                using let nested = JsonDocument.Parse(text, options)
                if depth >= 8 || index.SpansJsonSyntax(text) {
                    throw RedactionLimitException()
                }
                let rawMatch = index.HasMatch(text)
                let before = budget.Total
                let safe = Encode(nested.RootElement, depth + 1, budget, proxyValue)
                if before == budget.Total {
                    if rawMatch {
                        throw RedactionLimitException()
                    }
                    return text
                }
                if index.HasMatch(safe) {
                    throw RedactionLimitException()
                }
                return safe
            } catch (JsonException) {
                // An ordinary log line can start with a bracket or quote.
                // But a depth failure must not bypass decoded inspection.
                if ExceedsJsonDepth(text, i) {
                    throw RedactionLimitException()
                }
            }
        }
        return if logFields { LogValue(text, budget, proxyValue) } else { index.Redact(text, budget) }
    }

    private func LogValue(text string, budget MatchBudget, proxyValue bool) string {
        let pass = RedactionPass()
        if !proxyValue || string.IsNullOrWhiteSpace(text) {
            return pass.Run(index, text, text.Length, budget, proxyText: text)
        }
        let leading = text.Length - text.TrimStart().Length
        let trimmed = text.Trim()
        let normalized = EnvironmentKnobRegistry.NormalizeProxyUrl(trimmed)
        let schemeLength = normalized.Length - trimmed.Length
        // Map proxy matches past the synthetic scheme so the union is
        // rendered against the original text.
        let masked = pass.Run(index, text, text.Length, budget, proxyText: normalized, proxyOffset: leading - schemeLength)
        let result = normalized.Substring(0, schemeLength) + masked.Trim()
        return if result == masked { result } else { index.Redact(result, budget) }
    }

    private func ExceedsJsonDepth(text string, start int32) bool {
        var depth = 0
        var quoted = false
        var escaped = false
        for i in start ... text.Length {
            let c = text[i]
            if quoted {
                if c == '"' && !escaped {
                    quoted = false
                }
                escaped = c == '\\' && !escaped
            } else if c == '"' {
                quoted = true
            } else if c == '{' || c == '[' {
                depth++
                if depth > JsonDepthLimit {
                    return true
                }
            } else if c == '}' || c == ']' {
                depth--
            }
        }
        return false
    }
}
