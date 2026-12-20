package Galaxy.Conformance.Tests

import Galaxy.Base.Processes
import Galaxy.Conformance
import Galaxy.Conformance.Peer
import Galaxy.Conformance.SelfTest
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import System.Xml
import Xunit

public class WireTierIntegrationTests {
    private func DriverPath() string {
        let name = if OperatingSystem.IsWindows() { "galaxy-conformance-selftest-driver.exe" } else { "galaxy-conformance-selftest-driver" }
        return Path.Combine(AppContext.BaseDirectory, name)
    }

    private func PeerPath() string {
        let name = if OperatingSystem.IsWindows() { "galaxy-conformance-peer.exe" } else { "galaxy-conformance-peer" }
        return Path.Combine(AppContext.BaseDirectory, name)
    }

    private func BundlePath() string {
        return Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
    }

    private func Supervisor() ContainmentLaunch {
        return ContainmentLaunch(RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll")})
    }

    @Fact
    public async func CheckedInWireScenariosRunAgainstDotnetDriver() Task {
        using let dir = TestTempDirectory("wire-dotnet")
        let root = Path.Combine(RepoPaths.FindRepoRoot(), "conformance")
        let suite = ConformanceSuite(root)
        let driver = OperatingSystem.IsWindows() ? "galaxy-conformance-dotnet.exe" : "galaxy-conformance-dotnet"
        let peer = OperatingSystem.IsWindows() ? "galaxy-conformance-peer.exe" : "galaxy-conformance-peer"
        let report = dir.ChildPath("wire.xml")
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = dir.Path
        options.Timeout = TimeSpan.FromSeconds(60)
        options.Arguments.AddRange([]string{
            Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll"), "run",
            "--root", root, "--sdk", "dotnet", "--tier", "wire", "--step-timeout-ms", "5000", "--junit", report,
            "--driver", Path.Combine(AppContext.BaseDirectory, driver), "--peer", Path.Combine(AppContext.BaseDirectory, peer)
        })
        let result = await ChildProcessRunner.RunAsync(options)
        let xml = File.Exists(report) ? File.ReadAllText(report) : ""
        Assert.True(result.ExitCode == 0, result.StdoutUtf8 + "\n" + result.StderrUtf8 + "\n" + xml)
        let doc = XmlDocument()
        doc.LoadXml(xml)
        var wireCount = 0
        for scenario in suite.Scenarios.Values {
            if SuiteJson.Text(scenario, "tier") == "wire" { wireCount += 1 }
        }
        Assert.True(wireCount > 0)
        Assert.Equal(wireCount, doc.SelectNodes("//testcase")!!.Count)
        Assert.Empty(doc.SelectNodes("//testcase/skipped | //testcase/error | //testcase/failure")!!)

        let destination = Environment.GetEnvironmentVariable("GALAXY_P02_WIRE_JUNIT_PATH")
        if destination != nil && destination.Length > 0 {
            let fullPath = Path.GetFullPath(destination, RepoPaths.FindRepoRoot())
            let _ = Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!!)
            File.Copy(report, fullPath, true)
        }
    }

    @Fact
    public func IncarnationStore_AtomicallyAdvancesAcrossSequentialAndParallelClaims() {
        using let dir = TestTempDirectory("incarnation-store")
        let counterFile = dir.ChildPath("incarnation")
        let tasks = List[Task[int32]]()
        for _ in 0 ... 16 {
            tasks.Add(Task.Run(() -> IncarnationStore.ClaimNextAsync(counterFile)))
        }
        let claimed = Task.WhenAll(tasks).GetAwaiter().GetResult()
        Array.Sort(claimed)
        for i in 0 ... 16 {
            Assert.Equal(i, claimed[i])
        }
    }

    @Fact
    public async func Incarnations_AfterExitPeerRestartsAndRunsScriptTwo() Task {
        using let dir = TestTempDirectory("incarnations-e2e")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-101\",\"title\":\"incarnation restart\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[" +
            "{\"id\":\"new\",\"op\":\"client.new\"}," +
            "{\"id\":\"start\",\"op\":\"client.start\"}," +
            "{\"id\":\"p1\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"one\"}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"one\"}}}," +
            "{\"op\":\"observe\",\"args\":{\"expect\":[{\"kind\":\"recovery\",\"type\":\"restarted\",\"payload\":{\"exitCode\":7}}]}}," +
            "{\"id\":\"p2\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"two\"}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"two\"}}}," +
            "{\"id\":\"stop\",\"op\":\"client.stop\",\"expect\":{\"result\":[]}}" +
            "]," +
            "\"peer\":{\"incarnations\":[" +
            "[{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"one\"},\"as\":\"a\"}},{\"reply\":{\"to\":\"a\",\"result\":{\"ok\":true,\"message\":\"one\"}}},{\"exit\":{\"code\":7}}]," +
            "[{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"two\"},\"as\":\"b\"}},{\"reply\":{\"to\":\"b\",\"result\":{\"ok\":true,\"message\":\"two\"}}}]" +
            "]}}"
        )
        let peerOpts = PeerLaunchOptions(PeerPath(), BundlePath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func Incarnations_MissingSecondIncarnationFailsScenario() Task {
        using let dir = TestTempDirectory("incarnations-missing")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-102\",\"title\":\"missing incarnation 2\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[" +
            "{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"only-one\"}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"only-one\"}}}," +
            "{\"op\":\"client.stop\",\"expect\":{\"result\":[]}}" +
            "]," +
            "\"peer\":{\"incarnations\":[" +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"a\"}},{\"reply\":{\"to\":\"a\",\"result\":{\"ok\":true,\"message\":\"only-one\"}}}]," +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"b\"}},{\"reply\":{\"to\":\"b\",\"result\":{\"ok\":true,\"message\":\"never\"}}}]" +
            "]}}"
        )
        let peerOpts = PeerLaunchOptions(PeerPath(), BundlePath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.NotNull(result.Failure)
        Assert.Contains("expected 2", result.Failure!!, StringComparison.Ordinal)
    }

    @Fact
    public async func WaitStep_PeerBlocksUntilRunnerAppendsOutcomeToStateFile() Task {
        using let dir = TestTempDirectory("wait-step-e2e")
        // Peer replies to step1, then blocks on wait { step: "step2" } before emitting session.lifecycle.
        // Step 2 completes -> runner appends {"step":"step2","outcome":...} -> peer releases -> sends notification -> observe succeeds!
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-103\",\"title\":\"wait step releases only after outcome\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[" +
            "{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"id\":\"step1\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"first\"}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"first\"}}}," +
            "{\"id\":\"step2\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"second\"}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"second\"}}}," +
            "{\"op\":\"observe\",\"args\":{\"expect\":[{\"kind\":\"lifecycle\",\"type\":\"released\",\"sessionId\":\"s-wait\"}]}}," +
            "{\"op\":\"client.stop\",\"expect\":{\"result\":[]}}" +
            "]," +
            "\"peer\":[" +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"first\"},\"as\":\"p1\"}}," +
            "{\"reply\":{\"to\":\"p1\",\"result\":{\"ok\":true,\"message\":\"first\"}}}," +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"second\"},\"as\":\"p2\"}}," +
            "{\"reply\":{\"to\":\"p2\",\"result\":{\"ok\":true,\"message\":\"second\"}}}," +
            "{\"wait\":{\"step\":\"step2\"}}," +
            "{\"send\":{\"method\":\"session.lifecycle\",\"params\":{\"type\":\"released\",\"sessionId\":\"s-wait\"}}}" +
            "]}"
        )
        let peerOpts = PeerLaunchOptions(PeerPath(), BundlePath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func AsyncRpcAndCancel_EndToEndWithExpectCancelAndReply() Task {
        using let dir = TestTempDirectory("cancel-e2e")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-104\",\"title\":\"async rpc and cancel\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[" +
            "{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"id\":\"call\",\"op\":\"rpc\",\"async\":true,\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"slow\"}}}," +
            "{\"id\":\"c\",\"op\":\"cancel\",\"args\":{\"step\":\"call\"}}," +
            "{\"op\":\"await\",\"args\":{\"step\":\"call\"},\"expect\":{\"error\":{\"kind\":\"cancelled\",\"code\":-32800}}}," +
            "{\"op\":\"client.stop\",\"expect\":{\"result\":[]}}" +
            "]," +
            "\"peer\":[" +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"slow\"},\"as\":\"p\"}}," +
            "{\"expectCancel\":{\"to\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\",\"error\":{\"code\":-32800,\"message\":\"Request cancelled\"}}}" +
            "]}"
        )
        let peerOpts = PeerLaunchOptions(PeerPath(), BundlePath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func ExtraPeerIncarnation_BeyondScriptCountFailsCleanly() Task {
        using let dir = TestTempDirectory("extra-incarnation")
        let scriptFile = dir.ChildPath("script.json")
        let stateFile = dir.ChildPath("state.ndjson")
        File.WriteAllText(scriptFile, "{\"incarnations\":[[{\"exit\":{\"code\":0}}]]}")
        File.WriteAllText(stateFile, "")

        let first = ChildProcessOptions(PeerPath())
        first.WorkingDirectory = dir.Path
        first.Arguments.AddRange([]string{"--script", scriptFile, "--state-file", stateFile, "--schema-bundle", BundlePath()})
        let r1 = await ChildProcessRunner.RunAsync(first)
        Assert.True(r1.ExitCode == 0, "peer with null stdin exited ${r1.ExitCode}: ${r1.StderrUtf8}")

        let second = ChildProcessOptions(PeerPath())
        second.WorkingDirectory = dir.Path
        second.Arguments.AddRange([]string{"--script", scriptFile, "--state-file", stateFile, "--schema-bundle", BundlePath()})
        let r2 = await ChildProcessRunner.RunAsync(second)
        Assert.Equal(1, r2.ExitCode)
        Assert.Contains("unexpected peer incarnation 1", r2.StderrUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func WireLaunchPreservesExplicitNonObjectConnection() Task {
        using let dir = TestTempDirectory("peer-invalid-connection")
        let scenario = SuiteJson.Parse("{\"id\":\"malformed\",\"title\":\"invalid connection\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\",\"args\":{\"connection\":\"invalid\"},\"expect\":{\"error\":{\"kind\":\"optionsError\"}}}]}")
        let result = await ScenarioRunner("selftest", TimeProvider.System, PeerLaunchOptions(PeerPath(), BundlePath()))
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func EndToEndSelfTestCli_PassesAndProducesValidJUnitXml() Task {
        using let dir = TestTempDirectory("selftest-cli-e2e")
        let root = RepoPaths.FindRepoRoot()
        let report = dir.ChildPath("junit-selftest.xml")
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Timeout = TimeSpan.FromSeconds(60)
        options.Arguments.AddRange([]string{
            Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll"),
            "selftest",
            "--root", Path.Combine(root, "conformance"),
            "--driver", DriverPath(),
            "--peer", PeerPath(),
            "--schema-bundle", BundlePath(),
            "--junit", report
        })

        let run = await ChildProcessRunner.RunAsync(options)
        Assert.True(!run.TimedOut && run.ExitCode == 0, "selftest CLI failed:\n${run.StdoutUtf8}\n${run.StderrUtf8}")
        Assert.True(File.Exists(report), "Expected JUnit XML report at '$report'")

        let doc = XmlDocument()
        doc.Load(report)
        Assert.Equal("conformance.selftest", doc.DocumentElement!!.GetAttribute("name"))
        Assert.Equal("2", doc.DocumentElement!!.GetAttribute("tests"))
        Assert.Equal("0", doc.DocumentElement!!.GetAttribute("failures"))
        Assert.Equal("0", doc.DocumentElement!!.GetAttribute("errors"))
        Assert.Equal("0", doc.DocumentElement!!.GetAttribute("skipped"))
        Assert.Equal(2, doc.SelectNodes("//testcase")!!.Count)
        Assert.Equal(0, doc.SelectNodes("//testcase/failure")!!.Count)

        let destination = Environment.GetEnvironmentVariable("GALAXY_P01_JUNIT_PATH")
        if destination != nil && destination.Length > 0 {
            let fullPath = Path.GetFullPath(destination, root)
            let _ = Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!!)
            File.Copy(report, fullPath, true)
        }
    }

    @Fact
    public func SelfTestDriverAndScenariosAreExcludedFromSdkManifestsAndCoverage() {
        let conformanceRoot = Path.Combine(RepoPaths.FindRepoRoot(), "conformance")
        let manifestFiles = Directory.GetFiles(Path.Combine(conformanceRoot, "manifests"), "*.json")
        Assert.Equal(3, manifestFiles.Length)
        for file in manifestFiles {
            let name = Path.GetFileNameWithoutExtension(file)
            Assert.True(name == "dotnet" || name == "python" || name == "typescript", "Unexpected manifest '$name'")
        }

        let suite = ConformanceSuite(conformanceRoot)
        suite.CheckCoverage(false, false)
        for id, _ in suite.Scenarios {
            Assert.False(id.StartsWith("selftest-", StringComparison.Ordinal), "Self-test scenario '$id' leaked into SDK suite")
        }
        let coverageText = File.ReadAllText(Path.Combine(conformanceRoot, "coverage.json"))
        Assert.DoesNotContain("selftest", coverageText, StringComparison.OrdinalIgnoreCase)
    }

    @Fact
    public func PeerResultLog_ConcurrentIncarnationsWriteIsolatedAtomicVerdictsAndBufferPartialLines() {
        using let dir = TestTempDirectory("concurrent-verdicts")
        let verdictsDir = dir.ChildPath("state.ndjson.verdicts")
        let log = PeerResultLog(verdictsDir)

        let tasks = List[Task]()
        for i in 0 ... 16 {
            let idx = i
            tasks.Add(Task.Run(() -> WriteTestVerdictAsync(log, idx)))
        }
        Task.WhenAll(tasks).GetAwaiter().GetResult()

        let files = Directory.GetFiles(verdictsDir, "*.verdict.json")
        Assert.Equal(16, files.Length)
        for i in 0 ... 16 {
            let raw = File.ReadAllText(log.VerdictFilePath(i))
            Assert.EndsWith("\n", raw, StringComparison.Ordinal)
            let doc = SuiteJson.Parse(raw.Trim())
            Assert.Equal(i, doc.GetProperty("incarnation").GetInt32())
            if i % 2 == 0 {
                Assert.Equal("ok", SuiteJson.Text(doc, "status"))
                Assert.Equal(i, doc.GetProperty("exitCode").GetInt32())
            } else {
                Assert.Equal("failed", SuiteJson.Text(doc, "status"))
                Assert.Equal("scriptFailed", SuiteJson.Text(doc, "reason"))
                Assert.False(doc.TryGetProperty("error", out _))
            }
        }

        // Verify PeerRunSession ignores a partial verdict lacking newline until complete.
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-201\",\"title\":\"partial verdict\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[{\"op\":\"client.new\"}],\"peer\":[{\"exit\":{\"code\":0}}]}"
        )
        using let session = PeerRunSession(PeerLaunchOptions(PeerPath(), BundlePath()), scenario, dir.ChildPath("data"), dir.ChildPath("peer"))
        let verdictPath = Path.Combine(session.VerdictsDirectory, "incarnation-0.verdict.json")
        File.WriteAllText(verdictPath, "{\"incarnation\":0,\"status\":\"ok\"")
        let incomplete = session.VerifyAsync(false, TimeProvider.System).GetAwaiter().GetResult()
        Assert.NotNull(incomplete)
        Assert.Contains("expected 1", incomplete!!, StringComparison.Ordinal)

        File.WriteAllText(verdictPath, "{\"incarnation\":0,\"status\":\"ok\",\"exitCode\":0}\n")
        let complete = session.VerifyAsync(false, TimeProvider.System).GetAwaiter().GetResult()
        Assert.Null(complete)
    }

    private async func WriteTestVerdictAsync(log PeerResultLog, idx int32) Task {
        await log.WriteStartedAsync(idx)
        if idx % 2 == 0 {
            await log.WriteCompletedAsync(idx, idx)
        } else {
            await log.WriteFailedAsync(idx)
        }
    }

    @Fact
    public func OmittedPeerAndEmptyPeerEachWriteOneOptionalEmptyIncarnation() {
        using let dir = TestTempDirectory("peer-default")
        for scenario in []string{"{}", "{\"peer\":[]}"} {
            using let session = PeerRunSession(PeerLaunchOptions(PeerPath(), BundlePath()), SuiteJson.Parse(scenario), dir.ChildPath("data"))
            Assert.False(session.RequiresLaunch)
            Assert.Equal(1, session.ExpectedIncarnations)
            let script = SuiteJson.Parse(File.ReadAllText(session.PeerArgs[1])).GetProperty("incarnations")
            Assert.Equal(1, script.GetArrayLength())
            Assert.Equal(0, script[0].GetArrayLength())
        }
    }

    @Theory
    @InlineData("{\"incarnation\":0e0,\"status\":\"failed\",\"error\":\"private-rpc-value\"}", "peer incarnation 0: script failed")
    @InlineData("{\"incarnation\":-1.0,\"status\":\"failed\",\"reason\":\"private-rpc-value\"}", "peer startup failed")
    @InlineData("{\"incarnation\":0,\"status\":\"private-rpc-value\"}", "invalid peer verdict")
    @InlineData("{\"incarnation\":\"private-rpc-value\"", "invalid peer verdict")
    public async func VerdictReportingDoesNotCopyPeerSuppliedValuesIntoJUnit(verdict string, diagnostic string) Task {
        using let dir = TestTempDirectory("peer-redaction")
        using let session = PeerRunSession(PeerLaunchOptions(PeerPath(), BundlePath()), SuiteJson.Parse("{}"), dir.ChildPath("data"))
        File.WriteAllText(Path.Combine(session.VerdictsDirectory, "test.verdict.json"), verdict + "\n")
        let failure = await session.VerifyAsync(false, TimeProvider.System)
        Assert.Equal(diagnostic, failure)
        let report = dir.ChildPath("result.xml")
        let _ = JUnit.Write(report, "selftest", List[ScenarioResult]{ScenarioResult("test", "verdict", TimeSpan.Zero, failure, nil)})
        let xml = File.ReadAllText(report)
        Assert.Contains(diagnostic, xml, StringComparison.Ordinal)
        Assert.DoesNotContain("private-rpc-value", xml, StringComparison.Ordinal)
    }

    @Fact
    public async func WireScenarioWithPeerScript_FailsExplicitlyWhenPeerExecutableIsOmitted() Task {
        // 1. Direct ScenarioRunner API without PeerLaunchOptions must fail a wire scenario with non-empty peer script.
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-202\",\"title\":\"requires peer\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[{\"op\":\"client.new\"}],\"peer\":[{\"expect\":{\"method\":\"ping\"}}]}"
        )
        let fakeDriver = ScriptDriver("{\"kind\":\"result\",\"step\":\"#1\",\"value\":null}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, fakeDriver, ".")
        Assert.NotNull(result.Failure)
        Assert.Contains("requires a peer executable", result.Failure!!, StringComparison.Ordinal)
        Assert.Empty(fakeDriver.Sent)

        // 2. Runner CLI without --peer must reject running an unskipped wire scenario with a peer script.
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.new\"}", ",\"peer\":[{\"expect\":{\"method\":\"ping\"}}]")
        ConformanceSuite(fixture.Root).CheckCoverage(true, false)
        let driver = if OperatingSystem.IsWindows() { "ConformanceDriver.exe" } else { "ConformanceDriver" }
        let report = Path.Combine(fixture.Root, "report.xml")
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = fixture.Root
        options.Timeout = TimeSpan.FromSeconds(30)
        options.Arguments.AddRange([]string{
            Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll"), "run",
            "--sdk", "dotnet", "--driver", Path.Combine(AppContext.BaseDirectory, driver),
            "--junit", report, "--root", fixture.Root
        })
        let cli = await ChildProcessRunner.RunAsync(options)
        Assert.Equal(1, cli.ExitCode)
        Assert.Contains("--peer", cli.StderrUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func SelfTestDriver_ClientStopJoinsTheSinglePeerExitObserver() Task {
        using let dir = TestTempDirectory("selftest-stop-exit")
        let script = dir.ChildPath("script.json")
        let state = dir.ChildPath("state.ndjson")
        File.WriteAllText(script, "[]")
        File.WriteAllText(state, "")

        let path = JsonSerializer.Serialize(PeerPath())
        let args = JsonSerializer.Serialize([]string{"--script", script, "--state-file", state, "--schema-bundle", BundlePath()})
        let commands = Pipe()
        using let stepWriter = StreamWriter(commands.Writer.AsStream(), UTF8Encoding(false))
        using let input = StreamReader(commands.Reader.AsStream(), UTF8Encoding(false))
        stepWriter.AutoFlush = true
        await stepWriter.WriteLineAsync("{\"id\":\"new\",\"op\":\"client.new\",\"args\":{\"connection\":{\"path\":$path,\"args\":$args}}}")
        await stepWriter.WriteLineAsync("{\"id\":\"start\",\"op\":\"client.start\",\"args\":{}}")
        await stepWriter.WriteLineAsync("{\"id\":\"stop\",\"op\":\"client.stop\",\"args\":{}}")

        let observingExit = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let completeExitWait = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let stopResponse = TaskCompletionSource[(string, bool)](TaskCreationOptions.RunContinuationsAsynchronously)
        using let output = StopResponseWriter(line -> {
            let _ = stopResponse.TrySetResult((line, completeExitWait.Task.IsCompletedSuccessfully))
        })
        var waits = 0
        let driver = SelfTestDriver(input, output, nil, (process Process, token CancellationToken) -> {
            if Interlocked.Increment(ref waits) == 1 {
                let _ = observingExit.TrySetResult(process.WaitForExitAsync())
            }
            return completeExitWait.Task.WaitAsync(token)
        })
        let run = driver.RunAsync()
        let watchdog = TimeSpan.FromSeconds(30)
        try {
            let exit = await observingExit.Task.WaitAsync(watchdog)
            await exit.WaitAsync(watchdog)
            Assert.False(stopResponse.Task.IsCompleted)
            let _ = completeExitWait.TrySetResult()
            let (line, exitObservedAtResponse) = await stopResponse.Task.WaitAsync(watchdog)
            Assert.True(exitObservedAtResponse, "client.stop responded before the peer exit wait completed")
            Assert.Equal("{\"kind\":\"result\",\"step\":\"stop\",\"value\":[]}", line)
        } finally {
            let _ = completeExitWait.TrySetResult()
            commands.Writer.Complete()
            let _ = await run.WaitAsync(watchdog)
        }

        Assert.Equal(0, await run)
        Assert.Equal(1, waits)
        Assert.Equal(1, driver.DisposedProcessCount)
        let verdict = PeerResultLog(PeerResultLog.DefaultVerdictsDir(state)).VerdictFilePath(0)
        Assert.Equal("ok", SuiteJson.Text(SuiteJson.Parse(File.ReadAllText(verdict)), "status"))
    }

    private class StopResponseWriter : StringWriter {
        private let onResponse Action[string]

        internal init(onResponse Action[string]) {
            this.onResponse = onResponse
        }

        public override func Write(value string?) {
            if let line = value {
                let observation = SuiteJson.Parse(line)
                if observation.TryGetProperty("step", out let step) && step.GetString() == "stop" {
                    onResponse(line)
                }
            }
        }
    }

    @Fact
    public async func SelfTestDriver_ClientStopDuringInFlightRespawnFencesAndDisposesReplacement() Task {
        using let dir = TestTempDirectory("selftest-stop-race")
        let scriptFile = dir.ChildPath("script.json")
        let stateFile = dir.ChildPath("state.ndjson")
        File.WriteAllText(
            scriptFile,
            "{\"incarnations\":[" +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p1\"}},{\"reply\":{\"to\":\"p1\",\"result\":{\"ok\":true,\"message\":\"one\"}}},{\"exit\":{\"code\":1}}]," +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p2\"}},{\"reply\":{\"to\":\"p2\",\"result\":{\"ok\":true,\"message\":\"two\"}}}]" +
            "]}"
        )
        File.WriteAllText(stateFile, "")

        let enteredPublish = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let allowPublish = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let inPipe = Pipe()
        let outPipe = Pipe()
        using let stepWriter = StreamWriter(inPipe.Writer.AsStream(), UTF8Encoding(false))
        stepWriter.AutoFlush = true
        using let stepReader = StreamReader(inPipe.Reader.AsStream(), UTF8Encoding(false))
        using let obsWriter = StreamWriter(outPipe.Writer.AsStream(), UTF8Encoding(false))
        obsWriter.AutoFlush = true
        using let obsReader = StreamReader(outPipe.Reader.AsStream(), UTF8Encoding(false))

        let driver = SelfTestDriver(stepReader, obsWriter, () -> {
            let _ = enteredPublish.TrySetResult(true)
            return allowPublish.Task
        })
        let driverRun = driver.RunAsync()

        let peerPathJson = JsonSerializer.Serialize(PeerPath())
        let scriptJson = JsonSerializer.Serialize(scriptFile)
        let stateJson = JsonSerializer.Serialize(stateFile)
        let bundleJson = JsonSerializer.Serialize(BundlePath())

        await stepWriter.WriteLineAsync("{\"id\":\"s1\",\"op\":\"client.new\",\"async\":false,\"args\":{\"connection\":{\"kind\":\"stdio\",\"path\":$peerPathJson,\"args\":[\"--script\",$scriptJson,\"--state-file\",$stateJson,\"--schema-bundle\",$bundleJson]}}}")
        let o1 = SuiteJson.Parse((await obsReader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)))!!)
        Assert.Equal("result", SuiteJson.Text(o1, "kind"))

        await stepWriter.WriteLineAsync("{\"id\":\"s2\",\"op\":\"client.start\",\"async\":false,\"args\":{}}")
        let o2 = SuiteJson.Parse((await obsReader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)))!!)
        Assert.Equal("result", SuiteJson.Text(o2, "kind"))

        await stepWriter.WriteLineAsync("{\"id\":\"s3\",\"op\":\"rpc\",\"async\":false,\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"one\"}}}")
        let o3 = SuiteJson.Parse((await obsReader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)))!!)
        Assert.Equal("result", SuiteJson.Text(o3, "kind"))

        // Wait until incarnation 1 exits and respawn has spawned incarnation 2 right before publication!
        let _ = await enteredPublish.Task.WaitAsync(TimeSpan.FromSeconds(5))

        // Issue client.stop while respawn is mid-flight.
        await stepWriter.WriteLineAsync("{\"id\":\"s4\",\"op\":\"client.stop\",\"async\":false,\"args\":{}}")
        let stopLineTask = obsReader.ReadLineAsync()
        await Task.Delay(100)
        // ShutdownPeerAsync must wait for the in-progress respawn to fence and dispose the replacement.
        Assert.False(stopLineTask.IsCompleted)

        let _ = allowPublish.TrySetResult(true)
        let o4 = SuiteJson.Parse((await stopLineTask.WaitAsync(TimeSpan.FromSeconds(5)))!!)
        Assert.Equal("result", SuiteJson.Text(o4, "kind"))
        Assert.Equal("s4", SuiteJson.Text(o4, "step"))

        inPipe.Writer.Complete()
        let exitCode = await driverRun.WaitAsync(TimeSpan.FromSeconds(5))
        outPipe.Writer.Complete()
        Assert.Equal(0, exitCode)

        // No post-stop recovery observation may have been emitted, and EVERY spawned peer was disposed!
        let trailing = await obsReader.ReadLineAsync()
        Assert.Null(trailing)
        Assert.Equal(2, driver.SpawnedProcessCount)
        Assert.Equal(driver.SpawnedProcessCount, driver.DisposedProcessCount)
    }

    @Fact
    public async func SelfTestDriver_LatchesCancellationDuringRecoveryWithoutCancellingOnRetiredOwner() Task {
        using let dir = TestTempDirectory("selftest-cancel-recovery")
        let script = dir.ChildPath("script.json")
        let state = dir.ChildPath("state.ndjson")
        File.WriteAllText(script, "{\"incarnations\":[" +
            "[{\"expect\":{\"method\":\"ping\"}},{\"exit\":{\"code\":1}}]," +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"next\"}},{\"expectCancel\":{\"to\":\"next\"}}," +
            "{\"reply\":{\"to\":\"next\",\"result\":{\"ok\":true,\"message\":\"cancel-seen\"}}}]]}")
        File.WriteAllText(state, "")

        let enteredPublish = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let allowPublish = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let inPipe = Pipe()
        let outPipe = Pipe()
        using let stepWriter = StreamWriter(inPipe.Writer.AsStream(), UTF8Encoding(false))
        using let stepReader = StreamReader(inPipe.Reader.AsStream(), UTF8Encoding(false))
        using let obsWriter = StreamWriter(outPipe.Writer.AsStream(), UTF8Encoding(false))
        using let obsReader = StreamReader(outPipe.Reader.AsStream(), UTF8Encoding(false))
        stepWriter.AutoFlush = true
        obsWriter.AutoFlush = true
        let driver = SelfTestDriver(stepReader, obsWriter, () -> {
            let _ = enteredPublish.TrySetResult(true)
            return allowPublish.Task
        })
        let run = driver.RunAsync()
        let peerPath = JsonSerializer.Serialize(PeerPath())
        let scriptPath = JsonSerializer.Serialize(script)
        let statePath = JsonSerializer.Serialize(state)
        let bundlePath = JsonSerializer.Serialize(BundlePath())
        try {
            await stepWriter.WriteLineAsync("{\"id\":\"new\",\"op\":\"client.new\",\"args\":{\"connection\":{\"kind\":\"stdio\",\"path\":$peerPath,\"args\":[\"--script\",$scriptPath,\"--state-file\",$statePath,\"--schema-bundle\",$bundlePath]}}}")
            let _ = await ReadStepAsync(obsReader, "new")
            await stepWriter.WriteLineAsync("{\"id\":\"start\",\"op\":\"client.start\",\"args\":{}}")
            let _ = await ReadStepAsync(obsReader, "start")
            await stepWriter.WriteLineAsync("{\"id\":\"lost\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}}}")
            let lost = await ReadStepAsync(obsReader, "lost")
            Assert.Equal("runtimeRestarted", SuiteJson.Text(lost, "errorKind"))
            let _ = await enteredPublish.Task.WaitAsync(TimeSpan.FromSeconds(5))

            await stepWriter.WriteLineAsync("{\"id\":\"stale-cancel\",\"op\":\"cancel\",\"args\":{\"step\":\"lost\"}}")
            let stale = await ReadStepAsync(obsReader, "stale-cancel")
            Assert.Equal("runtimeRestarted", SuiteJson.Text(stale, "errorKind"))
            await stepWriter.WriteLineAsync("{\"id\":\"next\",\"op\":\"rpc\",\"async\":true,\"args\":{\"method\":\"ping\",\"params\":{}}}")
            await stepWriter.WriteLineAsync("{\"id\":\"cancel\",\"op\":\"cancel\",\"args\":{\"step\":\"next\"}}")
            let cancel = await ReadStepAsync(obsReader, "cancel")
            Assert.Equal("result", SuiteJson.Text(cancel, "kind"))
            let _ = allowPublish.TrySetResult(true)

            let next = await ReadStepAsync(obsReader, "next")
            Assert.Equal("cancel-seen", SuiteJson.Text(next.GetProperty("value"), "message"))
            await stepWriter.WriteLineAsync("{\"id\":\"stop\",\"op\":\"client.stop\",\"args\":{}}")
            let _ = await ReadStepAsync(obsReader, "stop")
        } finally {
            let _ = allowPublish.TrySetResult(true)
            inPipe.Writer.Complete()
            let _ = await run.WaitAsync(TimeSpan.FromSeconds(5))
            outPipe.Writer.Complete()
        }
    }

    private async func ReadStepAsync(reader StreamReader, step string) Task[JsonElement] {
        while true {
            let observation = SuiteJson.Parse((await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)))!!)
            if SuiteJson.Text(observation, "kind") == "recovery" {
                continue
            }
            Assert.Equal(step, SuiteJson.Text(observation, "step"))
            return observation
        }
    }

    @Fact
    public async func SelfTestDriver_ImmediateFollowupRpcAfterLossNeverUsesDeadConnection() Task {
        using let dir = TestTempDirectory("selftest-retire-before-wake")
        // Incarnation 1 receives ping1 and exits WITHOUT replying (failing ping1 with runtimeRestarted).
        // Step ping2 fires immediately (no observe between ping1 and ping2!) and must reach Incarnation 2 cleanly.
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-203\",\"title\":\"followup rpc waits for replacement\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[" +
            "{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"id\":\"p1\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"drop\"}},\"expect\":{\"error\":{\"kind\":\"runtimeRestarted\"}}}," +
            "{\"id\":\"p2\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"after-loss\"}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"after-loss\"}}}," +
            "{\"op\":\"client.stop\",\"expect\":{\"result\":[]}}" +
            "]," +
            "\"peer\":{\"incarnations\":[" +
            "[{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"drop\"}}},{\"exit\":{\"code\":1}}]," +
            "[{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"after-loss\"},\"as\":\"b\"}},{\"reply\":{\"to\":\"b\",\"result\":{\"ok\":true,\"message\":\"after-loss\"}}}]" +
            "]}}"
        )
        let peerOpts = PeerLaunchOptions(PeerPath(), BundlePath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func Teardown_AllowsPeerToFinishTimedWaitAfterFinalOutcome() Task {
        using let dir = TestTempDirectory("peer-finishes-after-outcomes")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-208\",\"title\":\"peer waits after last outcome\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"id\":\"last\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"last\"}}}]," +
            "\"peer\":[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}},{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":true,\"message\":\"last\"}}}," +
            "{\"wait\":{\"step\":\"last\"}},{\"wait\":{\"ms\":3000}},{\"exit\":{\"code\":0}}]}")
        let result = await ScenarioRunner("selftest", TimeProvider.System, PeerLaunchOptions(PeerPath(), BundlePath()))
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data")).WaitAsync(TimeSpan.FromSeconds(15))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Theory
    @InlineData("9.007199254740993e15", "9007199254740993", "rpcError")
    @InlineData("-328e2", "-32800.0", "cancelled")
    public async func RpcError_ReportsExactJsonCode(code string, expected string, kind string) Task {
        using let dir = TestTempDirectory("peer-exact-rpc-error")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-209\",\"title\":\"lossless rpc error code\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"error\":{\"kind\":\"$kind\",\"code\":$expected}}}," +
            "{\"op\":\"client.stop\"}]," +
            "\"peer\":[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}},{\"reply\":{\"to\":\"p\",\"error\":{\"code\":$code,\"message\":\"test\"}}}]}")
        let result = await ScenarioRunner("selftest", TimeProvider.System, PeerLaunchOptions(PeerPath(), BundlePath()))
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func Teardown_RecordsEndOfOutcomesBeforeTerminatingPeer() Task {
        using let dir = TestTempDirectory("peer-end-before-cleanup")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-204\",\"title\":\"peer sees end of outcomes\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"id\":\"ping\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"error\":{\"kind\":\"runtimeRestarted\"}}}]," +
            "\"peer\":[{\"expect\":{\"method\":\"ping\"}},{\"closeTransport\":{}},{\"wait\":{\"step\":\"unrecorded\"}}]}")
        let result = await ScenarioRunner("selftest", TimeProvider.System, PeerLaunchOptions(PeerPath(), BundlePath()))
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.NotNull(result.Failure)
        Assert.Contains("peer incarnation 0: script failed", result.Failure!!, StringComparison.Ordinal)
        Assert.DoesNotContain("unrecorded", result.Failure!!, StringComparison.Ordinal)
    }

    @Fact
    public async func SelfTestDriver_TransportLossSettlesRpcBeforeExitAndResumesOnlyAfterExit() Task {
        using let dir = TestTempDirectory("selftest-peer-keeps-running")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-205\",\"title\":\"wait after transport loss\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"id\":\"release\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"error\":{\"kind\":\"runtimeRestarted\"}}}," +
            "{\"op\":\"observe\",\"args\":{\"expect\":[{\"kind\":\"recovery\",\"type\":\"restarted\",\"payload\":{\"exitCode\":17}}]}}," +
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"result\":{\"ok\":true,\"message\":\"back\"}}}," +
            "{\"op\":\"client.stop\"}]," +
            "\"peer\":{\"incarnations\":[" +
            "[{\"expect\":{\"method\":\"ping\"}},{\"closeTransport\":{}},{\"wait\":{\"step\":\"release\"}},{\"exit\":{\"code\":17}}]," +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}},{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":true,\"message\":\"back\"}}}]]}}")
        let result = await ScenarioRunner("selftest", TimeProvider.System, PeerLaunchOptions(PeerPath(), BundlePath()))
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func SelfTestDriver_ExhaustedRecoveryFailsRpcInsteadOfSpinning() Task {
        using let dir = TestTempDirectory("selftest-recovery-exhausted")
        let dropped = "[{\"expect\":{\"method\":\"ping\"}},{\"exit\":{\"code\":0}}]"
        let rpc = "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"error\":{\"kind\":\"runtimeRestarted\"}}},"
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-206\",\"title\":\"recovery exhaustion\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"},$rpc$rpc$rpc$rpc" +
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"error\":{\"kind\":\"recoveryFailed\"}}}," +
            "{\"op\":\"client.stop\"}],\"peer\":{\"incarnations\":[$dropped,$dropped,$dropped,$dropped]}}")
        let result = await ScenarioRunner("selftest", TimeProvider.System, PeerLaunchOptions(PeerPath(), BundlePath()))
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Theory
    @InlineData("--schema-bundle")
    @InlineData("--script=fake.json")
    public async func WireConnection_RejectsHarnessOwnedArgument(flag string) Task {
        using let dir = TestTempDirectory("wire-reserved-args")
        let scenario = SuiteJson.Parse(
            "{\"id\":\"selftest-207\",\"title\":\"no overriding harness args\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\",\"args\":{\"connection\":{\"kind\":\"stdio\",\"args\":[\"$flag\",\"fake.json\"]}}}]," +
            "\"peer\":[]}")
        let result = await ScenarioRunner("selftest", TimeProvider.System, PeerLaunchOptions(PeerPath(), BundlePath()))
            .RunDriverAsync(DriverPath(), Supervisor(), scenario, dir.ChildPath("data"))
        Assert.Contains("cannot override harness option", result.Failure ?? result.Error?.Message ?? "", StringComparison.Ordinal)
    }

    @Fact
    public func CiWorkflow_WireTierUsesExistingLinuxBuild() {
        let ciPath = Path.Combine(RepoPaths.FindRepoRoot(), ".github", "workflows", "ci.yml")
        let yaml = File.ReadAllText(ciPath).Replace("\r\n", "\n")
        let wire = yaml.Split("\n  wire:\n")[1].Split("\n  schema-gates:\n")[0]
        Assert.Contains("needs: [changes, build-and-test]", wire, StringComparison.Ordinal)
        Assert.Contains("needs.changes.outputs.run_wire == 'true'", wire, StringComparison.Ordinal)
        Assert.Contains("name: wire-tools", wire, StringComparison.Ordinal)
        Assert.DoesNotContain("dotnet build", wire, StringComparison.Ordinal)
        Assert.DoesNotContain("dotnet test", wire, StringComparison.Ordinal)
        Assert.Contains("validate --root conformance", wire, StringComparison.Ordinal)
        Assert.Contains("selftest --root conformance", wire, StringComparison.Ordinal)
    }
}
