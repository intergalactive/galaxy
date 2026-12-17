package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text

public data class WorkflowMatrixTarget(
    Rid string,
    Runner string,
    RunnerMode string,
    Alpine bool,
    AlpineRaw string,
    AlpineIsValidBoolean bool,
    ContainerImage string
)

internal data class DockerRunInvocation(
    StepName string,
    ImageToken string,
    BoundContainerImageEnvVars []string,
    ReassignedVars []string
)

internal data class ParsedWorkflowJob(
    FoundJob bool,
    RunsOn string?,
    Targets []WorkflowMatrixTarget,
    UnsupportedMatrixKeys []string,
    DockerRunInvocations []DockerRunInvocation
)

public shared class WorkflowMatrixValidator {
    private let dockerRunValueFlags HashSet[string] = HashSet[string](StringComparer.Ordinal){
        "-v", "--volume",
        "-w", "--workdir",
        "-e", "--env", "--env-file",
        "-u", "--user",
        "-p", "--publish",
        "-h", "--hostname",
        "-l", "--label", "--label-file",
        "-m", "--memory",
        "--name",
        "--platform",
        "--entrypoint",
        "--network", "--net",
        "--mount",
        "--cap-add", "--cap-drop",
        "--security-opt",
        "--ulimit",
        "--cpus",
        "--cidfile",
        "--add-host",
        "--device",
        "--dns",
        "--group-add",
        "--ipc",
        "--pid",
        "--pull",
        "--restart",
        "--runtime",
        "--shm-size",
        "--tmpfs",
        "--userns",
        "--volumes-from"
    }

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

        for unsupportedKey in parsed.UnsupportedMatrixKeys {
            errors.Add(
                "$sourceName: job '$expectedJobName' strategy.matrix only permits 'include' " +
                "(found unsupported matrix key '$unsupportedKey')."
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
            if !actual.AlpineIsValidBoolean {
                errors.Add(
                    "$sourceName: target '$requiredRid' field 'alpine' must be an unquoted YAML boolean (true or false), " +
                    "found '${actual.AlpineRaw}'."
                )
            } else if actual.Alpine != expectedAlpine {
                errors.Add(
                    "$sourceName: target '$requiredRid' has alpine=${actual.Alpine}, " +
                    "which does not match ci/runners.md runner '${expected.Runner}'."
                )
            }
            if expectedContainerImage.Length > 0 {
                anyContainerImage = true
            }
        }

        if anyContainerImage {
            let expectedContainerExpr = "$" + "{{ matrix.container_image }}"
            if parsed.DockerRunInvocations.Length == 0 {
                errors.Add(
                    "$sourceName: job '$expectedJobName' defines container_image matrix targets but has no 'docker run' invocation passing '$expectedContainerExpr'."
                )
            } else {
                for invocation in parsed.DockerRunInvocations {
                    if !IsVerifiedMatrixContainerImageToken(invocation, expectedContainerExpr) {
                        errors.Add(
                            "$sourceName: job '$expectedJobName' step '${invocation.StepName}' runs docker with image '${invocation.ImageToken}' " +
                            "instead of passing '$expectedContainerExpr' (or an env variable bound to it)."
                        )
                    }
                }
            }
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

    private func IsVerifiedMatrixContainerImageToken(
        invocation DockerRunInvocation,
        expectedContainerExpr string
    ) bool {
        let rawToken = invocation.ImageToken.Trim()
        let unquoted = Unquote(rawToken)
        if unquoted == expectedContainerExpr {
            return true
        }
        for varName in invocation.BoundContainerImageEnvVars {
            if invocation.ReassignedVars.Contains(varName, StringComparer.Ordinal) {
                continue
            }
            if unquoted == "$" + varName || unquoted == "$" + "{" + varName + "}" {
                return true
            }
        }
        return false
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
        var matrixChildIndent int32 = -1
        var inInclude = false
        var includeIndent int32 = -1
        var itemIndent int32 = -1

        var inJobEnv = false
        var jobEnvIndent int32 = -1
        let jobContainerEnvVars = HashSet[string](StringComparer.Ordinal)

        var inSteps = false
        var stepsIndent int32 = -1
        var stepItemIndent int32 = -1
        var currentStepName = ""
        var inStepEnv = false
        var stepEnvIndent int32 = -1
        let stepContainerEnvVars = HashSet[string](StringComparer.Ordinal)
        var inStepRun = false
        var stepRunIndent int32 = -1
        let stepRunLines = List[string]()

        var hasCurrent = false
        var currentRid = ""
        var currentRunner = ""
        var currentMode = ""
        var currentAlpine = false
        var currentAlpineRaw = ""
        var currentAlpineValid = false
        var currentContainerImage = ""

        let targets = List[WorkflowMatrixTarget]()
        let unsupportedMatrixKeys = List[string]()
        let dockerInvocations = List[DockerRunInvocation]()
        let expectedContainerExpr = "$" + "{{ matrix.container_image }}"

        for rawLine in lines {
            let trimmed = rawLine.Trim()
            let indent = CountLeadingSpaces(rawLine)

            if inStepRun {
                if trimmed.Length == 0 || indent > stepRunIndent {
                    stepRunLines.Add(rawLine)
                    continue
                }
                CollectDockerInvocations(
                    currentStepName,
                    stepRunLines,
                    jobContainerEnvVars,
                    stepContainerEnvVars,
                    dockerInvocations
                )
                stepRunLines.Clear()
                inStepRun = false
                stepRunIndent = -1
            }

            if trimmed.Length == 0 || trimmed.StartsWith("#", StringComparison.Ordinal) {
                continue
            }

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

            if indent <= jobIndent {
                break
            }

            if inInclude && indent <= includeIndent {
                if hasCurrent {
                    targets.Add(WorkflowMatrixTarget(
                        currentRid,
                        currentRunner,
                        currentMode,
                        currentAlpine,
                        currentAlpineRaw,
                        currentAlpineValid,
                        currentContainerImage
                    ))
                    hasCurrent = false
                }
                inInclude = false
                itemIndent = -1
            }
            if inMatrix && indent <= matrixIndent {
                inMatrix = false
                matrixChildIndent = -1
            }
            if inStrategy && indent <= strategyIndent {
                inStrategy = false
            }
            if inJobEnv && indent <= jobEnvIndent {
                inJobEnv = false
            }
            if inStepEnv && indent <= stepEnvIndent {
                inStepEnv = false
            }
            if inSteps && indent <= stepsIndent {
                inSteps = false
                stepItemIndent = -1
            }

            if inSteps {
                if trimmed.StartsWith("- ", StringComparison.Ordinal) && (stepItemIndent < 0 || indent == stepItemIndent) {
                    stepItemIndent = indent
                    currentStepName = "<unnamed>"
                    stepContainerEnvVars.Clear()
                    inStepEnv = false
                    let rest = trimmed.Substring(2).Trim()
                    if rest.StartsWith("name:", StringComparison.Ordinal) {
                        currentStepName = Unquote(rest.Substring(5))
                    } else if rest.StartsWith("run:", StringComparison.Ordinal) {
                        let inlineRun = rest.Substring(4).Trim()
                        if inlineRun == "|" || inlineRun == "|-" || inlineRun == ">" || inlineRun == ">-" {
                            inStepRun = true
                            stepRunIndent = indent
                        } else if inlineRun.Length > 0 {
                            stepRunLines.Add(inlineRun)
                            CollectDockerInvocations(
                                currentStepName,
                                stepRunLines,
                                jobContainerEnvVars,
                                stepContainerEnvVars,
                                dockerInvocations
                            )
                            stepRunLines.Clear()
                        }
                    }
                    continue
                }

                if inStepEnv {
                    if TryParseEnvBinding(trimmed, expectedContainerExpr, out let varName) {
                        let _ = stepContainerEnvVars.Add(varName)
                    }
                    continue
                }

                if trimmed.StartsWith("name:", StringComparison.Ordinal) {
                    currentStepName = Unquote(trimmed.Substring(5))
                } else if trimmed == "env:" {
                    inStepEnv = true
                    stepEnvIndent = indent
                } else if trimmed.StartsWith("run:", StringComparison.Ordinal) {
                    let runVal = trimmed.Substring(4).Trim()
                    if runVal == "|" || runVal == "|-" || runVal == ">" || runVal == ">-" {
                        inStepRun = true
                        stepRunIndent = indent
                    } else if runVal.Length > 0 {
                        stepRunLines.Add(runVal)
                        CollectDockerInvocations(
                            currentStepName,
                            stepRunLines,
                            jobContainerEnvVars,
                            stepContainerEnvVars,
                            dockerInvocations
                        )
                        stepRunLines.Clear()
                    }
                }
                continue
            }

            if inJobEnv {
                if TryParseEnvBinding(trimmed, expectedContainerExpr, out let varName) {
                    let _ = jobContainerEnvVars.Add(varName)
                }
                continue
            }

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
                if trimmed == "env:" {
                    inJobEnv = true
                    jobEnvIndent = indent
                    continue
                }
                if trimmed == "steps:" {
                    inSteps = true
                    stepsIndent = indent
                    continue
                }
                continue
            }

            if !inMatrix {
                if trimmed == "matrix:" {
                    inMatrix = true
                    matrixIndent = indent
                }
                continue
            }

            if !inInclude {
                if matrixChildIndent < 0 {
                    matrixChildIndent = indent
                }
                if indent == matrixChildIndent {
                    let colonIdx = trimmed.IndexOf(':')
                    if colonIdx > 0 {
                        let keyName = trimmed.Substring(0, colonIdx).Trim()
                        if keyName == "include" && trimmed.Substring(colonIdx + 1).Trim().Length == 0 {
                            inInclude = true
                            includeIndent = indent
                        } else if keyName != "include" {
                            unsupportedMatrixKeys.Add(keyName)
                        }
                    }
                }
                continue
            }

            if trimmed.StartsWith("- ", StringComparison.Ordinal) && (itemIndent < 0 || indent == itemIndent) {
                if hasCurrent {
                    targets.Add(WorkflowMatrixTarget(
                        currentRid,
                        currentRunner,
                        currentMode,
                        currentAlpine,
                        currentAlpineRaw,
                        currentAlpineValid,
                        currentContainerImage
                    ))
                }
                itemIndent = indent
                hasCurrent = true
                currentRid = ""
                currentRunner = ""
                currentMode = ""
                currentAlpine = false
                currentAlpineRaw = "<missing>"
                currentAlpineValid = false
                currentContainerImage = ""

                let rest = trimmed.Substring(2).Trim()
                ApplyMatrixField(
                    rest,
                    ref currentRid,
                    ref currentRunner,
                    ref currentMode,
                    ref currentAlpine,
                    ref currentAlpineRaw,
                    ref currentAlpineValid,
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
                    ref currentAlpineRaw,
                    ref currentAlpineValid,
                    ref currentContainerImage
                )
            }
        }

        if inStepRun && stepRunLines.Count > 0 {
            CollectDockerInvocations(
                currentStepName,
                stepRunLines,
                jobContainerEnvVars,
                stepContainerEnvVars,
                dockerInvocations
            )
        }

        if hasCurrent {
            targets.Add(WorkflowMatrixTarget(
                currentRid,
                currentRunner,
                currentMode,
                currentAlpine,
                currentAlpineRaw,
                currentAlpineValid,
                currentContainerImage
            ))
        }

        return ParsedWorkflowJob(
            foundJob,
            runsOn,
            targets.ToArray(),
            unsupportedMatrixKeys.ToArray(),
            dockerInvocations.ToArray()
        )
    }

    private func TryParseEnvBinding(trimmedLine string, expectedContainerExpr string, out varName string) bool {
        varName = ""
        let colonIdx = trimmedLine.IndexOf(':')
        if colonIdx <= 0 {
            return false
        }
        let key = trimmedLine.Substring(0, colonIdx).Trim()
        let val = Unquote(trimmedLine.Substring(colonIdx + 1))
        if val == expectedContainerExpr && key.Length > 0 {
            varName = key
            return true
        }
        return false
    }

    private func CollectDockerInvocations(
        stepName string,
        runLines List[string],
        jobEnvVars HashSet[string],
        stepEnvVars HashSet[string],
        invocations List[DockerRunInvocation]
    ) {
        let boundVars = HashSet[string](jobEnvVars, StringComparer.Ordinal)
        for v in stepEnvVars {
            let _ = boundVars.Add(v)
        }
        let boundArray = boundVars.OrderBy(v -> v, StringComparer.Ordinal).ToArray()

        let reassigned = HashSet[string](StringComparer.Ordinal)
        var i = 0
        while i < runLines.Count {
            var logicalLine = runLines[i].Trim()
            while logicalLine.EndsWith("\\", StringComparison.Ordinal) && i + 1 < runLines.Count {
                logicalLine = logicalLine.Substring(0, logicalLine.Length - 1).TrimEnd() + " " + runLines[i + 1].Trim()
                i += 1
            }

            for bound in boundArray {
                if logicalLine.StartsWith("${bound}=", StringComparison.Ordinal) ||
                   logicalLine.StartsWith("export ${bound}=", StringComparison.Ordinal) {
                    let _ = reassigned.Add(bound)
                }
            }

            if logicalLine.StartsWith("docker ", StringComparison.Ordinal) ||
               logicalLine.Contains(" docker ", StringComparison.Ordinal) {
                let tokens = TokenizeShellCommand(logicalLine)
                for idx in 0 ... tokens.Length {
                    if tokens[idx] == "docker" && idx + 1 < tokens.Length && tokens[idx + 1] == "run" {
                        let imageToken = ExtractDockerRunImageToken(tokens, idx + 2)
                        invocations.Add(DockerRunInvocation(
                            stepName,
                            imageToken,
                            boundArray,
                            reassigned.OrderBy(v -> v, StringComparer.Ordinal).ToArray()
                        ))
                    }
                }
            }

            i += 1
        }
    }

    private func ExtractDockerRunImageToken(tokens []string, startIndex int32) string {
        var i = startIndex
        while i < tokens.Length {
            let tok = tokens[i]
            if tok == "--" {
                if i + 1 < tokens.Length {
                    return tokens[i + 1]
                }
                return ""
            }
            if tok.StartsWith("-", StringComparison.Ordinal) {
                if tok.Contains('=') {
                    i += 1
                    continue
                }
                if dockerRunValueFlags.Contains(tok) {
                    i += 2
                    continue
                }
                i += 1
                continue
            }
            return tok
        }
        return ""
    }

    private func TokenizeShellCommand(command string) []string {
        let tokens = List[string]()
        let current = StringBuilder()
        var inSingle = false
        var inDouble = false
        var i = 0
        while i < command.Length {
            let ch = command[i]
            if inSingle {
                let _ = current.Append(ch)
                if ch == '\'' {
                    inSingle = false
                }
                i += 1
                continue
            }
            if inDouble {
                let _ = current.Append(ch)
                if ch == '\\' && i + 1 < command.Length {
                    let _ = current.Append(command[i + 1])
                    i += 2
                    continue
                }
                if ch == '"' {
                    inDouble = false
                }
                i += 1
                continue
            }
            if ch == ' ' || ch == '\t' {
                if current.Length > 0 {
                    tokens.Add(current.ToString())
                    let _ = current.Clear()
                }
                i += 1
                continue
            }
            if ch == '\'' {
                inSingle = true
                let _ = current.Append(ch)
                i += 1
                continue
            }
            if ch == '"' {
                inDouble = true
                let _ = current.Append(ch)
                i += 1
                continue
            }
            let _ = current.Append(ch)
            i += 1
        }
        if current.Length > 0 {
            tokens.Add(current.ToString())
        }
        return tokens.ToArray()
    }

    private func ApplyMatrixField(
        line string,
        ref rid string,
        ref runner string,
        ref runnerMode string,
        ref alpine bool,
        ref alpineRaw string,
        ref alpineValid bool,
        ref containerImage string
    ) {
        if line.StartsWith("rid:", StringComparison.Ordinal) {
            rid = Unquote(line.Substring(4))
        } else if line.StartsWith("runner:", StringComparison.Ordinal) {
            runner = Unquote(line.Substring(7))
        } else if line.StartsWith("runner_mode:", StringComparison.Ordinal) {
            runnerMode = Unquote(line.Substring(12))
        } else if line.StartsWith("alpine:", StringComparison.Ordinal) {
            let raw = StripInlineComment(line.Substring(7)).Trim()
            alpineRaw = raw
            if raw == "true" {
                alpine = true
                alpineValid = true
            } else if raw == "false" {
                alpine = false
                alpineValid = true
            } else {
                alpine = false
                alpineValid = false
            }
        } else if line.StartsWith("container_image:", StringComparison.Ordinal) {
            containerImage = Unquote(line.Substring(16))
        }
    }

    private func StripInlineComment(raw string) string {
        var inSingle = false
        var inDouble = false
        for i in 0 ... raw.Length {
            let ch = raw[i]
            if ch == '\'' && !inDouble {
                inSingle = !inSingle
            } else if ch == '"' && !inSingle {
                inDouble = !inDouble
            } else if ch == '#' && !inSingle && !inDouble && (i == 0 || raw[i - 1] == ' ' || raw[i - 1] == '\t') {
                return raw.Substring(0, i)
            }
        }
        return raw
    }

    private func CountLeadingSpaces(line string) int32 {
        var count int32 = 0
        while count < line.Length && line[count] == ' ' {
            count += 1
        }
        return count
    }

    private func Unquote(raw string) string {
        var value = StripInlineComment(raw).Trim()
        if value.Length >= 2 &&
           ((value.StartsWith("\"", StringComparison.Ordinal) && value.EndsWith("\"", StringComparison.Ordinal)) ||
            (value.StartsWith("'", StringComparison.Ordinal) && value.EndsWith("'", StringComparison.Ordinal))) {
            value = value.Substring(1, value.Length - 2).Trim()
        }
        return value
    }
}


