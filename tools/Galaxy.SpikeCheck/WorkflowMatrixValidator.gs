package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq

public data class WorkflowMatrixTarget(
    Rid string,
    Runner string,
    RunnerMode string,
    Alpine bool
)

public shared class WorkflowMatrixValidator {
    public func ValidateFile(workflowPath string, runners RunnerRecord) []string {
        if !File.Exists(workflowPath) {
            return []string{"Workflow file does not exist: '$workflowPath'."}
        }
        let content = File.ReadAllText(workflowPath)
        return ValidateYaml(content, workflowPath, runners)
    }

    public func ValidateYaml(yaml string, sourceName string, runners RunnerRecord) []string {
        let errors = List[string]()
        let targets = ParseMatrixTargets(yaml)
        if targets.Length == 0 {
            errors.Add("$sourceName: could not find any matrix.include target entries.")
            return errors.ToArray()
        }

        let byRid = Dictionary[string, WorkflowMatrixTarget](StringComparer.Ordinal)
        for target in targets {
            if !SpikeCheckConstants.IsKnownRid(target.Rid) {
                errors.Add("$sourceName: unknown matrix target RID '${target.Rid}'.")
                continue
            }
            if byRid.ContainsKey(target.Rid) {
                errors.Add("$sourceName: duplicate matrix target RID '${target.Rid}'.")
                continue
            }
            byRid[target.Rid] = target
        }

        for requiredRid in SpikeCheckConstants.RequiredRids {
            if !byRid.ContainsKey(requiredRid) {
                errors.Add("$sourceName: missing matrix target RID '$requiredRid'.")
                continue
            }
            if !runners.Entries.TryGetValue(requiredRid, out let expected) {
                continue
            }
            let actual = byRid[requiredRid]
            if actual.RunnerMode != expected.Mode {
                errors.Add(
                    "$sourceName: target '$requiredRid' has runner_mode '${actual.RunnerMode}', " +
                    "but ci/runners.md records '${expected.Mode}'."
                )
            }

            let expectedRunnerLabel = ExtractPrimaryRunnerLabel(expected.Runner)
            let expectedAlpine = expected.Runner.Contains("alpine", StringComparison.OrdinalIgnoreCase)

            if actual.Runner != expectedRunnerLabel {
                errors.Add(
                    "$sourceName: target '$requiredRid' uses runner '${actual.Runner}', " +
                    "but ci/runners.md records '${expectedRunnerLabel}'."
                )
            }
            if actual.Alpine != expectedAlpine {
                errors.Add(
                    "$sourceName: target '$requiredRid' has alpine=${actual.Alpine}, " +
                    "which does not match ci/runners.md runner '${expected.Runner}'."
                )
            }
        }

        return errors.ToArray()
    }

    private func ExtractPrimaryRunnerLabel(runnerField string) string {
        let trimmed = runnerField.Trim()
        let parenIdx = trimmed.IndexOf('(')
        if parenIdx > 0 {
            return trimmed.Substring(0, parenIdx).Trim().Trim('`')
        }
        return trimmed.Trim('`')
    }

    private func ParseMatrixTargets(yaml string) []WorkflowMatrixTarget {
        let normalized = yaml.Replace("\r\n", "\n").Replace('\r', '\n')
        let lines = normalized.Split('\n')
        let results = List[WorkflowMatrixTarget]()

        var currentRid string? = nil
        var currentRunner = ""
        var currentMode = ""
        var currentAlpine = false

        for rawLine in lines {
            let trimmed = rawLine.Trim()
            if trimmed.Length == 0 || trimmed.StartsWith("#", StringComparison.Ordinal) {
                continue
            }

            if trimmed.StartsWith("- rid:", StringComparison.Ordinal) {
                if let rid = currentRid {
                    results.Add(WorkflowMatrixTarget(rid, currentRunner, currentMode, currentAlpine))
                }
                currentRid = Unquote(trimmed.Substring(6))
                currentRunner = ""
                currentMode = ""
                currentAlpine = false
                continue
            }

            if currentRid == nil {
                continue
            }

            if trimmed.StartsWith("runner:", StringComparison.Ordinal) {
                currentRunner = Unquote(trimmed.Substring(7))
            } else if trimmed.StartsWith("runner_mode:", StringComparison.Ordinal) {
                currentMode = Unquote(trimmed.Substring(12))
            } else if trimmed.StartsWith("alpine:", StringComparison.Ordinal) {
                currentAlpine = string.Equals(Unquote(trimmed.Substring(7)), "true", StringComparison.OrdinalIgnoreCase)
            } else if trimmed.StartsWith("steps:", StringComparison.Ordinal) ||
                      trimmed.StartsWith("jobs:", StringComparison.Ordinal) {
                results.Add(WorkflowMatrixTarget(currentRid, currentRunner, currentMode, currentAlpine))
                currentRid = nil
            }
        }

        if let rid = currentRid {
            results.Add(WorkflowMatrixTarget(rid, currentRunner, currentMode, currentAlpine))
        }

        return results.ToArray()
    }

    private func Unquote(raw string) string {
        var value = raw.Trim()
        if value.Length >= 2 &&
           ((value.StartsWith("\"", StringComparison.Ordinal) && value.EndsWith("\"", StringComparison.Ordinal)) ||
            (value.StartsWith("'", StringComparison.Ordinal) && value.EndsWith("'", StringComparison.Ordinal))) {
            value = value.Substring(1, value.Length - 2).Trim()
        }
        return value
    }
}
