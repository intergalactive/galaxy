package Galaxy.Sdk

import Galaxy.Base.Protocol
import Galaxy.Shared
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
        return "s:" + JsonStringCodeUnits.Read(id)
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
