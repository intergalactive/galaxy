package Galaxy.Base.Configuration

import System
import System.Collections.Generic
import System.Globalization
import System.Runtime.InteropServices
import System.Text
import System.Text.Json

internal shared class PersistenceJson {
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)

    internal func WithoutBom(raw ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] ->
        if raw.Length >= 3 && raw.Span[0] == 0xEF && raw.Span[1] == 0xBB && raw.Span[2] == 0xBF { raw.Slice(3) } else { raw }

    internal func ParseJsonc(payload ReadOnlyMemory[uint8]) JsonDocument ->
        JsonDocument.Parse(payload, JsonDocumentOptions{CommentHandling: JsonCommentHandling.Skip, AllowTrailingCommas: true})

    internal func Encode(values OrderedDictionary[string, JsonElement], settings SettingsNode? = nil,
                         preserveNumbers bool = false) []uint8 {
        let output = StringBuilder()
        WriteObject(output, values, 0, settings, preserveNumbers)
        let _ = output.Append('\n')
        return Encoding.UTF8.GetBytes(output.ToString())
    }

    internal func EncodeElement(values OrderedDictionary[string, JsonElement], settings SettingsNode? = nil) JsonElement ->
        JsonElement.Parse(Encode(values, settings))

    internal func IsTriviaOnly(input ReadOnlySpan[uint8]) bool {
        var index = 0
        while index < input.Length {
            let ch = input[index]
            if ch == 32 || ch == 9 || ch == 10 || ch == 13 {
                index += 1
            } else if ch == 47 && index + 1 < input.Length {
                let next = input[index + 1]
                index += 2
                if next == 47 {
                    while index < input.Length && input[index] != 10 && input[index] != 13 { index += 1 }
                } else if next == 42 {
                    while index + 1 < input.Length && !(input[index] == 42 && input[index + 1] == 47) { index += 1 }
                    if index + 1 >= input.Length { return false }
                    index += 2
                } else { return false }
            } else { return false }
        }
        return true
    }

    internal func CopyObject(value JsonElement) OrderedDictionary[string, JsonElement] {
        if value.ValueKind != JsonValueKind.Object { throw JsonException("Expected a JSON object.") }
        let result = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        for member in value.EnumerateObject() { result[DecodeName(member)] = member.Value }
        return result
    }

    internal func TryGetMember(value JsonElement, key string, out member JsonElement) bool {
        member = default(JsonElement)
        if value.ValueKind != JsonValueKind.Object { return false }
        // Compare code units: JsonElement's lookup can throw even on a different name.
        // Keep the last match, as TryGetProperty does for duplicate names.
        for property in value.EnumerateObject() {
            if StringComparer.Ordinal.Equals(DecodeName(property), key) { member = property.Value }
        }
        return member.ValueKind != JsonValueKind.Undefined
    }

    private func WriteObject(output StringBuilder, values OrderedDictionary[string, JsonElement], depth int32,
                             settings SettingsNode?, preserveNumbers bool) {
        let _ = output.Append('{')
        var indices SortedDictionary[uint32, KeyValuePair[string, JsonElement]]? = nil
        for member in values {
            if IsIndex(member.Key, out let index) {
                indices ??= SortedDictionary[uint32, KeyValuePair[string, JsonElement]]()
                indices.Add(index, member)
            }
        }
        var first = true
        if indices != nil {
            for member in indices.Values {
                WriteMember(output, member, depth, first, settings?.Find(member.Key), preserveNumbers)
                first = false
            }
        }
        for member in values {
            if indices != nil && IsIndex(member.Key, out let _) { continue }
            WriteMember(output, member, depth, first, settings?.Find(member.Key), preserveNumbers)
            first = false
        }
        if !first { Indent(output, depth, false) }
        let _ = output.Append('}')
    }

    private func IsIndex(key string, out index uint32) bool {
        index = 0u
        return key.Length > 0 && key[0] >= '0' && key[0] <= '9' &&
            (key.Length == 1 || key[0] != '0') && key.Length <= 10 &&
            uint32.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out index) && index != UInt32.MaxValue
    }

    private func WriteMember(output StringBuilder, member KeyValuePair[string, JsonElement], depth int32, first bool,
                             settings SettingsNode?, preserveNumbers bool) {
        Indent(output, depth + 1, !first)
        Quote(output, member.Key)
        let _ = output.Append(": ")
        WriteValue(output, member.Value, depth + 1, settings,
            preserveNumbers || settings?.Leaf?.Kind == SettingKind.RetryStatusArray)
    }

    private func WriteValue(output StringBuilder, value JsonElement, depth int32, settings SettingsNode?, preserveNumbers bool) {
        if depth > 64 { throw JsonException("The persisted object exceeds the JSON depth limit.") }
        switch value.ValueKind {
            case JsonValueKind.Object: WriteObject(output, CopyObject(value), depth, settings, preserveNumbers)
            case JsonValueKind.Array: {
                let _ = output.Append('[')
                var first = true
                for item in value.EnumerateArray() {
                    Indent(output, depth + 1, !first)
                    WriteValue(output, item, depth + 1, nil, preserveNumbers)
                    first = false
                }
                if !first { Indent(output, depth, false) }
                let _ = output.Append(']')
            }
            case JsonValueKind.String: Quote(output, DecodeString(value))
            case JsonValueKind.Number: {
                if preserveNumbers { let _ = output.Append(value.GetRawText()) }
                else { WriteNumber(output, value.GetDouble()) }
            }
            case JsonValueKind.Null: { let _ = output.Append("null") }
            case JsonValueKind.True: { let _ = output.Append("true") }
            case JsonValueKind.False: { let _ = output.Append("false") }
            default: throw JsonException("An undefined value cannot be persisted.")
        }
    }

    private func Indent(output StringBuilder, depth int32, comma bool) {
        if comma { let _ = output.Append(',') }
        let _ = output.Append('\n').Append(' ', 2 * depth)
    }

    internal func DecodeString(value JsonElement) string {
        try {
            return value.GetString()!!
        } catch (InvalidOperationException) {
            let raw = value.GetRawText()
            return DecodeEscapes(raw.AsSpan(1, raw.Length - 2))
        }
    }

    internal func DecodeName(property JsonProperty) string {
        try {
            return property.Name
        } catch (InvalidOperationException) {
            // Only escaped UTF-16 code units can be recovered; invalid UTF-8 is still malformed.
            try {
                let escaped = strictUtf8.GetString(JsonMarshal.GetRawUtf8PropertyName(property))
                return DecodeEscapes(escaped.AsSpan())
            } catch (e DecoderFallbackException) {
                throw InvalidOperationException("The JSON property name contains invalid UTF-8.", e)
            }
        }
    }

    private func DecodeEscapes(raw ReadOnlySpan[char]) string {
        let decoded = StringBuilder(raw.Length)
        var index = 0
        while index < raw.Length {
            let ch = raw[index]
            index += 1
            if ch != '\\' {
                let _ = decoded.Append(ch)
                continue
            }
            let escape = raw[index]
            index += 1
            switch escape {
                case 'u': {
                    let code = UInt16.Parse(raw.Slice(index, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture)
                    let _ = decoded.Append(char(code))
                    index += 4
                }
                case 'b': { let _ = decoded.Append('\b') }
                case 'f': { let _ = decoded.Append('\f') }
                case 'n': { let _ = decoded.Append('\n') }
                case 'r': { let _ = decoded.Append('\r') }
                case 't': { let _ = decoded.Append('\t') }
                default: { let _ = decoded.Append(escape) }
            }
        }
        return decoded.ToString()
    }

    internal func Quote(output StringBuilder, value string) {
        let _ = output.Append('"')
        var index = 0
        while index < value.Length {
            let ch = value[index]
            switch ch {
                case '"': { let _ = output.Append("\\\"") }
                case '\\': { let _ = output.Append("\\\\") }
                case '\b': { let _ = output.Append("\\b") }
                case '\t': { let _ = output.Append("\\t") }
                case '\n': { let _ = output.Append("\\n") }
                case '\f': { let _ = output.Append("\\f") }
                case '\r': { let _ = output.Append("\\r") }
                default: {
                    if Char.IsHighSurrogate(ch) && index + 1 < value.Length && Char.IsLowSurrogate(value[index + 1]) {
                        let _ = output.Append(ch).Append(value[index + 1])
                        index += 1
                    } else if ch < ' ' || Char.IsSurrogate(ch) {
                        let _ = output.Append("\\u").Append(int32(ch).ToString("x4", CultureInfo.InvariantCulture))
                    } else {
                        let _ = output.Append(ch)
                    }
                }
            }
            index += 1
        }
        let _ = output.Append('"')
    }

    private func WriteNumber(output StringBuilder, number float64) {
        if !Double.IsFinite(number) {
            let _ = output.Append("null")
            return
        }
        if number == 0.0 {
            let _ = output.Append('0')
            return
        }
        let text = number.ToString("R", CultureInfo.InvariantCulture)
        let e = text.IndexOf('E')
        if e < 0 {
            let _ = output.Append(text)
            return
        }
        let exponent = Int32.Parse(text.AsSpan(e + 1), CultureInfo.InvariantCulture)
        if exponent < -6 || exponent >= 21 {
            let _ = output.Append(text.AsSpan(0, e)).Append('e')
            if exponent >= 0 { let _ = output.Append('+') }
            let _ = output.Append(exponent.ToString(CultureInfo.InvariantCulture))
        } else {
            let start = if text[0] == '-' { 1 } else { 0 }
            if start == 1 { let _ = output.Append('-') }
            let digits = text.Substring(start, e - start).Replace(".", "")
            let point = exponent + 1
            if point <= 0 {
                let _ = output.Append("0.").Append('0', -point).Append(digits)
            } else if point < digits.Length {
                let _ = output.Append(digits.AsSpan(0, point)).Append('.').Append(digits.AsSpan(point))
            } else {
                let _ = output.Append(digits).Append('0', point - digits.Length)
            }
        }
    }
}
