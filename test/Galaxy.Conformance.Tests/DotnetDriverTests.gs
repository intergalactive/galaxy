package Galaxy.Conformance.Tests

import Galaxy.Base.Time
import Galaxy.Conformance
import Galaxy.Conformance.Dotnet
import Galaxy.Testing.Common
import System
import System.Collections.Generic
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
            "{\"id\":\"last\",\"op\":\"fixture.echo\",\"args\":{\"line\":\"a\\nb\"}}\n")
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
        let last = SuiteJson.Parse(lines[2])
        Assert.Equal("last", SuiteJson.Text(last, "step"))
        Assert.Equal("a\nb", SuiteJson.Text(last.GetProperty("value"), "line"))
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
    public async func UnregisteredSdkOperationFailsTheRunner() Task {
        let scenario = SuiteJson.Parse("{\"id\":\"options-101\",\"title\":\"no fake SDK\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"}]}")
        using let driver = DriverProcess(Exe("galaxy-conformance-dotnet"))
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        Assert.Contains("unmatchable errorKind 'other'", result.Failure!!, StringComparison.Ordinal)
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
        using let child = DriverProcess(Exe("galaxy-conformance-dotnet-fixture"))
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, child, ".").WaitAsync(TimeSpan.FromSeconds(15))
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

    private async func RunWireAsync(steps string, peer string) Task {
        using let directory = TestTempDirectory("dotnet-driver-race")
        let scenario = SuiteJson.Parse("{\"id\":\"selftest-303\",\"title\":\"fixture interleaving\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.new\"},{\"op\":\"client.start\"}," + steps +
            ",{\"op\":\"client.stop\",\"expect\":{\"result\":[]}}],\"peer\":" + peer + "}")
        let bundle = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
        let options = PeerLaunchOptions(Exe("galaxy-conformance-peer"), bundle)
        using let child = DriverProcess(Exe("galaxy-conformance-dotnet-fixture"))
        let result = await ScenarioRunner("dotnet", TimeProvider.System, options)
            .RunAsync(scenario, child, directory.ChildPath("data"), directory.ChildPath("peer"))
            .WaitAsync(TimeSpan.FromSeconds(20))
        Assert.True(result.Failure == nil, result.Failure)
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
    public async func StopOnlyDrainsTheDetachedPeerWhileReplacementIsLive() Task {
        await RunWireAsync(
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"result\":{\"message\":\"old\"}}}," +
            "{\"id\":\"stopping\",\"op\":\"client.stop\",\"async\":true}," +
            "{\"id\":\"restart\",\"op\":\"client.start\"}," +
            "{\"op\":\"await\",\"args\":{\"step\":\"stopping\"},\"expect\":{\"result\":[]}}," +
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{}},\"expect\":{\"result\":{\"message\":\"new\"}}}",
            "{\"incarnations\":[" +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"old\"}},{\"reply\":{\"to\":\"old\",\"result\":{\"ok\":true,\"message\":\"old\"}}}," +
            "{\"closeTransport\":{}},{\"wait\":{\"step\":\"restart\"}},{\"exit\":{\"code\":0}}]," +
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"new\"}},{\"reply\":{\"to\":\"new\",\"result\":{\"ok\":true,\"message\":\"new\"}}}]]}")
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func TrivialWireScenarioPassesAndPeerExitsOnStopOrEof(stop bool) Task {
        using let directory = TestTempDirectory("dotnet wire")
        let root = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest")
        let file = Path.Combine(root, "scenarios", "selftest-001.json")
        var scenario = SuiteJson.Read(file)
        if !stop {
            let node = System.Text.Json.Nodes.JsonNode.Parse(scenario.GetRawText())!!
            let steps = node["steps"]!!.AsArray()
            steps.RemoveAt(steps.Count - 1)
            scenario = SuiteJson.Parse(node.ToJsonString())
        }
        let peer = PeerLaunchOptions(Exe("galaxy-conformance-peer"), Path.Combine(root, "schema", "bundle.json"))
        using let child = DriverProcess(Exe("galaxy-conformance-dotnet-fixture"))
        let result = await ScenarioRunner("dotnet", TimeProvider.System, peer)
            .RunAsync(scenario, child, directory.ChildPath("data"), directory.ChildPath("peer dir"))
            .WaitAsync(TimeSpan.FromSeconds(20))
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
