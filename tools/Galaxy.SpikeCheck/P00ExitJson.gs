package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

internal shared class P00ExitJson {
    public func ValidateFile(
        path string,
        spikeId string,
        osScope string,
        runners RunnerRecord,
        planIds HashSet[string],
        verdictRows []VerdictTargetRow,
        recordedBlocks HashSet[string],
        errors List[string]
    ) {
        try {
            using let stream = File.OpenRead(path)
            using let doc = JsonDocument.Parse(stream)
            let root = ReadObject(doc.RootElement, []string{"spike", "p00Acceptance", "targets", "blocks"}, "p00-exit")
            if ReadString(root["spike"], "spike") != spikeId {
                throw FormatException("'spike' must match the verdict directory's spike ID '$spikeId'.")
            }
            if ReadString(root["p00Acceptance"], "p00Acceptance") != "pass" {
                errors.Add("$path: 'p00Acceptance' must be 'pass' for P00 to exit.")
            }

            let rowsByRid = verdictRows.ToDictionary(row -> row.Rid, StringComparer.Ordinal)
            let retiredRid = SpikeCheckConstants.RetiredIntelMacRid
            let recordedRids = if rowsByRid.ContainsKey(retiredRid) {
                SpikeCheckConstants.RequiredRids.Append(retiredRid).ToArray()
            } else {
                SpikeCheckConstants.RequiredRids
            }
            let targets = ReadObject(root["targets"], recordedRids, "targets")
            var anyFail = false
            for rid in recordedRids {
                let status = ReadString(targets[rid], "targets.$rid")
                let excluded = !SpikeCheckConstants.IsInOsScope(rid, osScope) ||
                    (runners.Entries.TryGetValue(rid, out let runner) && runner.Mode == "cross-build-only")
                if excluded {
                    if status != "excluded" && status != "not-run" {
                        errors.Add("$path: excluded target '$rid' must be 'excluded' or 'not-run'.")
                    }
                } else if status == "fail" {
                    anyFail = true
                } else if status != "pass" {
                    errors.Add("$path: in-scope native target '$rid' must be 'pass' or 'fail'.")
                }
                if rowsByRid.TryGetValue(rid, out let row) {
                    if Normalize(row.Verdict, excluded) != Normalize(status, excluded) {
                        errors.Add("$path: target '$rid' status '$status' disagrees with ${row.SourceName}:${row.LineNumber} ('${row.Verdict}').")
                    }
                } else {
                    errors.Add("$path: target '$rid' has no VERDICT.md table row.")
                }
            }

            if root["blocks"].ValueKind != JsonValueKind.Array {
                throw FormatException("'blocks' must be an array.")
            }
            let blocks = HashSet[string](StringComparer.Ordinal)
            for item in root["blocks"].EnumerateArray() {
                let id = ReadString(item, "blocks entry")
                if !planIds.Contains(id) {
                    errors.Add("$path: unknown phase or slice ID '$id' in 'blocks'.")
                } else if id == "P00" || id.StartsWith("P00.", StringComparison.Ordinal) {
                    errors.Add("$path: 'blocks' includes P00: '$id'.")
                }
                if !blocks.Add(id) {
                    errors.Add("$path: duplicate phase or slice ID '$id' in 'blocks'.")
                }
            }
            if anyFail && blocks.Count == 0 {
                errors.Add("$path: a failed target requires 'blocks' to name at least one later phase or slice.")
            }
            if !blocks.SetEquals(recordedBlocks) {
                let expected = string.Join(", ", recordedBlocks.OrderBy(id -> id, StringComparer.Ordinal))
                let actual = string.Join(", ", blocks.OrderBy(id -> id, StringComparer.Ordinal))
                errors.Add("$path: 'blocks' [$actual] disagrees with VERDICT.md blocked IDs [$expected].")
            }
        } catch (ex JsonException) {
            errors.Add("$path: malformed p00-exit JSON: ${ex.Message}")
        } catch (ex InvalidOperationException) {
            errors.Add("$path: could not decode p00-exit JSON: ${ex.Message}")
        } catch (ex FormatException) {
            errors.Add("$path: ${ex.Message}")
        }
    }

    private func Normalize(status string, excluded bool) string {
        if status == "pass-with-workaround" {
            return "pass"
        }
        return if excluded && status == "not-run" { "excluded" } else { status }
    }

    private func ReadObject(value JsonElement, names []string, label string) Dictionary[string, JsonElement] {
        if value.ValueKind != JsonValueKind.Object {
            throw FormatException("'$label' must be an object.")
        }
        let expected = HashSet[string](names, StringComparer.Ordinal)
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        for prop in value.EnumerateObject() {
            if !expected.Contains(prop.Name) {
                throw FormatException("Unknown key '${prop.Name}' in '$label'.")
            }
            if !fields.TryAdd(prop.Name, prop.Value) {
                throw FormatException("Duplicate key '${prop.Name}' in '$label'.")
            }
        }
        for name in names {
            if !fields.ContainsKey(name) {
                throw FormatException("Missing key '$name' in '$label'.")
            }
        }
        return fields
    }

    private func ReadString(value JsonElement, label string) string {
        if value.ValueKind != JsonValueKind.String {
            throw FormatException("'$label' must be a string.")
        }
        return value.GetString()!!
    }
}
