package Galaxy.Tools.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.SpikeCheck
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public class SpikeCheckTests {
    private const SampleCiRun string = "https://github.com/intergalactive/galaxy/actions/runs/123456789"

    private const FixtureRunnersMarkdown string =
        "# CI Runner Record\n\n" +
        "## Target Matrix\n\n" +
        "| RID | Mode | Runner | Substitute Host | Notes |\n" +
        "| --- | --- | --- | --- | --- |\n" +
        "| `linux-x64` | `native` | `ubuntu-24.04` | — | Native Linux x64. |\n" +
        "| `linux-arm64` | `cross-build-only` | `ubuntu-24.04` | `ubuntu-24.04` | No arm64 hosted runner. |\n" +
        "| `linux-musl-x64` | `native` | `ubuntu-24.04 (alpine:3.21)` | — | Native musl container. |\n" +
        "| `linux-musl-arm64` | `cross-build-only` | `ubuntu-24.04` | `ubuntu-24.04` | No arm64 hosted runner. |\n" +
        "| `osx-arm64` | `native` | `macos-15` | — | Native macOS arm64. |\n" +
        "| `win-x64` | `native` | `windows-2025` | — | Native Windows x64. |\n" +
        "| `win-arm64` | `cross-build-only` | `windows-2025` | `windows-2025` | No arm64 Windows runner. |\n"

    @Fact
    public func RepositoryRunnerRecord_IsValidAndCoversAllSevenTargets() {
        let root = RepoPaths.FindRepoRoot()
        let runnersPath = Path.Combine(root, "ci", "runners.md")
        let record = RunnerRecordParser.ParseFile(runnersPath)

        Assert.True(record.IsValid, string.Join("\n", record.Errors))
        Assert.Equal(7, record.Entries.Count)
        for rid in SpikeCheckConstants.RequiredRids {
            Assert.True(record.Entries.ContainsKey(rid), "Missing '$rid' in ci/runners.md.")
        }
    }

    @Fact
    public func ActiveRunnerRecordRejectsRetiredIntelMac() {
        let record = RunnerRecordParser.ParseMarkdown(
            FixtureRunnersMarkdown + "| `osx-x64` | `native` | `macos-15-intel` | — | Retired target. |\n",
            "runners.md"
        )
        Assert.False(record.IsValid)
        Assert.False(record.Entries.ContainsKey("osx-x64"))
    }

    @Fact
    public func NewVerdictRejectsIntelMacPassEvenWithCiUrl() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "not-run").Replace(
            "| `osx-arm64`", "| `osx-x64` | `pass` | $SampleCiRun | OK. |\n| `osx-arm64`"
        )
        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/S1-new/VERDICT.md", "S1-new", runners)
        Assert.Contains(errors, e -> e.Contains("unknown target RID 'osx-x64'", StringComparison.Ordinal))
    }

    @Fact
    public async func ExternalWorkingDirectoryPreservesOnlySameCheckoutHistoricalVerdicts() Task {
        using let elsewhere = TestTempDirectory("spikecheck-external-cwd")
        let root = RepoPaths.FindRepoRoot()
        let runners = Path.Combine(root, "ci", "runners.md")
        let otherCi = elsewhere.ChildPath("ci")
        let _ = Directory.CreateDirectory(otherCi)
        let otherRunners = Path.Combine(otherCi, "runners.md")
        File.Copy(runners, otherRunners)
        for path in []string{runners, otherRunners} {
            let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            opts.WorkingDirectory = elsewhere.Path
            for arg in []string{typeof(SpikeCheckRunner).Assembly.Location,
                "--runners-file", path, "--spikes-dir", Path.Combine(root, "spikes")} {
                opts.Arguments.Add(arg)
            }
            let result = await ChildProcessRunner.RunAsync(opts)
            if path == runners {
                Assert.True(result.ExitCode == 0, result.StderrUtf8)
                Assert.Contains("verdicts=11", result.StdoutUtf8)
            } else {
                Assert.Equal(1, result.ExitCode)
                Assert.Contains("unknown target RID 'osx-x64'", result.StderrUtf8)
            }
        }
    }

    @Fact
    public async func CheckoutWorkingDirectoryPreservesHistoricalVerdictsWithExternalRunnerRecord() Task {
        using let elsewhere = TestTempDirectory("spikecheck-external-runners")
        let root = RepoPaths.FindRepoRoot()
        let otherCi = elsewhere.ChildPath("ci")
        let _ = Directory.CreateDirectory(otherCi)
        let otherRunners = Path.Combine(otherCi, "runners.md")
        File.Copy(Path.Combine(root, "ci", "runners.md"), otherRunners)
        let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        opts.WorkingDirectory = root
        opts.Arguments.AddRange([]string{
            typeof(SpikeCheckRunner).Assembly.Location, "--runners-file", otherRunners, "--spikes-dir", "spikes"
        })
        let result = await ChildProcessRunner.RunAsync(opts)
        Assert.True(result.ExitCode == 0, result.StderrUtf8)
        Assert.Contains("verdicts=11", result.StdoutUtf8)
    }

    @Theory
    @InlineData("--runners-file")
    @InlineData("--spikes-dir")
    @InlineData("--repo-root")
    @InlineData("--check-result")
    @InlineData("--check-workflow")
    public async func CliRejectsEmptyPathArguments(option string) Task {
        let root = RepoPaths.FindRepoRoot()
        let args = Dictionary[string, string](StringComparer.Ordinal)
        args["--runners-file"] = Path.Combine(root, "ci", "runners.md")
        args["--spikes-dir"] = Path.Combine(root, "spikes")
        args[option] = ""
        let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        opts.Arguments.Add(typeof(SpikeCheckRunner).Assembly.Location)
        for pair in args {
            opts.Arguments.Add(pair.Key)
            opts.Arguments.Add(pair.Value)
        }
        let result = await ChildProcessRunner.RunAsync(opts)
        Assert.Equal(2, result.ExitCode)
        Assert.Contains("Empty value for '$option'.", result.StderrUtf8, StringComparison.Ordinal)
        Assert.DoesNotContain("Unhandled exception", result.StderrUtf8, StringComparison.Ordinal)
    }

    @Fact
    public func ValidVerdictWithGsharpGap_PassesValidation() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        Assert.True(runners.IsValid)

        let verdict =
            "# S1: NativeAOT Startup Latency\n\n" +
            "- **Spike:** S1\n\n" +
            "## Target Verdicts\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `pass` | $SampleCiRun | Measured 18ms. |\n" +
            "| `linux-arm64` | `not-run` | — | Cross-build only. |\n" +
            "| `linux-musl-x64` | `pass` | $SampleCiRun | Measured 19ms. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Cross-build only. |\n" +
            "| `osx-arm64` | `pass` | $SampleCiRun | Measured 14ms. |\n" +
            "| `win-x64` | `pass` | $SampleCiRun | Measured 25ms. |\n" +
            "| `win-arm64` | `not-run` | — | Cross-build only. |\n\n" +
            "## G# Gaps\n\n" +
            "| Gap | Upstream Issue | First Waiting Slice | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| Example trim attribute forwarding | DavidObando/gsharp#7001 | P01.02 | Workaround documented. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Empty(errors)
    }

    @Fact
    public func ValidFailVerdictWithOwnerDecisionAndBlockedPhases_PassesValidation() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        Assert.True(runners.IsValid)

        let verdict =
            "# S2: Protocol Serialization\n\n" +
            "- **Spike:** S2\n" +
            "- **Owner Decision:** Switch to explicit Utf8JsonWriter framing until source generator parity lands.\n" +
            "- **Blocked Phases:** P02.01, P03\n\n" +
            "## Target Verdicts\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `fail` | $SampleCiRun | Source generator crash. |\n" +
            "| `linux-arm64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Skipped. |\n" +
            "| `osx-arm64` | `not-run` | — | Skipped. |\n" +
            "| `win-x64` | `not-run` | — | Skipped. |\n" +
            "| `win-arm64` | `not-run` | — | Skipped. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s2/VERDICT.md", "s2", runners)
        Assert.Empty(errors)
    }

    @Fact
    public func RejectsGsharpGapMissingUpstreamIssue() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "not-run") +
            "\n## G# Gaps\n\n" +
            "| Gap | Upstream Issue | First Waiting Slice |\n" +
            "| --- | --- | --- |\n" +
            "| Missing issue link | TBD | P01.03 |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(errors, e -> e.Contains("DavidObando/gsharp", StringComparison.Ordinal))
    }

    @Fact
    public func AcceptsTrackedGsharpGapWithNoWaitingSlice() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "not-run") +
            "\n## G# Gaps\n\n" +
            "| Gap | Upstream Issue | First Waiting Slice | Workaround |\n" +
            "| --- | --- | --- | --- |\n" +
            "| Generator load failure | DavidObando/gsharp#7002 | None | Use a plain delegate. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Empty(errors)
    }

    @Theory
    @InlineData("soon")
    @InlineData("none")
    @InlineData("nOnE")
    public func RejectsGsharpGapInvalidWaitingSlice(slice string) {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "not-run") +
            "\n## G# Gaps\n\n" +
            "| Gap | Upstream Issue | First Waiting Slice |\n" +
            "| --- | --- | --- |\n" +
            "| Invalid waiting slice | https://github.com/DavidObando/gsharp/issues/7002 | $slice |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(errors, e -> e.Contains("Pnn.mm", StringComparison.Ordinal))
    }

    @Fact
    public func RejectsNonNotRunRowMissingCiRunLink() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict =
            "# S1: Missing CI URL\n\n" +
            "- **Spike:** S1\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `pass` | local run | Missing Actions URL. |\n" +
            "| `linux-arm64` | `not-run` | — | Cross-build only. |\n" +
            "| `linux-musl-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Skipped. |\n" +
            "| `osx-arm64` | `not-run` | — | Skipped. |\n" +
            "| `win-x64` | `not-run` | — | Skipped. |\n" +
            "| `win-arm64` | `not-run` | — | Skipped. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(errors, e -> e.Contains("CI run URL", StringComparison.OrdinalIgnoreCase))
    }

    @Theory
    @InlineData("S3")
    @InlineData("S4")
    @InlineData("S5")
    public func RejectsPassOnCrossBuildOnlyTargetForS3S4S5(spikeId string) {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict(spikeId, "pass")

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/$spikeId/VERDICT.md", spikeId, runners)
        Assert.Contains(
            errors,
            e -> e.Contains("cross-build-only", StringComparison.Ordinal) &&
                 e.Contains("linux-arm64", StringComparison.Ordinal)
        )

        let workaroundVerdict = BuildBaseVerdict(spikeId, "pass-with-workaround")
        let workaroundErrors = VerdictValidator.ValidateMarkdown(workaroundVerdict, "spikes/$spikeId/VERDICT.md", spikeId, runners)
        Assert.Contains(
            workaroundErrors,
            e -> e.Contains("cross-build-only", StringComparison.Ordinal) &&
                 e.Contains("linux-arm64", StringComparison.Ordinal)
        )

        let failVerdict =
            "- **Owner Decision:** Investigating linker mismatch.\n" +
            "- **Blocked Phases:** P02.01\n\n" +
            BuildBaseVerdict(spikeId, "fail")
        let failErrors = VerdictValidator.ValidateMarkdown(failVerdict, "spikes/$spikeId/VERDICT.md", spikeId, runners)
        Assert.Contains(
            failErrors,
            e -> e.Contains("cross-build-only", StringComparison.Ordinal) &&
                 e.Contains("linux-arm64", StringComparison.Ordinal) &&
                 e.Contains("not-run", StringComparison.Ordinal)
        )

        let failJson =
            "{\n" +
            "  \"spikeId\": \"$spikeId\",\n" +
            "  \"rid\": \"win-arm64\",\n" +
            "  \"runnerMode\": \"cross-build-only\",\n" +
            "  \"status\": \"fail\",\n" +
            "  \"runUrl\": \"$SampleCiRun\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"exitCode\": 1 }\n" +
            "}"
        let failJsonErrors = SpikeResultValidator.ValidateJson(failJson, "bad-cross-fail.json", runners)
        Assert.Contains(
            failJsonErrors,
            e -> e.Contains("cross-build-only", StringComparison.Ordinal) &&
                 e.Contains("not-run", StringComparison.Ordinal)
        )
    }

    @Fact
    public func RejectsMalformedRunnerRecordMissingRidOrSubstituteHost() {
        let badRunners =
            "| RID | Mode | Runner | Substitute Host | Notes |\n" +
            "| --- | --- | --- | --- | --- |\n" +
            "| `linux-x64` | `native` | `ubuntu-24.04` | — | OK. |\n" +
            "| `linux-arm64` | `cross-build-only` | `ubuntu-24.04` | — | Missing substitute host. |\n"

        let record = RunnerRecordParser.ParseMarkdown(badRunners, "bad-runners.md")
        Assert.False(record.IsValid)
        Assert.Contains(record.Errors, e -> e.Contains("substitute host", StringComparison.OrdinalIgnoreCase))
        Assert.Contains(record.Errors, e -> e.Contains("missing required target RID 'win-x64'", StringComparison.Ordinal))
    }

    @Fact
    public func RejectsInvalidVerdictToken() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict =
            "# S1: Bad Verdict Token\n\n" +
            "- **Spike:** S1\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `passed` | $SampleCiRun | Invalid token. |\n" +
            "| `linux-arm64` | `not-run` | — | Cross-build only. |\n" +
            "| `linux-musl-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Skipped. |\n" +
            "| `osx-arm64` | `not-run` | — | Skipped. |\n" +
            "| `win-x64` | `not-run` | — | Skipped. |\n" +
            "| `win-arm64` | `not-run` | — | Skipped. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(errors, e -> e.Contains("invalid verdict 'passed'", StringComparison.Ordinal))
    }

    @Fact
    public func RejectsMissingTargetRid() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict =
            "# S1: Missing RID\n\n" +
            "- **Spike:** S1\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `pass` | $SampleCiRun | OK. |\n" +
            "| `linux-arm64` | `not-run` | — | Cross-build only. |\n" +
            "| `linux-musl-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Skipped. |\n" +
            "| `osx-arm64` | `not-run` | — | Skipped. |\n" +
            "| `win-x64` | `not-run` | — | Skipped. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(errors, e -> e.Contains("missing target verdict row for RID 'win-arm64'", StringComparison.Ordinal))
    }

    @Fact
    public func RejectsFailVerdictMissingOwnerDecisionOrBlockedPhases() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict =
            "# S2: Unowned Failure\n\n" +
            "- **Spike:** S2\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `fail` | $SampleCiRun | Failed. |\n" +
            "| `linux-arm64` | `not-run` | — | Cross-build only. |\n" +
            "| `linux-musl-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Skipped. |\n" +
            "| `osx-arm64` | `not-run` | — | Skipped. |\n" +
            "| `win-x64` | `not-run` | — | Skipped. |\n" +
            "| `win-arm64` | `not-run` | — | Skipped. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s2/VERDICT.md", "s2", runners)
        Assert.Contains(errors, e -> e.Contains("Owner Decision", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.Contains("Blocked Phases", StringComparison.Ordinal))
    }

    @Fact
    public func ValidatesSpikeResultJsonSchemaAndRejectsInvalidResults() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")

        let validPass =
            "{\n" +
            "  \"spikeId\": \"S5\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"pass\",\n" +
            "  \"runUrl\": \"$SampleCiRun\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"elapsedMs\": 42 }\n" +
            "}"
        Assert.Empty(SpikeResultValidator.ValidateJson(validPass, "valid-pass.json", runners))

        let validNotRun =
            "{\n" +
            "  \"spikeId\": \"S5\",\n" +
            "  \"rid\": \"win-arm64\",\n" +
            "  \"runnerMode\": \"cross-build-only\",\n" +
            "  \"status\": \"not-run\",\n" +
            "  \"runUrl\": \"\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": {}\n" +
            "}"
        Assert.Empty(SpikeResultValidator.ValidateJson(validNotRun, "valid-not-run.json", runners))

        let invalidCrossPass =
            "{\n" +
            "  \"spikeId\": \"S5\",\n" +
            "  \"rid\": \"win-arm64\",\n" +
            "  \"runnerMode\": \"cross-build-only\",\n" +
            "  \"status\": \"pass\",\n" +
            "  \"runUrl\": \"$SampleCiRun\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": {}\n" +
            "}"
        let crossErrors = SpikeResultValidator.ValidateJson(invalidCrossPass, "bad-cross.json", runners)
        Assert.Contains(crossErrors, e -> e.Contains("cross-build-only", StringComparison.Ordinal))

        let badDateOnly = validPass.Replace("2026-12-16T20:00:00Z", "12/16/2026")
        let dateErrors = SpikeResultValidator.ValidateJson(badDateOnly, "bad-date.json", runners)
        Assert.Contains(dateErrors, e -> e.Contains("ISO-8601 UTC", StringComparison.Ordinal))

        let badNoZone = validPass.Replace("2026-12-16T20:00:00Z", "2026-12-16T20:00:00")
        let noZoneErrors = SpikeResultValidator.ValidateJson(badNoZone, "no-zone.json", runners)
        Assert.Contains(noZoneErrors, e -> e.Contains("ISO-8601 UTC", StringComparison.Ordinal))

        let validOffsetUtc = validPass.Replace("2026-12-16T20:00:00Z", "2026-12-16T20:00:00.123+00:00")
        Assert.Empty(SpikeResultValidator.ValidateJson(validOffsetUtc, "offset-utc.json", runners))
    }

    @Fact
    public func RejectsGsharpGapBulletContainingPipeWithoutIssueOrSlice() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "not-run") +
            "\n## G# Gaps\n\n" +
            "- Bitwise `a | b` pattern fails codegen without issue link\n" +
            "- Follow-up bullet also missing issue link\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.True(errors.Length >= 4, "Expected both bullets to fail issue and slice checks:\n${string.Join("\n", errors)}")
    }

    @Fact
    public func RejectsNonExistentExplicitSpikesDirectory() {
        let root = RepoPaths.FindRepoRoot()
        let runnersPath = Path.Combine(root, "ci", "runners.md")
        let missingDir = Path.Combine(root, "spikes-does-not-exist-xyz")

        let report = SpikeCheckRunner.Run(
            runnersPath,
            missingDir,
            true,
            Array.Empty[string](),
            Array.Empty[string]()
        )
        Assert.False(report.IsSuccess)
        Assert.Contains(report.Errors, e -> e.Contains("does not exist", StringComparison.Ordinal))
    }

    @Fact
    public func RepositoryWorkflowMatrices_MatchRunnerRecordAndDetectDrift() {
        let root = RepoPaths.FindRepoRoot()
        let runners = RunnerRecordParser.ParseFile(Path.Combine(root, "ci", "runners.md"))
        Assert.True(runners.IsValid)

        let ciPath = Path.Combine(root, ".github", "workflows", "ci.yml")
        let spikePath = Path.Combine(root, ".github", "workflows", "spike.yml")

        let ciErrors = WorkflowMatrixValidator.ValidateFile(ciPath, runners)
        Assert.True(ciErrors.Length == 0, string.Join("\n", ciErrors))

        let spikeErrors = WorkflowMatrixValidator.ValidateFile(spikePath, runners)
        Assert.True(spikeErrors.Length == 0, string.Join("\n", spikeErrors))

        let benchErrors = WorkflowMatrixValidator.ValidateFile(Path.Combine(root, ".github", "workflows", "benchmark-matrix.yml"), runners)
        Assert.True(benchErrors.Length == 0, string.Join("\n", benchErrors))

        let ciContent = File.ReadAllText(ciPath).Replace("\r\n", "\n")
        let driftedYaml = ciContent.Replace("runner: windows-2025", "runner: windows-2022")
        let driftErrors = WorkflowMatrixValidator.ValidateYaml(driftedYaml, ciPath, runners)
        Assert.Contains(driftErrors, e -> e.Contains("win-x64", StringComparison.Ordinal) && e.Contains("windows-2022", StringComparison.Ordinal))

        let matrixRunnerExpr = "$" + "{{ matrix.runner }}"
        let calleeRunnerExpr = "$" + "{{ fromJSON(inputs.target).runner }}"
        let targetContent = File.ReadAllText(Path.Combine(Path.GetDirectoryName(ciPath)!!, "ci-target.yml")).Replace("\r\n", "\n")
        using let workflows = TestTempDirectory("product-matrix")
        let callerPath = workflows.ChildPath("ci.yml")
        let calleePath = workflows.ChildPath("ci-target.yml")
        let hardcodedRunsOn = targetContent.Replace("runs-on: $calleeRunnerExpr", "runs-on: ubuntu-24.04")
        File.WriteAllText(calleePath, hardcodedRunsOn)
        let runsOnErrors = WorkflowMatrixValidator.ValidateYaml(ciContent, callerPath, runners)
        Assert.Contains(runsOnErrors, e -> e.Contains("runs-on", StringComparison.Ordinal) && e.Contains("ubuntu-24.04", StringComparison.Ordinal))

        let enabledExpr = "$" + "{{ inputs.enabled }}"
        File.WriteAllText(calleePath, targetContent.Replace("if: $enabledExpr", "if: true"))
        let ungatedErrors = WorkflowMatrixValidator.ValidateYaml(ciContent, callerPath, runners)
        Assert.Contains(ungatedErrors, e -> e.Contains("before runner allocation", StringComparison.Ordinal))

        let removedRow = ciContent.Substring(0, ciContent.IndexOf("          - rid: win-arm64", StringComparison.Ordinal)) +
            ciContent.Substring(ciContent.IndexOf("    uses: ./.github/workflows/ci-target.yml", StringComparison.Ordinal))
        let missingErrors = WorkflowMatrixValidator.ValidateYaml(removedRow, ciPath, runners)
        Assert.Contains(missingErrors, e -> e.Contains("missing matrix target RID 'win-arm64'", StringComparison.Ordinal))

        let driftedContainer = File.ReadAllText(spikePath).Replace("container_image: alpine:3.21", "container_image: alpine:3.20")
        let containerErrors = WorkflowMatrixValidator.ValidateYaml(driftedContainer, spikePath, runners)
        Assert.Contains(containerErrors, e -> e.Contains("alpine:3.20", StringComparison.Ordinal))

        // A fixed docker image must fail even with a valid CONTAINER_IMAGE binding.
        let containerVarRef = "\"$" + "CONTAINER_IMAGE\""
        let hardcodedCiDocker = targetContent.Replace("$containerVarRef sh -euxc", "alpine:3.21 sh -euxc")
        File.WriteAllText(calleePath, hardcodedCiDocker)
        let hardcodedCiErrors = WorkflowMatrixValidator.ValidateYaml(ciContent, callerPath, runners)
        Assert.Contains(hardcodedCiErrors, e -> e.Contains("alpine:3.21", StringComparison.Ordinal) && e.Contains("docker", StringComparison.OrdinalIgnoreCase))

        // Extra matrix axis under strategy.matrix (anything other than 'include') must fail.
        let extraAxisCi = ciContent.Replace("      matrix:\n        include:", "      matrix:\n        flavor: [a, b]\n        include:")
        let extraAxisErrors = WorkflowMatrixValidator.ValidateYaml(extraAxisCi, ciPath, runners)
        Assert.Contains(extraAxisErrors, e -> e.Contains("unsupported matrix key 'flavor'", StringComparison.Ordinal))

        // Quoted boolean for alpine (e.g. alpine: "false") must fail because GitHub Actions treats nonempty strings as truthy.
        let quotedAlpineCi = ciContent.Replace("alpine: false", "alpine: \"false\"")
        let quotedAlpineErrors = WorkflowMatrixValidator.ValidateYaml(quotedAlpineCi, ciPath, runners)
        Assert.Contains(quotedAlpineErrors, e -> e.Contains("unquoted YAML boolean", StringComparison.Ordinal))

        // Mismatched os_family (e.g. win-arm64 using os_family: linux) must fail.
        let badOsFamilyCi = ciContent.Replace(
            "- rid: win-arm64\n            os_family: windows",
            "- rid: win-arm64\n            os_family: linux"
        )
        let osFamilyErrors = WorkflowMatrixValidator.ValidateYaml(badOsFamilyCi, ciPath, runners)
        Assert.Contains(osFamilyErrors, e -> e.Contains("win-arm64", StringComparison.Ordinal) && e.Contains("os_family", StringComparison.Ordinal))

        // Single-quoted shell variable '$CONTAINER_IMAGE' does not expand in bash and must fail.
        let singleQuotedVarRef = "'$" + "CONTAINER_IMAGE'"
        let singleQuotedCi = targetContent.Replace("$containerVarRef sh -euxc", "$singleQuotedVarRef sh -euxc")
        File.WriteAllText(calleePath, singleQuotedCi)
        let singleQuotedErrors = WorkflowMatrixValidator.ValidateYaml(ciContent, callerPath, runners)
        Assert.Contains(singleQuotedErrors, e -> e.Contains("docker", StringComparison.OrdinalIgnoreCase))

        // Commented-out '# docker run "$CONTAINER_IMAGE"' must not satisfy the container image check.
        let commentedDockerCi = targetContent.Replace("docker run --rm \\", "# docker run --rm \\")
        File.WriteAllText(calleePath, commentedDockerCi)
        let commentedDockerErrors = WorkflowMatrixValidator.ValidateYaml(ciContent, callerPath, runners)
        Assert.Contains(commentedDockerErrors, e -> e.Contains("no 'docker run' invocation", StringComparison.Ordinal))

        // Step-level env overriding a job-level matrix binding with a fixed image must fail.
        let matrixContainerExpr = "$" + "{{ matrix.container_image }}"
        let calleeContainerExpr = "$" + "{{ fromJSON(inputs.target).container_image }}"
        let jobEnvWithStepOverride = targetContent
            .Replace(
                "    env:\n      CI_JOB_TIMEOUT_MINUTES:",
                "    env:\n      CONTAINER_IMAGE: $calleeContainerExpr\n      CI_JOB_TIMEOUT_MINUTES:"
            )
            .Replace(
                "          CONTAINER_IMAGE: $calleeContainerExpr",
                "          CONTAINER_IMAGE: alpine:3.21"
            )
        File.WriteAllText(calleePath, jobEnvWithStepOverride)
        let overrideErrors = WorkflowMatrixValidator.ValidateYaml(ciContent, callerPath, runners)
        Assert.Contains(overrideErrors, e -> e.Contains("docker", StringComparison.OrdinalIgnoreCase))

        // Step-level env placed AFTER run: must still be parsed and accepted.
        let envAfterRunYaml =
            "name: EnvAfterRun\n" +
            "jobs:\n" +
            "  build-and-test:\n" +
            "    runs-on: $matrixRunnerExpr\n" +
            "    strategy:\n" +
            "      matrix:\n" +
            "        include:\n" +
            "          - rid: linux-x64\n" +
            "            os_family: linux\n" +
            "            runner: ubuntu-24.04\n" +
            "            runner_mode: native\n" +
            "            alpine: false\n" +
            "            container_image: \"\"\n" +
            "          - rid: linux-arm64\n" +
            "            os_family: linux\n" +
            "            runner: ubuntu-24.04-arm\n" +
            "            runner_mode: native\n" +
            "            alpine: false\n" +
            "            container_image: \"\"\n" +
            "          - rid: linux-musl-x64\n" +
            "            os_family: linux-musl\n" +
            "            runner: ubuntu-24.04\n" +
            "            runner_mode: native\n" +
            "            alpine: true\n" +
            "            container_image: alpine:3.21\n" +
            "          - rid: linux-musl-arm64\n" +
            "            os_family: linux-musl\n" +
            "            runner: ubuntu-24.04-arm\n" +
            "            runner_mode: native\n" +
            "            alpine: true\n" +
            "            container_image: alpine:3.21\n" +
            "          - rid: osx-arm64\n" +
            "            os_family: macos\n" +
            "            runner: macos-15\n" +
            "            runner_mode: native\n" +
            "            alpine: false\n" +
            "            container_image: \"\"\n" +
            "          - rid: win-x64\n" +
            "            os_family: windows\n" +
            "            runner: windows-2025\n" +
            "            runner_mode: native\n" +
            "            alpine: false\n" +
            "            container_image: \"\"\n" +
            "          - rid: win-arm64\n" +
            "            os_family: windows\n" +
            "            runner: windows-11-arm\n" +
            "            runner_mode: native\n" +
            "            alpine: false\n" +
            "            container_image: \"\"\n" +
            "    steps:\n" +
            "      - name: Alpine step with env after run\n" +
            "        run: |\n" +
            "          docker run --rm $containerVarRef sh -c 'true'\n" +
            "        env:\n" +
            "          CONTAINER_IMAGE: $matrixContainerExpr\n"
        let envAfterRunErrors = WorkflowMatrixValidator.ValidateYaml(envAfterRunYaml, "env-after-run-ci.yml", runners)
        Assert.True(envAfterRunErrors.Length == 0, string.Join("\n", envAfterRunErrors))

        // Inline YAML comment on 'include:' must still parse cleanly.
        let commentedIncludeYaml = ciContent.Replace("        include:", "        include: # matrix targets")
        let commentedIncludeErrors = WorkflowMatrixValidator.ValidateYaml(commentedIncludeYaml, ciPath, runners)
        Assert.True(commentedIncludeErrors.Length == 0, string.Join("\n", commentedIncludeErrors))

        // Bare GitHub expression '${{ matrix.container_image }}' with internal spaces must stay a single token and pass.
        let bareExprYaml = envAfterRunYaml.Replace(
            "docker run --rm $containerVarRef sh -c 'true'",
            "docker run --rm $matrixContainerExpr sh -c true"
        )
        let bareExprErrors = WorkflowMatrixValidator.ValidateYaml(bareExprYaml, "bare-expr-ci.yml", runners)
        Assert.True(bareExprErrors.Length == 0, string.Join("\n", bareExprErrors))

        // Multi-argument export reassigning CONTAINER_IMAGE after FOO=1 must fail.
        let multiExportYaml = envAfterRunYaml.Replace(
            "docker run --rm $containerVarRef sh -c 'true'",
            "export FOO=1 CONTAINER_IMAGE=alpine:3.21\n          docker run --rm $containerVarRef sh -c 'true'"
        )
        let multiExportErrors = WorkflowMatrixValidator.ValidateYaml(multiExportYaml, "multi-export-ci.yml", runners)
        Assert.Contains(multiExportErrors, e -> e.Contains("docker", StringComparison.OrdinalIgnoreCase))

        // Step starting with '- run: |' followed by sibling 'env:' at run's column:
        // must parse sibling env cleanly (failing when fixed, passing when matrix-bound).
        let dashRunStepOverrideYaml = envAfterRunYaml.Replace(
            "      - name: Alpine step with env after run\n" +
            "        run: |\n" +
            "          docker run --rm $containerVarRef sh -c 'true'\n" +
            "        env:\n" +
            "          CONTAINER_IMAGE: $matrixContainerExpr",
            "      - run: |\n" +
            "          docker run --rm $containerVarRef sh -c 'true'\n" +
            "        env:\n" +
            "          CONTAINER_IMAGE: alpine:3.21"
        )
        let dashRunOverrideErrors = WorkflowMatrixValidator.ValidateYaml(dashRunStepOverrideYaml, "dash-run-override-ci.yml", runners)
        Assert.Contains(dashRunOverrideErrors, e -> e.Contains("docker", StringComparison.OrdinalIgnoreCase))

        let dashRunStepValidYaml = dashRunStepOverrideYaml.Replace(
            "          CONTAINER_IMAGE: alpine:3.21",
            "          CONTAINER_IMAGE: $matrixContainerExpr"
        )
        let dashRunValidErrors = WorkflowMatrixValidator.ValidateYaml(dashRunStepValidYaml, "dash-run-valid-ci.yml", runners)
        Assert.True(dashRunValidErrors.Length == 0, string.Join("\n", dashRunValidErrors))
    }

    @Fact
    public func NumberedSpikeFallsBackToInlineMatrixOnlyWhenInferredCallerIsAbsent() {
        let root = RepoPaths.FindRepoRoot()
        let runners = RunnerRecordParser.ParseFile(Path.Combine(root, "ci", "runners.md"))
        let path = Path.Combine(root, ".github", "workflows", "spike-s5.yml")
        let yaml = File.ReadAllText(Path.Combine(Path.GetDirectoryName(path)!!, "benchmark-matrix.yml"))
            .Replace("  bench:", "  spike:")
        let valid = WorkflowMatrixValidator.ValidateYaml(yaml, path, runners)
        Assert.True(valid.Length == 0, string.Join("\n", valid))

        let missing = WorkflowMatrixValidator.ValidateYaml(yaml, path, runners, "spike-s5")
        Assert.Contains(missing, e -> e.Contains("could not find expected matrix job 'spike-s5'", StringComparison.Ordinal))
        let both = yaml + "\n  spike-s5:\n    uses: ./.github/workflows/unrelated.yml\n"
        let invalid = WorkflowMatrixValidator.ValidateYaml(both, path, runners)
        Assert.Contains(invalid, e -> e.Contains("job 'spike-s5' must use", StringComparison.Ordinal))
    }

    @Fact
    public func NumberedSpikeCallerValidatesScopeAndFollowsLocalMatrix() {
        let root = RepoPaths.FindRepoRoot()
        let workflows = Path.Combine(root, ".github", "workflows")
        let runners = RunnerRecordParser.ParseFile(Path.Combine(root, "ci", "runners.md"))
        let path = Path.Combine(workflows, "spike-s3.yml")
        let caller = "jobs:\n  spike-s3:\n    uses: ./.github/workflows/spike.yml\n" +
            "    with:\n      spike_id: S3\n      os_scope: unix\n"
        let valid = WorkflowMatrixValidator.ValidateYaml(caller, path, runners)
        Assert.True(valid.Length == 0, string.Join("\n", valid))

        let badScope = WorkflowMatrixValidator.ValidateYaml(caller.Replace("os_scope: unix", "os_scope: linux"), path, runners)
        Assert.Contains(badScope, e -> e.Contains("os_scope", StringComparison.Ordinal))
        let wrongId = WorkflowMatrixValidator.ValidateYaml(caller.Replace("spike_id: S3", "spike_id: S4"), path, runners)
        Assert.Contains(wrongId, e -> e.Contains("spike_id", StringComparison.Ordinal))
        let wrongWorkflow = WorkflowMatrixValidator.ValidateYaml(caller.Replace("spike.yml", "unrelated.yml"), path, runners)
        Assert.Contains(wrongWorkflow, e -> e.Contains("must use", StringComparison.Ordinal))

        using let temp = TestTempDirectory("spike-caller")
        File.WriteAllText(temp.ChildPath("spike.yml"), File.ReadAllText(Path.Combine(workflows, "spike.yml")))
        let missingTarget = WorkflowMatrixValidator.ValidateYaml(caller, temp.ChildPath("spike-s3.yml"), runners)
        Assert.Contains(missingTarget, e -> e.Contains("spike-target.yml", StringComparison.Ordinal))
    }

    @Fact
    public func SpikeMatrixValidatorFollowsTheTargetRowThroughTheRunnerGateAndDockerStep() {
        let root = RepoPaths.FindRepoRoot()
        let runners = RunnerRecordParser.ParseFile(Path.Combine(root, "ci", "runners.md"))
        let workflows = Path.Combine(root, ".github", "workflows")
        let caller = File.ReadAllText(Path.Combine(workflows, "spike.yml"))
        let target = File.ReadAllText(Path.Combine(workflows, "spike-target.yml"))
        using let temp = TestTempDirectory("spike-workflows")
        let callerPath = temp.ChildPath("spike.yml")
        let targetPath = temp.ChildPath("spike-target.yml")

        File.WriteAllText(callerPath, caller)
        let missing = WorkflowMatrixValidator.ValidateFile(callerPath, runners)
        Assert.Contains(missing, e -> e.Contains("missing called workflow", StringComparison.Ordinal))

        File.WriteAllText(targetPath, target)
        let wrongRow = WorkflowMatrixValidator.ValidateYaml(caller.Replace("toJSON(matrix)", "toJSON(inputs)"), callerPath, runners)
        Assert.Contains(wrongRow, e -> e.Contains("toJSON(matrix)", StringComparison.Ordinal))

        let containerVarRef = "\"$" + "CONTAINER_IMAGE\""
        let drifted = target
            .Replace("inputs.enabled", "true")
            .Replace("fromJSON(inputs.target).runner }}", "'ubuntu-24.04' }}")
            .Replace("$containerVarRef sh -eux", "alpine:3.21 sh -eux")
        File.WriteAllText(targetPath, drifted)
        let errors = WorkflowMatrixValidator.ValidateFile(callerPath, runners)
        Assert.Contains(errors, e -> e.Contains("inputs.enabled", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.Contains("runs-on", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.Contains("alpine:3.21", StringComparison.Ordinal) && e.Contains("docker", StringComparison.OrdinalIgnoreCase))
    }

    @Fact
    public func RejectsHeadingSectionOverallVerdictFailWithoutOwnerDecision() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict =
            "# S2: Heading Overall Fail\n\n" +
            "- **Spike:** S2\n\n" +
            "## Overall Verdict\n\n" +
            "fail\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-arm64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Skipped. |\n" +
            "| `osx-arm64` | `not-run` | — | Skipped. |\n" +
            "| `win-x64` | `not-run` | — | Skipped. |\n" +
            "| `win-arm64` | `not-run` | — | Skipped. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s2/VERDICT.md", "s2", runners)
        Assert.Contains(errors, e -> e.Contains("Owner Decision", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.Contains("Blocked Phases", StringComparison.Ordinal))

        let inlineCodeFailVerdict = verdict.Replace(
            "## Overall Verdict\n\nfail",
            "- **Overall Verdict:** `fail` — see notes"
        )
        let inlineErrors = VerdictValidator.ValidateMarkdown(inlineCodeFailVerdict, "spikes/s2/VERDICT.md", "s2", runners)
        Assert.Contains(inlineErrors, e -> e.Contains("Owner Decision", StringComparison.Ordinal))
        Assert.Contains(inlineErrors, e -> e.Contains("Blocked Phases", StringComparison.Ordinal))
    }

    @Fact
    public func CrossChecksVerdictRowsAgainstSuppliedSpikeResultsForMatchingRunUrl() {
        using let temp = TestTempDirectory("spikecheck-crosscheck")
        let runnersPath = temp.ChildPath("runners.md")
        let spikesDir = temp.ChildPath("spikes")
        let s1Dir = Path.Combine(spikesDir, "s1-startup")
        let _ = Directory.CreateDirectory(s1Dir)
        let verdictPath = Path.Combine(s1Dir, "VERDICT.md")
        let matchingFailResult = temp.ChildPath("fail-same-run.json")
        let unrelatedFailResult = temp.ChildPath("fail-other-run.json")
        let passResult = temp.ChildPath("pass-same-run.json")
        let attempt1FailResult = temp.ChildPath("fail-attempt1.json")
        let attempt2PassResult = temp.ChildPath("pass-attempt2.json")

        File.WriteAllText(runnersPath, FixtureRunnersMarkdown)
        File.WriteAllText(verdictPath, BuildBaseVerdict("S1", "not-run"))

        // Conflicting fail result for the EXACT same CI run URL cited by VERDICT.md -> must fail.
        File.WriteAllText(
            matchingFailResult,
            "{\n" +
            "  \"spikeId\": \"S1\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"fail\",\n" +
            "  \"runUrl\": \"$SampleCiRun\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"exitCode\": 1 }\n" +
            "}\n"
        )

        let conflictReport = SpikeCheckRunner.Run(
            runnersPath,
            spikesDir,
            true,
            []string{matchingFailResult},
            nil,
            Array.Empty[string]()
        )
        Assert.False(conflictReport.IsSuccess)
        Assert.Contains(
            conflictReport.Errors,
            e -> e.Contains("conflicts with supplied spike result", StringComparison.Ordinal) &&
                 e.Contains("linux-x64", StringComparison.Ordinal)
        )

        // Fail result for an UNRELATED CI run URL -> verdict citing SampleCiRun remains untouched.
        File.WriteAllText(
            unrelatedFailResult,
            "{\n" +
            "  \"spikeId\": \"S1\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"fail\",\n" +
            "  \"runUrl\": \"https://github.com/intergalactive/galaxy/actions/runs/999999999\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"exitCode\": 1 }\n" +
            "}\n"
        )

        let unrelatedReport = SpikeCheckRunner.Run(
            runnersPath,
            spikesDir,
            true,
            []string{unrelatedFailResult},
            nil,
            Array.Empty[string]()
        )
        Assert.True(unrelatedReport.IsSuccess, string.Join("\n", unrelatedReport.Errors))

        // pass-with-workaround in VERDICT.md is compatible with an observed 'pass' JSON result.
        let workaroundVerdict = BuildBaseVerdict("S1", "not-run").Replace(
            "| `linux-x64` | `pass` |",
            "| `linux-x64` | `pass-with-workaround` |"
        )
        File.WriteAllText(verdictPath, workaroundVerdict)
        File.WriteAllText(
            passResult,
            "{\n" +
            "  \"spikeId\": \"S1\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"pass\",\n" +
            "  \"runUrl\": \"$SampleCiRun/attempts/1\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"exitCode\": 0 }\n" +
            "}\n"
        )
        let workaroundReport = SpikeCheckRunner.Run(
            runnersPath,
            spikesDir,
            true,
            []string{passResult},
            nil,
            Array.Empty[string]()
        )
        Assert.True(workaroundReport.IsSuccess, string.Join("\n", workaroundReport.Errors))

        // Attempt-aware matching: verdict citing attempts/2 does NOT conflict with fail from attempts/1,
        // but DOES conflict with fail from attempts/2.
        let attempt2Verdict = BuildBaseVerdict("S1", "not-run").Replace(SampleCiRun, "$SampleCiRun/attempts/2")
        File.WriteAllText(verdictPath, attempt2Verdict)
        File.WriteAllText(
            attempt1FailResult,
            "{\n" +
            "  \"spikeId\": \"S1\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"fail\",\n" +
            "  \"runUrl\": \"$SampleCiRun/attempts/1\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"exitCode\": 1 }\n" +
            "}\n"
        )
        let diffAttemptReport = SpikeCheckRunner.Run(
            runnersPath,
            spikesDir,
            true,
            []string{attempt1FailResult},
            nil,
            Array.Empty[string]()
        )
        Assert.True(diffAttemptReport.IsSuccess, string.Join("\n", diffAttemptReport.Errors))

        File.WriteAllText(
            attempt2PassResult,
            "{\n" +
            "  \"spikeId\": \"S1\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"fail\",\n" +
            "  \"runUrl\": \"$SampleCiRun/attempts/2\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"exitCode\": 1 }\n" +
            "}\n"
        )
        let sameAttemptReport = SpikeCheckRunner.Run(
            runnersPath,
            spikesDir,
            true,
            []string{attempt2PassResult},
            nil,
            Array.Empty[string]()
        )
        Assert.False(sameAttemptReport.IsSuccess)
        Assert.Contains(
            sameAttemptReport.Errors,
            e -> e.Contains("conflicts with supplied spike result", StringComparison.Ordinal)
        )
    }

    @Fact
    public func IgnoresFencedCodeBlockExamplesInRunnerRecordAndVerdicts() {
        let runnersWithFencedExample =
            "# CI Runner Record\n\n" +
            "Example format:\n\n" +
            "```markdown\n" +
            "| RID | Mode | Runner | Substitute Host | Notes |\n" +
            "| --- | --- | --- | --- | --- |\n" +
            "| `bogus-rid` | `invalid` | — | — | Fenced example must not shadow the real table. |\n" +
            "```\n\n" +
            "~~~markdown\n" +
            "| RID | Mode | Runner |\n" +
            "| --- | --- | --- |\n" +
            "| `another-bogus` | `native` | `fake` |\n" +
            "~~~\n\n" +
            FixtureRunnersMarkdown

        let runners = RunnerRecordParser.ParseMarkdown(runnersWithFencedExample, "runners.md")
        Assert.True(runners.IsValid, string.Join("\n", runners.Errors))
        Assert.Equal(7, runners.Entries.Count)

        let failWithOnlyFencedGovernance =
            "# S2: Fenced Example Only\n\n" +
            "- **Spike:** S2\n\n" +
            "```markdown\n" +
            "- **Owner Decision:** Sample owner decision inside backtick fence.\n" +
            "- **Blocked Phases:** P02.01\n" +
            "```\n\n" +
            "~~~\n" +
            "## Owner Decision\n" +
            "Sample decision inside tilde fence.\n\n" +
            "## Blocked Phases\n" +
            "P03.01\n" +
            "~~~\n\n" +
            "| RID | Verdict | CI Run | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| `linux-x64` | `fail` | $SampleCiRun | Real failure. |\n" +
            "| `linux-arm64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-x64` | `not-run` | — | Skipped. |\n" +
            "| `linux-musl-arm64` | `not-run` | — | Skipped. |\n" +
            "| `osx-arm64` | `not-run` | — | Skipped. |\n" +
            "| `win-x64` | `not-run` | — | Skipped. |\n" +
            "| `win-arm64` | `not-run` | — | Skipped. |\n"

        let errors = VerdictValidator.ValidateMarkdown(failWithOnlyFencedGovernance, "spikes/s2/VERDICT.md", "s2", runners)
        Assert.Contains(errors, e -> e.Contains("Owner Decision", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.Contains("Blocked Phases", StringComparison.Ordinal))
    }

    @Fact
    public func RejectsVerdictWhoseDeclaredSpikeIdDiffersFromDirectory() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "pass")

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/S3-unix-pty/VERDICT.md", "S3-unix-pty", runners)
        Assert.Contains(errors, e -> e.Contains("does not match directory", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.Contains("cross-build-only", StringComparison.Ordinal) && e.Contains("S3", StringComparison.Ordinal))
    }

    @Fact
    public func RejectsTrailingJunkInCiRunUrlForVerdictsAndJsonResults() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let badUrl = "${SampleCiRun}oops"

        let verdictBare = BuildBaseVerdict("S1", "not-run").Replace(SampleCiRun, badUrl)
        let bareErrors = VerdictValidator.ValidateMarkdown(verdictBare, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(bareErrors, e -> e.Contains("CI run URL", StringComparison.OrdinalIgnoreCase))

        let verdictLink = BuildBaseVerdict("S1", "not-run").Replace(SampleCiRun, "[CI]($badUrl)")
        let linkErrors = VerdictValidator.ValidateMarkdown(verdictLink, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(linkErrors, e -> e.Contains("CI run URL", StringComparison.OrdinalIgnoreCase))

        let badJson =
            "{\n" +
            "  \"spikeId\": \"S1\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"pass\",\n" +
            "  \"runUrl\": \"$badUrl\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": {}\n" +
            "}"
        let jsonErrors = SpikeResultValidator.ValidateJson(badJson, "bad-url.json", runners)
        Assert.Contains(jsonErrors, e -> e.Contains("runUrl", StringComparison.Ordinal))
    }

    @Fact
    public func HandlesEscapedPipesInsideGsharpGapMarkdownTableCells() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "not-run") +
            "\n## G# Gaps\n\n" +
            "| Gap | Upstream Issue | First Waiting Slice | Notes |\n" +
            "| --- | --- | --- | --- |\n" +
            "| Bitwise `a \\| b` codegen issue | DavidObando/gsharp#7010 | P01.02 | Escaped pipe inside cell. |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.True(errors.Length == 0, string.Join("\n", errors))
    }

    @Fact
    public func RejectsMissingGapCellEvenWhenDescriptionMentionsWaitingSlice() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        let verdict = BuildBaseVerdict("S1", "not-run") +
            "\n## G# Gaps\n\n" +
            "| Gap | Upstream Issue | First Waiting Slice |\n" +
            "| --- | --- | --- |\n" +
            "| Regression in P01.03 | DavidObando/gsharp#7002 |\n"

        let errors = VerdictValidator.ValidateMarkdown(verdict, "spikes/s1/VERDICT.md", "s1", runners)
        Assert.Contains(errors, e -> e.Contains("Pnn.mm", StringComparison.Ordinal))
    }

    @Fact
    public func ValidatesCompleteSpikeResultSetAndRejectsMissingDuplicateOrWrongSpike() {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        using let temp = TestTempDirectory("spikecheck-set")
        let files = List[string]()

        for rid in SpikeCheckConstants.RequiredRids {
            let mode = runners.Entries[rid].Mode
            let status = if mode == "native" { "pass" } else { "not-run" }
            let runUrl = if mode == "native" { SampleCiRun } else { "" }
            let p = temp.ChildPath("spike-S5-$rid.json")
            File.WriteAllText(
                p,
                "{\n" +
                "  \"spikeId\": \"S5\",\n" +
                "  \"rid\": \"$rid\",\n" +
                "  \"runnerMode\": \"$mode\",\n" +
                "  \"status\": \"$status\",\n" +
                "  \"runUrl\": \"$runUrl\",\n" +
                "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
                "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
                "  \"metrics\": {}\n" +
                "}\n"
            )
            files.Add(p)
        }

        let completeErrors = SpikeResultValidator.ValidateResultSet(files.ToArray(), "S5", runners)
        Assert.True(completeErrors.Length == 0, string.Join("\n", completeErrors))

        let missingOne = files.GetRange(0, files.Count - 1).ToArray()
        let missingErrors = SpikeResultValidator.ValidateResultSet(missingOne, "S5", runners)
        Assert.Contains(missingErrors, e -> e.Contains("Missing spike result", StringComparison.Ordinal))

        let withDuplicate = List[string](files)
        withDuplicate.Add(files[0])
        let dupErrors = SpikeResultValidator.ValidateResultSet(withDuplicate.ToArray(), "S5", runners)
        Assert.Contains(dupErrors, e -> e.Contains("duplicate spike result", StringComparison.Ordinal))

        let wrongSpikeErrors = SpikeResultValidator.ValidateResultSet(files.ToArray(), "S3", runners)
        Assert.Contains(wrongSpikeErrors, e -> e.Contains("expected 'S3'", StringComparison.Ordinal))
    }

    @Theory
    @InlineData("S3", "unix", "linux-x64 linux-arm64 linux-musl-x64 linux-musl-arm64 osx-arm64", "win-x64")
    @InlineData("S4", "windows", "win-x64 win-arm64", "osx-arm64")
    public async func CliRequiresExactlyScopedResultsAndMatchingVerdictCoverage(
        spikeId string, osScope string, expectedRids string, excludedRid string
    ) Task {
        using let temp = TestTempDirectory("spike-scope")
        let runnersPath = Path.Combine(RepoPaths.FindRepoRoot(), "ci", "runners.md")
        let spikesDir = temp.ChildPath("spikes")
        let spikeDir = Path.Combine(spikesDir, "$spikeId-fixture")
        let _ = Directory.CreateDirectory(spikeDir)
        let verdictPath = Path.Combine(spikeDir, "VERDICT.md")
        let rids = expectedRids.Split(' ')
        let included = HashSet[string](rids, StringComparer.Ordinal)
        let files = List[string]()
        let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        opts.Arguments.AddRange([]string{
            typeof(SpikeCheckRunner).Assembly.Location, "--repo-root", temp.Path, "--runners-file", runnersPath,
            "--require-complete-spike", spikeId, "--os-scope", osScope
        })

        var verdict = "# $spikeId: Scope\n\n| RID | Verdict | CI Run |\n| --- | --- | --- |\n"
        for rid in SpikeCheckConstants.RequiredRids {
            let path = temp.ChildPath("$rid.json")
            File.WriteAllText(path,
                "{\"spikeId\":\"$spikeId\",\"rid\":\"$rid\",\"runnerMode\":\"native\"," +
                "\"status\":\"pass\",\"runUrl\":\"$SampleCiRun\",\"commit\":\"abc123\"," +
                "\"timestampUtc\":\"2026-12-17T01:00:00Z\",\"metrics\":{}}")
            if included.Contains(rid) {
                files.Add(path)
                opts.Arguments.AddRange([]string{"--check-result", path})
                verdict += "| $rid | pass-with-workaround | $SampleCiRun |\n"
            } else {
                verdict += "| $rid | not-run | — |\n"
            }
        }
        File.WriteAllText(verdictPath, verdict)
        let result = await ChildProcessRunner.RunAsync(opts)
        Assert.True(result.ExitCode == 0, result.StderrUtf8)

        let first = rids[0]
        File.Delete(verdictPath)
        let firstPath = files[0]
        let validJson = File.ReadAllText(firstPath)
        File.WriteAllText(firstPath, validJson.Replace("\"pass\"", "\"not-run\""))
        let incomplete = SpikeCheckRunner.Run(runnersPath, spikesDir, true, files.ToArray(), spikeId, Array.Empty[string](), osScope)
        Assert.Contains(incomplete.Errors, e -> e.Contains("Missing VERDICT.md", StringComparison.Ordinal))
        Assert.Contains(incomplete.Errors, e -> e.Contains("cannot record 'not-run'", StringComparison.Ordinal))

        let badVerdict = verdict
            .Replace("| $first | pass-with-workaround | $SampleCiRun |", "| $first | not-run | — |")
            .Replace("| $excludedRid | not-run | — |", "| $excludedRid | pass | $SampleCiRun |")
        File.WriteAllText(verdictPath, badVerdict)
        files[0] = temp.ChildPath("$excludedRid.json")
        let report = SpikeCheckRunner.Run(runnersPath, spikesDir, true, files.ToArray(), spikeId, Array.Empty[string](), osScope)
        Assert.Contains(report.Errors, e -> e.Contains("Missing spike result", StringComparison.Ordinal) && e.Contains(first, StringComparison.Ordinal))
        Assert.Contains(report.Errors, e -> e.Contains("unexpected spike result", StringComparison.Ordinal) && e.Contains(excludedRid, StringComparison.Ordinal))
        Assert.Contains(report.Errors, e -> e.Contains("must record 'not-run'", StringComparison.Ordinal) && e.Contains(excludedRid, StringComparison.Ordinal))
        Assert.Contains(report.Errors, e -> e.Contains("must record pass", StringComparison.Ordinal) && e.Contains(first, StringComparison.Ordinal))
    }

    @Fact
    public async func CliRejectsMultilineOsScope() Task {
        let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        opts.Arguments.AddRange([]string{
            typeof(SpikeCheckRunner).Assembly.Location, "--require-complete-spike", "S3", "--os-scope", "unix\n"
        })
        let result = await ChildProcessRunner.RunAsync(opts)
        Assert.Equal(2, result.ExitCode)
        Assert.Contains("--os-scope", result.StderrUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func CliValidatesFixtureDirectoryAndJsonResultEndToEnd() Task {
        using let temp = TestTempDirectory("spikecheck-cli")
        let runnersPath = temp.ChildPath("runners.md")
        let spikesDir = temp.ChildPath("spikes")
        let s5Dir = Path.Combine(spikesDir, "s5-sandbox")
        let _ = Directory.CreateDirectory(s5Dir)
        let verdictPath = Path.Combine(s5Dir, "VERDICT.md")
        let resultPath = temp.ChildPath("result.json")

        File.WriteAllText(runnersPath, FixtureRunnersMarkdown)
        File.WriteAllText(verdictPath, BuildBaseVerdict("S5", "not-run"))
        File.WriteAllText(
            resultPath,
            "{\n" +
            "  \"spikeId\": \"S5\",\n" +
            "  \"rid\": \"linux-x64\",\n" +
            "  \"runnerMode\": \"native\",\n" +
            "  \"status\": \"pass\",\n" +
            "  \"runUrl\": \"$SampleCiRun\",\n" +
            "  \"commit\": \"f6418df6cd6fdd7c46e1c1644cc34cc3fb4fbfe9\",\n" +
            "  \"timestampUtc\": \"2026-12-16T20:00:00Z\",\n" +
            "  \"metrics\": { \"ok\": true }\n" +
            "}\n"
        )

        let toolDll = typeof(SpikeCheckRunner).Assembly.Location

        let passOpts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        passOpts.Arguments.Add(toolDll)
        passOpts.Arguments.Add("--runners-file")
        passOpts.Arguments.Add(runnersPath)
        passOpts.Arguments.Add("--spikes-dir")
        passOpts.Arguments.Add(spikesDir)
        passOpts.Arguments.Add("--check-result")
        passOpts.Arguments.Add(resultPath)
        let passRes = await ChildProcessRunner.RunAsync(passOpts)
        Assert.True(passRes.ExitCode == 0, "Expected exit 0:\n${passRes.StdoutUtf8}\n${passRes.StderrUtf8}")

        // Now record 'pass' for S5 on cross-build-only linux-arm64 and verify CLI rejects it.
        File.WriteAllText(verdictPath, BuildBaseVerdict("S5", "pass"))
        let failOpts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        failOpts.Arguments.Add(toolDll)
        failOpts.Arguments.Add("--runners-file")
        failOpts.Arguments.Add(runnersPath)
        failOpts.Arguments.Add("--spikes-dir")
        failOpts.Arguments.Add(spikesDir)
        let failRes = await ChildProcessRunner.RunAsync(failOpts)
        Assert.Equal(1, failRes.ExitCode)
        Assert.Contains("cross-build-only", failRes.StderrUtf8, StringComparison.Ordinal)
    }

    @Fact
    public func P00ExitInventory_HasSortedWellFormedPhaseAndSliceIds() {
        let inventory = Path.Combine(RepoPaths.FindRepoRoot(), "tools", "Galaxy.SpikeCheck", "plan-ids.txt")
        let lines = File.ReadAllLines(inventory)
        Assert.Equal(28, lines.Length)
        for i in 0 ... lines.Length {
            let phase = "P" + i.ToString("D2")
            let ids = lines[i].Split(' ')
            Assert.Equal(phase, ids[0])
            Assert.True(ids.Length > 1, "Missing slices for '$phase'.")
            var previous = 0
            for j in 1 ... ids.Length {
                let id = ids[j]
                Assert.True(Regex.IsMatch(id, "\\A${phase}\\.[0-9]{2,3}\\z"), "Invalid slice '$id' for '$phase'.")
                let number = int32.Parse(id.Substring(4))
                let canonical = "$phase." + number.ToString("D2")
                Assert.True(number > previous && id == canonical, "Unsorted or invalid slice '$id'.")
                previous = number
            }
        }
    }

    @Theory
    @InlineData("valid", "")
    @InlineData("malformed", "malformed p00-exit JSON")
    @InlineData("duplicate-key", "Duplicate key 'p00Acceptance'")
    @InlineData("duplicate-target", "Duplicate key 'osx-arm64'")
    @InlineData("unknown-key", "Unknown key 'extra'")
    @InlineData("missing-key", "Missing key 'blocks'")
    @InlineData("missing-file", "Expected exactly one S3 p00-exit.json, found 0")
    @InlineData("duplicate-file", "Expected exactly one S3 p00-exit.json, found 2")
    @InlineData("table-mismatch", "target 'osx-arm64' status 'pass' disagrees with")
    @InlineData("commented-table", "raw HTML (including HTML comments) is not allowed")
    @InlineData("raw-html-inline-code-closer", "raw HTML (including HTML comments) is not allowed")
    @InlineData("raw-html-in-cell", "raw HTML (including HTML comments) is not allowed")
    @InlineData("fenced-table", "target 'osx-arm64' status 'pass' disagrees with")
    @InlineData("inline-code-comment", "")
    @InlineData("blockquote-fence", "")
    @InlineData("duplicate-table", "multiple visible target verdict tables")
    @InlineData("hidden-only-table", "raw HTML (including HTML comments) is not allowed")
    @InlineData("missing-row", "missing target verdict row for RID 'osx-arm64'")
    @InlineData("table-header-whitespace", "")
    @InlineData("block-mismatch", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-continuation", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-soft-wrapped-label", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-hard-wrapped-label", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-soft-wrapped-heading", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-atx-heading-value", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-setext-heading-value", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-long-wrapped-paragraph", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-subheading", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-list-subtree", "disagrees with VERDICT.md blocked IDs [P00.03, P00.04, P22.10]")
    @InlineData("block-loose-list-item", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-quote-in-list-item", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-nearest-list-item", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-quote-outside-list", "disagrees with VERDICT.md blocked IDs [P00.03]")
    @InlineData("block-quoted-section", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-table-cells", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-table-in-list-item", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-autolink-label", "disagrees with VERDICT.md blocked IDs [P00.03, P22.10]")
    @InlineData("block-link-label", "")
    @InlineData("hidden-blocks", "")
    @InlineData("gap-loose-list-item", "")
    @InlineData("gap-code-only-item", "G# gap item must reference an upstream")
    @InlineData("gap-code-first-missing-evidence", "G# gap item must reference an upstream")
    @InlineData("gap-code-first-with-evidence", "")
    @InlineData("unicode", "p00-exit.json: could not decode p00-exit JSON")
    @InlineData("p00-slice", "'blocks' includes P00: 'P00.06'")
    @InlineData("p00-phase", "'blocks' includes P00: 'P00'")
    @InlineData("later-only", "")
    @InlineData("p27", "")
    @InlineData("unknown-slice", "unknown phase or slice ID 'P99.99'")
    @InlineData("open", "'p00Acceptance' must be 'pass'")
    @InlineData("in-scope-not-run", "in-scope native target 'osx-arm64'")
    @InlineData("retired-target", "")
    @InlineData("retired-target-mismatch", "target 'osx-x64' status 'not-run' disagrees")
    @InlineData("retired-target-new-verdict", "unknown target RID 'osx-x64'")
    @InlineData("excluded-pass", "excluded target 'win-x64'")
    @InlineData("unexplained-failure", "a failed target requires 'blocks'")
    public async func P00Exit_ValidatesStandaloneJsonAgainstVerdict(scenario string, expectedError string) Task {
        using let temp = TestTempDirectory("p00-exit")
        let _ = Directory.CreateDirectory(temp.ChildPath("ci"))
        File.WriteAllText(temp.ChildPath("ci/runners.md"), FixtureRunnersMarkdown)
        File.WriteAllText(temp.ChildPath("NOTICE"), "fixture notice")

        for n in 1 ... 12 {
            let id = "S$n"
            let historical = id == "S3" && (scenario == "retired-target" || scenario == "retired-target-mismatch")
            let dir = temp.ChildPath(if historical { "spikes/S3-unix-pty" } else { "spikes/$id-fixture" })
            let _ = Directory.CreateDirectory(dir)
            let json = BuildP00ExitJson(id)
            var verdict = BuildP00ExitVerdict(id, scenario, json)
            if historical || (id == "S3" && scenario == "retired-target-new-verdict") {
                verdict = verdict.Replace("| `osx-arm64`", "| `osx-x64` | `pass` | $SampleCiRun | OK. |\n| `osx-arm64`")
            }
            let verdictPath = Path.Combine(dir, "VERDICT.md")
            File.WriteAllText(verdictPath, verdict)
            if id == "S1" && scenario == "table-mismatch" {
                let record = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
                Assert.Empty(VerdictValidator.ValidateFile(verdictPath, record))
            }
            if id == "S3" && scenario == "missing-file" {
                continue
            }
            let sidecar = if historical {
                let status = if scenario == "retired-target" { "pass" } else { "not-run" }
                json.Replace("\"osx-arm64\":", "\"osx-x64\":\"$status\",\"osx-arm64\":")
            } else if id == "S3" {
                ChangeP00ExitJson(json, scenario)
            } else if id == "S4" && scenario == "unicode" {
                ChangeP00ExitJson(json, "unknown-key")
            } else {
                json
            }
            File.WriteAllText(Path.Combine(dir, "p00-exit.json"), sidecar)
            if id == "S3" && scenario == "duplicate-file" {
                let extraDir = temp.ChildPath("spikes/S3-extra")
                let _ = Directory.CreateDirectory(extraDir)
                File.WriteAllText(Path.Combine(extraDir, "p00-exit.json"), json)
            }
        }

        let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        for arg in []string{typeof(SpikeCheckRunner).Assembly.Location, "--p00-exit", "--repo-root", temp.Path} {
            opts.Arguments.Add(arg)
        }
        let result = await ChildProcessRunner.RunAsync(opts)
        if expectedError == "" {
            Assert.True(result.ExitCode == 0, result.StderrUtf8)
            Assert.Contains("verdicts=11", result.StdoutUtf8, StringComparison.Ordinal)
        } else {
            Assert.Equal(1, result.ExitCode)
            Assert.True(result.StderrUtf8.Contains(expectedError, StringComparison.Ordinal), result.StderrUtf8)
            if scenario == "gap-code-only-item" || scenario == "gap-code-first-missing-evidence" {
                Assert.Contains("G# gap item must name a first waiting slice ID", result.StderrUtf8, StringComparison.Ordinal)
            }
            if scenario == "unicode" {
                Assert.Contains("S3-fixture/p00-exit.json:".Replace('/', Path.DirectorySeparatorChar), result.StderrUtf8, StringComparison.Ordinal)
                Assert.Contains("Unknown key 'extra'", result.StderrUtf8, StringComparison.Ordinal)
            }
        }
    }

    private func BuildP00ExitVerdict(id string, scenario string, json string) string {
        var verdict = if id == "S7" { BuildS7Verdict() } else { BuildBaseVerdict(id, "not-run") }
        if id == "S1" {
            verdict = ChangePassingRow(verdict, "linux-x64", "pass-with-workaround")
            if scenario == "commented-table" {
                verdict = "<div><!--\n$verdict\n--></div>\n\n" + ChangePassingRow(verdict, "osx-arm64", "not-run")
            } else if scenario == "raw-html-inline-code-closer" {
                verdict = "<div><!--\n\nThe marker `-->` is literal.\n\n" + verdict
            } else if scenario == "raw-html-in-cell" {
                verdict = verdict.Replace("| OK. |", "| OK. <!-- inline comment --> |")
            } else if scenario == "fenced-table" {
                verdict = "- ````markdown\n  ```markdown\n  " + verdict.Replace("\n", "\n  ") + "\n  ```\n  ````\n\n" +
                    ChangePassingRow(verdict, "osx-arm64", "not-run")
            } else if scenario == "inline-code-comment" {
                verdict = "The marker `<!--` is literal.\n\n" + verdict
            } else if scenario == "blockquote-fence" {
                verdict = "> ```markdown\n> ## Blocked Phases\n> P00.03\n\n" + verdict
            } else if scenario == "duplicate-table" {
                verdict += "\n$verdict"
            } else if scenario == "hidden-only-table" {
                verdict = "# S1: Fixture\n\n<!--\n$verdict\n-->\n"
            } else if scenario == "table-mismatch" {
                verdict = ChangePassingRow(verdict, "osx-arm64", "not-run")
            } else if scenario == "missing-row" {
                verdict = verdict.Replace("| `osx-arm64` | `pass` | $SampleCiRun | OK. |\n", "")
            } else if scenario == "table-header-whitespace" {
                verdict = verdict.Replace("| RID | Verdict | CI Run |", "| Target   RID | Verdict | CI   Run |")
            } else if scenario == "gap-loose-list-item" {
                verdict += "\n## G# Gaps\n\n- Waiting on [the upstream fix](https://github.com/DavidObando/gsharp/issues/6592) for P22.10.\n\n" +
                    "  The workaround preserves the behavior tested by this spike.\n"
            } else if scenario.StartsWith("gap-code-", StringComparison.Ordinal) {
                verdict += "\n## G# Gaps\n\n- ```text\n  Example: DavidObando/gsharp#6592, P22.10\n  ```\n"
                if scenario != "gap-code-only-item" {
                    verdict += "\n  The workaround preserves the tested behavior.\n"
                }
                if scenario == "gap-code-first-with-evidence" {
                    verdict += "\n  Tracked in [the upstream issue](https://github.com/DavidObando/gsharp/issues/6592).\n\n  First waiting slice: P22.10.\n"
                }
            }
        } else if id == "S3" {
            verdict = ChangePassingRow(verdict, "win-x64", "not-run")
            if scenario == "in-scope-not-run" {
                verdict = ChangePassingRow(verdict, "osx-arm64", "not-run")
            } else if scenario == "missing-file" {
                verdict += "\n```p00-exit\n$json\n```\n"
            } else if scenario == "hidden-blocks" {
                verdict += "\n## Blocked Phases\n\n    Blocked Phases: P00.03\n\n```markdown\nBlocked Phases: P00.04\n```\n\n" +
                    "---\n\n[ref]: https://example.test/P00.05 \"Blocked Phases: P00.06\"\n"
            } else if scenario == "block-soft-wrapped-label" {
                verdict += "\n- **Blocked\n  Phases:** P00.03\n"
            } else if scenario == "block-hard-wrapped-label" {
                verdict += "\n**Blocked  \nPhases:** P00.03\n"
            } else if scenario == "block-soft-wrapped-heading" {
                verdict += "\nBlocked\nPhases\n------\n\nP00.03\n"
            } else if scenario == "block-atx-heading-value" {
                verdict += "\n## Blocked Phases: P00.03\n\nP00.04 is not a blocker.\n"
            } else if scenario == "block-setext-heading-value" {
                verdict += "\n**Blocked\nSlices:** `P00.03`\n------\n\nP00.04 is not a blocker.\n"
            } else if scenario == "block-loose-list-item" {
                verdict += "\n- **Blocked Phases:** P22.10\n\n  Follow-up: P00.03\n"
            } else if scenario == "block-quote-in-list-item" {
                verdict += "\n- > **Blocked Phases:** P22.10\n\n  Follow-up: P00.03\n"
            } else if scenario == "block-nearest-list-item" {
                verdict += "\n- Parent: P00.04 is not a blocker.\n" +
                    "  - > **Blocked Slices:** P22.10\n\n    Follow-up: P00.03\n" +
                    "  - Sibling: P00.05 is not a blocker.\n"
            } else if scenario == "block-quote-outside-list" {
                verdict += "\n> > **Blocked Slices:** P00.03\n\nP00.04 is not a blocker.\n"
            } else if scenario == "block-quoted-section" {
                verdict += "\n> ## Blocked Slices\n>\n> - P22.10\n>\n> | Affected slice |\n> | --- |\n> | P00.03 |\n" +
                    ">\n> ## Notes\n>\n> P00.04 is not a blocker.\n\nP00.05 is not a blocker either.\n"
            } else if scenario == "block-table-cells" {
                verdict += "\n| Blocked Phases: P22.10 | Note |\n| --- | --- |\n" +
                    "| **Blocked Slices:** P00.03 | P00.04 is not a blocker. |\n"
            } else if scenario == "block-table-in-list-item" {
                verdict += "\n- | Field | Note |\n  | --- | --- |\n  | **Blocked Slices:** P22.10 | Example |\n\n  Follow-up: P00.03\n"
            } else if scenario == "block-long-wrapped-paragraph" {
                let paragraph = StringBuilder()
                let _ = paragraph.Append('\n')
                for n in 0 ... 4000 {
                    let _ = paragraph.Append("Wrapped observation about the target and its release configuration under test.\n")
                }
                let _ = paragraph.Append("Result: pass\n**Blocked\nPhases:** P00.03\n")
                verdict += paragraph.ToString()
            } else if ChangeP00ExitJson(json, scenario).Contains("\"osx-arm64\":\"fail\"", StringComparison.Ordinal) {
                let blocked = switch scenario {
                    case "p00-slice": "P22.10, P00.06"
                    case "p00-phase": "P00"
                    case "later-only": "P03.100, P22.10"
                    case "p27": "P27, P27.122"
                    case "unknown-slice": "P99.99"
                    case "block-mismatch": "_P00.03_"
                    case "block-continuation": "P22.10\nmacOS: _P00.03_"
                    case "block-list-subtree": "P22.10\n  - P00.03\n\n  Follow-up: P00.04\n- Notes: P00.05 is not a blocker."
                    case "block-autolink-label": "P22.10, <https://example.test/P00.03>"
                    case "block-link-label": "[P22.10](https://example.test/P00.03)"
                    default: "P22.10"
                }
                let blockerText = if scenario == "block-subheading" {
                    "\n## **Blocked Slices:**\n\nP22.10\n\n### macOS\n\n- _P00.03_\n\n## Notes\n\nP00.04 is not a blocker."
                } else {
                    "\n- **Blocked Phases:** $blocked"
                }
                verdict = ChangePassingRow(verdict, "osx-arm64", "fail") +
                    "\n- **Owner Decision:** Retain the current workaround for later work.\n$blockerText\n"
            }
        } else if id == "S4" {
            for rid in []string{"linux-x64", "linux-musl-x64", "osx-arm64"} {
                verdict = ChangePassingRow(verdict, rid, "not-run")
            }
        }
        return verdict
    }

    private func ChangePassingRow(verdict string, rid string, status string) string {
        let run = if status == "not-run" { "—" } else { SampleCiRun }
        return verdict.Replace("| `$rid` | `pass` | $SampleCiRun |", "| `$rid` | `$status` | $run |")
    }

    private func BuildP00ExitJson(id string) string {
        let unix = if id == "S4" { "excluded" } else { "pass" }
        let windows = if id == "S3" { "excluded" } else { "pass" }
        return "{\"spike\":\"$id\",\"p00Acceptance\":\"pass\",\"targets\":{" +
            "\"linux-x64\":\"$unix\",\"linux-arm64\":\"not-run\",\"linux-musl-x64\":\"$unix\"," +
            "\"linux-musl-arm64\":\"not-run\",\"osx-arm64\":\"$unix\"," +
            "\"win-x64\":\"$windows\",\"win-arm64\":\"not-run\"},\"blocks\":[]}\n"
    }

    private func ChangeP00ExitJson(json string, scenario string) string {
        let failed = json.Replace("\"osx-arm64\":\"pass\"", "\"osx-arm64\":\"fail\"")
        return switch scenario {
            case "malformed": json.Replace("\"blocks\":[]", "\"blocks\":[],")
            case "duplicate-key": json.Replace("\"p00Acceptance\":\"pass\"", "\"p00Acceptance\":\"pass\",\"p00Acceptance\":\"open\"")
            case "duplicate-target": json.Replace("\"osx-arm64\":\"pass\"", "\"osx-arm64\":\"pass\",\"osx-arm64\":\"fail\"")
            case "unknown-key": json.Replace("\"blocks\":[]", "\"blocks\":[],\"extra\":true")
            case "missing-key": json.Replace(",\"blocks\":[]", "")
            case "p00-slice": failed.Replace("[]", "[\"P22.10\",\"P00.06\"]")
            case "p00-phase": failed.Replace("[]", "[\"P00\"]")
            case "later-only": failed.Replace("[]", "[\"P22.10\",\"P03.100\"]")
            case "p27": failed.Replace("[]", "[\"P27\",\"P27.122\"]")
            case "unknown-slice": failed.Replace("[]", "[\"P99.99\"]")
            case "open": json.Replace("\"p00Acceptance\":\"pass\"", "\"p00Acceptance\":\"open\"")
            case "unicode": json.Replace("\"p00Acceptance\":\"pass\"", "\"p00Acceptance\":\"\\uD800\"")
            case "block-mismatch" or "block-continuation" or "block-subheading" or
                 "block-link-label" or "block-list-subtree" or "block-autolink-label": failed.Replace("[]", "[\"P22.10\"]")
            case "in-scope-not-run": json.Replace("\"osx-arm64\":\"pass\"", "\"osx-arm64\":\"not-run\"")
            case "excluded-pass": json.Replace("\"win-x64\":\"excluded\"", "\"win-x64\":\"pass\"")
            case "unexplained-failure": failed
            default: json
        }
    }

    private func BuildBaseVerdict(spikeId string, linuxArm64Verdict string) string {
        let armCi = if linuxArm64Verdict == "not-run" { "—" } else { SampleCiRun }
        return "# $spikeId: Fixture Verdict\n\n" +
               "- **Spike:** $spikeId\n\n" +
               "## Target Verdicts\n\n" +
               "| RID | Verdict | CI Run | Notes |\n" +
               "| --- | --- | --- | --- |\n" +
               "| `linux-x64` | `pass` | $SampleCiRun | OK. |\n" +
               "| `linux-arm64` | `$linuxArm64Verdict` | $armCi | Cross-build target. |\n" +
               "| `linux-musl-x64` | `pass` | $SampleCiRun | OK. |\n" +
               "| `linux-musl-arm64` | `not-run` | — | Cross-build target. |\n" +
               "| `osx-arm64` | `pass` | $SampleCiRun | OK. |\n" +
               "| `win-x64` | `pass` | $SampleCiRun | OK. |\n" +
               "| `win-arm64` | `not-run` | — | Cross-build target. |\n"
    }

    private func BuildS7Verdict() string {
        return BuildBaseVerdict("S7", "not-run") +
            "\n## Build form\n\n" +
            "- **AOT binary size:** 18 MiB including S8–S10 assets\n" +
            "- **R2R binary size:** 72 MiB including S8, S9 and S10 assets\n" +
            "- **Start:** AOT 18 ms, R2R 55 ms\n" +
            "- **RSS:** AOT 25 MiB, R2R 49 MiB\n" +
            "- **Warnings:** none\n" +
            "- **ICU:** System ICU required\n" +
            "- **Asset layout:** Adjacent assets directory\n" +
            "- **S1 AOT verdict:** pass\n" +
            "- **S2 AOT verdict:** pass\n" +
            "- **S11 AOT verdict:** pass-with-workaround\n" +
            "- **S8 AOT verdict:** pass\n" +
            "- **S9 AOT verdict:** pass\n" +
            "- **S10 AOT verdict:** pass\n" +
            "- **Recommended Form:** `aot`\n"
    }

    private func ValidateS7(markdown string) []string {
        let runners = RunnerRecordParser.ParseMarkdown(FixtureRunnersMarkdown, "runners.md")
        return VerdictValidator.ValidateMarkdown(markdown, "spikes/S7-build-form/VERDICT.md", "S7-build-form", runners)
    }

    @Fact
    public func S7_AcceptsEitherRecommendedFormWithoutCAbiVerdict() {
        let verdict = BuildS7Verdict()
        Assert.Empty(ValidateS7(verdict))
        Assert.Empty(ValidateS7(verdict.Replace("`aot`", "`r2r`")))
    }

    @Theory
    @InlineData("S1", "pass")
    @InlineData("S2", "pass")
    @InlineData("S11", "pass-with-workaround")
    @InlineData("S8", "pass")
    @InlineData("S9", "pass")
    @InlineData("S10", "pass")
    public func S7_FailedAotVerdictRequiresOwnerDecisionAndBlockedPhases(id string, previous string) {
        let field = "$id AOT verdict:**"
        let failed = BuildS7Verdict().Replace("$field $previous", "$field `FAIL`")
        let errors = ValidateS7(failed)
        Assert.Contains(errors, e -> e.Contains("Owner Decision", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.Contains("Blocked Phases", StringComparison.Ordinal))
        Assert.Empty(ValidateS7(failed + "- **Owner Decision:** Use R2R until AOT works.\n- **Blocked Phases:** P09\n"))
    }

    @Theory
    @InlineData("AOT")
    @InlineData("R2R")
    public func S7_FormSummaryCannotShadowOrReplaceBinarySize(form string) {
        let verdict = BuildS7Verdict()
        let label = "- **$form binary size:**"
        let summary = "- **$form:** summary"
        Assert.Empty(ValidateS7(verdict.Replace(label, "$summary\n$label")))

        let errors = ValidateS7(verdict.Replace(label, summary))
        Assert.Contains(errors, e -> e.Contains("$form binary size", StringComparison.OrdinalIgnoreCase))
    }

    @Theory
    @InlineData("AOT binary size")
    @InlineData("R2R binary size")
    @InlineData("Start")
    @InlineData("RSS")
    @InlineData("Warnings")
    @InlineData("ICU")
    @InlineData("Asset layout")
    @InlineData("S1 AOT verdict")
    @InlineData("S2 AOT verdict")
    @InlineData("S11 AOT verdict")
    @InlineData("S8 AOT verdict")
    @InlineData("S9 AOT verdict")
    @InlineData("S10 AOT verdict")
    @InlineData("Recommended Form")
    public func S7_RejectsEachMissingField(field string) {
        let markdown = BuildS7Verdict().Replace("- **$field:**", "- **Removed:**")
        let errors = ValidateS7(markdown + "\n```\n$field: pass\n```\n")
        Assert.Contains(errors, e -> e.Contains(field, StringComparison.OrdinalIgnoreCase))
    }

    @Theory
    @InlineData("S8–S10", "S8 and S10", "S9")
    @InlineData("S8, S9 and S10", "S9 and S10", "S8")
    @InlineData("18 MiB", "TBD", "aot binary size")
    @InlineData("AOT 18 ms, R2R 55 ms", "waiting on S11", "start")
    @InlineData("AOT 25 MiB, R2R 49 MiB", "R2R TBD", "RSS")
    @InlineData("Warnings:** none", "Warnings:** TBD", "warnings")
    @InlineData("S1 AOT verdict:** pass", "S1 AOT verdict:** see S11", "S1 AOT verdict")
    @InlineData("`aot`", "jit", "Recommended Form")
    public func S7_RejectsIncompleteOrInvalidValues(original string, replacement string, field string) {
        let errors = ValidateS7(BuildS7Verdict().Replace(original, replacement))
        Assert.Contains(errors, e -> e.Contains(field, StringComparison.OrdinalIgnoreCase))
    }
}
