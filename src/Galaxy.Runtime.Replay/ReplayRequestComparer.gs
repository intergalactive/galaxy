package Galaxy.Runtime.Replay

import Galaxy.Base.Yaml
import System
import System.Collections.Generic
import System.Numerics
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import System.Text.RegularExpressions

public enum ReplayDifferenceKind {
    ValueMismatch,
    TypeMismatch,
    MissingProperty,
    UnexpectedProperty,
    ArrayLengthMismatch,
    MissingMessage,
    UnexpectedMessage,
    MissingElement,
    UnexpectedElement
}

public class ReplayDifference {
    public let Path string
    public let Kind ReplayDifferenceKind
    public let Expected string
    public let Actual string
    public prop Summary string -> "$Path ($Kind): expected $Expected, actual $Actual"

    public init(path string, kind ReplayDifferenceKind, expected string, actual string) {
        Path = path
        Kind = kind
        Expected = expected
        Actual = actual
    }
}

public class ReplayComparisonResult {
    public let Differences IReadOnlyList[ReplayDifference]
    public prop IsEqual bool -> Differences.Count == 0

    internal init(differences List[ReplayDifference]) {
        Differences = differences.AsReadOnly()
    }

    public func FormatReport() string {
        if IsEqual {
            return "Replay requests match."
        }
        let builder = StringBuilder()
        let _ = builder.AppendLine("Replay request mismatch (${Differences.Count} difference(s)):")
        for diff in Differences {
            let _ = builder.Append("  - ").AppendLine(diff.Summary)
        }
        return builder.ToString().TrimEnd()
    }
}

public shared class ReplayRequestComparer {
    internal func NormalizeRecordingFormat(format JsonNode?) JsonNode? {
        if format is JsonObject obj {
            let result = JsonObject()
            for entry in obj { result[entry.Key] = NormalizeRecordingFormat(entry.Value) }
            return result
        }
        if format is JsonArray array {
            let result = JsonArray()
            for item in array { result.Add(NormalizeRecordingFormat(item)) }
            return result
        }
        if format is JsonValue scalar && scalar.GetValueKind() == JsonValueKind.Number {
            let raw = ReplayJson.WriteCompact(scalar)
            let (_, _, exponent) = CanonicalizeJsonNumber(raw)
            // Whole numbers do not pass through a double, even when written with an exponent.
            if exponent.Sign < 0 && YamlNumbers.TryParseDecimal(raw, out let value) && double.IsFinite(value) {
                return JsonNode.Parse(YamlNumbers.FormatDecimal(value))
            }
        }
        return ReplayJson.Clone(format)
    }

    internal func ValuesEqual(expected JsonNode?, actual JsonNode?) bool {
        if JsonNode.DeepEquals(expected, actual) { return true }
        let differences = List[ReplayDifference]()
        CompareNodes("", expected, actual, differences)
        return differences.Count == 0
    }

    public func Compare(expected NormalizedReplayRequest, actual NormalizedReplayRequest) ReplayComparisonResult {
        ArgumentNullException.ThrowIfNull(expected)
        ArgumentNullException.ThrowIfNull(actual)
        let diffs = List[ReplayDifference]()
        CompareProperties("$" + ".response_format", expected.HasResponseFormat, expected.ResponseFormat,
            actual.HasResponseFormat, actual.ResponseFormat, diffs)
        CompareMessages(expected, actual, diffs)
        return ReplayComparisonResult(diffs)
    }

    public func CompareRaw(
        expectedJson string,
        actualJson string,
        options ReplayNormalizationOptions? = nil
    ) ReplayComparisonResult {
        let left = ReplayRequestNormalizer.NormalizeJson(expectedJson, options)
        let right = ReplayRequestNormalizer.NormalizeJson(actualJson, options)
        return Compare(left, right)
    }

    private func CompareMessages(expectedRequest NormalizedReplayRequest, actualRequest NormalizedReplayRequest, diffs List[ReplayDifference]) {
        let expected = expectedRequest.Messages
        let actual = actualRequest.Messages
        let common = Math.Min(expected.Count, actual.Count)
        for i in 0 ... common {
            let path = "$" + ".messages[$i]"
            let start = diffs.Count
            CompareNodes(path, expected[i], actual[i], diffs)
            if diffs.Count == start {
                let expectedInterrupted = expectedRequest.ToolInterruptions.Contains(i)
                let actualInterrupted = actualRequest.ToolInterruptions.Contains(i)
                if expectedInterrupted != actualInterrupted {
                    diffs.Add(ReplayDifference(path + ".content", ReplayDifferenceKind.ValueMismatch,
                        if expectedInterrupted { "<recorded interruption>" } else { "<ordinary result>" },
                        if actualInterrupted { "<recorded interruption>" } else { "<ordinary result>" }))
                }
            }
        }
        if expected.Count > actual.Count {
            diffs.Add(ReplayDifference(
                "$" + ".messages.length",
                ReplayDifferenceKind.ArrayLengthMismatch,
                expected.Count.ToString(),
                actual.Count.ToString()
            ))
            for i in actual.Count ... expected.Count {
                diffs.Add(ReplayDifference(
                    "$" + ".messages[$i]",
                    ReplayDifferenceKind.MissingMessage,
                    FormatPreview(expected[i]),
                    "<absent>"
                ))
            }
        } else if actual.Count > expected.Count {
            diffs.Add(ReplayDifference(
                "$" + ".messages.length",
                ReplayDifferenceKind.ArrayLengthMismatch,
                expected.Count.ToString(),
                actual.Count.ToString()
            ))
            for i in expected.Count ... actual.Count {
                diffs.Add(ReplayDifference(
                    "$" + ".messages[$i]",
                    ReplayDifferenceKind.UnexpectedMessage,
                    "<absent>",
                    FormatPreview(actual[i])
                ))
            }
        }
    }

    private func CompareNodes(path string, expected JsonNode?, actual JsonNode?, diffs List[ReplayDifference]) {
        if expected == nil && actual == nil {
            return
        }
        if expected == nil || actual == nil {
            diffs.Add(ReplayDifference(
                path,
                ReplayDifferenceKind.ValueMismatch,
                FormatPreview(expected),
                FormatPreview(actual)
            ))
            return
        }
        if expected is JsonObject expObj && actual is JsonObject actObj {
            CompareObjects(path, expObj, actObj, diffs)
            return
        }
        if expected is JsonArray expArr && actual is JsonArray actArr {
            CompareArrays(path, expArr, actArr, diffs)
            return
        }
        if expected is JsonValue expVal && actual is JsonValue actVal {
            CompareValues(path, expVal, actVal, diffs)
            return
        }
        diffs.Add(ReplayDifference(
            path,
            ReplayDifferenceKind.TypeMismatch,
            FormatPreview(expected),
            FormatPreview(actual)
        ))
    }

    private func CompareObjects(path string, expected JsonObject, actual JsonObject, diffs List[ReplayDifference]) {
        let allKeys = SortedSet[string](StringComparer.Ordinal)
        let expProperties = Dictionary[string, JsonNode?](expected.Count, StringComparer.Ordinal)
        let actProperties = Dictionary[string, JsonNode?](actual.Count, StringComparer.Ordinal)
        for pair in expected {
            expProperties.Add(pair.Key, pair.Value)
            let _ = allKeys.Add(pair.Key)
        }
        for pair in actual {
            actProperties.Add(pair.Key, pair.Value)
            let _ = allKeys.Add(pair.Key)
        }
        for key in allKeys {
            let childPath = if Regex.IsMatch(key, "\\A[A-Za-z_][A-Za-z0-9_]*\\z", RegexOptions.CultureInvariant) {
                "$path.$key"
            } else {
                path + "[" + ReplayJson.WriteCompact(JsonValue.Create(key)) + "]"
            }
            let hasExp = expProperties.TryGetValue(key, out let expNode)
            let hasAct = actProperties.TryGetValue(key, out let actNode)
            CompareProperties(childPath, hasExp, expNode, hasAct, actNode, diffs)
        }
    }

    private func CompareProperties(path string, hasExpected bool, expected JsonNode?, hasActual bool, actual JsonNode?,
                                   diffs List[ReplayDifference]) {
        if hasExpected && !hasActual {
            diffs.Add(ReplayDifference(path, ReplayDifferenceKind.MissingProperty, FormatPreview(expected), "<absent>"))
        } else if !hasExpected && hasActual {
            diffs.Add(ReplayDifference(path, ReplayDifferenceKind.UnexpectedProperty, "<absent>", FormatPreview(actual)))
        } else if hasExpected {
            CompareNodes(path, expected, actual, diffs)
        }
    }

    private func CompareArrays(path string, expected JsonArray, actual JsonArray, diffs List[ReplayDifference]) {
        let common = Math.Min(expected.Count, actual.Count)
        for i in 0 ... common {
            CompareNodes("$path[$i]", expected[i], actual[i], diffs)
        }
        if expected.Count != actual.Count {
            diffs.Add(ReplayDifference(
                "$path.length",
                ReplayDifferenceKind.ArrayLengthMismatch,
                expected.Count.ToString(),
                actual.Count.ToString()
            ))
            for i in common ... expected.Count {
                diffs.Add(ReplayDifference("$path[$i]", ReplayDifferenceKind.MissingElement, FormatPreview(expected[i]), "<absent>"))
            }
            for i in common ... actual.Count {
                diffs.Add(ReplayDifference("$path[$i]", ReplayDifferenceKind.UnexpectedElement, "<absent>", FormatPreview(actual[i])))
            }
        }
    }

    private func CompareValues(path string, expected JsonValue, actual JsonValue, diffs List[ReplayDifference]) {
        let expKind = expected.GetValueKind()
        let actKind = actual.GetValueKind()
        if expKind != actKind && !(IsBoolean(expKind) && IsBoolean(actKind)) {
            diffs.Add(ReplayDifference(path, ReplayDifferenceKind.TypeMismatch, FormatPreview(expected), FormatPreview(actual)))
            return
        }

        let expJson = ReplayJson.WriteCompact(expected)
        let actJson = ReplayJson.WriteCompact(actual)
        if expKind == JsonValueKind.Number {
            if JsonNumbersEqual(expJson, actJson) {
                return
            }
            diffs.Add(ReplayDifference(path, ReplayDifferenceKind.ValueMismatch, expJson, actJson))
            return
        }
        if expJson != actJson {
            diffs.Add(ReplayDifference(path, ReplayDifferenceKind.ValueMismatch, expJson, actJson))
        }
    }

    private func IsBoolean(kind JsonValueKind) bool -> kind == JsonValueKind.True || kind == JsonValueKind.False

    private func JsonNumbersEqual(left string, right string) bool {
        if left == right {
            return true
        }
        let (lNeg, lDigits, lExp) = CanonicalizeJsonNumber(left)
        let (rNeg, rDigits, rExp) = CanonicalizeJsonNumber(right)
        return lNeg == rNeg && lDigits == rDigits && lExp == rExp
    }

    private func CanonicalizeJsonNumber(raw string) (bool, string, BigInteger) {
        var s = raw.Trim()
        var negative = false
        if s.StartsWith('-') {
            negative = true
            s = s.Substring(1)
        } else if s.StartsWith('+') {
            s = s.Substring(1)
        }
        var mantissa = s
        var exp = BigInteger.Zero
        let expIdx = s.IndexOfAny([]char{'e', 'E'})
        if expIdx >= 0 {
            mantissa = s.Substring(0, expIdx)
            let expText = s.Substring(expIdx + 1)
            exp = BigInteger.Parse(expText, System.Globalization.CultureInfo.InvariantCulture)
        }
        var digits = mantissa
        let dotIdx = mantissa.IndexOf('.')
        if dotIdx >= 0 {
            let intPart = mantissa.Substring(0, dotIdx)
            let fracPart = mantissa.Substring(dotIdx + 1)
            digits = intPart + fracPart
            exp -= BigInteger(fracPart.Length)
        }
        var start = 0
        while start < digits.Length && digits[start] == '0' {
            start += 1
        }
        if start == digits.Length {
            return (false, "0", BigInteger.Zero)
        }
        var end = digits.Length
        while end > start && digits[end - 1] == '0' {
            end -= 1
            exp += BigInteger.One
        }
        return (negative, digits.Substring(start, end - start), exp)
    }

    private func FormatPreview(node JsonNode?) string -> ReplayJson.WriteCompact(node)
}
