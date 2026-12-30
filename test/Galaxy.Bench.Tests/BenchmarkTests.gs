package Galaxy.Bench.Tests

import Galaxy.Bench
import Galaxy.Bench.Fixture
import Galaxy.Testing.Common
import Json.Schema
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks
import Xunit
import Xunit.Abstractions

public class BenchmarkTests {
    private let output ITestOutputHelper
    private let options RunOptions = RunOptions("abc123", RepoPaths.GetCurrentPortableRid(), "jit", "local", 1, 2)

    public init(output ITestOutputHelper) {
        this.output = output
    }

    private func Fixture() TargetAdapter {
        return TargetAdapter(RepoPaths.ResolveDotnetPath(), []string{typeof(LoadFixture).Assembly.Location},
            "ping", (line string) -> line == "ping", nil, nil, Dictionary[string, string]())
    }

    private func ValidateSchema(json string) bool {
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "bench", "report.schema.json")
        let schema = JsonSchema.FromText(File.ReadAllText(path))
        using let doc = JsonDocument.Parse(json)
        return schema.Evaluate(doc.RootElement).IsValid
    }

    @Fact
    public func CheckedInAdvisoryBaselineCoversSizeRecovery() {
        let bench = Path.Combine(RepoPaths.FindRepoRoot(), "bench")
        let directory = Path.Combine(bench, "baselines", "advisory")
        let baseline = Path.Combine(directory, "linux-x64.json")
        let tolerances = Path.Combine(bench, "tolerances.json")
        let json = File.ReadAllText(baseline)
        Assert.True(ValidateSchema(json))
        using let output = StringWriter()
        Assert.Equal(0, StartupComparison.Compare(baseline, directory, tolerances, false, output))
        let summary = output.ToString()
        for id in []string{"oversized_request_recovery", "oversized_request_recovery.allocated_bytes",
            "oversized_request_recovery.cold_start"} {
            Assert.Contains("$id p50:", summary)
            Assert.Contains("$id p95:", summary)
        }
    }

    @Fact
    public async func RunCommand_LoadsAdapterAndWritesValidReport() Task {
        using let temp = TestTempDirectory("bench-cli")
        let target = temp.ChildPath("target.json")
        let report = temp.ChildPath("report.json")
        File.WriteAllText(target,
            "{\"path\":\"dotnet\",\"argv\":[\"Galaxy.Bench.Fixture.dll\"],\"workingDirectory\":\".\"," +
            "\"env\":{\"ECHO_PREFIX\":\"reply: \"},\"probeFrame\":\"request\",\"replyPredicate\":\"reply: request\"," +
            "\"shutdownTrigger\":\"quit\"}")
        let command = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        command.WorkingDirectory = AppContext.BaseDirectory
        for arg in []string{typeof(BenchmarkRunner).Assembly.Location, "run", target, report,
            "--commit", "abc123", "--runner-label", "test-host", "--warmup", "0", "--n", "1"} {
            command.Arguments.Add(arg)
        }
        let result = await ChildProcessRunner.RunAsync(command)
        Assert.True(result.ExitCode == 0, result.StderrUtf8)
        let json = File.ReadAllText(report)
        Assert.True(ValidateSchema(json), json)
        using let doc = JsonDocument.Parse(json)
        Assert.Equal("test-host", doc.RootElement.GetProperty("runnerLabel").GetString())
        Assert.Equal("abc123", doc.RootElement.GetProperty("commit").GetString())
        Assert.Equal(1, doc.RootElement.GetProperty("n").GetInt32())
        Assert.False(doc.RootElement.TryGetProperty("hotPath", out _))
    }

    @Fact
    public async func ContentLengthFrames_UseUtf8BytesAndPreserveAdjacentReplies() Task {
        using let wire = MemoryStream()
        await ContentLengthFrames.WriteAsync(wire, "π\n", CancellationToken.None)
        await ContentLengthFrames.WriteAsync(wire, "next", CancellationToken.None)
        Assert.Equal("Content-Length: 3\r\n\r\nπ\nContent-Length: 4\r\n\r\nnext", Encoding.UTF8.GetString(wire.ToArray()))
        wire.Position = 0L
        using let buffered = BufferedStream(wire)
        let first = await ContentLengthFrames.ReadAsync(buffered, CancellationToken.None)
        let second = await ContentLengthFrames.ReadAsync(buffered, CancellationToken.None)
        Assert.Equal("π\n", first)
        Assert.Equal("next", second)
    }

    @Theory
    @InlineData("Content-Length: 1\r\nContent-Length: 2\r\n\r\na")
    @InlineData("Content-Length: 1048577\r\n\r\n")
    public async func ContentLengthFrames_RejectAmbiguousOrOversizedBody(frame string) Task {
        using let wire = MemoryStream(Encoding.UTF8.GetBytes(frame))
        let _ = await Assert.ThrowsAsync[InvalidDataException](async () -> {
            let _ = await ContentLengthFrames.ReadAsync(wire, CancellationToken.None)
        })
    }

    @Fact
    public func EchoReport_CoversEveryMetricAndValidatesAgainstSchema() {
        let json = BenchmarkRunner.Run(Fixture(), options, nil).ToJson()
        Assert.True(ValidateSchema(json), json)
        Assert.False(ValidateSchema(json.Replace("\"reason\":", "\"other\":")))
        using let report = JsonDocument.Parse(json)
        let metrics = report.RootElement.GetProperty("metrics")
        for name in []string{"startup.cold_to_connect", "recovery.crash_to_first_response",
            "transport.per_frame_overhead.stdio", "memory.rss_idle", "memory.rss_load",
            "threads.worker_count", "shutdown.latency"} {
            let metric = metrics.GetProperty(name)
            Assert.Equal("ok", metric.GetProperty("status").GetString())
            let samples = metric.GetProperty("samples")
            Assert.Equal(options.N, samples.GetArrayLength())
            let first = samples[0].GetDouble()
            let second = samples[1].GetDouble()
            Assert.True(first > 0 && second > 0, name)
            Assert.Equal(Math.Min(first, second), metric.GetProperty("min").GetDouble())
            Assert.Equal((first + second) / 2.0, metric.GetProperty("median").GetDouble())
            Assert.Equal(Math.Max(first, second), metric.GetProperty("p95").GetDouble())
        }
        for transport in []string{"socket", "inprocess"} {
            let metric = metrics.GetProperty("transport.per_frame_overhead.$transport")
            Assert.Equal("unavailable", metric.GetProperty("status").GetString())
            Assert.Equal("P22", metric.GetProperty("enablingPhase").GetString())
            Assert.False(string.IsNullOrWhiteSpace(metric.GetProperty("reason").GetString()))
        }
    }

    @Fact
    public func RunWithStartup_DoesNotPostToTheCallingThreadsContext() {
        let exe = OperatingSystem.IsWindows() ? "BenchStartupRuntime.exe" : "BenchStartupRuntime"
        let runtime = Path.Combine(AppContext.BaseDirectory, exe)
        let previous = SynchronizationContext.Current
        let context = RecordingSynchronizationContext()
        var report BenchmarkReport
        SynchronizationContext.SetSynchronizationContext(context)
        try {
            report = BenchmarkRunner.Run(Fixture(), options with { Warmup = 0, N = 1 }, nil, runtime)
        } finally {
            SynchronizationContext.SetSynchronizationContext(previous)
        }
        Assert.False(context.WasPostedTo, "The benchmark posted to its blocked caller's synchronization context.")
        using let doc = JsonDocument.Parse(report.ToJson())
        let first = doc.RootElement.GetProperty("metrics").GetProperty("startup.time_to_first_response")
        Assert.Equal("ok", first.GetProperty("status").GetString())
        Assert.Single(first.GetProperty("samples").EnumerateArray())
    }

    private class RecordingSynchronizationContext : SynchronizationContext {
        private var posted int32 = 0
        internal prop WasPostedTo bool -> Volatile.Read(in posted) != 0

        public override func Post(d SendOrPostCallback, state object?) {
            Volatile.Write(ref posted, 1)
            // Let the test fail without deadlocking if a continuation would need the blocked thread.
            base.Post(d, state)
        }
    }

    @Fact
    public async func DelayedStartupFixture_ReportsRegressionInBothCliModesButFailsOnlyInEnforceMode() Task {
        using let temp = TestTempDirectory("bench-delay")
        let exe = OperatingSystem.IsWindows() ? "BenchStartupRuntime.exe" : "BenchStartupRuntime"
        let runtime = Path.Combine(AppContext.BaseDirectory, exe)
        let original = temp.ChildPath("original.json")
        let shortBaseline = temp.ChildPath("short-baseline.json")
        let delayed = temp.ChildPath("delayed.json")
        let baselines = temp.ChildPath("baselines")
        let tolerances = Path.Combine(RepoPaths.FindRepoRoot(), "bench", "tolerances.json")
        let undelayed = await RunBench([]string{"startup", runtime, original, "--rid", "linux-x64",
            "--runner-label", "galaxy-bench-pinned", "--warmup", "1", "--n", "30"})
        Assert.True(undelayed.ExitCode == 0, undelayed.StderrUtf8)
        let recorded = await RunBench([]string{"record-startup-baseline", original, baselines})
        Assert.True(recorded.ExitCode == 0, recorded.StderrUtf8)
        let measured = await RunBench([]string{"startup", runtime, delayed, "--rid", "linux-x64",
            "--runner-label", "hosted-test", "--warmup", "1", "--n", "3"}, true)
        Assert.True(measured.ExitCode == 0, measured.StderrUtf8)
        let json = File.ReadAllText(delayed)
        Assert.True(ValidateSchema(json), json)
        Assert.False(ValidateSchema(json.Replace("\"startup.time_to_first_response\"", "\"unknown\"")))
        using let report = JsonDocument.Parse(json)
        let metrics = report.RootElement.GetProperty("metrics")
        let connect = metrics.GetProperty("startup.cold_to_connect").GetProperty("median").GetDouble()
        Assert.True(connect >= 500, "The delay was outside the connect interval.")
        Assert.True(metrics.GetProperty("startup.time_to_first_response").GetProperty("median").GetDouble() >= connect)
        let advisory = await RunBench([]string{"compare-startup", delayed, baselines, tolerances, "--mode", "report"})
        Assert.Equal(0, advisory.ExitCode)
        Assert.Contains("candidate 3, baseline 30", advisory.StdoutUtf8)
        Assert.Contains("Runner labels differ", advisory.StdoutUtf8)
        Assert.Contains("p95 (low confidence", advisory.StdoutUtf8)
        Assert.Contains("REGRESSION (report only)", advisory.StdoutUtf8)
        let mismatched = await RunBench([]string{"compare-startup", delayed, baselines, tolerances, "--mode", "enforce"})
        Assert.Equal(2, mismatched.ExitCode)
        Assert.Contains("differ in 'n'", mismatched.StderrUtf8)
        let matched = await RunBench([]string{"startup", runtime, shortBaseline, "--rid", "linux-x64",
            "--runner-label", "hosted-test", "--warmup", "1", "--n", "3"})
        Assert.True(matched.ExitCode == 0, matched.StderrUtf8)
        let rerecorded = await RunBench([]string{"record-startup-baseline", shortBaseline, baselines})
        Assert.True(rerecorded.ExitCode == 0, rerecorded.StderrUtf8)
        let enforced = await RunBench([]string{"compare-startup", delayed, baselines, tolerances, "--mode", "enforce"})
        Assert.True(enforced.ExitCode == 1, enforced.StdoutUtf8 + enforced.StderrUtf8)
        Assert.Contains("REGRESSION (enforced)", enforced.StdoutUtf8)
    }

    private func RunBench(args []string, delay bool = false) Task[ChildProcessResult] {
        let command = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        command.Arguments.Add(typeof(BenchmarkRunner).Assembly.Location)
        command.Arguments.AddRange(args)
        command.EnvironmentVariables["GALAXY_TEST_DELAY_STARTUP"] = delay ? "1" : nil
        return ChildProcessRunner.RunAsync(command)
    }

    @Fact
    public async func HotPathBenchmarksRecordAllMeasuresAndEnforceOnlyInPinnedMode() Task {
        using let temp = TestTempDirectory("bench-diff")
        let exe = OperatingSystem.IsWindows() ? "BenchStartupRuntime.exe" : "BenchStartupRuntime"
        let runtime = Path.Combine(AppContext.BaseDirectory, exe)
        let report = temp.ChildPath("report.json")
        let baselines = temp.ChildPath("baselines")
        let tolerances = Path.Combine(RepoPaths.FindRepoRoot(), "bench", "tolerances.json")
        let measured = await RunBench([]string{"startup", runtime, report, "--diff", "true", "--request-build", "true", "--image-stage", "true",
            "--size-recovery", "true", "--tool-result-ownership", "true",
            "--runner-label", "galaxy-bench-pinned", "--warmup", "0", "--n", "1"})
        Assert.True(measured.ExitCode == 0, measured.StdoutUtf8 + measured.StderrUtf8)
        let json = File.ReadAllText(report)
        Assert.True(ValidateSchema(json), json)
        StartupComparison.Record(report, baselines, TextWriter.Null)
        let legacyBaselines = temp.ChildPath("legacy")
        let legacyReport = temp.ChildPath("legacy.json")
        let legacy = JsonNode.Parse(json)!!
        for id in []string{"post_tool_use_result_ownership", "post_tool_use_result_ownership.allocated_bytes",
            "post_tool_use_result_ownership.cold_start"} {
            Assert.True(legacy["hotPath"]!!.AsObject().Remove(id))
        }
        File.WriteAllText(legacyReport, legacy.ToJsonString())
        StartupComparison.Record(legacyReport, legacyBaselines, TextWriter.Null)
        let node = JsonNode.Parse(json)!!
        let hot = node["hotPath"]!!
        for id in []string{"diff", "diff.allocated_bytes", "diff.cold_start",
            "request_build", "request_build.allocated_bytes", "request_build.cold_start",
            "image_stage", "image_stage.allocated_bytes", "image_stage.cold_start",
            "oversized_request_recovery", "oversized_request_recovery.allocated_bytes", "oversized_request_recovery.cold_start",
            "post_tool_use_result_ownership", "post_tool_use_result_ownership.allocated_bytes",
            "post_tool_use_result_ownership.cold_start"} {
            let metric = hot[id]!!.AsObject()
            let samples = metric["samples"]!!.AsArray()
            Assert.Single(samples)
            let value = samples[0]!!.GetValue[float64]()
            Assert.True(value > 0, id)
            // Use a deterministic regression instead of assuming timings from two runs are comparable.
            if id == "post_tool_use_result_ownership.allocated_bytes" {
                let worse = value * 1.2
                samples[0] = JsonValue.Create(worse)
                for field in []string{"min", "median", "p95"} {
                    metric[field] = JsonValue.Create(worse)
                }
            }
        }
        File.WriteAllText(report, node.ToJsonString())
        using let missing = StringWriter()
        using let advisory = StringWriter()
        using let enforced = StringWriter()
        Assert.Equal(0, StartupComparison.Compare(report, legacyBaselines, tolerances, true, missing))
        Assert.Contains("No recorded post_tool_use_result_ownership baseline", missing.ToString())
        Assert.Equal(0, StartupComparison.Compare(report, baselines, tolerances, false, advisory))
        Assert.Contains("REGRESSION (report only)", advisory.ToString())
        Assert.Contains("post_tool_use_result_ownership.allocated_bytes p50:", advisory.ToString())
        Assert.Equal(1, StartupComparison.Compare(report, baselines, tolerances, true, enforced))
        Assert.Contains("request_build.allocated_bytes p50:", enforced.ToString())
        Assert.Contains("request_build.cold_start p95:", enforced.ToString())
        Assert.Contains("oversized_request_recovery.allocated_bytes p50:", enforced.ToString())
        Assert.Contains("oversized_request_recovery.cold_start p95:", enforced.ToString())
        Assert.Contains("image_stage.allocated_bytes p50:", enforced.ToString())
        Assert.Contains("image_stage.cold_start p95:", enforced.ToString())
        Assert.Contains("post_tool_use_result_ownership.allocated_bytes p50:", enforced.ToString())
        Assert.Contains("post_tool_use_result_ownership.cold_start p95:", enforced.ToString())
        Assert.Contains("REGRESSION (enforced)", enforced.ToString())
    }

    @Theory
    @InlineData(110.0, 115.0, true, 0, "PASS")
    @InlineData(111.0, 115.0, true, 1, "REGRESSION (enforced)")
    @InlineData(110.0, 116.0, true, 1, "REGRESSION (enforced)")
    @InlineData(600.0, 600.0, true, 1, "REGRESSION (enforced)")
    @InlineData(600.0, 600.0, false, 0, "REGRESSION (report only)")
    public func StartupComparison_UsesBothPercentilesAndOnlyEnforcesWhenRequested(
        median float64, p95 float64, enforce bool, expected int32, message string
    ) {
        using let temp = TestTempDirectory("bench-startup")
        let candidate = temp.ChildPath("report.json")
        let baseline = temp.ChildPath("source.json")
        let baselines = temp.ChildPath("baselines")
        let tolerances = Path.Combine(RepoPaths.FindRepoRoot(), "bench", "tolerances.json")
        File.WriteAllText(baseline, StartupReport(100, 100, 120))
        File.WriteAllText(candidate, StartupReport(median, p95, 900))
        StartupComparison.Record(baseline, baselines, TextWriter.Null)
        using let summary = StringWriter()
        Assert.Equal(expected, StartupComparison.Compare(candidate, baselines, tolerances, enforce, summary))
        Assert.Contains(message, summary.ToString())
        Assert.Contains("startup.time_to_first_response", summary.ToString())
    }

    @Fact
    public func StartupComparison_MissingBaselineIsReportOnlyEvenWhenEnforcing() {
        using let temp = TestTempDirectory("bench-missing-baseline")
        let candidate = temp.ChildPath("report.json")
        let baselines = temp.ChildPath("baselines")
        let _ = Directory.CreateDirectory(baselines)
        File.WriteAllText(candidate, StartupReport(600, 600, 900))
        using let summary = StringWriter()
        Assert.Equal(0, StartupComparison.Compare(candidate, baselines, "", true, summary))
        Assert.Contains("No recorded baseline for linux-x64; report only.", summary.ToString())
        Assert.Contains("Enforcement is not configured.", summary.ToString())
    }

    @Fact
    public func StartupComparison_ShortProbeStillReportsWhenSampleCountDiffers() {
        using let temp = TestTempDirectory("bench-short-probe")
        let report = temp.ChildPath("report.json")
        let baselines = temp.ChildPath("baselines")
        File.WriteAllText(report, StartupReport(100, 100, 120))
        StartupComparison.Record(report, baselines, TextWriter.Null)
        let probe = BenchmarkReport(options with { Rid = "linux-x64", N = 1 }, Array.Empty[Trial](), nil,
            []StartupTrial{StartupTrial(100, 120)})
        File.WriteAllText(report, probe.ToJson())
        using let summary = StringWriter()
        let tolerances = Path.Combine(RepoPaths.FindRepoRoot(), "bench", "tolerances.json")
        Assert.Equal(0, StartupComparison.Compare(report, baselines, tolerances, false, summary))
        Assert.Contains("p50:", summary.ToString())
        Assert.Contains("p95 (low confidence", summary.ToString())
        Assert.Contains("PASS", summary.ToString())
    }

    @Theory
    @InlineData("startup.cold_to_connect", "[]", false, "Expected 2 samples")
    @InlineData("startup.time_to_first_response", "[-1,120]", false, "finite nonnegative")
    @InlineData("startup.cold_to_connect", "[1e400,100]", false, "finite nonnegative")
    @InlineData("startup.cold_to_connect", "[101,101]", true, "percentiles disagree")
    @InlineData("startup.time_to_first_response", "[120]", true, "Expected 2 samples")
    public async func StartupComparison_RejectsInvalidCandidateOrBaselineSamples(
        metric string, samples string, tamperBaseline bool, diagnostic string
    ) Task {
        using let temp = TestTempDirectory("bench-invalid-startup")
        let report = temp.ChildPath("report.json")
        let baselines = temp.ChildPath("baselines")
        let tolerances = Path.Combine(RepoPaths.FindRepoRoot(), "bench", "tolerances.json")
        let validReport = StartupReport(100, 100, 120)
        let node = JsonNode.Parse(validReport)!!
        let invalid = node["metrics"]!![metric]!!.AsObject()
        invalid["samples"] = JsonNode.Parse(samples)
        let malformed = node.ToJsonString()
        if tamperBaseline {
            let _ = Directory.CreateDirectory(baselines)
            File.WriteAllText(Path.Combine(baselines, "linux-x64.json"), malformed)
            File.WriteAllText(report, validReport)
        } else {
            File.WriteAllText(report, malformed)
        }
        let result = await RunBench([]string{"compare-startup", report, baselines, tolerances, "--mode", "enforce"})
        Assert.Equal(2, result.ExitCode)
        Assert.Contains(diagnostic, result.StderrUtf8)
    }

    @Fact
    public func RecordingStartupBaseline_AcceptsAppleSiliconButRejectsIntelMac() {
        using let temp = TestTempDirectory("bench-mac-baseline")
        let report = temp.ChildPath("report.json")
        let baselines = temp.ChildPath("baselines")
        let source = StartupReport(100, 100, 120)
        File.WriteAllText(report, source.Replace("linux-x64", "osx-arm64"))
        StartupComparison.Record(report, baselines, TextWriter.Null)
        Assert.True(File.Exists(Path.Combine(baselines, "osx-arm64.json")))

        File.WriteAllText(report, source.Replace("linux-x64", "osx-x64"))
        let error = Assert.Throws[InvalidDataException](() -> StartupComparison.Record(report, baselines, TextWriter.Null))
        Assert.Contains("Unsupported startup benchmark RID 'osx-x64'", error.Message)
    }

    @Fact
    public func RecordingStartupBaseline_RejectsFixtureOnlyReports() {
        using let temp = TestTempDirectory("bench-fixture-baseline")
        let source = temp.ChildPath("report.json")
        let trial = Trial(1, 1, 1, 1, 1, 1, 1)
        File.WriteAllText(source, BenchmarkReport(options, []Trial{trial, trial}, nil).ToJson())
        let _ = Assert.Throws[InvalidDataException](() -> StartupComparison.Record(source, temp.ChildPath("baselines"), TextWriter.Null))
    }

    private func StartupReport(median float64, p95 float64, first float64) string {
        let startup []StartupTrial = []StartupTrial{StartupTrial(2 * median - p95, first), StartupTrial(p95, first)}
        let trial = Trial(1, 1, 1, 1, 1, 1, 1)
        return BenchmarkReport(options with { Rid = "linux-x64" }, []Trial{trial, trial}, nil, startup).ToJson()
    }

    @Fact
    public func Recovery_TerminatesLongLivedColdTargetHelper() {
        using let temp = TestTempDirectory("bench-tree")
        let pidFile = temp.ChildPath("helper.pid")
        var helper Process? = nil
        let target = Fixture() with {
            Argv = []string{typeof(LoadFixture).Assembly.Location, "--spawn-once", pidFile},
            ReplyPredicate = (line string) -> {
                if line == "ping" && helper == nil {
                    helper = Process.GetProcessById(int32.Parse(File.ReadAllText(pidFile)))
                    Assert.False(helper.HasExited)
                }
                return line == "ping"
            }
        }
        try {
            let _ = BenchmarkRunner.Run(target, options with { Warmup = 0, N = 1 }, nil)
            Assert.True(SpinWait.SpinUntil(() -> HasStopped(helper!!), TestWatchdog.Timeout), "The cold target's helper survived trial cleanup.")
        } finally {
            if let remaining = helper {
                using let cleanup = remaining
                if !HasStopped(cleanup) {
                    cleanup.Kill()
                    let _ = cleanup.WaitForExit(5000)
                }
            }
        }
    }

    private func HasStopped(helper Process) bool {
        if helper.HasExited {
            return true
        }
        // A container's PID 1 may leave the dead helper unreaped, so its PID still exists.
        if OperatingSystem.IsLinux() {
            try {
                let status = File.ReadAllText("/proc/${helper.Id}/status")
                return status.Contains("\nState:\tZ", StringComparison.Ordinal)
            } catch (IOException) {
                return helper.HasExited
            }
        }
        return false
    }

    @Fact
    public func ProcessProbe_SeesEightSleepingThreadsAndTouchedPages() {
        using let child = Process.Start(Fixture().CreateStartInfo())!!
        let timeout = TimeSpan.FromSeconds(15)
        try {
            Assert.Equal("ready", child.StandardOutput.ReadLineAsync().WaitAsync(timeout).GetAwaiter().GetResult())
            let idle = ProcessProbe.Read(child)
            child.StandardInput.WriteLine("load")
            Assert.Equal("load", child.StandardOutput.ReadLineAsync().WaitAsync(timeout).GetAwaiter().GetResult())
            let loaded = ProcessProbe.Read(child)
            let threads = loaded.ThreadCount - idle.ThreadCount
            let bytes = loaded.RssBytes - idle.RssBytes
            let message = "${options.Rid}: threads ${idle.ThreadCount} -> ${loaded.ThreadCount} (+$threads), " +
                "RSS ${idle.RssBytes} -> ${loaded.RssBytes} (+$bytes bytes)."
            output.WriteLine(message)
            Assert.True(threads >= 8, message)
            Assert.True(bytes >= 48 * 1024 * 1024, message)
        } finally {
            child.StandardInput.Close()
            if !child.WaitForExit(5000) {
                child.Kill(true)
            }
        }
    }

    @Fact
    public func HotPaths_UseExactIdsAndExcludeWarmupFromReport() {
        let suite = HotPathSuite()
        var calls = 0
        suite.Register("diff", () -> { calls += 1 })
        for id in []string{"Diff", "diff ", "unknown"} {
            let ex = Assert.Throws[ArgumentException](() -> suite.Register(id, () -> { }))
            Assert.Contains(id, ex.Message, StringComparison.Ordinal)
        }
        using let cwd = TestTempDirectory("bench-cwd")
        let env = Dictionary[string, string]()
        env.Add("ECHO_PREFIX", "working-dir: ")
        let target = Fixture() with {
            ProbeFrame = "cwd",
            ReplyPredicate = (line string) -> line.StartsWith("working-dir: ", StringComparison.Ordinal) &&
                line.EndsWith(Path.GetFileName(cwd.Path), StringComparison.Ordinal),
            ShutdownTrigger = "quit",
            WorkingDirectory = cwd.Path,
            Env = env
        }
        let json = BenchmarkRunner.Run(target, options, suite).ToJson()
        Assert.Equal(options.Warmup + options.N, calls)
        Assert.True(ValidateSchema(json), json)
        Assert.False(ValidateSchema(json.Replace("\"diff\":", "\"Diff\":")))
        using let report = JsonDocument.Parse(json)
        let metric = report.RootElement.GetProperty("hotPath").GetProperty("diff")
        Assert.Equal(options.N, metric.GetProperty("samples").GetArrayLength())
    }

    @Fact
    public func RedactionThroughputReportUsesMedianLatencyForBothCases() {
        let samples = Dictionary[string, []float64]()
        for id in []string{HotPathSuite.RedactionId, HotPathSuite.SharedPrefixId} {
            samples.Add(id, []float64{1.0, 3.0})
        }
        let trial = Trial(1.0, 1.0, 1.0, 1024L, 1024L, 1, 1.0)
        let json = BenchmarkReport(options, []Trial{trial, trial}, samples).ToJson()
        Assert.True(ValidateSchema(json), json)
        using let report = JsonDocument.Parse(json)
        let metrics = report.RootElement.GetProperty("hotPath")
        for id in samples.Keys {
            let metric = metrics.GetProperty(id)
            Assert.Equal(2, metric.GetProperty("samples").GetArrayLength())
            Assert.Equal(500.0, metric.GetProperty("medianMiBPerSecond").GetDouble())
        }
    }

    @Fact
    public async func CompareCommand_FlagsTwoHundredMsAndStillExitsZero() Task {
        using let temp = TestTempDirectory("compare")
        let baseline = temp.ChildPath("baseline.json")
        let candidate = temp.ChildPath("candidate.json")
        let json = BenchmarkRunner.Run(Fixture(), options, nil).ToJson()
        using let report = JsonDocument.Parse(json)
        let startup = report.RootElement.GetProperty("metrics").GetProperty("startup.cold_to_connect").GetRawText()
        let fixture = "{\"status\":\"ok\",\"unit\":\"ms\",\"median\":3000,\"p95\":3000,\"min\":3000}"
        File.WriteAllText(baseline, json.Replace(startup, fixture))
        File.WriteAllText(candidate, json.Replace(startup, fixture.Replace("3000", "3200")))
        let command = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        command.Arguments.Add(typeof(BenchmarkRunner).Assembly.Location)
        command.Arguments.Add("compare")
        command.Arguments.Add(baseline)
        command.Arguments.Add(candidate)
        let result = await ChildProcessRunner.RunAsync(command)
        Assert.Equal(0, result.ExitCode)
        Assert.Contains("startup.cold_to_connect\t3000\t3200\tms\tFLAG", result.StdoutUtf8, StringComparison.Ordinal)
        command.Arguments.Add("--ms")
        command.Arguments.Add("201")
        let relaxed = await ChildProcessRunner.RunAsync(command)
        Assert.Equal(0, relaxed.ExitCode)
        Assert.Contains("startup.cold_to_connect\t3000\t3200\tms\tok", relaxed.StdoutUtf8, StringComparison.Ordinal)
    }
}
