package Galaxy.Conformance.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Processes
import Galaxy.Base.Time
import Galaxy.Conformance
import Galaxy.Conformance.Peer
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.Globalization
import System.IO
import System.Linq
import System.Security.AccessControl
import System.Security.Principal
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import System.Xml
import Xunit

internal class ScriptDriver : IDriver {
    internal let Sent List[JsonElement] = List[JsonElement]()
    internal let Lines Queue[(JsonElement, int64, int64?)] = Queue[(JsonElement, int64, int64?)]()
    internal var Wait bool = false
    internal var FirstReadGate TaskCompletionSource? = nil
    internal var OnSend Action[JsonElement]? = nil

    internal init(lines string) {
        for item in SuiteJson.Parse("[$lines]").EnumerateArray() {
            Lines.Enqueue((item, 0L, nil))
        }
    }

    public func SendAsync(step JsonElement, token CancellationToken, out sendPoint int64) Task {
        Sent.Add(step)
        sendPoint = int64(Sent.Count)
        OnSend?.Invoke(step)
        return Task.CompletedTask
    }

    internal func Enqueue(item JsonElement, timestamp int64) {
        Lines.Enqueue((item, timestamp, int64(Sent.Count)))
    }

    public async func ReadAsync(token CancellationToken) Task[(JsonElement, int64, int64)] {
        if let gate = FirstReadGate {
            FirstReadGate = nil
            await gate.Task
        }
        if Lines.Count > 0 {
            let (item, timestamp, lastSent) = Lines.Dequeue()
            // Canned replies are produced on demand; Enqueue simulates an already-arrived reply.
            return (item, timestamp, lastSent ?? int64(Sent.Count))
        }
        if Wait {
            await Task.Delay(Timeout.InfiniteTimeSpan, token)
        }
        return (JsonElement(), 0L, 0L)
    }

    public func CloseInput() {
        Wait = false
    }
}

public class RunnerTests {
    @Fact
    public func ScenarioDataDirectoryMeetsRuntimeLaunchPolicy() {
        using let dir = TestTempDirectory("scenario-data")
        if OperatingSystem.IsWindows() {
            let parent = DirectoryInfo(dir.Path)
            let access = FileSystemAclExtensions.GetAccessControl(parent)
            access.AddAccessRule(FileSystemAccessRule(SecurityIdentifier(WellKnownSidType.WorldSid, nil),
                FileSystemRights.ReadAndExecute, InheritanceFlags.ContainerInherit, PropagationFlags.None, AccessControlType.Allow))
            FileSystemAclExtensions.SetAccessControl(parent, access)
            let inherited = Directory.CreateDirectory(dir.ChildPath("inherited"))
            Assert.Equal(LaunchDirectoryStatus.Unsafe, LaunchDirectory.Check(inherited.FullName))
        }
        let path = Path.Combine(dir.Path, "artifacts", "scenario")
        ScenarioDataDirectory.Create(path)
        Assert.Equal(LaunchDirectoryStatus.Valid, LaunchDirectory.Check(path))
    }

    private func Scenario(steps string) JsonElement {
        return SuiteJson.Parse("{\"id\":\"framing-001\",\"title\":\"A < B & C\",\"tier\":\"wire\"," +
                               "\"covers\":[\"16 §5.1\"],\"steps\":[$steps]}")
    }

    private func RuntimeScenario(steps string, golden string) JsonElement ->
        SuiteJson.Parse("{\"id\":\"replay-001\",\"title\":\"Trace\",\"tier\":\"runtime\",$golden,\"steps\":[$steps]}")

    private func Settled(session string = "created") string ->
        "{\"kind\":\"event\",\"session\":\"$session\",\"event\":{\"type\":\"session.run_settled\"}}"

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func RuntimeTypeGoldenIncludesEventsDrainedAtShutdown(exact bool) Task {
        let last = if exact { "session.run_settled" } else { "session.idle" }
        let scenario = RuntimeScenario("", "\"golden\":[\"session.run_settled\",\"$last\"]")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, ScriptDriver(Settled() + "," + Settled()), ".")
        if exact { Assert.Null(result.Failure) }
        else { Assert.Contains("Event-order mismatch", result.Failure!!, StringComparison.Ordinal) }
    }

    @Theory
    @InlineData("client.stop", false)
    @InlineData("client.forceStop", false)
    @InlineData("client.stop", true)
    public async func CorrelatedGoldenWaitsOnlyAtTheNamedBoundaryAndChecksRouting(stop string, misroute bool) Task {
        using let dir = TestTempDirectory("runtime-window")
        File.WriteAllText(dir.ChildPath("turn.events.golden.json"),
            "[{\"type\":\"session.start\"},{\"type\":\"session.run_settled\"},{\"type\":\"session.run_settled\"}]")
        let scenario = RuntimeScenario(
            "{\"op\":\"rpc\",\"id\":\"create\"},{\"op\":\"session.send\",\"id\":\"first\"}," +
            "{\"op\":\"session.send\",\"id\":\"second\"},{\"op\":\"$stop\",\"id\":\"stop\"}",
            "\"eventGolden\":{\"file\":\"turn.events.golden.json\",\"through\":\"session.run_settled\"," +
            "\"occurrence\":2,\"afterStep\":\"stop\",\"sessionFrom\":\"create\"}")
        let driver = ScriptDriver("")
        driver.OnSend = command -> {
            let id = SuiteJson.Text(command, "id")
            if id == "create" {
                let session = if misroute { "other" } else { "created" }
                driver.Enqueue(SuiteJson.Parse(
                    "{\"kind\":\"event\",\"session\":\"$session\",\"event\":{\"type\":\"session.start\"}}"), 0L)
                driver.Enqueue(SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"create\",\"value\":{\"sessionId\":\"created\"}}"), 0L)
            } else {
                driver.Enqueue(SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"$id\",\"value\":null}"), 0L)
                if id == "first" { driver.Enqueue(SuiteJson.Parse(Settled()), 0L) }
                else if id == "stop" {
                    driver.Enqueue(SuiteJson.Parse(Settled()), 0L)
                    driver.Enqueue(SuiteJson.Parse(Settled("outside-window")), 0L)
                }
            }
        }
        let runtime = RuntimeLaunchOptions("", "", dir.Path)
        let result = await ScenarioRunner("dotnet", ManualTimeProvider(), runtime: runtime).RunAsync(scenario, driver, ".")
        if misroute { Assert.Contains("expected event for session 'created', got 'other'", result.Failure!!, StringComparison.Ordinal) }
        else { Assert.Null(result.Failure) }
    }

    @Theory
    @InlineData("client.stop", "[]", 0, "")
    @InlineData("client.forceStop", "[]", 0, "")
    @InlineData("", "[]", 0, "")
    @InlineData("client.stop", "[]", 2, "0 missed model calls and 2 unused recorded replies")
    @InlineData("client.stop", "[{\"wire\":\"anthropic\",\"messages\":1}]", 0, "1 missed model calls and 0 unused recorded replies")
    public async func ReplayScenarioCallsFinishBeforeTheLastStopAndFailsOnMissOrUnused(stop string, misses string, unused int32,
                                                                                       failure string) Task {
        using let dir = TestTempDirectory("runtime-replay")
        let steps = "{\"op\":\"rpc\",\"id\":\"#replay.finish\"}" + (if stop == "" { ",{\"op\":\"rpc\",\"id\":\"late\"}" }
            else { ",{\"op\":\"client.stop\"},{\"op\":\"rpc\",\"id\":\"late\"},{\"op\":\"$stop\",\"id\":\"last\"}" })
        let scenario = RuntimeScenario(steps, "\"recording\":\"turn.galaxy-replay.yaml\"")
        let driver = ScriptDriver("")
        driver.OnSend = command -> {
            let id = SuiteJson.Text(command, "id")
            let value = if id == "##replay.finish" {
                "{\"mode\":\"replay\",\"file\":\"f\",\"matched\":1,\"scripted\":0,\"captured\":0,\"refused\":0," +
                "\"misses\":$misses,\"stale\":[],\"unused\":$unused,\"written\":false}"
            } else { "null" }
            driver.Enqueue(SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"$id\",\"value\":$value}"), 0L)
        }
        let runtime = RuntimeLaunchOptions("", "", dir.Path)
        let result = await ScenarioRunner("dotnet", ManualTimeProvider(), runtime: runtime).RunAsync(scenario, driver, ".")
        let order = driver.Sent.Select(item -> SuiteJson.Text(item, "id")).ToArray()
        let expected = if stop == "" { []string{"#replay.finish", "late", "##replay.finish"} }
            else { []string{"#replay.finish", "#2", "late", "##replay.finish", "last"} }
        Assert.Equal(expected, order)
        let finish = driver.Sent[expected.Length - (if stop == "" { 1 } else { 2 })]
        Assert.Equal("replay.finish", finish.GetProperty("args").GetProperty("method").GetString())
        Assert.Equal(JsonValueKind.Object, finish.GetProperty("args").GetProperty("params").ValueKind)
        if failure == "" { Assert.Null(result.Failure) }
        else { Assert.Equal("##replay.finish (replay report): replay.finish reported $failure", result.Failure) }
    }

    @Theory
    @InlineData("", false)
    @InlineData("", true)
    @InlineData("client.stop", false)
    @InlineData("client.forceStop", true)
    public async func ReplayScenarioSettlesDeferredModelRpcBeforeFinish(stop string, signalDecision bool) Task {
        let steps = "{\"op\":\"rpc\",\"id\":\"send\",\"async\":true," +
            "\"args\":{\"method\":\"session.sendAndWait\",\"params\":{\"sessionId\":\"fixture\",\"prompt\":\"Hello\"}}}" +
            (if stop == "" { "" } else { ",{\"op\":\"$stop\",\"id\":\"stop\"}" })
        let scenario = RuntimeScenario(steps, "\"recording\":\"turn.galaxy-replay.yaml\"")
        let driver = ScriptDriver("")
        driver.OnSend = command -> {
            let id = SuiteJson.Text(command, "id")
            if id == "send" && signalDecision {
                let turn = SuiteJson.Text(command.GetProperty("args").GetProperty("params"), "clientTurnId")
                driver.Enqueue(SuiteJson.Parse("{\"kind\":\"replay.decision\",\"sessionId\":\"fixture\",\"clientTurnId\":\"$turn\"}"), 0L)
                return
            }
            let value = if id == "#replay.finish" {
                let unused = if driver.Lines.Count == 0 { 0 } else { 1 }
                "{\"misses\":[],\"unused\":$unused}"
            } else { "null" }
            driver.Enqueue(SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"$id\",\"value\":$value}"), 0L)
            if id == "#replay.finish" && signalDecision {
                driver.Enqueue(SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"send\",\"value\":null}"), 0L)
            }
        }
        let result = await ScenarioRunner("dotnet", ManualTimeProvider(), runtime: RuntimeLaunchOptions("", "", ""))
            .RunAsync(scenario, driver, ".")
        Assert.Null(result.Failure)
        Assert.Null(result.Error)
        Assert.Equal(if stop == "" { []string{"send", "#replay.finish"} } else { []string{"send", "#replay.finish", "stop"} },
            driver.Sent.Select(item -> SuiteJson.Text(item, "id")).ToArray())
    }

    @Theory
    @InlineData(false, "")
    @InlineData(false, "rpcError")
    @InlineData(false, "other")
    @InlineData(true, "rpcError")
    public async func ReplayScenarioStillFinishesAndKeepsTheFirstFailure(failStep bool, finishError string) Task {
        let scenario = RuntimeScenario("{\"op\":\"rpc\",\"id\":\"first\"},{\"op\":\"client.stop\",\"id\":\"stop\"}",
            "\"recording\":\"turn.galaxy-replay.yaml\",\"golden\":[\"session.run_settled\"]")
        let driver = ScriptDriver("")
        driver.OnSend = command -> {
            let id = SuiteJson.Text(command, "id")
            let error = if id == "first" && failStep { "rpcError" } else if id == "#replay.finish" { finishError } else { "" }
            let response = if error != "" {
                "{\"kind\":\"error\",\"step\":\"$id\",\"errorKind\":\"$error\",\"message\":\"Call failed\"}"
            } else {
                "{\"kind\":\"result\",\"step\":\"$id\",\"value\":{\"misses\":[],\"unused\":1}}"
            }
            driver.Enqueue(SuiteJson.Parse(response), 0L)
        }
        let result = await ScenarioRunner("dotnet", ManualTimeProvider(), runtime: RuntimeLaunchOptions("", "", ""))
            .RunAsync(scenario, driver, ".")
        let sent = driver.Sent.Select(item -> SuiteJson.Text(item, "id")).ToArray()
        if failStep {
            Assert.Equal([]string{"first", "#replay.finish"}, sent)
            Assert.StartsWith("first (rpc):", result.Failure!!)
        } else {
            Assert.Equal([]string{"first", "#replay.finish", "stop"}, sent)
            Assert.StartsWith("event golden: Event-order mismatch", result.Failure!!)
        }
    }

    @Theory
    @InlineData("", 5000, 0)
    @InlineData(",\"withinMs\":37", 37, 0)
    @InlineData(",\"withinMs\":5.0", 5, 0)
    @InlineData(",\"withinMs\":5e0", 5, 0)
    @InlineData(",\"withinMs\":360000", 360000, 0)
    @InlineData(",\"withinMs\":360000", 300000, 300000)
    public async func ObservationDeadlineUsesOnlyInjectedTime(option string, limit int32, explicitTimeoutMs int32) Task {
        let clock = ManualTimeProvider()
        let driver = ScriptDriver("{\"kind\":\"callback.cancelled\",\"name\":\"first\"}")
        driver.Wait = true
        let scenario = Scenario("{\"op\":\"observe\",\"args\":{\"expect\":[{\"name\":\"first\"},{\"name\":\"last\"}]$option}}")
        let stepTimeout TimeSpan? = explicitTimeoutMs == 0 ? nil : TimeSpan.FromMilliseconds(explicitTimeoutMs)
        let run = ScenarioRunner("dotnet", clock, stepTimeout: stepTimeout).RunAsync(scenario, driver, ".")
        clock.Advance(TimeSpan.FromMilliseconds(limit - 1))
        Assert.False(run.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let result = await run.WaitAsync(TestWatchdog.Timeout)
        Assert.Contains("observation 2 not received within $limit ms", result.Failure!!, StringComparison.Ordinal)
        Assert.Equal(TimeSpan.FromMilliseconds(limit), result.Duration)
    }

    @Theory
    @InlineData("5.000000000000000000000000000001")
    @InlineData("1e-100")
    @InlineData("-1")
    @InlineData("2147483648")
    public async func ObservationDeadlineRejectsNonIntegralOrOutOfRangeValues(value string) Task {
        let scenario = Scenario("{\"op\":\"observe\",\"args\":{\"withinMs\":$value,\"expect\":[{}]}}")
        let result = await ScenarioRunner("dotnet", ManualTimeProvider()).RunAsync(scenario, ScriptDriver(""), ".")
        Assert.Contains("withinMs must be an integer from 0 through 2147483647", result.Failure!!, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(4, true)
    @InlineData(5, false)
    @InlineData(6, false)
    public async func ObservationDeadlineUsesEnqueueTimeDespiteDelayedConsumer(arrivalMs int32, passes bool) Task {
        let clock = ManualTimeProvider()
        let driver = ScriptDriver("")
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        driver.FirstReadGate = release
        let scenario = Scenario("{\"op\":\"observe\",\"args\":{\"withinMs\":5,\"expect\":[{\"name\":\"ready\"}]}}")
        let run = ScenarioRunner("dotnet", clock).RunAsync(scenario, driver, ".")
        clock.Advance(TimeSpan.FromMilliseconds(arrivalMs))
        driver.Enqueue(SuiteJson.Parse("{\"kind\":\"callback.cancelled\",\"name\":\"ready\"}"), clock.GetTimestamp())
        clock.Advance(TimeSpan.FromMilliseconds(10))
        release.SetResult()
        let result = await run
        if passes {
            Assert.Null(result.Failure)
        } else {
            Assert.Contains("not received within 5 ms", result.Failure!!, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(299999, true)
    @InlineData(300000, false)
    @InlineData(300001, false)
    public async func OperationDeadlineUsesEnqueueTimeDespiteDelayedConsumer(arrivalMs int32, passes bool) Task {
        let clock = ManualTimeProvider()
        let driver = ScriptDriver("")
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        driver.FirstReadGate = release
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"ping\",\"expect\":{\"result\":7}}")
        let run = ScenarioRunner("dotnet", clock).RunAsync(scenario, driver, ".")
        clock.Advance(TimeSpan.FromMilliseconds(arrivalMs))
        driver.Enqueue(SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"ping\",\"value\":7}"), clock.GetTimestamp())
        clock.Advance(TimeSpan.FromMilliseconds(10))
        release.SetResult()
        let result = await run
        if passes {
            Assert.Null(result.Failure)
        } else {
            Assert.Contains("ping (client.ping): driver operation timed out", result.Failure!!, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func OutcomeMustBeQueuedAfterItsOwnCommandWasSent(early bool) Task {
        let clock = ManualTimeProvider()
        let driver = ScriptDriver("")
        let first = SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"first\",\"value\":1}")
        let second = SuiteJson.Parse("{\"kind\":\"result\",\"step\":\"second\",\"value\":2}")
        driver.OnSend = command -> {
            if SuiteJson.Text(command, "id") == "first" {
                driver.Enqueue(first, clock.GetTimestamp())
                if early {
                    driver.Enqueue(second, clock.GetTimestamp())
                }
            } else if !early {
                driver.Enqueue(second, clock.GetTimestamp())
            }
        }
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"first\",\"expect\":{\"result\":1}}," +
                                "{\"op\":\"client.ping\",\"id\":\"second\",\"expect\":{\"result\":2}}")
        let result = await ScenarioRunner("dotnet", clock).RunAsync(scenario, driver, ".")
        Assert.Equal(2, driver.Sent.Count)
        if early {
            Assert.Equal("second (client.ping): unexpected or duplicate outcome", result.Failure)
        } else {
            Assert.Null(result.Failure)
            Assert.Null(result.Error)
        }
    }

    @Fact
    public async func ZeroDeadlineConsumesAlreadyBufferedNotifications() Task {
        let driver = ScriptDriver("{\"kind\":\"callback.cancelled\",\"name\":\"ready\"}," +
                                  "{\"kind\":\"result\",\"step\":\"s\",\"value\":null}")
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\"}," +
                                "{\"op\":\"observe\",\"args\":{\"withinMs\":0,\"expect\":[{\"name\":\"ready\"}]}}")
        let result = await ScenarioRunner("dotnet", ManualTimeProvider()).RunAsync(scenario, driver, ".")
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func ZeroDeadlineWithoutBufferedNotificationDoesNotReadDriver() Task {
        let driver = ScriptDriver("{\"kind\":\"callback.cancelled\",\"name\":\"ready\"}")
        let scenario = Scenario("{\"op\":\"observe\",\"args\":{\"withinMs\":0,\"expect\":[{\"name\":\"ready\"}]}}")
        let run = ScenarioRunner("dotnet", ManualTimeProvider()).RunAsync(scenario, driver, ".")
        Assert.True(run.IsCompleted)
        let result = await run
        Assert.Contains("not received within 0 ms", result.Failure!!, StringComparison.Ordinal)
        Assert.Single(driver.Lines)
    }

    @Fact
    public async func ObserveNeverSkipsAnOutOfOrderNotification() Task {
        let driver = ScriptDriver("{\"kind\":\"callback.cancelled\",\"name\":\"second\"}," +
                                  "{\"kind\":\"callback.cancelled\",\"name\":\"first\"}," +
                                  "{\"kind\":\"result\",\"step\":\"s\",\"value\":null}")
        let scenario = Scenario("{\"id\":\"s\",\"op\":\"client.start\"}," +
                                "{\"op\":\"observe\",\"args\":{\"expect\":[{\"name\":\"first\"},{\"name\":\"second\"}]}}")
        let result = await ScenarioRunner("dotnet", ManualTimeProvider()).RunAsync(scenario, driver, ".")
        Assert.Contains("#/name", result.Failure!!, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("python", "\"error\",\"errorKind\":\"cancelled\",\"message\":\"stopped\"")
    @InlineData("dotnet", "\"result\",\"value\":7")
    public async func CancelAndAwaitRouteInterleavedOutcomesAndDivergence(sdk string, outcome string) Task {
        let driver = ScriptDriver("{\"kind\":$outcome,\"step\":\"call\"}," +
                                  "{\"kind\":\"event\",\"session\":\"x\",\"event\":{\"n\":8}}," +
                                  "{\"kind\":\"result\",\"step\":\"stop\",\"value\":null}")
        let scenario = Scenario("{\"op\":\"client.ping\",\"async\":true,\"id\":\"call\"}," +
                                "{\"op\":\"cancel\",\"id\":\"stop\",\"args\":{\"step\":\"call\"}}," +
                                "{\"op\":\"await\",\"args\":{\"step\":\"call\"},\"expect\":{\"result\":7}," +
                                "\"expectFor\":{\"python\":{\"divergence\":\"Cancelling a call (§5.1)\"," +
                                "\"expect\":{\"error\":{\"kind\":\"cancelled\",\"message\":\"stopped\"}}}}}," +
                                "{\"op\":\"observe\",\"args\":{\"expect\":[{\"event\":{\"n\":8}}]}}")
        let result = await ScenarioRunner(sdk, ManualTimeProvider()).RunAsync(scenario, driver, ".")
        Assert.True(result.Failure == nil, result.Failure)
        Assert.Equal(2, driver.Sent.Count)
        Assert.True(driver.Sent[0].GetProperty("async").GetBoolean())
        Assert.Equal("call", SuiteJson.Text(driver.Sent[1].GetProperty("args"), "step"))
    }

    @Fact
    public async func BareAwaitUsesOriginalErrorExpectation() Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"aborted\",\"message\":\"aborted\"}")
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"s\",\"async\":true,\"expect\":{\"error\":{\"kind\":\"aborted\"}}}," +
                                "{\"op\":\"await\",\"args\":{\"step\":\"s\"}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func AwaitDivergenceReplacesOriginalResultExpectation() Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"cancelled\",\"message\":\"cancelled\"}")
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"s\",\"async\":true,\"expect\":{\"result\":7}}," +
                                "{\"op\":\"await\",\"args\":{\"step\":\"s\"},\"expectFor\":{\"python\":{" +
                                "\"divergence\":\"Cancelling a call (§5.1)\",\"expect\":{\"error\":{\"kind\":\"cancelled\"}}}}}")
        let result = await ScenarioRunner("python").RunAsync(scenario, driver, ".")
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Theory
    @InlineData("dotnet")
    @InlineData("typescript")
    public async func AwaitWithAnotherSdkOverrideStillChecksOriginalExpectation(sdk string) Task {
        let driver = ScriptDriver("{\"kind\":\"result\",\"step\":\"s\",\"value\":8}")
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"s\",\"async\":true,\"expect\":{\"result\":7}}," +
                                "{\"op\":\"await\",\"args\":{\"step\":\"s\"},\"expectFor\":{\"python\":{" +
                                "\"divergence\":\"Cancelling a call (§5.1)\",\"expect\":{\"error\":{\"kind\":\"cancelled\"}}}}}")
        let result = await ScenarioRunner(sdk).RunAsync(scenario, driver, ".")
        Assert.Contains("numbers differ", result.Failure ?? "", StringComparison.Ordinal)
    }

    @Theory
    @InlineData("optionsError", "\"code\":null,\"problems\":[\"bad option\"]", "\"problems\":[\"bad option\"]")
    @InlineData("rpcError", "\"problems\":null,\"code\":-32601", "\"code\":-32601")
    public async func OptionalErrorFieldsMayBeNull(kind string, fields string, expected string) Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"$kind\",\"message\":\"err\",$fields}")
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"$kind\",$expected}}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Theory
    @InlineData("2", "out:ooEND", true)
    @InlineData("2.0", "out:ooEND", true)
    @InlineData("2e0", "out:ooEND", true)
    @InlineData("2", "out:oEND", false)
    @InlineData("2", "out:ooEND-extra", false)
    public async func RepeatedMessagePartsMatchWholeText(count string, actual string, matches bool) Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"startupFailed\",\"message\":\"$actual\"}")
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"startupFailed\"," +
                                "\"message\":[\"out:\",{\"repeat\":\"o\",\"count\":$count},\"END\"]}}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        if matches { Assert.Null(result.Failure) }
        else { Assert.Contains("error message differs", result.Failure!!, StringComparison.Ordinal) }
    }

    @Fact
    public async func ErrorMessageMismatchShowsEscapedExcerpts() Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"startupFailed\",\"message\":\"line\\r\\nnext\"}")
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"startupFailed\"," +
                                "\"message\":\"line\\nnext\"}}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        Assert.Contains("character 4: expected \"line\\nnext\", received \"line\\r\\nnext\"", result.Failure!!, StringComparison.Ordinal)
    }

    @Fact
    public async func ErrorMessageExcerptKeepsSurrogatePairAtStartBoundary() Task {
        // The 16-unit lead-in would begin on the emoji's low surrogate.
        let prefix = "a\\uD83D\\uDE00" + String('b', 15)
        let result = await MessageMismatchAsync(prefix + "EXPECTED", prefix + "RECEIVED")
        Assert.Contains("differs at character 18: expected …\"\\uD83D\\uDE00" + String('b', 15) + "EXPECTED\", " +
                        "received …\"\\uD83D\\uDE00" + String('b', 15) + "RECEIVED\"", result, StringComparison.Ordinal)
    }

    @Fact
    public async func ErrorMessageExcerptKeepsSurrogatePairAtEndBoundary() Task {
        // The 80-unit window would end between the emoji's high and low surrogates.
        let suffix = String('b', 78) + "\\uD83D\\uDE00tail"
        let result = await MessageMismatchAsync("X" + suffix, "Y" + suffix)
        Assert.Contains("differs at character 0: expected \"X" + String('b', 78) + "\\uD83D\\uDE00\"…, " +
                        "received \"Y" + String('b', 78) + "\\uD83D\\uDE00\"…", result, StringComparison.Ordinal)
    }

    @Fact
    public func ErrorMessageExcerptEscapesLoneSurrogates() {
        // JSON input already maps lone surrogates to U+FFFD, so drive the excerpt directly with raw code units.
        Assert.Equal("\"lone \\uDE00 low\"", Execution.MessageExcerpt("lone \uDE00 low", 5))
        Assert.Equal("\"lone \\uD83D high\"", Execution.MessageExcerpt("lone \uD83D high", 5))
        Assert.Equal("…\"" + String('b', 16) + "\\uD83D\"", Execution.MessageExcerpt("a" + String('b', 16) + "\uD83D", 17))
    }

    private async func MessageMismatchAsync(expected string, received string) Task[string] {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"startupFailed\",\"message\":\"$received\"}")
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"startupFailed\"," +
                                "\"message\":\"$expected\"}}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        return result.Failure!!
    }

    @Theory
    @InlineData("code", "-32601")
    @InlineData("problems", "[\"bad option\"]")
    public async func NullErrorFieldDoesNotSatisfyExplicitExpectation(field string, expected string) Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"rpcError\",\"message\":\"err\",\"$field\":null}")
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"rpcError\",\"$field\":$expected}}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        Assert.Contains("error lacks '$field'", result.Failure!!, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("2147483648", "2147483648", false)
    @InlineData("-2147483649", "-2147483649", false)
    @InlineData("9223372036854775808", "92233720368547758080e-1", false)
    @InlineData("9007199254740992", "9007199254740993", true)
    @InlineData("7", "7.0", false)
    public async func ErrorCodeExpectationsCompareSchemaIntegersExactly(expected string, actual string, mismatch bool) Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"rpcError\",\"message\":\"error\",\"code\":$actual}")
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"rpcError\",\"code\":$expected}}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        if mismatch {
            Assert.Equal("s (client.ping): #: numbers differ", result.Failure)
        } else {
            Assert.True(result.Failure == nil, result.Failure)
        }
    }

    @Theory
    @InlineData("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"other\",\"message\":\"err\"}", "other")
    @InlineData("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"unknown\",\"message\":\"err\"}", "unknown")
    @InlineData("{\"kind\":\"unknown\"}", "observation kind")
    @InlineData("{\"kind\":\"result\",\"step\":\"wrong\",\"value\":1}", "unexpected")
    @InlineData("{\"kind\":\"result\",\"step\":\"s\",\"value\":1,\"errorKind\":\"rpcError\"}", "errorKind")
    @InlineData("{\"kind\":\"result\",\"step\":\"s\",\"value\":1}", "expected error")
    @InlineData("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"rpcError\",\"code\":10,\"message\":\"err\"}", "numbers")
    public async func BadObservationFailsOnce(line string, diagnostic string) Task {
        let driver = ScriptDriver(line)
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"rpcError\",\"code\":9}}}," +
                                "{\"op\":\"client.stop\"}")
        let result = await ScenarioRunner("dotnet", ManualTimeProvider()).RunAsync(scenario, driver, ".")
        Assert.Contains(diagnostic, result.Failure!!, StringComparison.Ordinal)
        Assert.Single(driver.Sent)
    }

    @Fact
    public async func OtherIsNeverAnExpectedErrorEvenWithAnUnvalidatedScenario() Task {
        let driver = ScriptDriver("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"other\",\"message\":\"text\"}")
        let scenario = Scenario("{\"op\":\"client.start\",\"id\":\"s\",\"expect\":{\"error\":{\"kind\":\"other\"}}}")
        let result = await ScenarioRunner("dotnet", ManualTimeProvider()).RunAsync(scenario, driver, ".")
        Assert.Contains("other", result.Failure!!, StringComparison.Ordinal)
    }

    @Fact
    public async func TrailingDriverErrorsFailWithoutLeakingPayloadToJUnit() Task {
        using let directory = TestTempDirectory("conformance-report")
        let driver = ScriptDriver("{\"kind\":\"result\",\"step\":\"s\",\"value\":null}," +
                                  "{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"other\",\"message\":\"private-canary\"}")
        let result = await ScenarioRunner("dotnet").RunAsync(Scenario("{\"op\":\"client.start\",\"id\":\"s\"}"), driver, ".")
        let file = directory.ChildPath("report.xml")
        Assert.Equal(1, JUnit.Write(file, "dotnet", List[ScenarioResult]{result}))
        Assert.DoesNotContain("private-canary", File.ReadAllText(file), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"kind\":\"sample-kind\"}", "unknown observation kind")
    @InlineData("{\"kind\":\"result\",\"step\":\"sample-step\",\"value\":1}", "unexpected or duplicate outcome")
    @InlineData("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"sample-error\",\"message\":\"error\"}", "unknown errorKind")
    @InlineData("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"rpcError\",\"message\":\"error\",\"code\":\"sample-code\"}", "code must be an integer")
    @InlineData("{\"kind\":\"error\",\"step\":\"s\",\"errorKind\":\"rpcError\",\"message\":\"error\",\"code\":12.5}", "code must be an integer")
    public async func MalformedDriverEnvelopesHaveValueFreeJUnitDiagnostics(line string, diagnostic string) Task {
        using let directory = TestTempDirectory("conformance-report")
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"s\"}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, ScriptDriver(line), ".")
        let file = directory.ChildPath("report.xml")
        Assert.Equal(1, JUnit.Write(file, "dotnet", List[ScenarioResult]{result}))
        let xml = XmlDocument()
        xml.Load(file)
        Assert.Equal("s (client.ping): $diagnostic", xml.SelectSingleNode("//failure")!!.InnerText)
    }

    @Theory
    @InlineData("{}", "missing property")
    @InlineData("{\"sample-key\":[{\"nested-key\":2}]}", "numbers differ")
    public async func CaptureReferenceMismatchKeepsDriverPropertyNamesOutOfJUnit(actual string, diagnostic string) Task {
        using let directory = TestTempDirectory("conformance-report")
        let driver = ScriptDriver("{\"kind\":\"result\",\"step\":\"first\",\"value\":{\"sample-key\":[{\"nested-key\":1}]}}," +
                                  "{\"kind\":\"result\",\"step\":\"second\",\"value\":$actual}")
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"first\",\"expect\":{\"result\":\"$$capture:x\"}}," +
                                "{\"op\":\"client.ping\",\"id\":\"second\",\"expect\":{\"result\":\"$$ref:x\"}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        let file = directory.ChildPath("report.xml")
        Assert.Equal(1, JUnit.Write(file, "dotnet", List[ScenarioResult]{result}))
        let report = File.ReadAllText(file)
        Assert.Contains("# ($$ref:x): $diagnostic", report, StringComparison.Ordinal)
        Assert.DoesNotContain("sample-key", report, StringComparison.Ordinal)
        Assert.DoesNotContain("nested-key", report, StringComparison.Ordinal)
    }

    @Fact
    public async func EarlyDriverFailureSurvivesRepeatedDisposal() Task {
        let name = if OperatingSystem.IsWindows() { "ConformanceDriver.exe" } else { "ConformanceDriver" }
        await using let driver = await DriverProcess.StartAsync(Path.Combine(AppContext.BaseDirectory, name), Supervisor(), TimeProvider.System)
        let scenario = Scenario("{\"op\":\"client.stop\",\"id\":\"stop\"}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".")
        await driver.DisposeAsync()
        await driver.DisposeAsync()
        Assert.Contains("unmatchable errorKind 'other'", result.Failure!!, StringComparison.Ordinal)
    }

    @Fact
    public async func DriverDrainsEarlierAsyncResultWhileSendingNextCommand() Task {
        let name = if OperatingSystem.IsWindows() { "ConformanceDriver.exe" } else { "ConformanceDriver" }
        await using let driver = await DriverProcess.StartAsync(Path.Combine(AppContext.BaseDirectory, name), Supervisor(), TimeProvider.System)
        // The fixture flushes the first reply before reading the second
        // command; both directions must make progress concurrently.
        let text = String('a', 2 * 1024 * 1024)
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"first\",\"async\":true," +
                                "\"args\":{\"echo\":\"$text\"},\"expect\":{\"result\":\"$text\"}}," +
                                "{\"op\":\"client.ping\",\"id\":\"second\",\"args\":{\"echo\":\"$text\"}," +
                                "\"expect\":{\"result\":\"$text\"}}," +
                                "{\"op\":\"await\",\"args\":{\"step\":\"first\"}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".").WaitAsync(TestWatchdog.Timeout)
        Assert.True(result.Failure == nil, result.Failure)
    }

    @Fact
    public async func MalformedDriverLineHasValueFreeJUnitDiagnostic() Task {
        using let directory = TestTempDirectory("conformance-report")
        let name = if OperatingSystem.IsWindows() { "ConformanceDriver.exe" } else { "ConformanceDriver" }
        await using let driver = await DriverProcess.StartAsync(Path.Combine(AppContext.BaseDirectory, name), Supervisor(), TimeProvider.System)
        let scenario = Scenario("{\"op\":\"client.ping\",\"id\":\"s\",\"args\":{\"plainText\":true}}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, ".").WaitAsync(TestWatchdog.Timeout)
        let file = directory.ChildPath("report.xml")
        Assert.Equal(1, JUnit.Write(file, "dotnet", List[ScenarioResult]{result}))
        let xml = XmlDocument()
        xml.Load(file)
        Assert.Equal("s (client.ping): invalid JSON in driver output", xml.SelectSingleNode("//failure")!!.InnerText)
    }

    @Fact
    public async func RealSubprocessSpeaksProtocolOneAndReturnsParseableJUnit() Task {
        using let directory = TestTempDirectory("conformance")
        let name = if OperatingSystem.IsWindows() { "ConformanceDriver.exe" } else { "ConformanceDriver" }
        let path = Path.Combine(AppContext.BaseDirectory, name)
        let runner = ScenarioRunner("dotnet", TimeProvider.System)
        let cases = List[ScenarioResult]()
        let scenario = Scenario("{\"op\":\"client.new\",\"expect\":{\"result\":1}}," +
                                "{\"op\":\"client.ping\",\"expect\":{\"result\":2}}," +
                                "{\"op\":\"observe\",\"args\":{\"expect\":[{\"kind\":\"callback\",\"name\":\"π\"}]}}")
        {
            await using let driver = await DriverProcess.StartAsync(path, Supervisor(), TimeProvider.System)
            let result = await runner.RunAsync(scenario, driver, directory.Path)
            Assert.True(result.Failure == nil, result.Failure)
            cases.Add(result)
        }
        {
            await using let driver = await DriverProcess.StartAsync(path, Supervisor(), TimeProvider.System)
            let bad = Scenario("{\"op\":\"client.stop\",\"id\":\"<&>\\\"\"}")
            let result = await runner.RunAsync(bad, driver, directory.Path)
            Assert.Contains("other", result.Failure!!, StringComparison.Ordinal)
            cases.Add(result)
        }
        cases.Add(ScenarioResult("events-001", "skip", TimeSpan.Zero, nil, "reason & more"))
        let file = directory.ChildPath("junit.xml")
        Assert.Equal(1, JUnit.Write(file, "dotnet", cases))
        let doc = XmlDocument()
        doc.Load(file)
        Assert.Equal("3", doc.DocumentElement!!.GetAttribute("tests"))
        Assert.Equal("1", doc.SelectSingleNode("/testsuites/testsuite/@failures")!!.Value)
        Assert.Equal(3, doc.SelectNodes("//testcase")!!.Count)
        Assert.Equal(1, doc.SelectNodes("//testcase/skipped")!!.Count)
        Assert.Equal(1, doc.SelectNodes("//testcase/failure")!!.Count)
        let scopes = doc.SelectNodes("//properties/property[@name='galaxy.cleanupScope']")!!
        Assert.Equal(1, scopes.Count)
        let expectedScope = if OperatingSystem.IsLinux() { "tree" } else if OperatingSystem.IsWindows() { "job" } else { "group-and-observed" }
        Assert.Equal(expectedScope, scopes[0]!!.Attributes!!["value"]!!.Value)
        let limit = doc.SelectSingleNode("//properties/property[@name='galaxy.cleanupLimit']/@value")
        if OperatingSystem.IsMacOS() {
            Assert.Contains("before it was observed is outside the cleanup proof", limit!!.Value!!, StringComparison.Ordinal)
        } else {
            Assert.Null(limit)
        }
        Assert.Contains("<&>\"", doc.SelectSingleNode("//failure")!!.InnerText, StringComparison.Ordinal)
        Assert.Contains("A < B & C", doc.SelectSingleNode("//testcase/@name")!!.Value!!, StringComparison.Ordinal)
        Assert.True(XmlConvert.ToDouble(doc.DocumentElement!!.GetAttribute("time")) >= 0)
    }

    @Fact
    public async func EarlyExitCleansUpLingeringGrandchild() Task {
        using let directory = TestTempDirectory("conformance-tree-exit")
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(75))
        let ready = directory.ChildPath("ready")
        let gate = directory.ChildPath("exit")
        let scenario = TreeScenario(ready, true, gate)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let clock = TimeProvider.System
        let retained = RetainedDrivers()
        let driver = DriverProcess(child, clock, waitForExit: token -> ObserveBeforeExitAsync(child, ready, gate, token))
        let result = await RunFixtureAsync(driver, clock, retained, scenario, directory.Path, watchdog.Token)
        Assert.Equal("tree (client.ping): driver exited with code 42", result.Error?.Message)
        AssertTreeExited(ready)
    }

    private async func ObserveBeforeExitAsync(child ProcessContainment, ready string, gate string, token CancellationToken) Task[int32] {
        using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
        while !File.Exists(ready) {
            let _ = await timer.WaitForNextTickAsync(token)
        }
        let pid = Int32.Parse(File.ReadAllLines(ready)[2], CultureInfo.InvariantCulture)
        while true {
            let members = await child.GetLiveMembersAsync()
            if System.Linq.Enumerable.Contains(members, pid) {
                break
            }
            let _ = await timer.WaitForNextTickAsync(token)
        }
        // On macOS the group escape must already be within the observable set.
        File.WriteAllText(gate, "")
        return await child.WaitForExitAsync(token)
    }

    @Fact
    public async func PeerCompletion_ForceCleansUpAfterRemainingRunnerBudget() Task {
        using let directory = TestTempDirectory("conformance-peer-grace")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let runner = ScenarioRunner("dotnet", clock)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let scenario = SuiteJson.Parse("{\"id\":\"grace-001\",\"title\":\"peer never completes\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.ping\",\"args\":{\"echo\":7},\"expect\":{\"result\":7}}],\"peer\":[{\"exit\":{\"code\":0}}]}")
        using let peer = PeerRunSession(PeerLaunchOptions(DriverPath(), nil), scenario, directory.Path)
        let armed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let terminate = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let start = clock.GetTimestamp()
        let driver = DriverProcess(child, clock, grace -> {
            let _ = terminate.TrySetResult()
            return child.TerminateAsync(grace)
        }, beforeTerminate: () -> {
            let wait = runner.AwaitPeerCompletionAsync(start, watchdog.Token, _ -> Task.FromResult(true))
            let _ = armed.TrySetResult()
            return wait
        })
        let retained = RetainedDrivers()
        let run = runner.RunDriverAsync(driver, scenario, directory.Path, start, retained, watchdog.Token, peer)
        try {
            await armed.Task.WaitAsync(watchdog.Token)
            Assert.Contains("\"eof\":true", File.ReadAllText(peer.StateFilePath), StringComparison.Ordinal)
            Assert.False(terminate.Task.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(3))
            Assert.False(terminate.Task.IsCompleted)
            clock.Advance(TimeSpan.FromMinutes(5) - TimeSpan.FromSeconds(3))
            await terminate.Task.WaitAsync(watchdog.Token)
            let result = await run.WaitAsync(watchdog.Token)
            Assert.Null(result.Error)
            Assert.Contains("expected 1", result.Failure!!, StringComparison.Ordinal)
        } finally {
            watchdog.Cancel()
            let _ = await run
            await retained.FinishAsync()
        }
    }

    @Fact
    public async func OnTimePeerVerdictPassesWithLateTeardown() Task {
        using let directory = TestTempDirectory("conformance-peer-on-time-verdict")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = LaggingTimerClock()
        let runner = ScenarioRunner("dotnet", clock)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let scenario = PeerVerdictTimingScenario()
        using let peer = PeerRunSession(PeerLaunchOptions(DriverPath(), nil), scenario, directory.Path)
        let log = PeerResultLog(peer.VerdictsDirectory)
        await log.WriteStartedAsync(0)
        let reading = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseRead = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let start = clock.GetTimestamp()
        let driver = DriverProcess(child, clock, beforeTerminate: () -> {
            clock.MoveTimestampPastDeadline()
            return Task.CompletedTask
        }, beforeRead: token -> {
            let _ = reading.TrySetResult()
            return releaseRead.Task.WaitAsync(token)
        })
        let retained = RetainedDrivers()
        let run = runner.RunDriverAsync(driver, scenario, directory.Path, start, retained, watchdog.Token, peer)
        try {
            await reading.Task.WaitAsync(watchdog.Token)
            await log.WriteCompletedAsync(0, 0)
            clock.Inner.Advance(TimeSpan.FromMilliseconds(25))
            releaseRead.SetResult()
            let result = await run.WaitAsync(watchdog.Token)
            Assert.True(result.Duration > Execution.Budget())
            Assert.Null(result.Error)
            Assert.Null(result.Failure)
        } finally {
            let _ = releaseRead.TrySetResult()
            watchdog.Cancel()
            let _ = await run
            await retained.FinishAsync()
        }
    }

    @Fact
    public async func PeerVerdictPublishedAfterTheScenarioDeadlineIsRejected() Task {
        using let directory = TestTempDirectory("conformance-peer-late-verdict")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = LaggingTimerClock()
        let runner = ScenarioRunner("dotnet", clock)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let scenario = PeerVerdictTimingScenario()
        using let peer = PeerRunSession(PeerLaunchOptions(DriverPath(), nil), scenario, directory.Path)
        let log = PeerResultLog(peer.VerdictsDirectory)
        await log.WriteStartedAsync(0)
        let start = clock.GetTimestamp()
        let driver = DriverProcess(child, clock, beforeTerminate: () -> {
            clock.MoveTimestampPastDeadline()
            return log.WriteCompletedAsync(0, 0)
        })
        let retained = RetainedDrivers()
        let run = runner.RunDriverAsync(driver, scenario, directory.Path, start, retained, watchdog.Token, peer)
        try {
            let result = await run.WaitAsync(watchdog.Token)
            Assert.Null(result.Error)
            Assert.Equal("peer incarnation 0 published its verdict after the scenario deadline", result.Failure)
        } finally {
            watchdog.Cancel()
            let _ = await run
            await retained.FinishAsync()
        }
    }

    private class LaggingTimerClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        private var offset int64 = 0L

        internal func MoveTimestampPastDeadline() {
            // Advance the runner's clock without dispatching callbacks at the deadline.
            Volatile.Write(ref offset, (Execution.Budget() + TimeSpan.FromSeconds(1)).Ticks)
        }

        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
        public override func GetTimestamp() int64 -> Inner.GetTimestamp() + Volatile.Read(in offset)
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            Inner.CreateTimer(callback, state, dueTime, period)
    }

    private func PeerVerdictTimingScenario() JsonElement {
        return SuiteJson.Parse("{\"id\":\"verdict-timing\",\"title\":\"peer verdict timing\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.ping\",\"args\":{\"echo\":7},\"expect\":{\"result\":7}}],\"peer\":[{\"exit\":{\"code\":0}}]}")
    }

    @Fact
    public async func FailedStepWaitsForLaunchedPeersBeforeReporting() Task {
        using let directory = TestTempDirectory("conformance-peer-failed-step")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let runner = ScenarioRunner("dotnet", clock)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let scenario = SuiteJson.Parse("{\"id\":\"grace-failure\",\"title\":\"peer reports after the step fails\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.ping\",\"args\":{\"echo\":7},\"expect\":{\"result\":8}}]," +
            "\"peer\":{\"incarnations\":[[],[],[]]}}")
        using let peer = PeerRunSession(PeerLaunchOptions(DriverPath(), nil), scenario, directory.Path)
        let log = PeerResultLog(peer.VerdictsDirectory)
        await log.WriteStartedAsync(0)
        await log.WriteStartedAsync(1)
        await log.WriteFailedAsync(0)
        let armed = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let exited = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let start = clock.GetTimestamp()
        let driver = DriverProcess(child, clock, beforeTerminate: () -> {
            let wait = runner.AwaitPeerCompletionAsync(start, watchdog.Token, token -> exited.Task.WaitAsync(token))
            let _ = armed.TrySetResult(!wait.IsCompleted)
            return wait
        })
        let retained = RetainedDrivers()
        let run = runner.RunDriverAsync(driver, scenario, directory.Path, start, retained, watchdog.Token, peer)
        try {
            Assert.True(await armed.Task.WaitAsync(watchdog.Token))
            Assert.Contains("\"eof\":true", File.ReadAllText(peer.StateFilePath), StringComparison.Ordinal)
            await log.WriteFailedAsync(1)
            exited.SetResult(false)
            let result = await run.WaitAsync(watchdog.Token)
            Assert.Null(result.Error)
            Assert.Contains("#1 (client.ping):", result.Failure!!, StringComparison.Ordinal)
            Assert.Contains("peer incarnation 0: script failed", result.Failure!!, StringComparison.Ordinal)
            Assert.Contains("peer incarnation 1: script failed", result.Failure!!, StringComparison.Ordinal)
            Assert.DoesNotContain("peer incarnation 2", result.Failure!!, StringComparison.Ordinal)
        } finally {
            watchdog.Cancel()
            let _ = await run
            await retained.FinishAsync()
        }
    }

    @Fact
    public async func DriverExitDuringGraceFailsAnOtherwiseSuccessfulScenario() Task {
        using let dir = TestTempDirectory("driver-exits-during-grace")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let child = await ContainedFixtureAsync(watchdog.Token)
        let scenario = SuiteJson.Parse("{\"id\":\"grace-exit\",\"title\":\"driver exits after EOF\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.ping\",\"args\":{\"echo\":7,\"exitAfterEof\":42},\"expect\":{\"result\":7}}]}")
        let driver = DriverProcess(child, clock, beforeTerminate: () -> child.WaitForExitAsync(watchdog.Token))
        let result = await RunFixtureAsync(driver, clock, RetainedDrivers(), scenario, dir.Path, watchdog.Token)
        Assert.Equal("driver shutdown: driver exited with code 42", result.Error?.Message)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func RootExitDoesNotEndPeerOutcomesBeforeTheReaderDrains(boolReply bool) Task {
        using let directory = TestTempDirectory("conformance-peer-buffered-exit")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let runner = ScenarioRunner("dotnet", clock)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let reply = if boolReply { "true" } else { "false" }
        let scenario = SuiteJson.Parse("{\"id\":\"grace-buffered\",\"title\":\"peer waits for final outcome\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.ping\",\"id\":\"last\",\"args\":{\"echo\":7,\"exitWithReply\":$reply}," +
            "\"expect\":{\"result\":7}}],\"peer\":[{\"wait\":{\"step\":\"last\"}}]}")
        using let peer = PeerRunSession(PeerLaunchOptions(DriverPath(), nil), scenario, directory.Path)
        let log = PeerResultLog(peer.VerdictsDirectory)
        await log.WriteStartedAsync(0)
        let graceEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseRead = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let start = clock.GetTimestamp()
        let driver = DriverProcess(child, clock, beforeTerminate: () -> {
            let grace = runner.AwaitPeerCompletionAsync(start, watchdog.Token, token -> WaitForFinalStepAsync(peer, log, token))
            let _ = graceEntered.TrySetResult()
            return grace
        }, beforeRead: token -> releaseRead.Task.WaitAsync(token))
        let retained = RetainedDrivers()
        let run = runner.RunDriverAsync(driver, scenario, directory.Path, start, retained, watchdog.Token, peer)
        try {
            await graceEntered.Task.WaitAsync(watchdog.Token)
            Assert.Empty(File.ReadAllLines(peer.StateFilePath))
            releaseRead.SetResult()
            let result = await run.WaitAsync(watchdog.Token)
            Assert.Null(result.Error)
            let lines = File.ReadAllLines(peer.StateFilePath)
            Assert.Equal("{\"eof\":true}", lines[lines.Length - 1])
            if boolReply {
                Assert.Null(result.Failure)
                Assert.Equal(2, lines.Length)
                Assert.Equal("last", SuiteJson.Text(SuiteJson.Parse(lines[0]), "step"))
            } else {
                Assert.Single(lines)
                Assert.Contains("EOF waiting for 'last'", result.Failure!!, StringComparison.Ordinal)
                Assert.Contains("peer incarnation 0: script failed", result.Failure!!, StringComparison.Ordinal)
            }
        } finally {
            let _ = releaseRead.TrySetResult()
            watchdog.Cancel()
            let _ = await run
            await retained.FinishAsync()
        }
    }

    private async func WaitForFinalStepAsync(peer PeerRunSession, log PeerResultLog, token CancellationToken) Task[bool] {
        try {
            await StepStateTailer(peer.StateFilePath).WaitForStepAsync("last", token)
        } catch (InvalidDataException) {
            await log.WriteFailedAsync(0)
            return false
        }
        await log.WriteCompletedAsync(0, 0)
        return false
    }

    @Fact
    public async func EarlyExitDrainIsBoundedWhenADescendantHoldsStdout() Task {
        using let directory = TestTempDirectory("conformance-peer-held-stdout")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = DrainObservingClock()
        let runner = ScenarioRunner("dotnet", clock)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let ready = directory.ChildPath("ready")
        let gate = directory.ChildPath("exit")
        let tree = "{\"treeReadyFile\":${JsonSerializer.Serialize(ready)},\"earlyExit\":true,\"exitGate\":${JsonSerializer.Serialize(gate)}}"
        let scenario = SuiteJson.Parse("{\"id\":\"grace-held\",\"title\":\"descendant holds stdout\",\"tier\":\"wire\"," +
            "\"steps\":[{\"op\":\"client.ping\",\"id\":\"last\",\"args\":$tree}],\"peer\":[{\"wait\":{\"step\":\"last\"}}]}")
        using let peer = PeerRunSession(PeerLaunchOptions(DriverPath(), nil), scenario, directory.Path)
        let log = PeerResultLog(peer.VerdictsDirectory)
        await log.WriteStartedAsync(0)
        let start = clock.GetTimestamp()
        // The peer waits for the end of outcomes before it reports, as a real peer does.
        let driver = DriverProcess(child, clock, waitForExit: token -> ObserveBeforeExitAsync(child, ready, gate, token),
            beforeTerminate: () -> runner.AwaitPeerCompletionAsync(start, watchdog.Token, token -> WaitForFinalStepAsync(peer, log, token)))
        let retained = RetainedDrivers()
        let run = runner.RunDriverAsync(driver, scenario, directory.Path, start, retained, watchdog.Token, peer)
        try {
            await clock.DrainArmed.Task.WaitAsync(watchdog.Token)
            Assert.False(run.IsCompleted)
            clock.Inner.Advance(TimeSpan.FromSeconds(5))
            let result = await run.WaitAsync(watchdog.Token)
            Assert.Equal("outputIncomplete", result.Error?.Kind)
            Assert.Contains("driver exited with code 42", result.Error!!.Message, StringComparison.Ordinal)
            Assert.Contains("output is incomplete", result.Error!!.Message, StringComparison.Ordinal)
            Assert.Contains("peer incarnation 0: script failed", result.Error!!.Message, StringComparison.Ordinal)
            let lines = File.ReadAllLines(peer.StateFilePath)
            Assert.Equal("{\"eof\":true}", lines[lines.Length - 1])
            AssertTreeExited(ready)
        } finally {
            watchdog.Cancel()
            let _ = await run
            await retained.FinishAsync()
        }
    }

    @Fact
    public async func StopDuringEarlyExitDrainPreservesFinalReplyWithoutTimingOut() Task {
        using let directory = TestTempDirectory("conformance-peer-held-stdout-reply")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = DrainObservingClock()
        let runner = ScenarioRunner("dotnet", clock)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let ready = directory.ChildPath("ready")
        let gate = directory.ChildPath("exit")
        let hold = "\"holdStdout\":${JsonSerializer.Serialize(ready)},\"exitGate\":${JsonSerializer.Serialize(gate)}"
        let scenario = SuiteJson.Parse("{\"id\":\"grace-held-reply\",\"title\":\"descendant holds stdout after the final reply\"," +
            "\"tier\":\"wire\",\"steps\":[{\"op\":\"client.ping\",\"id\":\"last\",\"args\":{\"echo\":7,\"exitWithReply\":true,$hold}," +
            "\"expect\":{\"result\":7}}],\"peer\":[{\"wait\":{\"step\":\"last\"}}]}")
        using let peer = PeerRunSession(PeerLaunchOptions(DriverPath(), nil), scenario, directory.Path)
        let log = PeerResultLog(peer.VerdictsDirectory)
        await log.WriteStartedAsync(0)
        let releaseRead = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let graceEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var reads = 0
        let start = clock.GetTimestamp()
        let driver = DriverProcess(child, clock,
            waitForExit: token -> ObserveBeforeExitAsync(child, ready, gate, token),
            beforeTerminate: () -> {
                let _ = graceEntered.TrySetResult()
                return runner.AwaitPeerCompletionAsync(start, watchdog.Token, token -> WaitForFinalStepAsync(peer, log, token))
            }, beforeRead: token -> if Interlocked.Increment(ref reads) == 1 {
                releaseRead.Task.WaitAsync(token)
            } else { Task.CompletedTask })
        let retained = RetainedDrivers()
        let run = runner.RunDriverAsync(driver, scenario, directory.Path, start, retained, watchdog.Token, peer)
        try {
            await clock.DrainArmed.Task.WaitAsync(watchdog.Token)
            // Without advancing the clock, the reply releases Execution to stop
            // the driver; only that stop can move the drain into peer grace.
            releaseRead.SetResult()
            await graceEntered.Task.WaitAsync(watchdog.Token)
            let result = await run.WaitAsync(watchdog.Token)
            Assert.Null(result.Error)
            Assert.Null(result.Failure)
            let lines = File.ReadAllLines(peer.StateFilePath)
            Assert.Equal(2, lines.Length)
            Assert.Equal("last", SuiteJson.Text(SuiteJson.Parse(lines[0]), "step"))
            Assert.Equal("{\"eof\":true}", lines[1])
            AssertTreeExited(ready)
        } finally {
            let _ = releaseRead.TrySetResult()
            watchdog.Cancel()
            let _ = await run
            await retained.FinishAsync()
        }
    }

    private class DrainObservingClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal let DrainArmed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
        public override func GetTimestamp() int64 -> Inner.GetTimestamp()

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = Inner.CreateTimer(callback, state, dueTime, period)
            if dueTime == TimeSpan.FromSeconds(5) {
                let _ = DrainArmed.TrySetResult()
            }
            return timer
        }
    }

    @Fact
    public async func StderrFailureAfterEarlyStdoutEofIsAReportedCleanupError() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let child = await ContainedFixtureAsync(watchdog.Token)
        let grace = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let copy = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let driver = DriverProcess(child, TimeProvider.System, beforeTerminate: () -> grace.Task.WaitAsync(watchdog.Token),
                                   copyStderr: _ -> copy.Task)
        var cleanup ScenarioError? = nil
        try {
            let command = SuiteJson.Parse("{\"id\":\"last\",\"op\":\"client.ping\",\"args\":{\"echo\":7,\"exitWithReply\":true}}")
            await driver.SendAsync(command, watchdog.Token, out _)
            let (reply, _, _) = await driver.ReadAsync(watchdog.Token)
            Assert.Equal("last", SuiteJson.Text(reply, "step"))
            let (eof, _, _) = await driver.ReadAsync(watchdog.Token)
            Assert.Equal(JsonValueKind.Undefined, eof.ValueKind)
            copy.SetException(IOException("private stderr read failure"))
        } finally {
            let _ = copy.TrySetResult()
            let _ = grace.TrySetResult()
            cleanup = await driver.FinishCleanupAsync(nil)
        }
        Assert.Equal("outputIncomplete", cleanup?.Kind)
        Assert.Equal("could not read driver stderr", cleanup?.Message)
    }

    @Fact
    public async func MatchingObservationsCannotPassUnconfirmedCleanup() Task {
        using let directory = TestTempDirectory("conformance-unconfirmed")
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(75))
        let child = await ContainedFixtureAsync(watchdog.Token)
        let retry = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let clock = TimeProvider.System
        let retained = RetainedDrivers()
        let driver = DriverProcess(child, clock, grace -> ConfirmOnRetryAsync(child.TerminateAsync(grace), grace, retry))
        let scenario = Scenario("{\"op\":\"client.ping\",\"args\":{\"echo\":7},\"expect\":{\"result\":7}}")
        try {
            let result = await ScenarioRunner("dotnet", clock).RunDriverAsync(driver, scenario, directory.Path,
                                                                             clock.GetTimestamp(), retained, watchdog.Token)
            await retry.Task.WaitAsync(watchdog.Token)
            Assert.Null(result.Failure)
            Assert.Equal("cleanupUnconfirmed", result.Error?.Kind)
            let report = ReadReport(directory, result)
            Assert.Equal("1", report.DocumentElement!!.GetAttribute("errors"))
            Assert.Equal("0", report.DocumentElement!!.GetAttribute("failures"))
            let error = report.SelectSingleNode("//testcase/error")!!
            Assert.Equal("cleanupUnconfirmed", error.Attributes!!["type"]!!.Value)
            Assert.Contains("unresolved PIDs: [12345]", error.InnerText, StringComparison.Ordinal)
        } finally {
            await retained.FinishAsync()
        }
    }

    private async func ConfirmOnRetryAsync(termination Task, grace TimeSpan, retry TaskCompletionSource) Task {
        await termination
        if grace != TimeSpan.Zero {
            throw TimeoutException("Observed survivors: []; unresolved PIDs: [12345].")
        }
        let _ = retry.TrySetResult()
    }

    @Fact
    public async func OutputWaitTimeoutIsAnErrorNotEof() Task {
        using let directory = TestTempDirectory("conformance-incomplete-output")
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(75))
        let clock = ManualTimeProvider()
        let child = await ContainedFixtureAsync(watchdog.Token)
        let waiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let blocked = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let driver = DriverProcess(child, clock, waitForOutput: (_, error) -> {
            let drain = child.DrainOutputAsync(blocked.Task, error, TimeSpan.FromSeconds(5), clock)
            waiting.SetResult()
            return drain
        })
        let retained = RetainedDrivers()
        let scenario = Scenario("{\"op\":\"client.ping\",\"args\":{\"echo\":7},\"expect\":{\"result\":7}}")
        let run = RunFixtureAsync(driver, clock, retained, scenario, directory.Path, watchdog.Token)
        await waiting.Task.WaitAsync(watchdog.Token)
        Assert.False(run.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(5))
        let result = await run.WaitAsync(watchdog.Token)
        Assert.Null(result.Failure)
        Assert.Equal("outputIncomplete", result.Error?.Kind)
        let report = ReadReport(directory, result)
        Assert.Contains("output is incomplete", report.SelectSingleNode("//testcase/error")!!.InnerText, StringComparison.Ordinal)
        let ex = await Assert.ThrowsAsync[IOException](() -> driver.ReadAsync(watchdog.Token))
        Assert.Contains("output is incomplete", ex.Message, StringComparison.Ordinal)
    }

    private func ReadReport(directory TestTempDirectory, result ScenarioResult) XmlDocument {
        let file = directory.ChildPath("result.xml")
        Assert.Equal(1, JUnit.Write(file, "dotnet", List[ScenarioResult]{result}))
        let report = XmlDocument()
        report.Load(file)
        return report
    }

    private func ContainedFixtureAsync(token CancellationToken) Task[ProcessContainment] {
        let launch = ContainmentLaunch(DriverPath(), []string{"--conformance-protocol", "1"})
        return ProcessContainment.StartAsync(launch, Supervisor(), token)
    }

    private async func RunFixtureAsync(driver DriverProcess, clock TimeProvider, retained RetainedDrivers,
                                      scenario JsonElement, directory string, token CancellationToken) Task[ScenarioResult] {
        try {
            return await ScenarioRunner("dotnet", clock).RunDriverAsync(driver, scenario, directory, clock.GetTimestamp(), retained, token)
        } finally {
            await retained.FinishAsync()
        }
    }

    @Theory
    @InlineData(false, "framing-001: tree (client.ping): driver operation timed out")
    @InlineData(true, "tree (client.ping): run cancelled")
    public async func DeadlineAndCancellationCleanUpLiveDriverTree(cancel bool, diagnostic string) Task {
        using let directory = TestTempDirectory("conformance-tree-stop")
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(75))
        using let stop = CancellationTokenSource.CreateLinkedTokenSource(watchdog.Token)
        let ready = directory.ChildPath("ready")
        let clock = ManualTimeProvider()
        let run = ScenarioRunner("dotnet", clock, stepTimeout: TimeSpan.FromSeconds(5)).RunDriverAsync(DriverPath(), Supervisor(), TreeScenario(ready, false),
                                                                directory.Path, stop.Token)
        try {
            using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
            while !File.Exists(ready) {
                let _ = await timer.WaitForNextTickAsync(watchdog.Token)
            }
            // The grandchild can publish only after the driver receives the
            // command, so the step's manual-clock budget is already armed.
            if cancel {
                stop.Cancel()
            } else {
                clock.Advance(TimeSpan.FromSeconds(5))
            }
            let result = await run
            if cancel {
                Assert.Equal(diagnostic, result.Error?.Message)
            } else {
                Assert.Equal(diagnostic, result.Failure)
            }
            AssertTreeExited(ready)
        } finally {
            stop.Cancel()
            let _ = await run
        }
    }

    private func TreeScenario(ready string, earlyExit bool, gate string? = nil) JsonElement {
        let args = JsonSerializer.Serialize(ready)
        let exit = if earlyExit { "true" } else { "false" }
        let extra = if gate == nil { "" } else { ",\"exitGate\":" + JsonSerializer.Serialize(gate) }
        return Scenario("{\"op\":\"client.ping\",\"id\":\"tree\",\"args\":{\"treeReadyFile\":$args,\"earlyExit\":$exit$extra}}")
    }

    private func DriverPath() string {
        let name = if OperatingSystem.IsWindows() { "ConformanceDriver.exe" } else { "ConformanceDriver" }
        return Path.Combine(AppContext.BaseDirectory, name)
    }

    private func Supervisor() ContainmentLaunch {
        let name = if OperatingSystem.IsWindows() { "Galaxy.Conformance.Runner.exe" } else { "Galaxy.Conformance.Runner" }
        return ContainmentLaunch(Path.Combine(AppContext.BaseDirectory, name))
    }

    @Fact
    public async func DriverUsesConfiguredSupervisorExecutableAndArguments() Task {
        using let directory = TestTempDirectory("conformance-supervisor")
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(75))
        let missing = ContainmentLaunch(directory.ChildPath("nonexistent-supervisor"))
        let ex = await Assert.ThrowsAsync[IOException](() ->
            DriverProcess.StartAsync(DriverPath(), missing, TimeProvider.System, watchdog.Token))
        Assert.IsType[Win32Exception](ex.InnerException)
        Assert.Contains("Could not start the containment supervisor", ex.Message, StringComparison.Ordinal)
        let launch = ContainmentLaunch(DotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll")})
        let scenario = Scenario("{\"op\":\"client.ping\",\"args\":{\"echo\":7},\"expect\":{\"result\":7}}")
        let result = await ScenarioRunner("dotnet").RunDriverAsync(DriverPath(), launch, scenario, ".", watchdog.Token)
        Assert.Null(result.Failure)
    }

    private func DotnetPath() string {
        let candidate = RepoPaths.ResolveDotnetPath()
        if Path.IsPathFullyQualified(candidate) {
            return candidate
        }
        let executable = if OperatingSystem.IsWindows() { "dotnet.exe" } else { "dotnet" }
        for directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries) {
            let path = Path.GetFullPath(Path.Combine(directory, executable))
            if File.Exists(path) {
                return path
            }
        }
        throw FileNotFoundException("Could not locate the dotnet fixture host.")
    }

    @OsFact(TestOs.Linux | TestOs.MacOS, "The Unix false executable exits immediately without reading stdin.")
    public async func FirstStdinFailurePreservesImmediateDriverExitCode() Task {
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(75))
        let path = if OperatingSystem.IsMacOS() { "/usr/bin/false" } else { "/bin/false" }
        // A command larger than the transport buffer cannot be fully written
        // to a driver that exits immediately without reading.
        let payload = String('x', 2 * 1024 * 1024)
        let scenario = Scenario("{\"op\":\"client.ping\",\"args\":{\"payload\":\"$payload\"}}")
        let result = await ScenarioRunner("dotnet").RunDriverAsync(path, Supervisor(), scenario, ".", watchdog.Token)
        Assert.StartsWith("#1 (client.ping): could not write driver stdin:", result.Error!!.Message)
        Assert.EndsWith("; driver exited with code 1", result.Error!!.Message)
    }

    @OsFact(TestOs.Linux | TestOs.MacOS, "A Unix shell fixture closes its stdin before sending a readiness observation.")
    public async func StdinFailureDoesNotReportTheLaterForcedExitCode() Task {
        using let directory = TestTempDirectory("conformance-closed-stdin")
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(75))
        let path = directory.ChildPath("driver")
        File.WriteAllText(path, "#!/bin/sh\nexec 0<&-\nprintf '%s\\n' '{\"kind\":\"callback.cancelled\",\"name\":\"ready\"}'\nexec sleep 600\n")
        if !OperatingSystem.IsWindows() {
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
        }
        await using let driver = await DriverProcess.StartAsync(path, Supervisor(), TimeProvider.System, watchdog.Token)
        let (ready, _, _) = await driver.ReadAsync(watchdog.Token)
        Assert.Equal("ready", ready.GetProperty("name").GetString())
        let scenario = Scenario("{\"op\":\"client.ping\"}")
        let result = await ScenarioRunner("dotnet").RunAsync(scenario, driver, directory.Path, watchdog.Token)
        await driver.DisposeAsync()
        Assert.StartsWith("#1 (client.ping): could not write driver stdin:", result.Error!!.Message)
        Assert.DoesNotContain("driver exited with code", result.Error!!.Message, StringComparison.Ordinal)
    }

    private func AssertTreeExited(ready string) {
        let pids = File.ReadAllLines(ready)
        Assert.Equal(3, pids.Length)
        for value in pids {
            let pid = Int32.Parse(value, CultureInfo.InvariantCulture)
            try {
                using let process = Process.GetProcessById(pid)
                Assert.True(process.HasExited, "Fixture process $pid survived containment teardown.")
            } catch (ArgumentException) {
                // The OS has already removed this process.
            }
        }
    }
}
