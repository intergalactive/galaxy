package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

internal shared class P00ExitBlock {
    public func ValidateFile(
        path string,
        spikeId string,
        osScope string,
        runners RunnerRecord,
        planIds HashSet[string],
        errors List[string]
    ) {
        try {
            let json = ReadBlock(File.ReadAllLines(path))
            using let doc = JsonDocument.Parse(json)
            let root = ReadObject(doc.RootElement, []string{"spike", "p00Acceptance", "targets", "blocks"}, "p00-exit")
            if ReadString(root["spike"], "spike") != spikeId {
                throw FormatException("'spike' must match the verdict directory's spike ID '$spikeId'.")
            }
            if ReadString(root["p00Acceptance"], "p00Acceptance") != "pass" {
                errors.Add("$path: 'p00Acceptance' must be 'pass' for P00 to exit.")
            }

            let targets = ReadObject(root["targets"], SpikeCheckConstants.RequiredRids, "targets")
            var anyFail = false
            for rid in SpikeCheckConstants.RequiredRids {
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
        } catch (ex JsonException) {
            errors.Add("$path: malformed p00-exit JSON: ${ex.Message}")
        } catch (ex FormatException) {
            errors.Add("$path: ${ex.Message}")
        }
    }

    private func ReadBlock(lines []string) string {
        var fenceChar char = '`'
        var fenceLen = 0
        var reading = false
        var seen = false
        var inComment = false
        let json = StringBuilder()
        for line in lines {
            let trimmed = line.TrimStart(' ')
            let standalone = line.Length - trimmed.Length <= 3
            if fenceLen != 0 {
                if standalone && SpikeCheckConstants.IsClosingFence(trimmed, fenceChar, fenceLen) {
                    fenceLen = 0
                    reading = false
                } else if reading {
                    let _ = json.AppendLine(line)
                }
            } else if inComment || (standalone && trimmed.StartsWith("<!--", StringComparison.Ordinal)) {
                inComment = !trimmed.Contains("-->", StringComparison.Ordinal)
            } else if standalone && SpikeCheckConstants.TryParseOpeningFence(trimmed, out let ch, out let len) {
                fenceChar = ch
                fenceLen = len
                reading = trimmed.Substring(len).Trim() == "p00-exit"
                if reading {
                    if seen {
                        throw FormatException("Found multiple fenced 'p00-exit' blocks; expected exactly one.")
                    }
                    seen = true
                }
            }
        }
        if !seen {
            throw FormatException("Missing fenced 'p00-exit' block.")
        }
        if reading {
            throw FormatException("Unclosed fenced 'p00-exit' block.")
        }
        return json.ToString()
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
