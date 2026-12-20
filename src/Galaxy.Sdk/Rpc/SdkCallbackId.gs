package Galaxy.Sdk

import Galaxy.Base.Protocol
import System
import System.Globalization
import System.Numerics
import System.Text
import System.Text.Json

internal shared class SdkCallbackId {
    internal func ComparisonKey(id JsonElement) string? {
        if id.ValueKind != JsonValueKind.String && id.ValueKind != JsonValueKind.Number { return nil }
        let raw = id.GetRawText()
        if Encoding.UTF8.GetByteCount(raw) > Limits.MaxRawRequestIdBytes { return nil }
        if id.ValueKind == JsonValueKind.Number { return NumberKey(raw) }
        try { return "s:" + id.GetString() }
        catch (InvalidOperationException) {
            // JsonElement cannot decode lone surrogates. Decode the valid JSON
            // escapes as individual UTF-16 code units instead of replacing them.
            return "s:" + DecodeCodeUnits(raw)
        }
    }

    private func DecodeCodeUnits(raw string) string {
        let decoded = StringBuilder(raw.Length - 2)
        var index = 1
        while index < raw.Length - 1 {
            let current = raw[index]
            index += 1
            if current != '\\' {
                let _ = decoded.Append(current)
                continue
            }
            let escaped = raw[index]
            index += 1
            if escaped == 'u' {
                let _ = decoded.Append(char(Convert.ToInt32(raw.Substring(index, 4), 16)))
                index += 4
            } else {
                let unit = switch escaped {
                    case 'b': char(8)
                    case 'f': char(12)
                    case 'n': char(10)
                    case 'r': char(13)
                    case 't': char(9)
                    default: escaped
                }
                let _ = decoded.Append(unit)
            }
        }
        return decoded.ToString()
    }

    // Canonicalize as signed coefficient × 10^power without expanding the
    // exponent or converting to a rounded numeric type.
    private func NumberKey(raw string) string {
        let negative = raw[0] == '-'
        let start = negative ? 1 : 0
        var end = raw.IndexOf('e')
        if end < 0 { end = raw.IndexOf('E') }
        if end < 0 { end = raw.Length }
        let point = raw.IndexOf('.')
        let fractionalDigits = point < 0 ? 0 : end - point - 1
        let digits = raw.Substring(start, end - start).Replace(".", "")
        var first = 0
        while first < digits.Length && digits[first] == '0' { first += 1 }
        if first == digits.Length { return "n:0" }
        var last = digits.Length
        while digits[last - 1] == '0' { last -= 1 }
        let coefficient = digits.Substring(first, last - first)
        let exponent = end == raw.Length ? BigInteger.Zero :
            BigInteger.Parse(raw.Substring(end + 1), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture)
        let adjustment = digits.Length - last - fractionalDigits
        let power = BigInteger.Add(exponent, BigInteger(adjustment))
        return (negative ? "n:-" : "n:") + coefficient + "e" + power.ToString(CultureInfo.InvariantCulture)
    }
}
