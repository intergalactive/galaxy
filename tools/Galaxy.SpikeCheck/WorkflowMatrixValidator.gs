package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq

public data class WorkflowMatrixTarget(
    Rid string,
    Runner string,
    RunnerMode string,
    Alpine bool,
    ContainerImage string
)

internal data class ParsedWorkflowJob(
    FoundJob bool,
    RunsOn string?,
    Targets []WorkflowMatrixTarget,
    UsesMatrixContainerImage bool
)

public shared class WorkflowMatrixValidator {
    public func ValidateFile(workflowPath string, runners RunnerRecord) []string {
        return ValidateFile(workflowPath, runners, nil)
    }

    public func ValidateFile(workflowPath string, runners RunnerRecord, explicitJobName string?) []string {
        if !File.Exists(workflowPath) {
            return []string{"Workflow file does not exist: '$workflowPath'."}
        }
        let content = File.ReadAllText(workflowPath)
        let jobName = explicitJobName ?? InferExpectedJobName(workflowPath)
        return ValidateYaml(content, workflowPath, runners, jobName)
    }

    public func ValidateYaml(yaml string, sourceName string, runners RunnerRecord) []string {
        return ValidateYaml(yaml, sourceName, runners, InferExpectedJobName(sourceName))
    }

    public func ValidateYaml(
        yaml string,
        sourceName string,
        runners RunnerRecord,
        expectedJobName string
    ) []string {
        let errors = List[string]()
        let parsed = ParseJobMatrix(yaml, expectedJobName)

        if !parsed.FoundJob {
            errors.Add("$sourceName: could not find expected matrix job '$expectedJobName' under 'jobs:'.")
            return errors.ToArray()
        }

        let expectedRunsOn = "$" + "{{ matrix.runner }}"
        let runsOn = parsed.RunsOn?.Trim() ?? ""
        if runsOn != expectedRunsOn {
            errors.Add(
                "$sourceName: job '$expectedJobName' must declare 'runs-on: $expectedRunsOn' " +
                "(found '${if runsOn.Length > 0 { runsOn } else { "<missing>" }}')."
            )
        }

        if parsed.Targets.Length == 0 {
            errors.Add("$sourceName: job '$expectedJobName' has no strategy.matrix.include target entries.")
            return errors.ToArray()
        }

        let byRid = Dictionary[string, WorkflowMatrixTarget](StringComparer.Ordinal)
        for target in parsed.Targets {
            if !SpikeCheckConstants.IsKnownRid(target.Rid) {
                errors.Add("$sourceName: job '$expectedJobName' has unknown matrix target RID '${target.Rid}'.")
                continue
            }
            if byRid.ContainsKey(target.Rid) {
                errors.Add("$sourceName: job '$expectedJobName' has duplicate matrix target RID '${target.Rid}'.")
                continue
            }
            byRid[target.Rid] = target
        }

        var anyContainerImage = false

        for requiredRid in SpikeCheckConstants.RequiredRids {
            if !byRid.ContainsKey(requiredRid) {
                errors.Add("$sourceName: job '$expectedJobName' is missing matrix target RID '$requiredRid'.")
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

            let expectedRunnerField = if expected.Mode == "cross-build-only" && !SpikeCheckConstants.IsPlaceholder(expected.SubstituteHost) {
                expected.SubstituteHost
            } else {
                expected.Runner
            }
            let expectedRunnerLabel = ExtractPrimaryRunnerLabel(expectedRunnerField)
            let expectedContainerImage = ExtractContainerImage(expected.Runner)
            let expectedAlpine = expectedContainerImage.Contains("alpine", StringComparison.OrdinalIgnoreCase)

            if actual.Runner != expectedRunnerLabel {
                errors.Add(
                    "$sourceName: target '$requiredRid' uses runner '${actual.Runner}', " +
                    "but ci/runners.md records '${expectedRunnerLabel}'."
                )
            }
            if actual.ContainerImage != expectedContainerImage {
                errors.Add(
                    "$sourceName: target '$requiredRid' uses container_image '${actual.ContainerImage}', " +
                    "but ci/runners.md records '${expectedContainerImage}'."
                )
            }
            if actual.Alpine != expectedAlpine {
                errors.Add(
                    "$sourceName: target '$requiredRid' has alpine=${actual.Alpine}, " +
                    "which does not match ci/runners.md runner '${expected.Runner}'."
                )
            }
            if expectedContainerImage.Length > 0 {
                anyContainerImage = true
            }
        }

        if anyContainerImage && !parsed.UsesMatrixContainerImage {
            let expectedContainerExpr = "$" + "{{ matrix.container_image }}"
            errors.Add(
                "$sourceName: job '$expectedJobName' defines container_image matrix targets but does not reference '$expectedContainerExpr' in its steps."
            )
        }

        return errors.ToArray()
    }

    public func InferExpectedJobName(pathOrName string) string {
        let fileName = Path.GetFileName(pathOrName).ToLowerInvariant()
        if fileName == "spike.yml" || fileName == "spike.yaml" || fileName.Contains("spike", StringComparison.Ordinal) {
            return "spike"
        }
        return "build-and-test"
    }

    private func ExtractPrimaryRunnerLabel(runnerField string) string {
        let trimmed = runnerField.Trim()
        let parenIdx = trimmed.IndexOf('(')
        if parenIdx > 0 {
            return trimmed.Substring(0, parenIdx).Trim().Trim('`')
        }
        return trimmed.Trim('`')
    }

    private func ExtractContainerImage(runnerField string) string {
        let openIdx = runnerField.IndexOf('(')
        if openIdx < 0 {
            return ""
        }
        let closeIdx = runnerField.IndexOf(')', openIdx + 1)
        if closeIdx <= openIdx {
            return ""
        }
        return runnerField.Substring(openIdx + 1, closeIdx - openIdx - 1).Trim().Trim('`')
    }

    private func ParseJobMatrix(yaml string, expectedJobName string) ParsedWorkflowJob {
        let normalized = yaml.Replace("\r\n", "\n").Replace('\r', '\n')
        let lines = normalized.Split('\n')

        var inJobs = false
        var jobsIndent int32 = -1
        var foundJob = false
        var jobIndent int32 = -1
        var runsOn string? = nil

        var inStrategy = false
        var strategyIndent int32 = -1
        var inMatrix = false
        var matrixIndent int32 = -1
        var inInclude = false
        var includeIndent int32 = -1
        var itemIndent int32 = -1

        var hasCurrent = false
        var currentRid = ""
        var currentRunner = ""
        var currentMode = ""
        var currentAlpine = false
        var currentContainerImage = ""
        var usesMatrixContainerImage = false

        let targets = List[WorkflowMatrixTarget]()

        for rawLine in lines {
            let trimmed = rawLine.Trim()
            if trimmed.Length == 0 || trimmed.StartsWith("#", StringComparison.Ordinal) {
                continue
            }

            let indent = CountLeadingSpaces(rawLine)

            if !inJobs {
                if trimmed == "jobs:" {
                    inJobs = true
                    jobsIndent = indent
                }
                continue
            }

            if indent <= jobsIndent {
                break
            }

            if !foundJob {
                if trimmed == "${expectedJobName}:" {
                    foundJob = true
                    jobIndent = indent
                }
                continue
            }

            // Leaving the target job when indentation returns to or above jobIndent.
            if indent <= jobIndent {
                break
            }

            if trimmed.Contains("matrix.container_image", StringComparison.Ordinal) {
                usesMatrixContainerImage = true
            }

            // Close nested matrix/strategy sections when indentation dedents.
            if inInclude && indent <= includeIndent {
                if hasCurrent {
                    targets.Add(WorkflowMatrixTarget(currentRid, currentRunner, currentMode, currentAlpine, currentContainerImage))
                    hasCurrent = false
                }
                inInclude = false
                itemIndent = -1
            }
            if inMatrix && indent <= matrixIndent {
                inMatrix = false
            }
            if inStrategy && indent <= strategyIndent {
                inStrategy = false
            }

            // Direct properties of the target job (not inside strategy/steps).
            if !inStrategy {
                if trimmed.StartsWith("runs-on:", StringComparison.Ordinal) && runsOn == nil {
                    runsOn = Unquote(trimmed.Substring(8))
                    continue
                }
                if trimmed == "strategy:" {
                    inStrategy = true
                    strategyIndent = indent
                    continue
                }
                continue
            }

            // Inside strategy:
            if !inMatrix {
                if trimmed == "matrix:" {
                    inMatrix = true
                    matrixIndent = indent
                }
                continue
            }

            // Inside strategy.matrix:
            if !inInclude {
                if trimmed == "include:" {
                    inInclude = true
                    includeIndent = indent
                }
                continue
            }

            // Inside strategy.matrix.include:
            if trimmed.StartsWith("- ", StringComparison.Ordinal) && (itemIndent < 0 || indent == itemIndent) {
                if hasCurrent {
                    targets.Add(WorkflowMatrixTarget(currentRid, currentRunner, currentMode, currentAlpine, currentContainerImage))
                }
                itemIndent = indent
                hasCurrent = true
                currentRid = ""
                currentRunner = ""
                currentMode = ""
                currentAlpine = false
                currentContainerImage = ""

                let rest = trimmed.Substring(2).Trim()
                ApplyMatrixField(
                    rest,
                    ref currentRid,
                    ref currentRunner,
                    ref currentMode,
                    ref currentAlpine,
                    ref currentContainerImage
                )
                continue
            }

            if hasCurrent && indent > itemIndent {
                ApplyMatrixField(
                    trimmed,
                    ref currentRid,
                    ref currentRunner,
                    ref currentMode,
                    ref currentAlpine,
                    ref currentContainerImage
                )
            }
        }

        if hasCurrent {
            targets.Add(WorkflowMatrixTarget(currentRid, currentRunner, currentMode, currentAlpine, currentContainerImage))
        }

        return ParsedWorkflowJob(foundJob, runsOn, targets.ToArray(), usesMatrixContainerImage)
    }

    private func ApplyMatrixField(
        line string,
        ref rid string,
        ref runner string,
        ref runnerMode string,
        ref alpine bool,
        ref containerImage string
    ) {
        if line.StartsWith("rid:", StringComparison.Ordinal) {
            rid = Unquote(line.Substring(4))
        } else if line.StartsWith("runner:", StringComparison.Ordinal) {
            runner = Unquote(line.Substring(7))
        } else if line.StartsWith("runner_mode:", StringComparison.Ordinal) {
            runnerMode = Unquote(line.Substring(12))
        } else if line.StartsWith("alpine:", StringComparison.Ordinal) {
            alpine = string.Equals(Unquote(line.Substring(7)), "true", StringComparison.OrdinalIgnoreCase)
        } else if line.StartsWith("container_image:", StringComparison.Ordinal) {
            containerImage = Unquote(line.Substring(16))
        }
    }

    private func CountLeadingSpaces(line string) int32 {
        var count int32 = 0
        while count < line.Length && line[count] == ' ' {
            count += 1
        }
        return count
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

