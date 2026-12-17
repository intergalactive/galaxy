package Galaxy.Conformance.Tests

import Galaxy.Conformance
import Galaxy.Conformance.Peer
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Text.RegularExpressions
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

    @Fact
    public func IncarnationStore_AtomicallyAdvancesAcrossSequentialAndParallelClaims() {
        using let dir = TestTempDirectory("incarnation-store")
        let counterFile = dir.ChildPath("incarnation")
        let tasks = List[Task[int32]]()
        for _ in 0 ... 16 {
            tasks.Add(Task.Run(() -> IncarnationStore.ClaimNext(counterFile)))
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
        using let driver = DriverProcess(DriverPath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunAsync(scenario, driver, dir.ChildPath("data"), dir.ChildPath("peer"))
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
        using let driver = DriverProcess(DriverPath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunAsync(scenario, driver, dir.ChildPath("data"), dir.ChildPath("peer"))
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
        using let driver = DriverProcess(DriverPath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunAsync(scenario, driver, dir.ChildPath("data"), dir.ChildPath("peer"))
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
        using let driver = DriverProcess(DriverPath())
        let result = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunAsync(scenario, driver, dir.ChildPath("data"), dir.ChildPath("peer"))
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
        Assert.Equal(0, r1.ExitCode)

        let second = ChildProcessOptions(PeerPath())
        second.WorkingDirectory = dir.Path
        second.Arguments.AddRange([]string{"--script", scriptFile, "--state-file", stateFile, "--schema-bundle", BundlePath()})
        let r2 = await ChildProcessRunner.RunAsync(second)
        Assert.Equal(1, r2.ExitCode)
        Assert.Contains("unexpected peer incarnation 1", r2.StderrUtf8, StringComparison.Ordinal)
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
    public func CiWorkflow_WireTierJobTriggersOnSchemaPeerSdkAndConformancePathsOnly() {
        let ciPath = Path.Combine(RepoPaths.FindRepoRoot(), ".github", "workflows", "ci.yml")
        let yaml = File.ReadAllText(ciPath)

        // Verify lightweight Linux job exists and executes both validate and selftest.
        Assert.Contains("conformance-wire:", yaml, StringComparison.Ordinal)
        Assert.Contains("runs-on: ubuntu-24.04", yaml, StringComparison.Ordinal)
        Assert.Contains("validate --root conformance", yaml, StringComparison.Ordinal)
        Assert.Contains("selftest", yaml, StringComparison.Ordinal)
        Assert.Contains("refs/heads/main", yaml, StringComparison.Ordinal)
        Assert.Contains("refs/tags/*", yaml, StringComparison.Ordinal)

        // Extract the exact path-filter regex from ci.yml and test trigger classification.
        let match = Regex.Match(yaml, "WIRE_TRIGGER_PATTERN='([^']+)'")
        Assert.True(match.Success, "Expected WIRE_TRIGGER_PATTERN definition in .github/workflows/ci.yml")
        let pattern = match.Groups[1].Value

        let mustTrigger = []string{
            "schema/api.schema.json",
            "schema/session-events.schema.json",
            "conformance/peer/Program.gs",
            "conformance/peer/PeerEngine.gs",
            "src/Galaxy.Sdk/GalaxyClient.gs",
            "src/Galaxy.Sdk.Net/Client.gs",
            "src/Galaxy.Sdk.Python/client.py",
            "src/Galaxy.Sdk.TypeScript/index.ts",
            "conformance/runner/ScenarioRunner.gs",
            "conformance/scenarios/options/options-001.json",
            "conformance/selftest/Program.gs"
        }
        for path in mustTrigger {
            Assert.True(Regex.IsMatch(path, pattern), "Expected wire-tier CI job to trigger on '$path' (pattern: '$pattern')")
        }

        let mustNotTrigger = []string{
            "README.md",
            "src/Galaxy.Base/Time/RuntimeClock.gs",
            "src/Galaxy.Cli/Program.gs",
            "src/Galaxy.Runtime/RuntimeAssembly.gs",
            "docs/adr/0016-scripted-peer-and-wire-tier.md"
        }
        for path in mustNotTrigger {
            Assert.False(Regex.IsMatch(path, pattern), "Expected wire-tier CI job NOT to trigger on '$path' (pattern: '$pattern')")
        }
    }
}
