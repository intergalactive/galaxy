package Spike.S2.Json

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.Json.Nodes

public data class FidelityInspectionResult(
    PropertyOrder []string,
    KeyStates Dictionary[string, string],
    ExactInt64String string?,
    ExactInt64NodeRoundTrip string?,
    ExactUInt64String string?,
    ExactUInt64NodeRoundTrip string?,
    RoundTrippedUtf8 []uint8
)

// Reflection-free JSON fidelity codec operating through JsonNode / JsonObject / JsonDocument.
// Preserves:
//   1. Exact property order at every object nesting level.
//   2. Missing keys vs explicit null values.
//   3. Exact int64 (-2^63) and uint64 (2^64 - 1) integers without float64 loss.
//   4. Lone UTF-16 surrogate escapes ("\ud800") without throwing in JsonReaderHelper.TryUnescape.
public shared class JsonFidelityCodec {
    private let relaxedWriterOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }

    public func RoundTripUtf8(rawJsonUtf8 ReadOnlySpan[uint8]) []uint8 {
        let node = JsonNode.Parse(rawJsonUtf8)
        return WriteNodeToUtf8Bytes(node)
    }

    public func WriteNodeToUtf8Bytes(node JsonNode?) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, relaxedWriterOptions)
        WriteNode(writer, node)
        writer.Flush()
        return ms.ToArray()
    }

    public func InspectObject(
        rawJsonUtf8 ReadOnlySpan[uint8],
        checkKeys []string,
        int64Key string?,
        uint64Key string?
    ) FidelityInspectionResult {
        let parsed = JsonNode.Parse(rawJsonUtf8)
        if parsed is not JsonObject obj {
            throw JsonException("Expected a JSON object for fidelity inspection.")
        }

        let order = List[string]()
        for kv in obj {
            order.Add(kv.Key)
        }

        let states = Dictionary[string, string](StringComparer.Ordinal)
        for key in checkKeys {
            if !obj.ContainsKey(key) {
                states[key] = "missing"
            } else if obj[key] == nil {
                states[key] = "null"
            } else {
                states[key] = "present"
            }
        }

        var exactInt64Str string? = nil
        var exactInt64NodeRt string? = nil
        if let iKey = int64Key {
            if obj.ContainsKey(iKey) && obj[iKey] is JsonValue iVal && iVal.TryGetValue[JsonElement](out let iElem) {
                if iElem.TryGetInt64(out let parsedInt64) {
                    exactInt64Str = parsedInt64.ToString(CultureInfo.InvariantCulture)
                    // Also verify programmatic JsonValue.Create(int64) -> UTF-8 JSON round-trip.
                    let createdNode = JsonValue.Create(parsedInt64)
                    exactInt64NodeRt = Encoding.UTF8.GetString(WriteNodeToUtf8Bytes(createdNode))
                }
            }
        }

        var exactUInt64Str string? = nil
        var exactUInt64NodeRt string? = nil
        if let uKey = uint64Key {
            if obj.ContainsKey(uKey) && obj[uKey] is JsonValue uVal && uVal.TryGetValue[JsonElement](out let uElem) {
                if uElem.TryGetUInt64(out let parsedUInt64) {
                    exactUInt64Str = parsedUInt64.ToString(CultureInfo.InvariantCulture)
                    // Also verify programmatic JsonValue.Create(uint64) -> UTF-8 JSON round-trip.
                    let createdNode = JsonValue.Create(parsedUInt64)
                    exactUInt64NodeRt = Encoding.UTF8.GetString(WriteNodeToUtf8Bytes(createdNode))
                }
            }
        }

        let roundTripped = WriteNodeToUtf8Bytes(obj)
        return FidelityInspectionResult(
            order.ToArray(),
            states,
            exactInt64Str,
            exactInt64NodeRt,
            exactUInt64Str,
            exactUInt64NodeRt,
            roundTripped
        )
    }

    public func WriteNode(writer Utf8JsonWriter, node JsonNode?) {
        if node == nil {
            writer.WriteNullValue()
            return
        }

        if node is JsonObject obj {
            writer.WriteStartObject()
            for kv in obj {
                writer.WritePropertyName(kv.Key)
                WriteNode(writer, kv.Value)
            }
            writer.WriteEndObject()
            return
        }

        if node is JsonArray arr {
            writer.WriteStartArray()
            for item in arr {
                WriteNode(writer, item)
            }
            writer.WriteEndArray()
            return
        }

        if node is JsonValue val {
            WriteValue(writer, val)
            return
        }

        node.WriteTo(writer)
    }

    private func WriteValue(writer Utf8JsonWriter, val JsonValue) {
        if val.TryGetValue[JsonElement](out let elem) {
            WriteJsonElement(writer, elem)
            return
        }
        if val.TryGetValue[int64](out let i64) {
            writer.WriteNumberValue(i64)
            return
        }
        if val.TryGetValue[uint64](out let u64) {
            writer.WriteNumberValue(u64)
            return
        }
        if val.TryGetValue[int32](out let i32) {
            writer.WriteNumberValue(i32)
            return
        }
        if val.TryGetValue[uint32](out let u32) {
            writer.WriteNumberValue(u32)
            return
        }
        if val.TryGetValue[float64](out let f64) {
            writer.WriteNumberValue(f64)
            return
        }
        if val.TryGetValue[bool](out let b) {
            writer.WriteBooleanValue(b)
            return
        }
        if val.TryGetValue[string](out let str) {
            WriteStringWithLoneSurrogateSupport(writer, str)
            return
        }

        val.WriteTo(writer)
    }

    public func RoundTripDocumentUtf8(rawJsonUtf8 ReadOnlyMemory[uint8]) []uint8 {
        using let doc = JsonDocument.Parse(rawJsonUtf8)
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, relaxedWriterOptions)
        WriteJsonElement(writer, doc.RootElement)
        writer.Flush()
        return ms.ToArray()
    }

    public func WriteJsonElement(writer Utf8JsonWriter, elem JsonElement) {
        switch elem.ValueKind {
            case JsonValueKind.Number {
                // Emit exact raw JSON numeric token so int64.MinValue and uint64.MaxValue
                // (and arbitrary JSON numeric tokens) round-trip without float64 coercion.
                writer.WriteRawValue(elem.GetRawText(), true)
            }
            case JsonValueKind.String {
                let raw = elem.GetRawText()
                if ContainsLoneSurrogateEscape(raw) {
                    // JsonDocument.WriteTo / JsonElement.GetString throw InvalidOperationException
                    // ("Cannot read incomplete UTF-16 JSON text as string with missing low surrogate")
                    // on unpaired \uD800-\uDFFF escapes; emit the validated raw JSON string literal.
                    writer.WriteRawValue(raw, true)
                } else {
                    elem.WriteTo(writer)
                }
            }
            case JsonValueKind.Object {
                writer.WriteStartObject()
                for prop in elem.EnumerateObject() {
                    writer.WritePropertyName(prop.Name)
                    WriteJsonElement(writer, prop.Value)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                writer.WriteStartArray()
                for item in elem.EnumerateArray() {
                    WriteJsonElement(writer, item)
                }
                writer.WriteEndArray()
            }
            default {
                elem.WriteTo(writer)
            }
        }
    }

    // Detects unpaired UTF-16 surrogate escapes (\uD800..\uDFFF) inside a raw JSON string literal.
    // Escaped backslashes (\\ud800) and valid surrogate pairs (\uD83D\uDE00) return false.
    public func ContainsLoneSurrogateEscape(rawJsonString string) bool {
        let len = rawJsonString.Length
        if len < 8 {
            return false
        }
        var i = 1
        let end = len - 1
        while i < end {
            let ch = rawJsonString[i]
            if ch != '\\' {
                i += 1
                continue
            }
            if i + 1 >= end {
                break
            }
            let next = rawJsonString[i + 1]
            if next != 'u' {
                // Skip escaped character (including '\\', '\"', '\n', etc.).
                i += 2
                continue
            }
            if i + 6 <= end && TryParseHex4(rawJsonString, i + 2, out let codeUnit) {
                if codeUnit >= 0xD800 && codeUnit <= 0xDBFF {
                    // High surrogate: valid only if immediately followed by \uDC00..\uDFFF.
                    if i + 12 <= end &&
                       rawJsonString[i + 6] == '\\' &&
                       rawJsonString[i + 7] == 'u' &&
                       TryParseHex4(rawJsonString, i + 8, out let lowUnit) &&
                       lowUnit >= 0xDC00 &&
                       lowUnit <= 0xDFFF {
                        i += 12
                        continue
                    }
                    return true
                }
                if codeUnit >= 0xDC00 && codeUnit <= 0xDFFF {
                    // Unpaired low surrogate.
                    return true
                }
                i += 6
                continue
            }
            i += 2
        }
        return false
    }

    private func TryParseHex4(s string, start int32, out value int32) bool {
        value = 0
        var acc int32 = 0
        for offset in 0 ... 4 {
            let c = s[start + offset]
            var digit int32 = -1
            if c >= '0' && c <= '9' {
                digit = int32(c) - int32('0')
            } else if c >= 'a' && c <= 'f' {
                digit = int32(c) - int32('a') + 10
            } else if c >= 'A' && c <= 'F' {
                digit = int32(c) - int32('A') + 10
            } else {
                return false
            }
            acc = (acc << 4) | digit
        }
        value = acc
        return true
    }

    private func WriteStringWithLoneSurrogateSupport(writer Utf8JsonWriter, value string) {
        if !ContainsUnpairedUtf16Surrogate(value) {
            writer.WriteStringValue(value)
            return
        }

        let sb = StringBuilder(value.Length + 8)
        let _ = sb.Append('"')
        var i = 0
        while i < value.Length {
            let ch = value[i]
            if char.IsHighSurrogate(ch) {
                if i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]) {
                    let _ = sb.Append(ch)
                    let _ = sb.Append(value[i + 1])
                    i += 2
                    continue
                }
                let hex = int32(ch).ToString("X4", CultureInfo.InvariantCulture)
                let _ = sb.Append("\\u")
                let _ = sb.Append(hex)
                i += 1
                continue
            }
            if char.IsLowSurrogate(ch) {
                let hex = int32(ch).ToString("X4", CultureInfo.InvariantCulture)
                let _ = sb.Append("\\u")
                let _ = sb.Append(hex)
                i += 1
                continue
            }
            switch ch {
                case '"' { let _ = sb.Append("\\\"") }
                case '\\' { let _ = sb.Append("\\\\") }
                case '\b' { let _ = sb.Append("\\b") }
                case '\f' { let _ = sb.Append("\\f") }
                case '\n' { let _ = sb.Append("\\n") }
                case '\r' { let _ = sb.Append("\\r") }
                case '\t' { let _ = sb.Append("\\t") }
                default {
                    if int32(ch) < 0x20 {
                        let hex = int32(ch).ToString("X4", CultureInfo.InvariantCulture)
                        let _ = sb.Append("\\u")
                        let _ = sb.Append(hex)
                    } else {
                        let _ = sb.Append(ch)
                    }
                }
            }
            i += 1
        }
        let _ = sb.Append('"')
        writer.WriteRawValue(sb.ToString(), true)
    }

    private func ContainsUnpairedUtf16Surrogate(value string) bool {
        var i = 0
        while i < value.Length {
            let ch = value[i]
            if char.IsHighSurrogate(ch) {
                if i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]) {
                    i += 2
                    continue
                }
                return true
            }
            if char.IsLowSurrogate(ch) {
                return true
            }
            i += 1
        }
        return false
    }
}
