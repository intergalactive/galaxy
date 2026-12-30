package Galaxy.Conformance.Tests

import DotnetDriverFixture
import Galaxy.Base.Time
import Galaxy.Base.Processes
import Galaxy.Conformance
import Galaxy.Conformance.Dotnet
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import System.Xml
import Xunit

internal class FixtureError : Exception {
    internal let Code int32 = -32602
    internal let Problems []string = []string{"bad option", "second problem"}

    internal init() : base("fixture\nfailure") { }
}

public class DotnetDriverTests {
    private func Exe(name string) string {
        let suffix = if OperatingSystem.IsWindows() { ".exe" } else { "" }
        return Path.Combine(AppContext.BaseDirectory, name + suffix)
    }

    private func Shell(input string, output StringWriter) DriverShell {
        return DriverShell(NdjsonCodec(StringReader(input), output), ManualTimeProvider())
    }

    private func Supervisor() ContainmentLaunch {
        return ContainmentLaunch(RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll")})
    }

    private async func RunScenarioAsync(runner ScenarioRunner, driver string, scenario JsonElement,
                                        dataDirectory string) Task[ScenarioResult] {
        using let deadline = CancellationTokenSource(TimeSpan.FromMinutes(2))
        return await runner.RunDriverAsync(Exe(driver), Supervisor(), scenario, dataDirectory, deadline.Token)
    }

    @Theory
    @InlineData("")
    @InlineData("--conformance-protocol")
    @InlineData("--conformance-protocol 2")
    @InlineData("--wrong 1")
    @InlineData("--conformance-protocol 1 extra")
    public async func RequiresExactProtocolOne(arguments string) Task {
        let options = ChildProcessOptions(Exe("galaxy-conformance-dotnet"))
        options.Timeout = TimeSpan.FromSeconds(10)
        options.Arguments.AddRange(arguments.Split(' ', StringSplitOptions.RemoveEmptyEntries))
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.False(result.TimedOut)
        Assert.NotEqual(0, result.ExitCode)
        Assert.Empty(result.StdoutUtf8)
        Assert.Contains("--conformance-protocol 1", result.StderrUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func ProtocolOneEchoesCompactLinesInStepOrderAcrossAnError() Task {
        let options = ChildProcessOptions(Exe("galaxy-conformance-dotnet-fixture"))
        options.Timeout = TimeSpan.FromSeconds(10)
        options.Arguments.AddRange([]string{"--conformance-protocol", "1"})
        options.StdinBytes = Encoding.UTF8.GetBytes(
            "{\"id\":\"π\",\"op\":\"fixture.echo\",\"args\":{\"v\":9223372036854775807}}\n" +
            "{\"id\":\"bad\",\"op\":\"client.unknown\"}\n" +
            "{\"id\":\"last\",\"op\":\"fixture.echo\",\"args\":{\"line\":\"a\\nb\\uD800\"}}\n")
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(!result.TimedOut && result.ExitCode == 0, result.StderrUtf8)
        let lines = result.StdoutUtf8.Split('\n')
        Assert.Equal(4, lines.Length)
        let first = SuiteJson.Parse(lines[0])
        Assert.Equal("π", SuiteJson.Text(first, "step"))
        Assert.Equal(int64.MaxValue, first.GetProperty("value").GetProperty("v").GetInt64())
        let error = SuiteJson.Parse(lines[1])
        Assert.Equal("bad", SuiteJson.Text(error, "step"))
        Assert.Equal("error", SuiteJson.Text(error, "kind"))
        Assert.Equal("other", SuiteJson.Text(error, "errorKind"))
        Assert.Contains("client.unknown", SuiteJson.Text(error, "message"), StringComparison.Ordinal)
        let last = JsonElement.Parse(lines[2])
        Assert.Equal("last", SuiteJson.Text(last, "step"))
        Assert.Equal("a\nb\uFFFD", SuiteJson.Text(last.GetProperty("value"), "line"))
    }

    @Fact
    public async func DuplicateIdsCannotExecuteAgainAfterSyncOrAsyncCompletion() Task {
        using let output = StringWriter()
        let sync = "{\"id\":\"s\",\"op\":\"count\"}\n"
        let background = "{\"id\":\"a\",\"op\":\"count\",\"async\":true}\n"
        let driver = Shell(sync + sync + background + background + "{\"id\":\"end\",\"op\":\"count\"}\n", output)
        var count = 0
        driver.Ops.Register("count", (args, token) -> {
            count++
            return Task.FromResult(args)
        })
        await driver.RunAsync()
        Assert.Equal(3, count)
        let lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(5, lines.Length)
        for index in []int32{1, 3} {
            let item = SuiteJson.Parse(lines[index])
            Assert.Equal(SuiteJson.Text(SuiteJson.Parse(lines[index - 1]), "step"), SuiteJson.Text(item, "step"))
            Assert.Equal("other", SuiteJson.Text(item, "errorKind"))
            Assert.Contains("duplicate", SuiteJson.Text(item, "message"), StringComparison.Ordinal)
        }
        Assert.Equal("end", SuiteJson.Text(SuiteJson.Parse(lines[4]), "step"))
    }

    @Theory
    @InlineData("{bad JSON", "")
    @InlineData("null", "")
    @InlineData("[]", "")
    @InlineData("{\"id\":\"a\",\"id\":\"b\",\"op\":\"count\"}", "")
    @InlineData("{\"op\":\"count\"}", "")
    @InlineData("{\"id\":42,\"op\":\"count\"}", "")
    @InlineData("{\"id\":\"  \",\"op\":\"count\"}", "")
    @InlineData("{\"id\":\"bad\"}", "bad")
    @InlineData("{\"id\":\"bad\",\"op\":null}", "bad")
    @InlineData("{\"id\":\"bad\",\"op\":\" \"}", "bad")
    @InlineData("{\"id\":\"bad\",\"op\":\"count\",\"async\":\"false\"}", "bad")
    @InlineData("{\"id\":\"bad\",\"op\":\"count\",\"async\":1}", "bad")
    @InlineData("{\"id\":\"bad\",\"op\":\"count\",\"args\":[]}", "bad")
    @InlineData("{\"id\":\"bad\",\"op\":\"count\",\"extra\":true}", "bad")
    public async func InvalidCommandsNeverDispatchAndDoNotBreakTheNextLine(bad string, id string) Task {
        using let output = StringWriter()
        let valid = "{\"id\":\"ok\",\"op\":\"count\"}\n"
        let driver = Shell(valid + bad + "\n{\"id\":\"last\",\"op\":\"count\"}\n", output)
        var count = 0
        driver.Ops.Register("count", (args, token) -> {
            count++
            return Task.FromResult(args)
        })
        await driver.RunAsync()
        Assert.Equal(2, count)
        let lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(3, lines.Length)
        let error = SuiteJson.Parse(lines[1])
        Assert.Equal("error", SuiteJson.Text(error, "kind"))
        Assert.Equal(id, SuiteJson.Text(error, "step"))
        Assert.Equal("other", SuiteJson.Text(error, "errorKind"))
        Assert.Equal("last", SuiteJson.Text(SuiteJson.Parse(lines[2]), "step"))
        Assert.Equal("result", SuiteJson.Text(SuiteJson.Parse(lines[2]), "kind"))
    }

    @Fact
    public async func DefineToolOpProjectsHandlerAndFlags() Task {
        let options = ChildProcessOptions(Exe("galaxy-conformance-dotnet"))
        options.Timeout = TimeSpan.FromSeconds(30)
        options.Arguments.AddRange([]string{"--conformance-protocol", "1"})
        options.StdinBytes = Encoding.UTF8.GetBytes(
            "{\"id\":\"tool\",\"op\":\"defineTool\",\"args\":{\"name\":\"lookup\",\"description\":\"Look up\"," +
            "\"parameters\":{\"type\":\"object\"},\"skipPermission\":true,\"defer\":\"never\",\"handler\":{\"return\":\"x\"}}}\n" +
            "{\"id\":\"plain\",\"op\":\"defineTool\",\"args\":{\"name\":\"routed\"}}\n" +
            "{\"id\":\"bad\",\"op\":\"defineTool\",\"args\":{\"name\":\"bad name\"}}\n")
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(!result.TimedOut && result.ExitCode == 0, result.StderrUtf8)
        let lines = result.StdoutUtf8.Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(3, lines.Length)
        let tool = SuiteJson.Parse(lines[0]).GetProperty("value")
        Assert.Equal("{\"name\":\"lookup\",\"description\":\"Look up\",\"parameters\":{\"type\":\"object\"}," +
            "\"skipPermission\":true,\"defer\":\"never\",\"hasHandler\":true}", tool.GetRawText())
        let plain = SuiteJson.Parse(lines[1]).GetProperty("value")
        Assert.Equal("{\"name\":\"routed\",\"description\":\"\",\"parameters\":{\"type\":\"object\"},\"hasHandler\":false}",
            plain.GetRawText())
        let error = SuiteJson.Parse(lines[2])
        Assert.Equal("error", SuiteJson.Text(error, "kind"))
        Assert.Contains("Tool names must be non-empty", SuiteJson.Text(error, "message"), StringComparison.Ordinal)
    }

    @Fact
    public async func UnregisteredSdkOperationFailsTheRunner() Task {
        let scenario = SuiteJson.Parse("{\"id\":\"options-101\",\"title\":\"no fake SDK\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.resumeSession\",\"args\":{\"as\":\"session\"}}]}")
        using let directory = TestTempDirectory("dotnet-driver-unregistered")
        let result = await RunScenarioAsync(ScenarioRunner("dotnet"), "galaxy-conformance-dotnet",
                                           scenario, directory.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.Contains("unmatchable errorKind 'other'", result.Failure!!, StringComparison.Ordinal)
    }

    @Fact
    public async func QueuedCommandDoesNotHideEofFromBlockedSynchronousStep() Task {
        using let output = StringWriter()
        let driver = Shell("{\"id\":\"blocked\",\"op\":\"wait\"}\n{\"id\":\"queued\",\"op\":\"echo\"}\n", output)
        let fallback = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        driver.Ops.Register("wait", (args, token) -> fallback.Task.WaitAsync(token))
        driver.Ops.Register("echo", (args, token) -> Task.FromResult(args))
        let run = driver.RunAsync()
        try {
            await run.WaitAsync(TimeSpan.FromSeconds(10))
        } finally {
            let _ = fallback.TrySetResult(SuiteJson.Parse("{}"))
            await run
        }
        let lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(2, lines.Length)
        let cancelled = SuiteJson.Parse(lines[0])
        Assert.Equal("blocked", SuiteJson.Text(cancelled, "step"))
        Assert.Equal("cancelled", SuiteJson.Text(cancelled, "errorKind"))
        let queued = SuiteJson.Parse(lines[1])
        Assert.Equal("queued", SuiteJson.Text(queued, "step"))
        Assert.Equal("result", SuiteJson.Text(queued, "kind"))
    }

    @Fact
    public async func SynchronousOperationBlocksDispatchUntilItsOutcome() Task {
        using let output = StringWriter()
        let driver = Shell("{\"op\":\"one\",\"id\":\"a\"}\n{\"op\":\"two\",\"id\":\"b\"}\n", output)
        let release = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        var count = 0
        driver.Ops.Register("one", (args, token) -> release.Task)
        driver.Ops.Register("two", (args, token) -> {
            count++
            return Task.FromResult(args)
        })
        let run = driver.RunAsync()
        Assert.Equal(0, count)
        release.SetResult(SuiteJson.Parse("null"))
        await run.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(1, count)
        let lines = output.ToString().Split('\n')
        Assert.Equal("a", SuiteJson.Text(SuiteJson.Parse(lines[0]), "step"))
        Assert.Equal("b", SuiteJson.Text(SuiteJson.Parse(lines[1]), "step"))
    }

    @Fact
    public async func CancelTargetsTheNamedStepAndEofDrainsTheOtherOne() Task {
        using let output = StringWriter()
        let driver = Shell(
            "{\"op\":\"wait\",\"id\":\"a\",\"async\":true}\n" +
            "{\"op\":\"wait\",\"id\":\"b\",\"async\":true}\n" +
            "{\"op\":\"cancel\",\"id\":\"c\",\"args\":{\"step\":\"b\"}}\n" +
            "{\"op\":\"snapshot\",\"id\":\"d\"}\n" +
            "{\"op\":\"cancel\",\"id\":\"bad\",\"args\":{\"step\":\"missing\"}}\n", output)
        let tokens = List[CancellationToken]()
        driver.Ops.Register("wait", (args, token) -> {
            tokens.Add(token)
            return TaskCompletionSource[JsonElement]().Task.WaitAsync(token)
        })
        driver.Ops.Register("snapshot", (args, token) -> {
            let correct = !tokens[0].IsCancellationRequested && tokens[1].IsCancellationRequested
            return Task.FromResult(SuiteJson.Parse(if correct { "true" } else { "false" }))
        })
        await driver.RunAsync().WaitAsync(TimeSpan.FromSeconds(5))
        let outcomes = Dictionary[string, JsonElement]()
        for line in output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries) {
            let item = SuiteJson.Parse(line)
            outcomes.Add(SuiteJson.Text(item, "step"), item)
        }
        Assert.Equal(5, outcomes.Count)
        Assert.Equal("cancelled", SuiteJson.Text(outcomes["a"], "errorKind"))
        Assert.Equal("cancelled", SuiteJson.Text(outcomes["b"], "errorKind"))
        Assert.Equal(JsonValueKind.Null, outcomes["c"].GetProperty("value").ValueKind)
        Assert.True(outcomes["d"].GetProperty("value").GetBoolean())
        Assert.Equal("other", SuiteJson.Text(outcomes["bad"], "errorKind"))
    }

    @Fact
    public async func CompletedAsyncStepsAreRetiredBeforeEofAndCannotBeCancelled() Task {
        using let output = StringWriter()
        let driver = Shell("{\"id\":\"done\",\"op\":\"complete\",\"async\":true}\n" +
            "{\"id\":\"hold\",\"op\":\"hold\"}\n" +
            "{\"id\":\"late\",\"op\":\"cancel\",\"args\":{\"step\":\"done\"}}\n", output)
        let held = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        var completedToken = CancellationToken.None
        driver.Ops.Register("complete", (args, token) -> {
            completedToken = token
            return Task.FromResult(args)
        })
        driver.Ops.Register("hold", (args, token) -> held.Task)
        let run = driver.RunAsync()
        Assert.False(run.IsCompleted)
        Assert.Equal(1, driver.PendingCount)
        let _ = Assert.Throws[ObjectDisposedException](() -> completedToken.WaitHandle)
        held.SetResult(SuiteJson.Parse("null"))
        await run.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, driver.PendingCount)
        let error = SuiteJson.Parse(output.ToString().Split('\n')[2])
        Assert.Equal("other", SuiteJson.Text(error, "errorKind"))
        Assert.Contains("no pending step", SuiteJson.Text(error, "message"), StringComparison.Ordinal)
    }

    @Fact
    public async func CancellationCallbackCanCompleteTheStepBeforeReturning() Task {
        using let output = StringWriter()
        let driver = Shell("{\"id\":\"work\",\"op\":\"race\",\"async\":true}\n" +
            "{\"id\":\"cancel\",\"op\":\"cancel\",\"args\":{\"step\":\"work\"}}\n", output)
        let completion = TaskCompletionSource[JsonElement]()
        driver.Ops.Register("race", (args, token) -> {
            let _ = token.Register(() -> {
                completion.SetResult(args)
                let _ = token.WaitHandle
            })
            return completion.Task
        })
        await driver.RunAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, driver.PendingCount)
        let lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(2, lines.Length)
        for line in lines {
            Assert.Equal("result", SuiteJson.Text(SuiteJson.Parse(line), "kind"))
        }
    }

    @Fact
    public async func RunnerCanObserveAndCancelAnInFlightCallbackAfterAnotherStep() Task {
        let scenario = SuiteJson.Parse("{\"id\":\"callbacks-101\",\"title\":\"cancel handler\",\"tier\":\"wire\",\"steps\":[" +
            "{\"id\":\"slow\",\"op\":\"client.ping\",\"async\":true,\"args\":{\"handler\":{\"waitForCancel\":true},\"input\":1}}," +
            "{\"op\":\"observe\",\"args\":{\"expect\":[{\"kind\":\"callback\",\"name\":\"handler\",\"args\":1}]}}," +
            "{\"op\":\"client.ping\",\"args\":{\"handler\":{\"return\":3},\"input\":2},\"expect\":{\"result\":3}}," +
            "{\"op\":\"cancel\",\"args\":{\"step\":\"slow\"}}," +
            "{\"op\":\"observe\",\"args\":{\"expect\":[{\"kind\":\"callback\",\"args\":2},{\"kind\":\"callback.cancelled\",\"name\":\"handler\"}]}}," +
            "{\"op\":\"await\",\"args\":{\"step\":\"slow\"},\"expect\":{\"error\":{\"kind\":\"cancelled\"}}}]}")
        using let directory = TestTempDirectory("dotnet-driver-callback")
        let result = await RunScenarioAsync(ScenarioRunner("dotnet"), "galaxy-conformance-dotnet-fixture",
                                           scenario, directory.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func TypedMappingsExtractOnlyRegisteredFieldsAndFallbackIsOther() Task {
        using let output = StringWriter()
        let driver = Shell("{\"id\":\"r\",\"op\":\"rpc\"}\n{\"id\":\"u\",\"op\":\"unknown\"}\n", output)
        driver.Errors.Register[FixtureError]("rpcError", e -> e.Code, e -> e.Problems)
        driver.Ops.Register("rpc", (args, token) -> Task.FromException[JsonElement](FixtureError()))
        driver.Ops.Register("unknown", (args, token) -> Task.FromException[JsonElement](IOException("unmapped")))
        await driver.RunAsync()
        let lines = output.ToString().Split('\n')
        let error = SuiteJson.Parse(lines[0])
        Assert.Equal("rpcError", SuiteJson.Text(error, "errorKind"))
        Assert.Equal("fixture\nfailure", SuiteJson.Text(error, "message"))
        Assert.Equal(-32602, error.GetProperty("code").GetInt32())
        Assert.Equal("second problem", error.GetProperty("problems")[1].GetString())
        let unknown = SuiteJson.Parse(lines[1])
        Assert.Equal("other", SuiteJson.Text(unknown, "errorKind"))
        Assert.False(unknown.TryGetProperty("code", out _))
        Assert.False(unknown.TryGetProperty("problems", out _))
        Assert.Equal("timeout", driver.Errors.Map(TimeoutException()).Kind)
        let schema = SuiteJson.Read(Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "schema", "scenario.schema.json"))
        let kinds = schema.GetProperty("$$defs").GetProperty("expect").GetProperty("properties")
            .GetProperty("error").GetProperty("properties").GetProperty("kind").GetProperty("enum")
        for kind in kinds.EnumerateArray() {
            let mapper = ErrorKindMapper()
            mapper.Register[FixtureError](kind.GetString()!!)
            Assert.Equal(kind.GetString(), mapper.Map(FixtureError()).Kind)
        }
        let _ = Assert.Throws[ArgumentException](() -> driver.Errors.Register[FixtureError]("not-a-kind"))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func MostSpecificExceptionWinsRegardlessOfRegistrationOrder(baseFirst bool) {
        let mapper = ErrorKindMapper()
        if baseFirst { mapper.Register[Exception]("aborted") }
        mapper.Register[FixtureError]("rpcError", e -> e.Code, nil)
        if !baseFirst { mapper.Register[Exception]("aborted") }
        let specific = mapper.Map(FixtureError())
        Assert.Equal("rpcError", specific.Kind)
        Assert.Equal(-32602, specific.Code!!)
        Assert.Equal("cancelled", mapper.Map(TaskCanceledException()).Kind)
        Assert.Equal("aborted", mapper.Map(IOException()).Kind)
        mapper.Register[FixtureError]("optionsError", nil, e -> e.Problems)
        let replacement = mapper.Map(FixtureError())
        Assert.Equal("optionsError", replacement.Kind)
        Assert.Null(replacement.Code)
        Assert.Equal("bad option", replacement.Problems!![0])
    }

    private async func RunWireAsync(steps string, peer string, stop bool = true) Task {
        using let directory = TestTempDirectory("dotnet-driver-race")
        let stopStep = if stop { ",{\"op\":\"client.stop\",\"expect\":{\"result\":[]}}" } else { "" }
        let scenario = SuiteJson.Parse("{\"id\":\"selftest-303\",\"title\":\"fixture interleaving\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"}," + steps + stopStep + "],\"peer\":" + peer + "}")
        let bundle = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
        let options = PeerLaunchOptions(Exe("galaxy-conformance-peer"), bundle)
        let result = await RunScenarioAsync(ScenarioRunner("dotnet", TimeProvider.System, options),
                                           "galaxy-conformance-dotnet-fixture", scenario, directory.ChildPath("data"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Theory
    @InlineData(0, false)
    @InlineData(7, false)
    @InlineData(7, true)
    public async func PeerCanFinishItsScriptDuringShutdown(exitCode int32, stop bool) Task {
        let exit = if exitCode == 0 { "" } else { ",{\"exit\":{\"code\":$exitCode}}" }
        await RunWireAsync(
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"result\":{\"message\":\"done\"}}}",
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"ping\"}}," +
            "{\"reply\":{\"to\":\"ping\",\"result\":{\"ok\":true,\"message\":\"done\"}}}," +
            "{\"wait\":{\"ms\":1000}}$exit]",
            stop: stop)
    }

    @Theory
    @InlineData("{\"stdout\":{\"text\":\"truncated header\"}}")
    @InlineData("{\"send\":{\"method\":\"host.ping\",\"params\":{\"nonce\":\"test\"},\"as\":\"unexpected\"}}")
    public async func UnsolicitedInvalidPeerOutputFailsShutdown(entry string) Task {
        using let directory = TestTempDirectory("dotnet-driver-bad-reply")
        let scenario = SuiteJson.Parse("{\"id\":\"selftest-304\",\"title\":\"invalid peer output\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"}]," +
            "\"peer\":[" + entry + ",{\"exit\":{\"code\":0}}]}")
        let bundle = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
        let options = PeerLaunchOptions(Exe("galaxy-conformance-peer"), bundle)
        let result = await RunScenarioAsync(ScenarioRunner("dotnet", TimeProvider.System, options),
                                           "galaxy-conformance-dotnet-fixture", scenario, directory.ChildPath("data"))
        Assert.NotNull(result.Error)
        Assert.Contains("driver exited with code 1", result.Error!!.Message, StringComparison.Ordinal)
    }

    private func StartEofReplyPeer(mode string) Process {
        let info = ProcessStartInfo{
            FileName: Exe("ConformanceDriver"), UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
        }
        info.ArgumentList.Add("wire-after-eof")
        info.ArgumentList.Add(mode)
        return Process.Start(info)!!
    }

    @Fact
    public async func ShutdownAcceptsLateReplyToCancelledCall() Task {
        let peer = PeerInstance(StartEofReplyPeer("late"))
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        using let cancel = CancellationTokenSource()
        try {
            let rpc = peer.CallAsync(SuiteJson.Parse("{\"method\":\"ping\",\"params\":{}}"), cancel.Token)
            cancel.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> rpc.WaitAsync(deadline.Token))
        } finally {
            await peer.StopAsync(deadline.Token)
        }
    }

    @Fact
    public async func ShutdownReapsPeerBlockedOnOutputAndPreservesPumpFault() Task {
        let process = StartEofReplyPeer("unexpected")
        using let exitObserver = Process.GetProcessById(process.Id)
        let peer = PeerInstance(process)
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let error = await Assert.ThrowsAsync[InvalidDataException](() -> peer.StopAsync(deadline.Token))
        Assert.Equal("unexpected peer response ID", error.Message)
        Assert.True(exitObserver.HasExited)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PeerStopWaitsForReleaseOrCancellationAndClosesBothReadPipes(cancel bool) Task {
        using let directory = TestTempDirectory("dotnet-peer-stop")
        let script = directory.ChildPath("peer.json")
        let state = directory.ChildPath("state.ndjson")
        File.WriteAllText(script, "[{\"closeTransport\":{}},{\"wait\":{\"step\":\"release\"}},{\"exit\":{\"code\":0}}]")
        File.WriteAllText(state, "")
        let info = ProcessStartInfo{
            FileName: Exe("galaxy-conformance-peer"), UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
        }
        let bundle = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
        for arg in []string{"--script", script, "--state-file", state, "--schema-bundle", bundle} {
            info.ArgumentList.Add(arg)
        }
        let process = Process.Start(info)!!
        let stdout = process.StandardOutput.BaseStream
        let stderr = process.StandardError.BaseStream
        let peer = PeerInstance(process)
        using let deadline = CancellationTokenSource(TimeSpan.FromMinutes(2))
        let stopping = peer.StopAsync(deadline.Token)
        let completedBeforeRelease = stopping.IsCompleted
        if cancel {
            deadline.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> stopping)
        } else {
            try {
                File.WriteAllText(state, "{\"step\":\"release\",\"outcome\":{}}\n")
            } finally {
                await stopping
            }
        }
        Assert.False(completedBeforeRelease)
        let _ = Assert.Throws[ObjectDisposedException](() -> stdout.ReadByte())
        let _ = Assert.Throws[ObjectDisposedException](() -> stderr.ReadByte())
    }

    @Fact
    public async func LateCancelledReplyCannotStealEitherOfTwoOutOfOrderReplies() Task {
        await RunWireAsync(
            "{\"id\":\"slow\",\"op\":\"rpc\",\"async\":true,\"args\":{\"method\":\"ping\",\"params\":{}}}," +
            "{\"op\":\"cancel\",\"args\":{\"step\":\"slow\"}}," +
            "{\"op\":\"await\",\"args\":{\"step\":\"slow\"},\"expect\":{\"error\":{\"kind\":\"cancelled\"}}}," +
            "{\"id\":\"second\",\"op\":\"rpc\",\"async\":true,\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"2\"}},\"expect\":{\"result\":{\"message\":\"two\"}}}," +
            "{\"id\":\"third\",\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"3\"}},\"expect\":{\"result\":{\"message\":\"three\"}}}," +
            "{\"op\":\"await\",\"args\":{\"step\":\"second\"}}",
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"first\"}},{\"expectCancel\":{\"to\":\"first\"}}," +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"2\"},\"as\":\"second\"}}," +
            "{\"reply\":{\"to\":\"first\",\"result\":{\"ok\":true,\"message\":\"late\"}}}," +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"3\"},\"as\":\"third\"}}," +
            "{\"reply\":{\"to\":\"third\",\"result\":{\"ok\":true,\"message\":\"three\"}}}," +
            "{\"reply\":{\"to\":\"second\",\"result\":{\"ok\":true,\"message\":\"two\"}}}]")
    }

    @Fact
    public async func TrivialWireScenarioPassesWithFixtureOperations() Task {
        using let directory = TestTempDirectory("dotnet wire")
        let root = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest")
        let file = Path.Combine(root, "scenarios", "selftest-001.json")
        let scenario = SuiteJson.Read(file)
        let peer = PeerLaunchOptions(Exe("galaxy-conformance-peer"), Path.Combine(root, "schema", "bundle.json"))
        let result = await RunScenarioAsync(ScenarioRunner("dotnet", TimeProvider.System, peer),
                                           "galaxy-conformance-dotnet-fixture", scenario, directory.ChildPath("peer dir"))
        Assert.Null(result.Error)
        Assert.True(result.Failure == nil, result.Failure)
        let report = directory.ChildPath("report.xml")
        Assert.Equal(0, JUnit.Write(report, "dotnet", List[ScenarioResult]{result}))
        let doc = XmlDocument()
        doc.Load(report)
        Assert.Equal("1", doc.DocumentElement!!.GetAttribute("tests"))
        Assert.Equal("0", doc.DocumentElement!!.GetAttribute("failures"))
        Assert.Equal("0", doc.DocumentElement!!.GetAttribute("errors"))
        Assert.Equal("0", doc.DocumentElement!!.GetAttribute("skipped"))
        Assert.Equal("dotnet", doc.SelectSingleNode("//testcase/@classname")!!.Value)
        Assert.StartsWith("selftest-001:", doc.SelectSingleNode("//testcase/@name")!!.Value!!, StringComparison.Ordinal)
    }
}
