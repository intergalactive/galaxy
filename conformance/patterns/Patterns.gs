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

    // Prefilter only: an earlier expectation may bind a reference not bound yet.
    public func CouldMatch(pattern JsonElement, actual JsonElement) bool {
        let candidate = Dictionary[string, JsonElement](bindings, StringComparer.Ordinal)
        try {
            Compare(pattern, actual, "#", candidate, false, true)
            return true
        } catch (InvalidDataException) {
            return false
        }
    }

    public func Clone() PatternMatcher {
        let copy = PatternMatcher()
        copy.bindings = Dictionary[string, JsonElement](bindings, StringComparer.Ordinal)
        return copy
    }

    public func CopyFrom(other PatternMatcher) {
        bindings = Dictionary[string, JsonElement](other.bindings, StringComparer.Ordinal)
    }

    public func Resolve(name string) JsonElement {
        if !bindings.TryGetValue(name, out let value) {
            throw InvalidDataException("unbound capture '$name'")
        }
        return value
    }

    public func Materialize(template JsonElement) JsonElement {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: 1100})
        WriteMaterialized(template, writer, "#")
        writer.Flush()
        return JsonElement.Parse(stream.ToArray(), JsonDocumentOptions{MaxDepth: 1100, AllowDuplicateProperties: false})
    }

    private func WriteMaterialized(node JsonElement, writer Utf8JsonWriter, path string) {
        switch node.ValueKind {
            case JsonValueKind.String {
                let token = node.GetString()!!
                if token.StartsWith("$$ref:", StringComparison.Ordinal) {
                    let name = token.Substring(token.IndexOf(':') + 1)
                    if string.IsNullOrWhiteSpace(name) {
                        throw InvalidDataException("$path: missing reference name")
                    }
                    Resolve(name).WriteTo(writer)
                    return
                }
                if token == "$$any" || token.StartsWith("$$capture:", StringComparison.Ordinal) {
                    throw InvalidDataException("$path: outbound value cannot contain pattern token '$token'")
                }
                node.WriteTo(writer)
            }
            case JsonValueKind.Object {
                writer.WriteStartObject()
                for field in node.EnumerateObject() {
                    let child = path + "/" + field.Name.Replace("~", "~0").Replace("/", "~1")
                    writer.WritePropertyName(field.Name)
                    WriteMaterialized(field.Value, writer, child)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array {
                writer.WriteStartArray()
                for i in 0 ... node.GetArrayLength() {
                    WriteMaterialized(node[i], writer, "$path/$i")
                }
                writer.WriteEndArray()
            }
            default {
                node.WriteTo(writer)
            }
        }
    }

    private func Compare(expected JsonElement, actual JsonElement, path string,
                         values Dictionary[string, JsonElement], literal bool, allowUnboundReferences bool = false) {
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
                } else if !allowUnboundReferences {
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
                    Compare(field.Value, value, child, values, literal, allowUnboundReferences)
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
                    Compare(expected[i], actual[i], if literal { path } else { "$path/$i" }, values, literal, allowUnboundReferences)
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
    public func TryGetIntegerKey(value JsonElement, out key string) bool {
        key = ""
        if value.ValueKind != JsonValueKind.Number {
            return false
        }
        let (coefficient, exponent) = Normalize(value)
        if exponent.Sign < 0 {
            return false
        }
        key = if exponent.IsZero { coefficient } else { coefficient + "e" + exponent.ToString(CultureInfo.InvariantCulture) }
        return true
    }

    public func TryGetNonNegativeInt32(value JsonElement, out result int32) bool {
        result = 0
        if !TryGetInt32(value, out let parsed) || parsed < 0 {
            return false
        }
        result = parsed
        return true
    }

    public func TryGetInt32(value JsonElement, out result int32) bool {
        result = 0
        if !TryGetInt64(value, out let wide) || wide < int64(int32.MinValue) || wide > int64(int32.MaxValue) {
            return false
        }
        result = int32(wide)
        return true
    }

    public func TryGetInt64(value JsonElement, out result int64) bool {
        result = 0
        if value.ValueKind != JsonValueKind.Number {
            return false
        }
        let (coefficient, exponent) = Normalize(value)
        let digits = coefficient.Length - (if coefficient[0] == '-' { 1 } else { 0 })
        if exponent.Sign < 0 || digits > 19 || exponent > BigInteger(19 - digits) {
            return false
        }
        return Int64.TryParse(coefficient + String('0', int32(exponent)), NumberStyles.AllowLeadingSign,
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
