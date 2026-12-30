package Galaxy.Conformance.Tests

import Galaxy.Base.Processes
import Galaxy.Base.Strings
import Galaxy.Conformance
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks
import System.Xml
import Xunit

public class RuntimeTierIntegrationTests {
    private let root string = RepoPaths.FindRepoRoot()

    shared {
        // One runtime-tier run serves both checkpoint facts; the run covers every runtime scenario.
        private let runtimeTier Lazy[Task[string]] = Lazy[Task[string]](() -> RunRuntimeTierAsync())

        private async func RunRuntimeTierAsync() Task[string] {
            let root = RepoPaths.FindRepoRoot()
            let conformance = Path.Combine(root, "conformance")
            let recording = "one-turn-anthropic.galaxy-replay.yaml"
            Assert.Equal(File.ReadAllBytes(Path.Combine(root, "recordings", "p03", recording)),
                File.ReadAllBytes(Path.Combine(conformance, "recordings", recording)))
            using let dir = TestTempDirectory("p03-a", Artifacts(root))
            let report = dir.ChildPath("runtime.xml")
            let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            options.WorkingDirectory = dir.Path
            options.Timeout = TestWatchdog.Timeout
            options.Arguments.AddRange([]string{
                RunnerPath(), "run", "--root", conformance, "--sdk", "dotnet", "--tier", "runtime",
                "--driver", Executable("galaxy-conformance-dotnet"), "--runtime", Executable("galaxy-runtime"), "--junit", report
            })
            let result = await ChildProcessRunner.RunAsync(options)
            let xml = if File.Exists(report) { File.ReadAllText(report) } else { "" }
            Assert.True(result.ExitCode == 0, result.StdoutUtf8 + "\n" + result.StderrUtf8 + "\n" + xml)
            return xml
        }

        private func RunnerPath() string -> Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll")

        private func Executable(name string) string ->
            Path.Combine(AppContext.BaseDirectory, if OperatingSystem.IsWindows() { "$name.exe" } else { name })

        private func Artifacts(root string) string -> Directory.CreateDirectory(Path.Combine(root, "artifacts")).FullName
    }

    @Fact
    @Trait("Scenario", "p03-a0")
    public async func A0RunsThroughTheDotnetDriverAndRealRuntime() Task {
        AssertPassed(await runtimeTier.Value, "replay-001: p03-a0:")
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public async func P03aRunsTheShutdownSequenceThroughTheDotnetDriverAndRealRuntime() Task {
        AssertPassed(await runtimeTier.Value, "replay-002: p03-a:")
    }

    private func AssertPassed(xml string, prefix string) {
        let document = XmlDocument()
        document.LoadXml(xml)
        Assert.NotNull(document.SelectSingleNode("//testcase[starts-with(@name, '$prefix')]"))
        Assert.Empty(document.SelectNodes("//testcase/skipped | //testcase/error | //testcase/failure")!!)
    }

    @Fact
    @Trait("Scenario", "p03-a0")
    public async func A0FailsTheScenarioWhenTheRequestChanges() Task {
        let conformance = Path.Combine(root, "conformance")
        let scenario = JsonNode.Parse(File.ReadAllBytes(Path.Combine(conformance, "scenarios", "replay", "replay-001.json")))!!
        scenario["steps"]!![3]!!["args"]!!["params"]!!["prompt"] = JsonValue.Create("A different request.")
        using let dir = TestTempDirectory("p03-a0-miss", Artifacts())
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let supervisor = ContainmentLaunch(RepoPaths.ResolveDotnetPath(), []string{RunnerPath()})
        let runtime = RuntimeLaunchOptions(Executable("galaxy-runtime"), Path.Combine(conformance, "recordings"),
                                           Path.Combine(conformance, "goldens"))
        let data = dir.ChildPath("data")
        ScenarioDataDirectory.Create(data)
        let result = await ScenarioRunner("dotnet", TimeProvider.System, runtime: runtime)
            .RunDriverAsync(Executable("galaxy-conformance-dotnet"), supervisor, SuiteJson.Parse(scenario.ToJsonString()),
                            data, watchdog.Token)
        Assert.Null(result.Error)
        Assert.True(result.Failure?.Contains("event golden", StringComparison.Ordinal) == true, result.Failure)
        Assert.True(result.Failure?.Contains("\"type\":\"assistant.turn_end\"}", StringComparison.Ordinal) == true,
            result.Failure)
        let error = Assert.Single(result.RuntimeEvents!!, event -> event.GetProperty("type").ValueEquals("session.error"))
        let payload = error.GetProperty("data")
        Assert.Equal("replay", payload.GetProperty("errorType").GetString())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_001), payload.GetProperty("message").GetString())
    }

    @Fact
    @Trait("Scenario", "p03-sdk-tool")
    public async func SdkToolRunsThroughTheDotnetDriverAndRealRuntime() Task {
        let recording = "external-tool-anthropic.galaxy-replay.yaml"
        Assert.Equal(File.ReadAllBytes(Path.Combine(root, "recordings", "p03", recording)),
            File.ReadAllBytes(Path.Combine(root, "conformance", "recordings", recording)))
        let result = await RunSdkToolAsync("p03-sdk-tool", scenario -> {})
        Assert.Null(result.Error)
        Assert.Null(result.Failure)
        let events = result.RuntimeEvents!!
        let requested = Assert.Single(events, event -> event.GetProperty("type").ValueEquals("external_tool.requested"))
        let completed = Assert.Single(events, event -> event.GetProperty("type").ValueEquals("tool.execution_complete"))
        Assert.Equal(requested.GetProperty("data").GetProperty("toolCallId").GetString(),
            completed.GetProperty("data").GetProperty("toolCallId").GetString())
        Assert.True(completed.GetProperty("data").GetProperty("success").GetBoolean())
        Assert.Equal(2, events.Count(event -> event.GetProperty("type").ValueEquals("assistant.usage")))
    }

    @Fact
    @Trait("Scenario", "p03-sdk-tool")
    public async func SdkToolFailsTheScenarioWhenTheToolResultChanges() Task {
        let result = await RunSdkToolAsync("p03-sdk-tool-miss", scenario -> {
            scenario["steps"]!![2]!!["args"]!!["tools"]!![0]!!["handler"] = JsonNode.Parse("{\"return\":\"Cloudy.\"}")
        })
        Assert.Null(result.Error)
        Assert.True(result.Failure?.Contains("expected success, got rpcError", StringComparison.Ordinal) == true, result.Failure)
        let error = Assert.Single(result.RuntimeEvents!!, event -> event.GetProperty("type").ValueEquals("session.error"))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_001), error.GetProperty("data").GetProperty("message").GetString())
    }

    private async func RunSdkToolAsync(name string, edit Action[JsonNode]) Task[ScenarioResult] {
        let conformance = Path.Combine(root, "conformance")
        let scenario = JsonNode.Parse(File.ReadAllBytes(Path.Combine(conformance, "scenarios", "replay", "replay-003.json")))!!
        edit(scenario)
        using let dir = TestTempDirectory(name, Artifacts())
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let supervisor = ContainmentLaunch(RepoPaths.ResolveDotnetPath(), []string{RunnerPath()})
        let runtime = RuntimeLaunchOptions(Executable("galaxy-runtime"), Path.Combine(conformance, "recordings"),
                                           Path.Combine(conformance, "goldens"))
        let data = dir.ChildPath("data")
        ScenarioDataDirectory.Create(data)
        return await ScenarioRunner("dotnet", TimeProvider.System, runtime: runtime)
            .RunDriverAsync(Executable("galaxy-conformance-dotnet"), supervisor, SuiteJson.Parse(scenario.ToJsonString()),
                            data, watchdog.Token)
    }

    private func Artifacts() string -> Artifacts(root)
}
