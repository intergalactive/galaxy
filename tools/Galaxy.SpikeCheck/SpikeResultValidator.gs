package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.Json
import System.Text.RegularExpressions

public data class ParsedSpikeResult(
    SourceName string,
    SpikeId string?,
    Rid string?,
    Status string?,
    RunUrl string?,
    Errors []string
)

public shared class SpikeResultValidator {
    private let iso8601UtcRegex Regex = Regex(
        "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,7})?(?:Z|\\+00:00)$",
        RegexOptions.CultureInvariant
    )

    public func ValidateFile(jsonPath string, runners RunnerRecord?) []string {
        return ParseAndValidateFile(jsonPath, runners).Errors
    }

    public func ParseAndValidateFile(jsonPath string, runners RunnerRecord?) ParsedSpikeResult {
        if !File.Exists(jsonPath) {
            return ParsedSpikeResult(
                jsonPath,
                nil,
                nil,
                nil,
                nil,
                []string{"Spike result JSON file does not exist: '$jsonPath'."}
            )
        }
        let content = File.ReadAllText(jsonPath)
        return ParseAndValidateJson(content, jsonPath, runners)
    }

    public func ValidateJson(json string, sourceName string, runners RunnerRecord?) []string {
        return ParseAndValidateJson(json, sourceName, runners).Errors
    }

    public func ValidateResultSet(
        resultFiles []string,
        expectedSpikeId string,
        runners RunnerRecord
    ) []string {
        let (_, errors) = ParseAndValidateResultSet(resultFiles, expectedSpikeId, runners)
        return errors
    }

    public func ParseAndValidateResultSet(
        resultFiles []string,
        expectedSpikeId string,
        runners RunnerRecord
    ) ([]ParsedSpikeResult, []string) {
        return ParseAndValidateResultSet(resultFiles, expectedSpikeId, runners, "all")
    }

    public func ParseAndValidateResultSet(
        resultFiles []string,
        expectedSpikeId string,
        runners RunnerRecord,
        osScope string
    ) ([]ParsedSpikeResult, []string) {
        let errors = List[string]()
        let parsedResults = List[ParsedSpikeResult]()
        let normalizedExpected = expectedSpikeId.Trim().ToUpperInvariant()
        if !SpikeCheckConstants.IsExactSpikeId(normalizedExpected) {
            errors.Add("Expected spike ID '$expectedSpikeId' must match 'S<digits>'.")
            return (Array.Empty[ParsedSpikeResult](), errors.ToArray())
        }
        if !SpikeCheckConstants.IsValidOsScope(osScope) {
            errors.Add("Invalid OS scope '$osScope'. Expected all, unix, or windows.")
            return (Array.Empty[ParsedSpikeResult](), errors.ToArray())
        }

        let seenRids = Dictionary[string, string](StringComparer.Ordinal)
        for file in resultFiles {
            let parsed = ParseAndValidateFile(file, runners)
            parsedResults.Add(parsed)
            errors.AddRange(parsed.Errors)

            if let sid = parsed.SpikeId {
                if !string.Equals(sid, normalizedExpected, StringComparison.OrdinalIgnoreCase) {
                    errors.Add(
                        "$file: spike result has spikeId '$sid', expected '$normalizedExpected'."
                    )
                }
            }
            if let rid = parsed.Rid {
                if !SpikeCheckConstants.IsInOsScope(rid, osScope) {
                    errors.Add("$file: unexpected spike result for RID '$rid' outside OS scope '$osScope'.")
                } else if parsed.Status == "not-run" && runners.Entries.TryGetValue(rid, out let entry) && entry.Mode == "native" {
                    errors.Add("$file: native RID '$rid' in OS scope '$osScope' cannot record 'not-run'.")
                }
                if seenRids.TryGetValue(rid, out let existingFile) {
                    errors.Add(
                        "$file: duplicate spike result for RID '$rid' (already provided by '$existingFile')."
                    )
                } else {
                    seenRids[rid] = file
                }
            }
        }

        for requiredRid in SpikeCheckConstants.RequiredRids {
            if SpikeCheckConstants.IsInOsScope(requiredRid, osScope) && !seenRids.ContainsKey(requiredRid) {
                errors.Add(
                    "Missing spike result for spike '$normalizedExpected' and required RID '$requiredRid'."
                )
            }
        }

        return (parsedResults.ToArray(), errors.ToArray())
    }

    public func ParseAndValidateJson(json string, sourceName string, runners RunnerRecord?) ParsedSpikeResult {
        let errors = List[string]()
        var parsedSpikeId string? = nil
        var parsedRid string? = nil
        var parsedStatus string? = nil
        var parsedRunUrl string? = nil

        try {
            using let doc = JsonDocument.Parse(json)
            let root = doc.RootElement
            if root.ValueKind != JsonValueKind.Object {
                errors.Add("$sourceName: root JSON value must be an object.")
                return ParsedSpikeResult(sourceName, nil, nil, nil, nil, errors.ToArray())
            }

            let spikeId = ReadRequiredString(root, "spikeId", sourceName, errors)
            let rid = ReadRequiredString(root, "rid", sourceName, errors)
            let runnerMode = ReadRequiredString(root, "runnerMode", sourceName, errors)
            let status = ReadRequiredString(root, "status", sourceName, errors)
            let _ = ReadRequiredString(root, "commit", sourceName, errors)
            let timestamp = ReadRequiredString(root, "timestampUtc", sourceName, errors)

            parsedSpikeId = spikeId
            parsedRid = rid
            parsedStatus = status

            if spikeId != nil && !SpikeCheckConstants.IsExactSpikeId(spikeId) {
                errors.Add("$sourceName: 'spikeId' ('$spikeId') must match 'S<digits>'.")
            }

            if rid != nil && !SpikeCheckConstants.IsKnownRid(rid) {
                errors.Add("$sourceName: 'rid' ('$rid') is not one of the 8 known target RIDs.")
            }

            if runnerMode != nil && runnerMode != "native" && runnerMode != "cross-build-only" {
                errors.Add("$sourceName: 'runnerMode' ('$runnerMode') must be 'native' or 'cross-build-only'.")
            }

            if status != nil && !SpikeCheckConstants.IsValidVerdict(status) {
                errors.Add("$sourceName: 'status' ('$status') must be one of: pass, pass-with-workaround, fail, not-run.")
            }

            if timestamp != nil {
                if !iso8601UtcRegex.IsMatch(timestamp) ||
                   !DateTimeOffset.TryParse(
                       timestamp,
                       CultureInfo.InvariantCulture,
                       DateTimeStyles.RoundtripKind,
                       out _
                   ) {
                    errors.Add(
                        "$sourceName: 'timestampUtc' ('$timestamp') must be an ISO-8601 UTC timestamp ending in 'Z' or '+00:00'."
                    )
                }
            }

            var runUrl string? = nil
            if root.TryGetProperty("runUrl", out let runUrlProp) {
                if runUrlProp.ValueKind == JsonValueKind.String {
                    runUrl = runUrlProp.GetString()
                } else if runUrlProp.ValueKind != JsonValueKind.Null {
                    errors.Add("$sourceName: 'runUrl' must be a string or null.")
                }
            }
            parsedRunUrl = runUrl

            if status != nil && status != "not-run" {
                if runUrl == nil || !SpikeCheckConstants.IsExactValidCiRunUrl(runUrl) {
                    errors.Add("$sourceName: non-not-run spike result ('$status') must include an exact valid GitHub Actions 'runUrl'.")
                }
            } else if runUrl != nil && !string.IsNullOrWhiteSpace(runUrl) && !SpikeCheckConstants.IsExactValidCiRunUrl(runUrl) {
                errors.Add("$sourceName: non-empty 'runUrl' ('$runUrl') must be an exact valid GitHub Actions run URL.")
            }

            if !root.TryGetProperty("metrics", out let metricsProp) {
                errors.Add("$sourceName: missing required property 'metrics'.")
            } else if metricsProp.ValueKind != JsonValueKind.Object {
                errors.Add("$sourceName: 'metrics' must be a JSON object.")
            }

            if let r = runners {
                if rid != nil && runnerMode != nil && r.Entries.TryGetValue(rid, out let expected) {
                    if expected.Mode != runnerMode {
                        errors.Add(
                            "$sourceName: 'runnerMode' ('$runnerMode') for '$rid' does not match ci/runners.md ('${expected.Mode}')."
                        )
                    }
                }
            }

            if spikeId != nil && runnerMode == "cross-build-only" && status != nil {
                if SpikeCheckConstants.RequiresNativeExecution(spikeId) && status != "not-run" {
                    errors.Add(
                        "$sourceName: spike $spikeId must record 'not-run' on cross-build-only target '${rid ?? ""}' (found '$status')."
                    )
                }
            }
        } catch (ex JsonException) {
            errors.Add("$sourceName: invalid JSON: ${ex.Message}")
        }

        return ParsedSpikeResult(
            sourceName,
            parsedSpikeId,
            parsedRid,
            parsedStatus,
            parsedRunUrl,
            errors.ToArray()
        )
    }

    private func ReadRequiredString(
        root JsonElement,
        propertyName string,
        sourceName string,
        errors List[string]
    ) string? {
        if !root.TryGetProperty(propertyName, out let prop) {
            errors.Add("$sourceName: missing required property '$propertyName'.")
            return nil
        }
        if prop.ValueKind != JsonValueKind.String {
            errors.Add("$sourceName: property '$propertyName' must be a string.")
            return nil
        }
        let value = prop.GetString()?.Trim() ?? ""
        if value.Length == 0 {
            errors.Add("$sourceName: property '$propertyName' must be non-empty.")
            return nil
        }
        return value
    }
}
