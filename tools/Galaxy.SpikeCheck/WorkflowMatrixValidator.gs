package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text

public data class WorkflowMatrixTarget(
    Rid string,
    OsFamily string,
    Runner string,
    RunnerMode string,
    Alpine bool,
    AlpineRaw string,
    AlpineIsValidBoolean bool,
    ContainerImage string
)

internal class ParsedWorkflowStep {
    public var Name string = "<unnamed>"
    public let Env Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    public let RunBlocks List[List[string]] = List[List[string]]()
}

internal data class DockerRunInvocation(
    StepName string,
    ImageToken string,
    BoundContainerImageEnvVars []string,
    ReassignedVars []string
)

internal data class ParsedWorkflowJob(
    FoundJob bool,
    RunsOn string?,
    Uses string?,
    TargetInput string?,
    SpikeId string?,
    OsScope string?,
    Condition string?,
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
        return ValidateYaml(File.ReadAllText(workflowPath), workflowPath, runners, explicitJobName)
    }

    public func ValidateYaml(yaml string, sourceName string, runners RunnerRecord) []string {
        return ValidateYaml(yaml, sourceName, runners, nil)
    }

    public func ValidateYaml(
        yaml string,
        sourceName string,
        runners RunnerRecord,
        explicitJobName string?
    ) []string {
        let errors = List[string]()
        var targetExpr = "matrix"
        var expectedJobName = explicitJobName ?? InferExpectedJobName(sourceName)
        var parsed = ParseJobMatrix(yaml, expectedJobName, targetExpr)
        // Some numbered workflows (S5) define their own matrix instead of delegating.
        if explicitJobName == nil && !parsed.FoundJob && IsSpikeCaller(expectedJobName) {
            let inline = ParseJobMatrix(yaml, "spike", targetExpr)
            if inline.FoundJob {
                expectedJobName = "spike"
                parsed = inline
            }
        }

        if !parsed.FoundJob {
            errors.Add("$sourceName: could not find expected matrix job '$expectedJobName' under 'jobs:'.")
            return errors.ToArray()
        }

        // Numbered spike callers delegate the full matrix to the fixed local workflow.
        if IsSpikeCaller(expectedJobName) {
            if parsed.Uses != "./.github/workflows/spike.yml" {
                errors.Add("$sourceName: job '$expectedJobName' must use './.github/workflows/spike.yml'.")
                return errors.ToArray()
            }
            let id = expectedJobName.Substring(6).ToUpperInvariant()
            if !string.Equals(parsed.SpikeId, id, StringComparison.OrdinalIgnoreCase) {
                errors.Add("$sourceName: job '$expectedJobName' must pass spike_id '$id'.")
            }
            let osScope = parsed.OsScope ?? "all"
            if !SpikeCheckConstants.IsValidOsScope(osScope) {
                errors.Add("$sourceName: unsupported os_scope '$osScope' (expected all, unix or windows).")
            }
            let matrixPath = Path.Combine(Path.GetDirectoryName(sourceName) ?? "", "spike.yml")
            errors.AddRange(ValidateFile(matrixPath, runners, "spike"))
            return errors.ToArray()
        }

        // Follow only fixed local target jobs. The entire row must reach the
        // callee unchanged, where the runner and Docker image are consumed.
        var execution = parsed
        var executionLabel = "$sourceName: job '$expectedJobName'"
        if (expectedJobName == "spike" || expectedJobName == "build-and-test") && parsed.Uses != nil {
            let targetFile = if expectedJobName == "spike" { "spike-target.yml" } else { "ci-target.yml" }
            let expectedUses = "./.github/workflows/$targetFile"
            if parsed.Uses != expectedUses {
                errors.Add("$executionLabel must use '$expectedUses'.")
                return errors.ToArray()
            }
            if parsed.TargetInput != "$" + "{{ toJSON(matrix) }}" {
                errors.Add("$executionLabel must pass toJSON(matrix) as its target input.")
            }
            let targetPath = Path.Combine(Path.GetDirectoryName(sourceName) ?? "", targetFile)
            if !File.Exists(targetPath) {
                errors.Add("$sourceName: missing called workflow '$targetPath'.")
                return errors.ToArray()
            }
            targetExpr = "fromJSON(inputs.target)"
            execution = ParseJobMatrix(File.ReadAllText(targetPath), "execute", targetExpr)
            executionLabel = "$targetPath: job 'execute'"
            if !execution.FoundJob || execution.Condition != "$" + "{{ inputs.enabled }}" {
                errors.Add("$executionLabel must be gated by inputs.enabled before runner allocation.")
            }
        }

        let expectedRunsOn = "$" + "{{ ${targetExpr}.runner }}"
        let runsOn = execution.RunsOn?.Trim() ?? ""
        if runsOn != expectedRunsOn {
            errors.Add(
                "$executionLabel must declare 'runs-on: $expectedRunsOn' " +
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

            let expectedOsFamily = ExpectedOsFamilyForRid(requiredRid)
            if actual.OsFamily != expectedOsFamily {
                errors.Add(
                    "$sourceName: target '$requiredRid' has os_family '${actual.OsFamily}', " +
                    "expected '$expectedOsFamily'."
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
            let expectedContainerExpr = "$" + "{{ ${targetExpr}.container_image }}"
            if execution.DockerRunInvocations.Length == 0 {
                errors.Add(
                    "$executionLabel has no 'docker run' invocation passing '$expectedContainerExpr' for container_image matrix targets."
                )
            } else {
                for invocation in execution.DockerRunInvocations {
                    if !IsVerifiedMatrixContainerImageToken(invocation, expectedContainerExpr) {
                        errors.Add(
                            "$executionLabel step '${invocation.StepName}' runs docker with image '${invocation.ImageToken}' " +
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
        if fileName == "benchmark-matrix.yml" || fileName == "benchmark-matrix.yaml" {
            return "bench"
        }
        let stem = Path.GetFileNameWithoutExtension(fileName)
        if IsSpikeCaller(stem) {
            return stem
        }
        if fileName == "spike.yml" || fileName == "spike.yaml" || fileName.Contains("spike", StringComparison.Ordinal) {
            return "spike"
        }
        return "build-and-test"
    }

    private func IsSpikeCaller(name string) bool {
        return name.StartsWith("spike-s", StringComparison.Ordinal) && SpikeCheckConstants.IsExactSpikeId(name.Substring(6))
    }

    private func ExpectedOsFamilyForRid(rid string) string {
        if rid.StartsWith("linux-musl-", StringComparison.Ordinal) {
            return "linux-musl"
        }
        if rid.StartsWith("linux-", StringComparison.Ordinal) {
            return "linux"
        }
        if rid.StartsWith("osx-", StringComparison.Ordinal) {
            return "macos"
        }
        if rid.StartsWith("win-", StringComparison.Ordinal) {
            return "windows"
        }
        return ""
    }

    private func IsVerifiedMatrixContainerImageToken(
        invocation DockerRunInvocation,
        expectedContainerExpr string
    ) bool {
        let rawToken = invocation.ImageToken.Trim()
        // GitHub Actions substitutes ${{ ... }} expressions before bash runs, so
        // bare, double-quoted, or single-quoted expression tokens all expand.
        if rawToken == expectedContainerExpr ||
           rawToken == "\"$expectedContainerExpr\"" ||
           rawToken == "'$expectedContainerExpr'" {
            return true
        }
        // Single-quoted shell variable references do NOT expand in bash.
        if rawToken.StartsWith("'", StringComparison.Ordinal) && rawToken.EndsWith("'", StringComparison.Ordinal) {
            return false
        }
        for varName in invocation.BoundContainerImageEnvVars {
            if invocation.ReassignedVars.Contains(varName, StringComparer.Ordinal) {
                continue
            }
            let bare = "$" + varName
            let braced = "$" + "{" + varName + "}"
            if rawToken == bare ||
               rawToken == "\"$bare\"" ||
               rawToken == braced ||
               rawToken == "\"$braced\"" {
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

    private func ParseJobMatrix(yaml string, expectedJobName string, targetExpr string) ParsedWorkflowJob {
        let normalized = yaml.Replace("\r\n", "\n").Replace('\r', '\n')
        let lines = normalized.Split('\n')

        var inJobs = false
        var jobsIndent int32 = -1
        var foundJob = false
        var jobIndent int32 = -1
        var runsOn string? = nil
        var uses string? = nil
        var targetInput string? = nil
        var spikeId string? = nil
        var osScope string? = nil
        var condition string? = nil
        var withIndent int32 = -1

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
        let jobEnv = Dictionary[string, string](StringComparer.Ordinal)

        var inSteps = false
        var stepsIndent int32 = -1
        var stepItemIndent int32 = -1
        var currentStep ParsedWorkflowStep? = nil
        var inStepEnv = false
        var stepEnvIndent int32 = -1
        var inStepRun = false
        var stepRunIndent int32 = -1
        var currentRunBlock List[string]? = nil
        let parsedSteps = List[ParsedWorkflowStep]()

        var hasCurrent = false
        var currentRid = ""
        var currentOsFamily = ""
        var currentRunner = ""
        var currentMode = ""
        var currentAlpine = false
        var currentAlpineRaw = ""
        var currentAlpineValid = false
        var currentContainerImage = ""

        let targets = List[WorkflowMatrixTarget]()
        let unsupportedMatrixKeys = List[string]()
        let expectedContainerExpr = "$" + "{{ ${targetExpr}.container_image }}"

        for rawLine in lines {
            let trimmed = rawLine.Trim()
            let indent = CountLeadingSpaces(rawLine)

            if inStepRun {
                if trimmed.Length == 0 || indent > stepRunIndent {
                    if let rb = currentRunBlock {
                        rb.Add(rawLine)
                    }
                    continue
                }
                if let st = currentStep, let rb = currentRunBlock {
                    st.RunBlocks.Add(rb)
                }
                currentRunBlock = nil
                inStepRun = false
                stepRunIndent = -1
            }

            if trimmed.Length == 0 || trimmed.StartsWith("#", StringComparison.Ordinal) {
                continue
            }

            let yamlLine = StripInlineComment(trimmed).Trim()
            if yamlLine.Length == 0 {
                continue
            }

            if !inJobs {
                if yamlLine == "jobs:" {
                    inJobs = true
                    jobsIndent = indent
                }
                continue
            }

            if indent <= jobsIndent {
                break
            }

            if !foundJob {
                if yamlLine == "${expectedJobName}:" {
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
                        currentOsFamily,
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
                if let st = currentStep {
                    parsedSteps.Add(st)
                    currentStep = nil
                }
                inSteps = false
                stepItemIndent = -1
            }

            if inSteps {
                if yamlLine.StartsWith("- ", StringComparison.Ordinal) && (stepItemIndent < 0 || indent == stepItemIndent) {
                    if let prev = currentStep {
                        parsedSteps.Add(prev)
                    }
                    stepItemIndent = indent
                    let st = ParsedWorkflowStep()
                    currentStep = st
                    inStepEnv = false
                    let rest = yamlLine.Substring(2).Trim()
                    if rest.StartsWith("name:", StringComparison.Ordinal) {
                        st.Name = Unquote(rest.Substring(5))
                    } else if rest == "env:" {
                        inStepEnv = true
                        let envKeyIndent = rawLine.IndexOf("env:", indent, StringComparison.Ordinal)
                        stepEnvIndent = if envKeyIndent >= 0 { envKeyIndent } else { indent + 2 }
                    } else if rest.StartsWith("run:", StringComparison.Ordinal) {
                        let inlineRun = rest.Substring(4).Trim()
                        if IsBlockScalarIndicator(inlineRun) {
                            inStepRun = true
                            let runKeyIndent = rawLine.IndexOf("run:", indent, StringComparison.Ordinal)
                            stepRunIndent = if runKeyIndent >= 0 { runKeyIndent } else { indent + 2 }
                            currentRunBlock = List[string]()
                        } else if inlineRun.Length > 0 {
                            st.RunBlocks.Add(List[string]{inlineRun})
                        }
                    }
                    continue
                }

                if inStepEnv {
                    if let st = currentStep {
                        if TryParseEnvEntry(yamlLine, out let varName, out let varVal) {
                            st.Env[varName] = varVal
                        }
                    }
                    continue
                }

                if let st = currentStep {
                    if yamlLine.StartsWith("name:", StringComparison.Ordinal) {
                        st.Name = Unquote(yamlLine.Substring(5))
                    } else if yamlLine == "env:" {
                        inStepEnv = true
                        stepEnvIndent = indent
                    } else if yamlLine.StartsWith("run:", StringComparison.Ordinal) {
                        let runVal = yamlLine.Substring(4).Trim()
                        if IsBlockScalarIndicator(runVal) {
                            inStepRun = true
                            stepRunIndent = indent
                            currentRunBlock = List[string]()
                        } else if runVal.Length > 0 {
                            st.RunBlocks.Add(List[string]{runVal})
                        }
                    }
                }
                continue
            }

            if inJobEnv {
                if TryParseEnvEntry(yamlLine, out let varName, out let varVal) {
                    jobEnv[varName] = varVal
                }
                continue
            }

            if !inStrategy {
                if withIndent >= 0 && indent > withIndent {
                    if yamlLine.StartsWith("target:", StringComparison.Ordinal) {
                        targetInput = Unquote(yamlLine.Substring(7))
                    } else if yamlLine.StartsWith("spike_id:", StringComparison.Ordinal) {
                        spikeId = Unquote(yamlLine.Substring(9))
                    } else if yamlLine.StartsWith("os_scope:", StringComparison.Ordinal) {
                        osScope = Unquote(yamlLine.Substring(9))
                    }
                    continue
                }
                withIndent = -1
                if yamlLine == "with:" {
                    withIndent = indent
                    continue
                }
                if yamlLine.StartsWith("uses:", StringComparison.Ordinal) {
                    uses = Unquote(yamlLine.Substring(5))
                    continue
                }
                if yamlLine.StartsWith("if:", StringComparison.Ordinal) {
                    condition = Unquote(yamlLine.Substring(3))
                    continue
                }
                if yamlLine.StartsWith("runs-on:", StringComparison.Ordinal) && runsOn == nil {
                    runsOn = Unquote(yamlLine.Substring(8))
                    continue
                }
                if yamlLine == "strategy:" {
                    inStrategy = true
                    strategyIndent = indent
                    continue
                }
                if yamlLine == "env:" {
                    inJobEnv = true
                    jobEnvIndent = indent
                    continue
                }
                if yamlLine == "steps:" {
                    inSteps = true
                    stepsIndent = indent
                    continue
                }
                continue
            }

            if !inMatrix {
                if yamlLine == "matrix:" {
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
                    let colonIdx = yamlLine.IndexOf(':')
                    if colonIdx > 0 {
                        let keyName = yamlLine.Substring(0, colonIdx).Trim()
                        if keyName == "include" && yamlLine.Substring(colonIdx + 1).Trim().Length == 0 {
                            inInclude = true
                            includeIndent = indent
                        } else if keyName != "include" {
                            unsupportedMatrixKeys.Add(keyName)
                        }
                    }
                }
                continue
            }

            if yamlLine.StartsWith("- ", StringComparison.Ordinal) && (itemIndent < 0 || indent == itemIndent) {
                if hasCurrent {
                    targets.Add(WorkflowMatrixTarget(
                        currentRid,
                        currentOsFamily,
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
                currentOsFamily = ""
                currentRunner = ""
                currentMode = ""
                currentAlpine = false
                currentAlpineRaw = "<missing>"
                currentAlpineValid = false
                currentContainerImage = ""

                let rest = yamlLine.Substring(2).Trim()
                ApplyMatrixField(
                    rest,
                    ref currentRid,
                    ref currentOsFamily,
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
                    yamlLine,
                    ref currentRid,
                    ref currentOsFamily,
                    ref currentRunner,
                    ref currentMode,
                    ref currentAlpine,
                    ref currentAlpineRaw,
                    ref currentAlpineValid,
                    ref currentContainerImage
                )
            }
        }

        if inStepRun {
            if let st = currentStep, let rb = currentRunBlock {
                st.RunBlocks.Add(rb)
            }
        }
        if let st = currentStep {
            parsedSteps.Add(st)
        }

        if hasCurrent {
            targets.Add(WorkflowMatrixTarget(
                currentRid,
                currentOsFamily,
                currentRunner,
                currentMode,
                currentAlpine,
                currentAlpineRaw,
                currentAlpineValid,
                currentContainerImage
            ))
        }

        // Analyze every step's run blocks after all job-level and step-level env mappings are complete.
        let dockerInvocations = List[DockerRunInvocation]()
        for step in parsedSteps {
            let effectiveEnv = Dictionary[string, string](jobEnv, StringComparer.Ordinal)
            for k, v in step.Env {
                effectiveEnv[k] = v
            }
            let boundVars = List[string]()
            for k, v in effectiveEnv {
                if v == expectedContainerExpr {
                    boundVars.Add(k)
                }
            }
            boundVars.Sort(StringComparer.Ordinal)
            let boundArray = boundVars.ToArray()

            for runBlock in step.RunBlocks {
                CollectDockerInvocations(step.Name, runBlock, boundArray, dockerInvocations)
            }
        }

        return ParsedWorkflowJob(
            foundJob,
            runsOn,
            uses,
            targetInput,
            spikeId,
            osScope,
            condition,
            targets.ToArray(),
            unsupportedMatrixKeys.ToArray(),
            dockerInvocations.ToArray()
        )
    }

    private func IsBlockScalarIndicator(value string) bool {
        return value == "|" || value == "|-" || value == "|+" || value == ">" || value == ">-" || value == ">+"
    }

    private func TryParseEnvEntry(trimmedLine string, out varName string, out varVal string) bool {
        varName = ""
        varVal = ""
        let colonIdx = trimmedLine.IndexOf(':')
        if colonIdx <= 0 {
            return false
        }
        let key = trimmedLine.Substring(0, colonIdx).Trim()
        if key.Length == 0 {
            return false
        }
        varName = key
        varVal = Unquote(trimmedLine.Substring(colonIdx + 1))
        return true
    }

    private func CollectDockerInvocations(
        stepName string,
        runLines List[string],
        boundArray []string,
        invocations List[DockerRunInvocation]
    ) {
        let reassigned = HashSet[string](StringComparer.Ordinal)
        var i = 0
        while i < runLines.Count {
            var logicalLine = runLines[i].Trim()
            if logicalLine.Length == 0 || logicalLine.StartsWith("#", StringComparison.Ordinal) {
                i += 1
                continue
            }
            while logicalLine.EndsWith("\\", StringComparison.Ordinal) && i + 1 < runLines.Count {
                logicalLine = logicalLine.Substring(0, logicalLine.Length - 1).TrimEnd() + " " + runLines[i + 1].Trim()
                i += 1
            }

            let tokens = TokenizeShellCommand(logicalLine)
            if tokens.Length == 0 {
                i += 1
                continue
            }

            var atCommandPos = true
            var idx = 0
            while idx < tokens.Length {
                let tok = tokens[idx]
                if tok == "&&" || tok == "||" || tok == ";" || tok == "|" {
                    atCommandPos = true
                    idx += 1
                    continue
                }
                if atCommandPos {
                    if tok == "then" || tok == "do" || tok == "else" || tok == "elif" || tok == "if" || tok == "!" || tok == "{" || tok == "(" {
                        idx += 1
                        continue
                    }
                    if tok == "export" {
                        var argIdx = idx + 1
                        while argIdx < tokens.Length {
                            let argTok = tokens[argIdx]
                            if argTok == "&&" || argTok == "||" || argTok == ";" || argTok == "|" {
                                break
                            }
                            if !argTok.StartsWith("-", StringComparison.Ordinal) {
                                RecordReassignedVar(argTok, boundArray, reassigned)
                            }
                            argIdx += 1
                        }
                        atCommandPos = false
                        idx = argIdx
                        continue
                    }
                    if IsShellEnvAssignment(tok) {
                        RecordReassignedVar(tok, boundArray, reassigned)
                        idx += 1
                        continue
                    }
                    if tok == "sudo" || tok == "exec" || tok == "env" {
                        idx += 1
                        continue
                    }
                    if tok == "docker" && idx + 1 < tokens.Length && tokens[idx + 1] == "run" {
                        let imageToken = ExtractDockerRunImageToken(tokens, idx + 2)
                        invocations.Add(DockerRunInvocation(
                            stepName,
                            imageToken,
                            boundArray,
                            reassigned.OrderBy(v -> v, StringComparer.Ordinal).ToArray()
                        ))
                        atCommandPos = false
                        idx += 2
                        continue
                    }
                    atCommandPos = false
                }
                idx += 1
            }

            i += 1
        }
    }

    private func IsShellEnvAssignment(token string) bool {
        let eqIdx = token.IndexOf('=')
        if eqIdx <= 0 {
            return false
        }
        let first = token[0]
        if !char.IsLetter(first) && first != '_' {
            return false
        }
        for i in 1 ... eqIdx {
            let ch = token[i]
            if !char.IsLetterOrDigit(ch) && ch != '_' {
                return false
            }
        }
        return true
    }

    private func RecordReassignedVar(token string, boundArray []string, reassigned HashSet[string]) {
        let eqIdx = token.IndexOf('=')
        if eqIdx <= 0 {
            return
        }
        let name = token.Substring(0, eqIdx)
        if boundArray.Contains(name, StringComparer.Ordinal) {
            let _ = reassigned.Add(name)
        }
    }

    private func ExtractDockerRunImageToken(tokens []string, startIndex int32) string {
        var i = startIndex
        while i < tokens.Length {
            let tok = tokens[i]
            if tok == "&&" || tok == "||" || tok == ";" || tok == "|" {
                return ""
            }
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
            if ch == '$' && i + 2 < command.Length && command[i + 1] == '{' && command[i + 2] == '{' {
                let closeIdx = command.IndexOf("}}", i + 3, StringComparison.Ordinal)
                if closeIdx > i {
                    let _ = current.Append(command.Substring(i, closeIdx + 2 - i))
                    i = closeIdx + 2
                    continue
                }
            }
            if ch == '#' && current.Length == 0 {
                break
            }
            if ch == ' ' || ch == '\t' {
                if current.Length > 0 {
                    tokens.Add(current.ToString())
                    let _ = current.Clear()
                }
                i += 1
                continue
            }
            if ch == ';' {
                if current.Length > 0 {
                    tokens.Add(current.ToString())
                    let _ = current.Clear()
                }
                tokens.Add(";")
                i += 1
                continue
            }
            if ch == '&' && i + 1 < command.Length && command[i + 1] == '&' {
                if current.Length > 0 {
                    tokens.Add(current.ToString())
                    let _ = current.Clear()
                }
                tokens.Add("&&")
                i += 2
                continue
            }
            if ch == '|' {
                if current.Length > 0 {
                    tokens.Add(current.ToString())
                    let _ = current.Clear()
                }
                if i + 1 < command.Length && command[i + 1] == '|' {
                    tokens.Add("||")
                    i += 2
                } else {
                    tokens.Add("|")
                    i += 1
                }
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
        ref osFamily string,
        ref runner string,
        ref runnerMode string,
        ref alpine bool,
        ref alpineRaw string,
        ref alpineValid bool,
        ref containerImage string
    ) {
        if line.StartsWith("rid:", StringComparison.Ordinal) {
            rid = Unquote(line.Substring(4))
        } else if line.StartsWith("os_family:", StringComparison.Ordinal) {
            osFamily = Unquote(line.Substring(10))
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


