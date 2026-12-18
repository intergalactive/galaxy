package Galaxy.Conformance.Patterns

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Numerics
import System.Text.Json

// One binding environment per scenario. A failed candidate (including anyOrder)
// cannot leave partial captures behind.
public class PatternMatcher {
    private var bindings Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)

    public func Match(pattern JsonElement, actual JsonElement) {
        let candidate = Dictionary[string, JsonElement](bindings, StringComparer.Ordinal)
        Compare(pattern, actual, "#", candidate, false)
        bindings = candidate
    }

    public func Resolve(name string) JsonElement {
        if !bindings.TryGetValue(name, out let value) {
            throw InvalidDataException("unbound capture '$name'")
        }
        return value
    }

    private func Compare(expected JsonElement, actual JsonElement, path string,
                         values Dictionary[string, JsonElement], literal bool) {
        if !literal && expected.ValueKind == JsonValueKind.String {
            let token = expected.GetString()!!
            if token == "$$any" {
                return
            }
            let capture = token.StartsWith("$$capture:", StringComparison.Ordinal)
            if capture || token.StartsWith("$$ref:", StringComparison.Ordinal) {
                let name = token.Substring(token.IndexOf(':') + 1)
                if string.IsNullOrWhiteSpace(name) {
                    throw InvalidDataException("$path: missing capture name")
                }
                if values.TryGetValue(name, out let stored) {
                    Compare(stored, actual, "$path ($token)", values, true)
                } else if capture {
                    values.Add(name, actual.Clone())
                } else {
                    throw InvalidDataException("$path: unbound reference '$name'")
                }
                return
            }
        }
        if expected.ValueKind != actual.ValueKind {
            throw InvalidDataException("$path: expected ${expected.ValueKind}, got ${actual.ValueKind}")
        }
        switch expected.ValueKind {
            case JsonValueKind.Object {
                let exact = !literal && expected.TryGetProperty("$$exact", out let flag) && flag.ValueKind == JsonValueKind.True
                for field in expected.EnumerateObject() {
                    if exact && field.Name == "$$exact" {
                        continue
                    }
                    let child = if literal { path } else { path + "/" + field.Name.Replace("~", "~0").Replace("/", "~1") }
                    if !actual.TryGetProperty(field.Name, out let value) {
                        throw InvalidDataException("$child: missing property")
                    }
                    Compare(field.Value, value, child, values, literal)
                }
                let count = expected.GetPropertyCount() - (if exact { 1 } else { 0 })
                if (literal || exact) && actual.GetPropertyCount() != count {
                    throw InvalidDataException("$path: unexpected properties in exact object")
                }
            }
            case JsonValueKind.Array {
                if expected.GetArrayLength() != actual.GetArrayLength() {
                    throw InvalidDataException("$path: expected ${expected.GetArrayLength()} items, got ${actual.GetArrayLength()}")
                }
                for i in 0 ... expected.GetArrayLength() {
                    Compare(expected[i], actual[i], if literal { path } else { "$path/$i" }, values, literal)
                }
            }
            case JsonValueKind.Number {
                let (expectedCoefficient, expectedExponent) = ExactJsonNumber.Normalize(expected)
                let (actualCoefficient, actualExponent) = ExactJsonNumber.Normalize(actual)
                if expectedCoefficient != actualCoefficient || expectedExponent != actualExponent {
                    throw InvalidDataException("$path: numbers differ")
                }
            }
            case JsonValueKind.String {
                if expected.GetString() != actual.GetString() {
                    throw InvalidDataException("$path: strings differ")
                }
            }
            default { } // True, false and null are distinct value kinds.
        }
    }
}

public shared class ExactJsonNumber {
    public func TryGetNonNegativeInt32(value JsonElement, out result int32) bool {
        result = 0
        if value.ValueKind != JsonValueKind.Number {
            return false
        }
        let (coefficient, exponent) = Normalize(value)
        if coefficient[0] == '-' || exponent.Sign < 0 || coefficient.Length > 10 ||
           exponent > BigInteger(10 - coefficient.Length) {
            return false
        }
        return Int32.TryParse(coefficient + String('0', int32(exponent)), NumberStyles.None,
                              CultureInfo.InvariantCulture, out result)
    }

    public func IsInteger(value JsonElement) bool {
        if value.ValueKind != JsonValueKind.Number {
            return false
        }
        let (_, exponent) = Normalize(value)
        return exponent.Sign >= 0
    }

    // Normalize the coefficient and exponent separately. Neither rounding nor
    // expansion to the (potentially enormous) number of decimal places is safe.
    internal func Normalize(value JsonElement) (string, BigInteger) {
        let raw = value.GetRawText()
        let e = raw.IndexOfAny([]char{'e', 'E'})
        var exponent = BigInteger.Zero
        var digits = raw
        if e >= 0 {
            exponent = BigInteger.Parse(raw.Substring(e + 1), CultureInfo.InvariantCulture)
            digits = raw.Substring(0, e)
        }
        let dot = digits.IndexOf('.')
        if dot >= 0 {
            exponent -= BigInteger(digits.Length - dot - 1)
            digits = digits.Remove(dot, 1)
        }
        digits = digits.TrimStart('-').TrimStart('0')
        if digits.Length == 0 {
            return ("0", BigInteger.Zero)
        }
        let coefficient = digits.TrimEnd('0')
        exponent += BigInteger(digits.Length - coefficient.Length)
        let sign = if raw[0] == '-' { "-" } else { "" }
        return (sign + coefficient, exponent)
    }
}
