package Galaxy.Base.Yaml

import System
import System.Globalization
import System.Numerics

public shared class YamlNumbers {
    public func TryGetDecimal(node YamlNode, out value float64) bool {
        value = 0.0
        let kind = node.ScalarKind
        if (kind == YamlScalarKind.Integer || kind == YamlScalarKind.Float) && node.Value is string text &&
            TryParseDecimal(text, out let parsed) && double.IsFinite(parsed) {
            value = parsed
            return true
        }
        return false
    }

    public func FormatDecimal(value float64) string {
        if !double.IsFinite(value) {
            throw ArgumentOutOfRangeException(nameof(value), "YAML recording numbers must be finite.")
        }
        // Use plain digits even where the round-trip formatter would use an exponent.
        if double.IsInteger(value) {
            return value.ToString("F0", CultureInfo.InvariantCulture)
        }
        let text = value.ToString("R", CultureInfo.InvariantCulture)
        let exponent = text.IndexOf('E')
        if exponent < 0 {
            return text
        }
        let power = int32.Parse(text.AsSpan(exponent + 1), CultureInfo.InvariantCulture)
        return text.Substring(0, exponent) + "e" + power.ToString(CultureInfo.InvariantCulture)
    }

    internal func TryParseDecimal(text string, out value float64) bool {
        value = 0.0
        if text.Length == 0 {
            return false
        }
        let last = text[text.Length - 1]
        // The numeric parser also recognizes undotted special names and trailing NULs.
        return (char.IsAsciiDigit(last) || last == '.') &&
            !text.Contains('\0') && double.TryParse(text,
            NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint | NumberStyles.AllowExponent,
            CultureInfo.InvariantCulture, out value)
    }

    internal func DecomposeDecimal(raw string) (bool, string, BigInteger) {
        var mantissa = raw
        let negative = mantissa.StartsWith('-')
        if negative || mantissa.StartsWith('+') { mantissa = mantissa.Substring(1) }
        var exponent = BigInteger.Zero
        let exponentIndex = mantissa.IndexOfAny([]char{'e', 'E'})
        if exponentIndex >= 0 {
            exponent = BigInteger.Parse(mantissa.AsSpan(exponentIndex + 1), CultureInfo.InvariantCulture)
            mantissa = mantissa.Substring(0, exponentIndex)
        }
        var digits = mantissa
        let point = mantissa.IndexOf('.')
        if point >= 0 {
            digits = mantissa.Remove(point, 1)
            exponent -= BigInteger(mantissa.Length - point - 1)
        }
        var start = 0
        while start < digits.Length && digits[start] == '0' { start++ }
        if start == digits.Length { return (false, "0", BigInteger.Zero) }
        var end = digits.Length
        while end > start && digits[end - 1] == '0' { end-- }
        return (negative, digits.Substring(start, end - start), exponent + BigInteger(digits.Length - end))
    }

    internal func IsSpecial(text string) bool {
        if text == ".nan" || text == ".NaN" || text == ".NAN" {
            return true
        }
        let unsigned = if text.Length > 0 && (text[0] == '+' || text[0] == '-') { text.AsSpan(1) } else { text.AsSpan() }
        return unsigned.SequenceEqual(".inf".AsSpan()) || unsigned.SequenceEqual(".Inf".AsSpan()) ||
            unsigned.SequenceEqual(".INF".AsSpan())
    }
}
