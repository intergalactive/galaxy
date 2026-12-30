package Galaxy.Base.Redaction

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Shared
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text
import System.Text.Json

internal class RedactionLimitException : Exception {}
internal class LogFieldSizeException : Exception {}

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
    private const MaxEmbeddedDocuments int32 = 8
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

    internal func Redact(element JsonElement) string -> Encode(element, 0, nil)

    internal func TryRedactLogFields(element JsonElement, maxBytes int32, maxScalarBytes int32,
                                     out fields JsonElement) bool {
        fields = default(JsonElement)
        let output = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(output)
        try {
            Write(writer, element, 0, nil, nil, maxBytes: maxBytes, maxScalarBytes: maxScalarBytes)
        } catch (LogFieldSizeException) {
            return false
        }
        writer.Flush()
        fields = JsonElement.Parse(output.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        return true
    }

    internal func RedactStructure(element JsonElement, trustedRootValue string?) ReadOnlyMemory[byte] {
        let output = ArrayBufferWriter[byte]()
        WriteStructure(output, element, trustedRootValue: trustedRootValue)
        return output.WrittenMemory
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
                       proxyValue bool = false, maxBytes int32? = nil, maxScalarBytes int32 = 0) {
        if maxBytes != nil && element.ValueKind is not (JsonValueKind.Object or JsonValueKind.Array) &&
            JsonMarshal.GetRawUtf8Value(element).Length > maxScalarBytes {
            throw LogFieldSizeException()
        }
        switch element.ValueKind {
            case JsonValueKind.Object {
                writer.WriteStartObject()
                CheckLogBytes(writer, maxBytes)
                for field in element.EnumerateObject() {
                    if maxBytes != nil && JsonMarshal.GetRawUtf8PropertyName(field).Length > maxScalarBytes {
                        throw LogFieldSizeException()
                    }
                    let original = field.Name
                    if logFields && !preserveStructure {
                        let name = SafeName(original, budget ?? MatchBudget())
                        writer.WritePropertyName(name)
                    } else {
                        writer.WritePropertyName(original)
                    }
                    CheckLogBytes(writer, maxBytes)
                    var child string? = nil
                    if let parent = path {
                        child = parent + "/" + original.Replace("~", "~0").Replace("/", "~1")
                    }
                    let proxy = logFields && ProxyLogRedaction.IsProxyField(original)
                    Write(writer, field.Value, depth, budget, child, proxy, maxBytes, maxScalarBytes)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                writer.WriteStartArray()
                CheckLogBytes(writer, maxBytes)
                var i = 0
                for item in element.EnumerateArray() {
                    var child string? = nil
                    if let parent = path {
                        child = parent + "/" + i.ToString(CultureInfo.InvariantCulture)
                    }
                    Write(writer, item, depth, budget, child, proxyValue, maxBytes, maxScalarBytes)
                    i++
                }
                writer.WriteEndArray()
            }
            case JsonValueKind.String {
                if path != nil && binaryPaths.Contains(path) {
                    element.WriteTo(writer)
                } else if let sharedBudget = budget {
                    writer.WriteStringValue(EncodeString(element, depth, sharedBudget, proxyValue))
                } else {
                    writer.WriteStringValue(EncodeOuterString(element, depth, proxyValue))
                }
            }
            case JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null {
                if logFields && !preserveStructure && index.HasMatch(element.GetRawText()) {
                    writer.WriteStringValue(RedactionFilter.Marker)
                } else {
                    element.WriteTo(writer)
                }
            }
            default { element.WriteTo(writer) }
        }
        CheckLogBytes(writer, maxBytes)
    }

    private func CheckLogBytes(writer Utf8JsonWriter, maxBytes int32?) {
        if let limit = maxBytes {
            if writer.BytesCommitted + writer.BytesPending > limit { throw LogFieldSizeException() }
        }
    }

    private func WriteStructure(output ArrayBufferWriter[byte], element JsonElement, nesting int32 = 0,
                                proxyValue bool = false, trustedRootValue string? = nil) {
        // Utf8JsonWriter cannot emit opaque property names. Write delimiters
        // directly so every child writes into the same buffer.
        if nesting >= Limits.MaxJsonNestingDepth && (element.ValueKind is JsonValueKind.Object or JsonValueKind.Array) {
            throw JsonException("JSON structure exceeds the redaction nesting limit.")
        }
        switch element.ValueKind {
            case JsonValueKind.Object {
                WriteByte(output, uint8('{'))
                var separator = false
                for field in element.EnumerateObject() {
                    if separator { WriteByte(output, uint8(',')) }
                    let name = WriteStructuralName(output, field)
                    WriteByte(output, uint8(':'))
                    if trustedRootValue != nil && name == trustedRootValue {
                        output.Write(JsonMarshal.GetRawUtf8Value(field.Value))
                    } else {
                        WriteStructure(output, field.Value, nesting + 1,
                            name != nil && logFields && ProxyLogRedaction.IsProxyField(name))
                    }
                    separator = true
                }
                WriteByte(output, uint8('}'))
            }
            case JsonValueKind.Array {
                WriteByte(output, uint8('['))
                var separator = false
                for item in element.EnumerateArray() {
                    if separator { WriteByte(output, uint8(',')) }
                    WriteStructure(output, item, nesting + 1, proxyValue)
                    separator = true
                }
                WriteByte(output, uint8(']'))
            }
            case JsonValueKind.String {
                let encoded = EncodeOuterString(element, 0, proxyValue)
                WriteQuoted(output, encoded.EncodedUtf8Bytes)
            }
            default {
                RequireSafeStructuralText(element.GetRawText())
                output.Write(JsonMarshal.GetRawUtf8Value(element))
            }
        }
    }

    private func ReadName(field JsonProperty) string? {
        try { return field.Name }
        catch (InvalidOperationException) { return nil }
    }

    private func WriteStructuralName(output ArrayBufferWriter[byte], field JsonProperty) string? {
        let name = ReadName(field)
        if name != nil {
            RequireSafeStructuralText(name)
            let encoded = JsonEncodedText.Encode(name)
            let serialized = encoded.ToString()
            if serialized != name { RequireSafeStructuralText(serialized) }
            WriteQuoted(output, encoded.EncodedUtf8Bytes)
        } else {
            let raw = JsonMarshal.GetRawUtf8PropertyName(field)
            let body = UTF8Encoding(false, true).GetString(raw)
            RequireSafeStructuralText(body)
            RequireSafeStructuralText(JsonStringCodeUnits.Read(JsonElement.Parse("\"" + body + "\""))!!)
            WriteQuoted(output, raw)
        }
        return name
    }

    private func WriteQuoted(output ArrayBufferWriter[byte], body ReadOnlySpan[byte]) {
        WriteByte(output, uint8('"'))
        output.Write(body)
        WriteByte(output, uint8('"'))
    }

    private func WriteByte(output ArrayBufferWriter[byte], value byte) {
        let destination = output.GetSpan(1)
        destination[0] = value
        output.Advance(1)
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

    private func EncodeOuterString(element JsonElement, depth int32, proxyValue bool) JsonEncodedText {
        // A nested failure masks its owning string, not the surrounding record.
        try {
            return EncodeString(element, depth, MatchBudget(), proxyValue)
        } catch (e Exception) when (e is RedactionLimitException or InvalidOperationException) {
            return JsonEncodedText.Encode(RedactionFilter.Marker)
        }
    }

    private func EncodeString(element JsonElement, depth int32, budget MatchBudget, proxyValue bool) JsonEncodedText {
        let decoded = element.GetString()!!
        let safe = StringValue(decoded, depth, budget, proxyValue)
        CheckOriginalBody(element.GetRawText(), decoded, safe)
        let encoded = JsonEncodedText.Encode(safe)
        let serialized = encoded.ToString()
        if serialized != safe && index.HasMatch(serialized) {
            throw RedactionLimitException()
        }
        return encoded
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
                let masked = document.RootElement.GetString()
                if masked == safe || (masked != nil && CoversDocument(decoded, masked, safe, 0)) {
                    return
                }
            } catch (e Exception) when (e is JsonException or ArgumentException) {
                // A source match can cut through an escape or surrogate pair.
            }
        }
        throw RedactionLimitException()
    }

    // An embedded document may be reserialized with different whitespace and
    // escapes. Compare the decoded documents instead: every string the source
    // scan masked must be rewritten to the same masked value, while strings
    // the source scan left alone may be masked further by the rewrite.
    private func CoversDocument(original string, masked string, safe string, rounds int32) bool {
        let options = JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}
        try {
            using let source = JsonDocument.Parse(original, options)
            using let mapped = JsonDocument.Parse(masked, options)
            using let rewrite = JsonDocument.Parse(safe, options)
            return Covers(source.RootElement, mapped.RootElement, rewrite.RootElement, rounds, 0)
        } catch (e Exception) when (e is JsonException or ArgumentException or InvalidOperationException) {
            return false
        }
    }

    private func Covers(original JsonElement, masked JsonElement, safe JsonElement, rounds int32, nesting int32) bool {
        if original.ValueKind != masked.ValueKind || nesting >= Limits.MaxJsonNestingDepth {
            return false
        }
        switch original.ValueKind {
            case JsonValueKind.Object {
                let count = original.GetPropertyCount()
                if safe.ValueKind != JsonValueKind.Object || masked.GetPropertyCount() != count ||
                    safe.GetPropertyCount() != count {
                    return false
                }
                // Walk in order so duplicate names pair with their own values.
                var left = original.EnumerateObject()
                var middle = masked.EnumerateObject()
                var right = safe.EnumerateObject()
                while left.MoveNext() && middle.MoveNext() && right.MoveNext() {
                    if !CoversText(ReadName(left.Current), ReadName(middle.Current), ReadName(right.Current), rounds) ||
                        !Covers(left.Current.Value, middle.Current.Value, right.Current.Value, rounds, nesting + 1) {
                        return false
                    }
                }
                return true
            }
            case JsonValueKind.Array {
                let count = original.GetArrayLength()
                if safe.ValueKind != JsonValueKind.Array || masked.GetArrayLength() != count ||
                    safe.GetArrayLength() != count {
                    return false
                }
                for i in 0 ... count {
                    if !Covers(original[i], masked[i], safe[i], rounds, nesting + 1) {
                        return false
                    }
                }
                return true
            }
            case JsonValueKind.String {
                if safe.ValueKind != JsonValueKind.String {
                    return JsonStringCodeUnits.Read(original) == JsonStringCodeUnits.Read(masked)
                }
                return CoversText(JsonStringCodeUnits.Read(original), JsonStringCodeUnits.Read(masked),
                    JsonStringCodeUnits.Read(safe), rounds)
            }
            default {
                let text = original.GetRawText()
                if text == masked.GetRawText() {
                    return true
                }
                return safe.ValueKind == masked.ValueKind && safe.GetRawText() == masked.GetRawText()
            }
        }
    }

    private func CoversText(original string?, masked string?, safe string?, rounds int32) bool {
        if original == nil || masked == nil || safe == nil {
            return false
        }
        if masked == original || masked == safe {
            return true
        }
        // A changed leaf can itself be an embedded document that the rewrite
        // reserialized; recurse within the embedded-document depth limit.
        return rounds + 1 < MaxEmbeddedDocuments && CoversDocument(original, masked, safe, rounds + 1)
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
                if depth >= MaxEmbeddedDocuments || index.SpansJsonSyntax(text) {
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
