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

// Reflection-free JSON fidelity codec operating through JsonNode / JsonObject / JsonDocument / Utf8JsonReader.
// Preserves:
//   1. Exact property order at every object nesting level.
//   2. Missing keys vs explicit null values.
//   3. Exact int64 (-2^63) and uint64 (2^64 - 1) integers without float64 loss.
//   4. Lone UTF-16 surrogate escapes ("\ud800") in BOTH values AND property names
//      without throwing in JsonReaderHelper.TryUnescape.
public shared class JsonFidelityCodec {
    private let relaxedWriterOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }

    public func RoundTripUtf8(rawJsonUtf8 ReadOnlySpan[uint8]) []uint8 {
        if HasLoneSurrogatePropertyName(rawJsonUtf8) {
            return WriteRawTokenStreamToUtf8(rawJsonUtf8)
        }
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
        if HasLoneSurrogatePropertyName(rawJsonUtf8) {
            return InspectObjectViaUtf8Reader(rawJsonUtf8, checkKeys, int64Key, uint64Key)
        }

        let parsed = JsonNode.Parse(rawJsonUtf8)
        if parsed is not JsonObject obj {
            throw InvalidRpcParamsException("Expected a JSON object for fidelity inspection.")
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
                if iElem.ValueKind == JsonValueKind.Number && iElem.TryGetInt64(out let parsedInt64) {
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
                if uElem.ValueKind == JsonValueKind.Number && uElem.TryGetUInt64(out let parsedUInt64) {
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

    private func InspectObjectViaUtf8Reader(
        rawJsonUtf8 ReadOnlySpan[uint8],
        checkKeys []string,
        int64Key string?,
        uint64Key string?
    ) FidelityInspectionResult {
        var reader = Utf8JsonReader(rawJsonUtf8)
        if !reader.Read() || reader.TokenType != JsonTokenType.StartObject {
            throw InvalidRpcParamsException("Expected a JSON object for fidelity inspection.")
        }

        let order = List[string]()
        let seenStates = Dictionary[string, string](StringComparer.Ordinal)
        var exactInt64Str string? = nil
        var exactInt64NodeRt string? = nil
        var exactUInt64Str string? = nil
        var exactUInt64NodeRt string? = nil

        while reader.Read() && reader.TokenType != JsonTokenType.EndObject {
            if reader.TokenType != JsonTokenType.PropertyName {
                throw JsonException("Expected JSON property name.")
            }
            let key = DecodeReaderStringToken(reader)
            order.Add(key)

            if !reader.Read() {
                throw JsonException("Unexpected end of JSON while reading value for property.")
            }

            if reader.TokenType == JsonTokenType.Null {
                seenStates[key] = "null"
            } else {
                seenStates[key] = "present"
            }

            if let iKey = int64Key {
                if string.Equals(key, iKey, StringComparison.Ordinal) {
                    if reader.TokenType == JsonTokenType.Number && reader.TryGetInt64(out let parsedInt64) {
                        exactInt64Str = parsedInt64.ToString(CultureInfo.InvariantCulture)
                        let createdNode = JsonValue.Create(parsedInt64)
                        exactInt64NodeRt = Encoding.UTF8.GetString(WriteNodeToUtf8Bytes(createdNode))
                    } else {
                        exactInt64Str = nil
                        exactInt64NodeRt = nil
                    }
                }
            }

            if let uKey = uint64Key {
                if string.Equals(key, uKey, StringComparison.Ordinal) {
                    if reader.TokenType == JsonTokenType.Number && reader.TryGetUInt64(out let parsedUInt64) {
                        exactUInt64Str = parsedUInt64.ToString(CultureInfo.InvariantCulture)
                        let createdNode = JsonValue.Create(parsedUInt64)
                        exactUInt64NodeRt = Encoding.UTF8.GetString(WriteNodeToUtf8Bytes(createdNode))
                    } else {
                        exactUInt64Str = nil
                        exactUInt64NodeRt = nil
                    }
                }
            }

            if reader.TokenType == JsonTokenType.StartObject || reader.TokenType == JsonTokenType.StartArray {
                reader.Skip()
            }
        }

        let states = Dictionary[string, string](StringComparer.Ordinal)
        for key in checkKeys {
            if seenStates.TryGetValue(key, out let state) {
                states[key] = state
            } else {
                states[key] = "missing"
            }
        }

        let roundTripped = WriteRawTokenStreamToUtf8(rawJsonUtf8)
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
            // Utf8JsonWriter has no raw property-name API. Buffer only objects whose
            // programmatic keys would otherwise be normalized to U+FFFD.
            for kv in obj {
                if ContainsUnpairedUtf16Surrogate(kv.Key) {
                    let encoded = WriteKeyedObjectUtf8[JsonNode?](obj, WriteNodeToUtf8Bytes)
                    writer.WriteRawValue(ReadOnlySpan[uint8](encoded), true)
                    return
                }
            }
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
        if HasLoneSurrogatePropertyName(rawJsonUtf8.Span) {
            return WriteRawTokenStreamToUtf8(rawJsonUtf8.Span)
        }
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
                let rawUtf8 = Encoding.UTF8.GetBytes(elem.GetRawText())
                if HasLoneSurrogatePropertyName(ReadOnlySpan[uint8](rawUtf8)) {
                    let rewritten = WriteRawTokenStreamToUtf8(ReadOnlySpan[uint8](rawUtf8))
                    writer.WriteRawValue(ReadOnlySpan[uint8](rewritten), true)
                    return
                }
                writer.WriteStartObject()
                for prop in elem.EnumerateObject() {
                    writer.WritePropertyName(prop.Name)
                    WriteJsonElement(writer, prop.Value)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                let rawUtf8 = Encoding.UTF8.GetBytes(elem.GetRawText())
                if HasLoneSurrogatePropertyName(ReadOnlySpan[uint8](rawUtf8)) {
                    let rewritten = WriteRawTokenStreamToUtf8(ReadOnlySpan[uint8](rawUtf8))
                    writer.WriteRawValue(ReadOnlySpan[uint8](rewritten), true)
                    return
                }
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

    // Scans a JSON payload with Utf8JsonReader to detect whether any PropertyName token
    // contains an unpaired UTF-16 surrogate escape (\uD800..\uDFFF).
    public func HasLoneSurrogatePropertyName(rawJsonUtf8 ReadOnlySpan[uint8]) bool {
        var reader = Utf8JsonReader(rawJsonUtf8)
        while reader.Read() {
            if reader.TokenType == JsonTokenType.PropertyName &&
               reader.ValueIsEscaped &&
               ContainsLoneSurrogateEscapeUnquoted(reader.ValueSpan) {
                return true
            }
        }
        return false
    }

    // Emits a UTF-8 JSON payload directly from Utf8JsonReader tokens so lone-surrogate
    // property names, lone-surrogate string values, property order, null vs missing,
    // and exact 64-bit numeric literals all round-trip losslessly.
    public func WriteRawTokenStreamToUtf8(rawJsonUtf8 ReadOnlySpan[uint8]) []uint8 {
        var reader = Utf8JsonReader(rawJsonUtf8)
        using let ms = MemoryStream(rawJsonUtf8.Length)
        let containerIsObject = List[bool]()
        let containerHasElements = List[bool]()
        var expectingPropertyValue = false

        while reader.Read() {
            let token = reader.TokenType
            if token == JsonTokenType.EndObject || token == JsonTokenType.EndArray {
                let closeByte = if token == JsonTokenType.EndObject { uint8('}') } else { uint8(']') }
                ms.WriteByte(closeByte)
                let lastIdx = containerIsObject.Count - 1
                containerIsObject.RemoveAt(lastIdx)
                containerHasElements.RemoveAt(lastIdx)
                if containerHasElements.Count > 0 {
                    containerHasElements[containerHasElements.Count - 1] = true
                }
                expectingPropertyValue = false
                continue
            }

            if token == JsonTokenType.PropertyName {
                let topIdx = containerHasElements.Count - 1
                if containerHasElements[topIdx] {
                    ms.WriteByte(uint8(','))
                }
                containerHasElements[topIdx] = true

                WriteRawOrEncodedStringToken(ms, reader)
                ms.WriteByte(uint8(':'))
                expectingPropertyValue = true
                continue
            }

            if !expectingPropertyValue && containerHasElements.Count > 0 {
                let topIdx = containerHasElements.Count - 1
                if !containerIsObject[topIdx] {
                    if containerHasElements[topIdx] {
                        ms.WriteByte(uint8(','))
                    }
                    containerHasElements[topIdx] = true
                }
            }
            expectingPropertyValue = false

            switch token {
                case JsonTokenType.StartObject {
                    ms.WriteByte(uint8('{'))
                    containerIsObject.Add(true)
                    containerHasElements.Add(false)
                }
                case JsonTokenType.StartArray {
                    ms.WriteByte(uint8('['))
                    containerIsObject.Add(false)
                    containerHasElements.Add(false)
                }
                case JsonTokenType.String {
                    WriteRawOrEncodedStringToken(ms, reader)
                }
                case JsonTokenType.Number {
                    WriteSpanToStream(ms, reader.ValueSpan)
                }
                case JsonTokenType.True {
                    WriteAscii(ms, "true")
                }
                case JsonTokenType.False {
                    WriteAscii(ms, "false")
                }
                case JsonTokenType.Null {
                    WriteAscii(ms, "null")
                }
                default { }
            }
        }

        return ms.ToArray()
    }

    private func WriteRawOrEncodedStringToken(ms MemoryStream, reader Utf8JsonReader) {
        if reader.ValueIsEscaped && ContainsLoneSurrogateEscapeUnquoted(reader.ValueSpan) {
            ms.WriteByte(uint8('"'))
            WriteSpanToStream(ms, reader.ValueSpan)
            ms.WriteByte(uint8('"'))
            return
        }

        let str = reader.GetString() ?? ""
        using let tmp = MemoryStream()
        using let w = Utf8JsonWriter(tmp, relaxedWriterOptions)
        w.WriteStringValue(str)
        w.Flush()
        let encoded = tmp.ToArray()
        ms.Write(encoded, 0, encoded.Length)
    }

    private func WriteSpanToStream(ms MemoryStream, span ReadOnlySpan[uint8]) {
        if span.Length == 0 {
            return
        }
        let buf = span.ToArray()
        ms.Write(buf, 0, buf.Length)
    }

    private func WriteAscii(ms MemoryStream, text string) {
        for i in 0 ... text.Length {
            ms.WriteByte(uint8(text[i]))
        }
    }

    public func UnescapeJsonStringElement(elem JsonElement) string {
        if elem.ValueKind != JsonValueKind.String {
            throw InvalidRpcParamsException("Expected JSON string element.")
        }
        let raw = elem.GetRawText()
        if !ContainsLoneSurrogateEscape(raw) {
            return elem.GetString() ?? ""
        }
        let rawUtf8 = Encoding.UTF8.GetBytes(raw)
        return UnescapeJsonUtf8StringToUtf16(ReadOnlySpan[uint8](rawUtf8, 1, rawUtf8.Length - 2))
    }

    private func DecodeReaderStringToken(reader Utf8JsonReader) string {
        if !reader.ValueIsEscaped || !ContainsLoneSurrogateEscapeUnquoted(reader.ValueSpan) {
            return reader.GetString() ?? ""
        }
        return UnescapeJsonUtf8StringToUtf16(reader.ValueSpan)
    }

    // Decodes raw unquoted UTF-8 JSON string bytes into a .NET UTF-16 string,
    // mapping lone \uD800..\uDFFF escapes directly to unpaired UTF-16 chars.
    public func UnescapeJsonUtf8StringToUtf16(rawUnquoted ReadOnlySpan[uint8]) string {
        let len = rawUnquoted.Length
        let sb = StringBuilder(len)
        var i = 0
        while i < len {
            let b = rawUnquoted[i]
            if b >= uint8(0x80) {
                let runStart = i
                i += 1
                while i < len && rawUnquoted[i] >= uint8(0x80) {
                    i += 1
                }
                let slice = rawUnquoted.Slice(runStart, i - runStart)
                let _ = sb.Append(Encoding.UTF8.GetString(slice))
                continue
            }
            if b != uint8('\\') {
                let _ = sb.Append(char(b))
                i += 1
                continue
            }
            if i + 1 >= len {
                throw JsonException("Truncated escape sequence in JSON string.")
            }
            let esc = char(rawUnquoted[i + 1])
            switch esc {
                case '"' {
                    let _ = sb.Append('"')
                    i += 2
                }
                case '\\' {
                    let _ = sb.Append('\\')
                    i += 2
                }
                case '/' {
                    let _ = sb.Append('/')
                    i += 2
                }
                case 'b' {
                    let _ = sb.Append('\b')
                    i += 2
                }
                case 'f' {
                    let _ = sb.Append('\f')
                    i += 2
                }
                case 'n' {
                    let _ = sb.Append('\n')
                    i += 2
                }
                case 'r' {
                    let _ = sb.Append('\r')
                    i += 2
                }
                case 't' {
                    let _ = sb.Append('\t')
                    i += 2
                }
                case 'u' {
                    if i + 6 > len || !TryParseHex4Bytes(rawUnquoted, i + 2, out let codeUnit) {
                        throw JsonException("Invalid \\uXXXX escape sequence in JSON string.")
                    }
                    let _ = sb.Append(char(codeUnit))
                    i += 6
                }
                default {
                    throw JsonException("Unsupported escape sequence '\\$esc' in JSON string.")
                }
            }
        }
        return sb.ToString()
    }

    // Detects unpaired UTF-16 surrogate escapes (\uD800..\uDFFF) inside unquoted UTF-8 JSON string bytes.
    // Escaped backslashes (\\ud800) and valid surrogate pairs (\uD83D\uDE00) return false.
    public func ContainsLoneSurrogateEscapeUnquoted(rawUnquoted ReadOnlySpan[uint8]) bool {
        let len = rawUnquoted.Length
        if len < 6 {
            return false
        }
        var i = 0
        while i < len {
            if rawUnquoted[i] != uint8('\\') {
                i += 1
                continue
            }
            if i + 1 >= len {
                break
            }
            if rawUnquoted[i + 1] != uint8('u') {
                i += 2
                continue
            }
            if i + 6 <= len && TryParseHex4Bytes(rawUnquoted, i + 2, out let codeUnit) {
                if codeUnit >= 0xD800 && codeUnit <= 0xDBFF {
                    if i + 12 <= len &&
                       rawUnquoted[i + 6] == uint8('\\') &&
                       rawUnquoted[i + 7] == uint8('u') &&
                       TryParseHex4Bytes(rawUnquoted, i + 8, out let lowUnit) &&
                       lowUnit >= 0xDC00 &&
                       lowUnit <= 0xDFFF {
                        i += 12
                        continue
                    }
                    return true
                }
                if codeUnit >= 0xDC00 && codeUnit <= 0xDFFF {
                    return true
                }
                i += 6
                continue
            }
            i += 2
        }
        return false
    }

    // Detects unpaired UTF-16 surrogate escapes (\uD800..\uDFFF) inside a quoted raw JSON string literal.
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
                i += 2
                continue
            }
            if i + 6 <= end && TryParseHex4(rawJsonString, i + 2, out let codeUnit) {
                if codeUnit >= 0xD800 && codeUnit <= 0xDBFF {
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
                    return true
                }
                i += 6
                continue
            }
            i += 2
        }
        return false
    }

    private func TryParseHex4Bytes(bytes ReadOnlySpan[uint8], start int32, out value int32) bool {
        value = 0
        var acc int32 = 0
        for offset in 0 ... 4 {
            let b = bytes[start + offset]
            var digit int32 = -1
            if b >= uint8('0') && b <= uint8('9') {
                digit = int32(b) - int32('0')
            } else if b >= uint8('a') && b <= uint8('f') {
                digit = int32(b) - int32('a') + 10
            } else if b >= uint8('A') && b <= uint8('F') {
                digit = int32(b) - int32('A') + 10
            } else {
                return false
            }
            acc = (acc << 4) | digit
        }
        value = acc
        return true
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

    public func WriteStringKeyedObjectUtf8(entries Dictionary[string, string]) []uint8 {
        return WriteKeyedObjectUtf8[string](entries, EncodeStringLiteralUtf8)
    }

    private func WriteKeyedObjectUtf8[T](
        entries IEnumerable[KeyValuePair[string, T]],
        encodeValue Func[T, []uint8]
    ) []uint8 {
        using let ms = MemoryStream()
        ms.WriteByte(uint8('{'))
        var first = true
        for kv in entries {
            if !first {
                ms.WriteByte(uint8(','))
            }
            first = false
            let keyLiteral = EncodeStringLiteralUtf8(kv.Key)
            ms.Write(keyLiteral, 0, keyLiteral.Length)
            ms.WriteByte(uint8(':'))
            let valLiteral = encodeValue(kv.Value)
            ms.Write(valLiteral, 0, valLiteral.Length)
        }
        ms.WriteByte(uint8('}'))
        return ms.ToArray()
    }

    private func EncodeStringLiteralUtf8(value string) []uint8 {
        if ContainsUnpairedUtf16Surrogate(value) {
            return Encoding.UTF8.GetBytes(FormatJsonStringLiteralWithLoneSurrogates(value))
        }
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, relaxedWriterOptions)
        writer.WriteStringValue(value)
        writer.Flush()
        return ms.ToArray()
    }

    public func WriteStringWithLoneSurrogateSupport(writer Utf8JsonWriter, value string) {
        if !ContainsUnpairedUtf16Surrogate(value) {
            writer.WriteStringValue(value)
            return
        }
        writer.WriteRawValue(FormatJsonStringLiteralWithLoneSurrogates(value), true)
    }

    private func FormatJsonStringLiteralWithLoneSurrogates(value string) string {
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
        return sb.ToString()
    }

    public func ContainsUnpairedUtf16Surrogate(value string) bool {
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
