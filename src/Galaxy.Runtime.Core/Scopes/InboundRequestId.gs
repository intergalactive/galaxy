package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import System
import System.Globalization
import System.Numerics
import System.Text.Json

internal shared class InboundRequestId {
    internal func Read(id JsonElement) (JsonValueKind, string)? {
        if id.ValueKind == JsonValueKind.String {
            return (JsonValueKind.String, id.GetString()!!)
        }
        if id.ValueKind != JsonValueKind.Number { return nil }
        let raw = id.GetRawText()
        if raw.Length > Limits.MaxRawRequestIdBytes { return nil }
        let exponentAt = raw.AsSpan().IndexOfAny('e', 'E')
        let unsignedStart = raw[0] == '-' ? 1 : 0
        let end = exponentAt < 0 ? raw.Length : exponentAt
        let significand = raw.Substring(unsignedStart, end - unsignedStart)
        let point = significand.IndexOf('.')
        let digits = significand.Replace(".", "").TrimStart('0')
        if digits.Length == 0 { return (JsonValueKind.Number, "0") }
        let normalized = digits.TrimEnd('0')
        let fractional = point < 0 ? 0 : significand.Length - point - 1
        let power = (exponentAt < 0 ? BigInteger.Zero :
            BigInteger.Parse(raw.AsSpan(exponentAt + 1), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture)) +
            (digits.Length - normalized.Length - fractional)
        let sign = unsignedStart == 1 ? "-" : ""
        return (JsonValueKind.Number, sign + normalized + "e" + power.ToString(CultureInfo.InvariantCulture))
    }
}
