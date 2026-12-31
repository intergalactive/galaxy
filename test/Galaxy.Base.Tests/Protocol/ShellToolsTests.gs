package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ShellToolsTests {
    @Fact
    public async func LiveBuiltinRunWithoutPermissionResponderDoesNotLaunch() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let target = RecordingExecutionTarget()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(executionTarget: target))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(watchdog.Token, cwd: AppContext.BaseDirectory, suppressStart: true)
        let route = session.Route!!
        route.WorkingDirectory.Workspace.SetOrThrow(RecordingShellWorkspace())
        using let writer = route.Events.AdmitRun()!!
        let name = BuiltinToolPlan.ShellName(ShellOptions.PlatformShell == ShellKind.PowerShell)
        let surface = SessionToolSurface(ImmutableArray.Create(SessionTool(name, SessionToolSource.Builtin, JsonElement.Parse("{}"))),
            ImmutableArray[string].Empty)
        let call = TurnToolCall("fixture", name, "{\"command\":\"echo ready\",\"description\":\"Print readiness\"}", false, nil, nil)
        let result = await ExternalToolDispatch.InvokeTurnToolAsync(route, surface, call, writer, nil, watchdog.Token)
            .WaitAsync(watchdog.Token)
        Assert.Equal(TurnToolResult.Denied, result.ResultType)
        Assert.Empty(target.Requests)
    }

    private sealed class RecordingShellWorkspace : IResolvedSessionWorkspace {
        public func TargetForPath(path string) ExecutionTargetDescriptor ->
            ExecutionTargetDescriptor("container", "test-engine", "test", workdir: path)
    }

    @Theory
    @InlineData("10", 30)
    @InlineData("900", 600)
    @InlineData("30.25", 30.25)
    @InlineData("0", 0)
    public func InitialWaitFallsBackClampsAndRejectsNonpositive(value string, expected float64) {
        let (wait, error) = ShellTools.InitialWait(JsonElement.Parse(value))
        Assert.Equal(expected, wait)
        let invalid = "Invalid initial_wait value 0. Please supply a valid initial_wait value in seconds between 0 and 600."
        Assert.Equal(invalid, InterfaceStrings.Format(StringKeys.S08_016, []StringSlot{StringSlot("v", "0"), StringSlot("max", "600")}))
        Assert.Equal(if expected == 0 { invalid } else { nil }, error)
    }

    @Theory
    @InlineData("mode")
    @InlineData("initial_wait")
    public async func InvalidOptionEmitsCatalogText(option string) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let target = RecordingExecutionTarget()
        let manager = ShellManagerTests.Manager(ShellManagerTests.Recorded(target), TimeProvider.System)
        let tools = ShellTools(manager, () -> AppContext.BaseDirectory, TimeProvider.System, ShellKind.Bash)
        try {
            let result = await Call(tools, "bash", "{\"command\":\"true\",\"$option\":\"invalid\"}", watchdog.Token)
            Assert.Equal(TurnToolResult.Failure, result.ResultType)
            Assert.Equal("Invalid shell option: $option.", result.Text)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_181, []StringSlot{StringSlot("name value", option)}), result.Text)
        } finally { await manager.CloseAsync().WaitAsync(watchdog.Token) }
    }

    @Fact
    public async func RunValidatesAndGuardsBeforeRequestingShellPermission() Task {
        let target = RecordingExecutionTarget()
        let manager = ShellManagerTests.Manager(ShellManagerTests.Recorded(target), TimeProvider.System)
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let requests = List[ShellToolPermission]()
        let tools = ShellTools(manager, () -> AppContext.BaseDirectory, TimeProvider.System, ShellKind.Bash,
            request -> {
                requests.Add(request)
                return TurnToolEffect("Fixture denied.", TurnToolResult.Denied)
            })
        let empty = await Call(tools, "bash", "{\"command\":\"\"}", watchdog.Token)
        Assert.Equal("No command provided. Please supply a valid command to execute.", empty.Text)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_015), empty.Text)
        let pty = await Call(tools, "bash", "{\"command\":\"true\",\"pty\":true}", watchdog.Token)
        Assert.Equal("pty requires mode \"async\" and cannot be combined with detach.", pty.Text)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_111), pty.Text)
        let detachedPty = await Call(tools, "bash", "{\"command\":\"true\",\"mode\":\"async\",\"detach\":true,\"pty\":true}", watchdog.Token)
        Assert.Equal(pty.Text, detachedPty.Text)
        let guarded = await Call(tools, "bash", "{\"command\":\"killall process\"}", watchdog.Token)
        Assert.Equal(ShellDiagnosticStrings.UnsafeKill, guarded.Text)
        Assert.Empty(requests)
        let denied = await Call(tools, "bash", "{\"command\":\"true\",\"description\":null}", watchdog.Token)
        Assert.Equal(TurnToolResult.Denied, denied.ResultType)
        let request = Assert.Single(requests)
        Assert.Equal("shell", request.Kind)
        Assert.Equal("", request.Intention)
        Assert.Equal("fixture", request.ToolCallId)
        let ungated = ShellTools(manager, () -> AppContext.BaseDirectory, TimeProvider.System, ShellKind.Bash)
        let noResponder = await Call(ungated, "bash", "{\"command\":\"true\"}", watchdog.Token)
        Assert.Equal(TurnToolResult.Denied, noResponder.ResultType)
        Assert.Equal("<no active shell sessions>", (await Call(ungated, "list_bash", "{}", watchdog.Token)).Text)
        Assert.Empty(target.Requests)
        await manager.CloseAsync()
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func SyncResultPreservesExitBlockAndChangesTargetWithCwd() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let first = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> ShellTestProcess(7, output: "\n  indented\n \n"))
        let second = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> ShellTestProcess(0))
        let left = ShellManagerTests.Recorded(first)
        let right = ShellManagerTests.Recorded(second)
        let baseDir = AppContext.BaseDirectory
        let otherDir = Path.GetFullPath(Path.Combine(baseDir, ".."))
        var cwd = baseDir
        let manager = ShellManager(path -> if path == baseDir { left } else { right },
            ShellResolver(), Galaxy.Base.Configuration.EnvironmentKnobRegistry.Process, clock, ShellKind.Bash,
            ShellSessionContext(Placement: () -> ShellPlacementStamp(cwd, nil)))
        let requests = List[ShellToolPermission]()
        let tools = ShellTools(manager, () -> cwd, clock, ShellKind.Bash, request -> {
            requests.Add(request)
            return nil
        })
        using let span = Activity("fixture").SetTag("gen_ai.operation.name", "execute_tool").Start()
        try {
            let description = String('x', 103)
            let result = await Call(tools, "bash", "{\"command\":\"true\",\"shellId\":42,\"description\":\"$description\"}", watchdog.Token)
            Assert.Equal(TurnToolResult.Success, result.ResultType)
            Assert.Equal("  indented\n<shellId: 42 completed with exit code 7>", result.Text)
            Assert.Equal("sync", span.GetTagItem("galaxy.shell.mode"))
            Assert.Equal(false, span.GetTagItem("galaxy.shell.sandboxed"))
            Assert.Null(span.GetTagItem("galaxy.shell.error_category"))
            let answer = result.Answer.Value
            Assert.Equal("42", answer.GetProperty("structuredContent").GetProperty("shellId").GetString())
            let block = answer.GetProperty("contents")[0]
            Assert.Equal("shell_exit", block.GetProperty("type").GetString())
            Assert.Equal(7, block.GetProperty("exitCode").GetInt32())
            Assert.Equal(baseDir, block.GetProperty("cwd").GetString())
            Assert.Equal("\n  indented\n \n", block.GetProperty("outputPreview").GetString())
            Assert.False(block.GetProperty("outputTruncated").GetBoolean())
            Assert.Equal(JsonValueKind.Null, block.GetProperty("outputFilePath").ValueKind)
            Assert.Equal(100, Assert.Single(requests).Intention.Length)
            let ended = await Call(tools, "read_bash", "{\"shellId\":42,\"delay\":0}", watchdog.Token)
            Assert.StartsWith("shellId: 42 exited with code 7.\nActive shell sessions:", ended.Text)
            cwd = otherDir
            let next = await Call(tools, "bash", "{\"command\":\"true\",\"shellId\":42}", watchdog.Token)
            Assert.Equal("<shellId: 42 completed with exit code 0>", next.Text)
            Assert.Single(first.Requests)
            Assert.Single(second.Requests)
        } finally { await manager.CloseAsync().WaitAsync(watchdog.Token) }
    }

    @OsTheory(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    @InlineData("async", "<command started in background with shellId: job>")
    @InlineData("sync", "<command with shellId: job moved to background by the user. The user has already seen a confirmation in the UI. You **must not** reply to the user about the move or make any more tool calls for this command; wait for the user's next instruction.>")
    public async func AsyncStartAndExplicitPromotionHaveDifferentMarkers(mode string, expected string) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ShellDrainClock(TimeSpan.FromSeconds(30))
        let target = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> ShellTestProcess(nil))
        let manager = ShellManagerTests.Manager(ShellManagerTests.Recorded(target), clock)
        let tools = ShellTools(manager, () -> AppContext.BaseDirectory, clock, ShellKind.Bash, _ -> nil)
        try {
            let pending = Call(tools, "bash", "{\"command\":\"true\",\"shellId\":\"job\",\"mode\":\"$mode\"}", watchdog.Token)
            if mode == "sync" {
                let _ = await clock.Armed.Task.WaitAsync(watchdog.Token)
                Assert.True(manager.Promote("job", Assert.Single(manager.List()).ExecutionId.Value))
            }
            Assert.Equal(expected, (await pending.WaitAsync(watchdog.Token)).Text)
        } finally { await manager.CloseAsync().WaitAsync(watchdog.Token) }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func FailedLaunchReturnsAnExitErrorAndKeepsTheAllocatedId() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let target = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> throw IOException("fixture spawn unavailable"))
        let manager = ShellManagerTests.Manager(ShellManagerTests.Recorded(target), clock)
        let tools = ShellTools(manager, () -> AppContext.BaseDirectory, clock, ShellKind.Bash, _ -> nil)
        using let span = Activity("fixture").SetTag("gen_ai.operation.name", "execute_tool").Start()
        try {
            let result = await Call(tools, "bash", "{\"command\":\"true\"}", watchdog.Token)
            Assert.Equal(TurnToolResult.Failure, result.ResultType)
            let id = Assert.Single(manager.List()).ShellId
            Assert.Equal("<shellId: $id exited with error: fixture spawn unavailable>", result.Text)
            Assert.Equal("execution", span.GetTagItem("galaxy.shell.error_category"))
            Assert.Equal(id, result.Answer.Value.GetProperty("structuredContent").GetProperty("shellId").GetString())
        } finally { await manager.CloseAsync().WaitAsync(watchdog.Token) }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func TimeoutBusyStopAndUnknownUseTheAttachedMarkers() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ShellDrainClock(TimeSpan.FromSeconds(30))
        let process = ShellTestProcess(nil)
        let target = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process)
        let manager = ShellManagerTests.Manager(ShellManagerTests.Recorded(target), clock)
        let tools = ShellTools(manager, () -> AppContext.BaseDirectory, clock, ShellKind.Bash, _ -> nil)
        try {
            let args = "{\"command\":\"true\",\"shellId\":\"wait\",\"initial_wait\":10}"
            let pending = Call(tools, "bash", args, watchdog.Token)
            let _ = await clock.Armed.Task.WaitAsync(watchdog.Token)
            let busy = await Call(tools, "bash", args, watchdog.Token)
            Assert.Equal("<command with shellId: wait is already running, wait for output with read_bash, stop it with stop_bash tool>", busy.Text)
            clock.Advance(TimeSpan.FromSeconds(30))
            let timed = await pending.WaitAsync(watchdog.Token)
            Assert.Equal("<command with shellId: wait is still running after 30 seconds. The command is still running but hasn't produced output yet. " +
                "Use read_bash to continue waiting, or stop_bash to stop it.>", timed.Text)
            let id = "{\"shellId\":\"wait\"}"
            Assert.Equal("<command with id: wait stopped>", (await Call(tools, "stop_bash", id, watchdog.Token)).Text)
            Assert.Equal("<command with id: wait had already stopped>", (await Call(tools, "stop_bash", id, watchdog.Token)).Text)
            let stopped = await Call(tools, "read_bash", "{\"shellId\":\"wait\",\"delay\":0}", watchdog.Token)
            Assert.StartsWith("shellId: wait was already stopped via stop_bash.\nActive shell sessions:", stopped.Text)
            let unknown = await Call(tools, "read_bash", "{\"shellId\":\"unknown\",\"delay\":0}", watchdog.Token)
            Assert.StartsWith("shellId: unknown not found or was never created. Please supply a valid shell ID.\nActive shell sessions:", unknown.Text)
            Assert.Single(target.Requests)
        } finally { await manager.CloseAsync().WaitAsync(watchdog.Token) }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func ReadReportsAnUnreportedExitAndConsumesItsNotification() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let target = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> ShellTestProcess(0, output: "ready\n"))
        let manager = ShellManagerTests.Manager(ShellManagerTests.Recorded(target), clock)
        manager.SetSystemNotifications(true)
        let tools = ShellTools(manager, () -> AppContext.BaseDirectory, clock, ShellKind.Bash)
        try {
            let execution = await manager.StartAsync("true", AppContext.BaseDirectory, Array.Empty[KeyValuePair[string, string]](),
                watchdog.Token, id: "job", mode: ShellMode.Async)
            await execution.Done.Task.WaitAsync(watchdog.Token)
            Assert.Single(manager.CompletionNotifications())
            let result = await Call(tools, "read_bash", "{\"shellId\":\"job\",\"delay\":120}", watchdog.Token)
            Assert.Equal("ready\n<shellId: job completed with exit code 0>", result.Text)
            Assert.Empty(manager.CompletionNotifications())
            let ended = await Call(tools, "read_bash", "{\"shellId\":\"job\",\"delay\":0}", watchdog.Token)
            Assert.StartsWith("shellId: job has already completed with exit code 0.\nActive shell sessions:", ended.Text)
        } finally { await manager.CloseAsync().WaitAsync(watchdog.Token) }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func UntilReturnsOnACompleteCaseSensitiveLineAndRejectsInvalidWithoutWaiting() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ShellDrainClock(TimeSpan.FromSeconds(120))
        let process = ShellTestProcess(nil)
        let target = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process)
        let manager = ShellManagerTests.Manager(ShellManagerTests.Recorded(target), clock)
        let tools = ShellTools(manager, () -> AppContext.BaseDirectory, clock, ShellKind.Bash)
        try {
            let execution = await manager.StartAsync("true", AppContext.BaseDirectory, Array.Empty[KeyValuePair[string, string]](),
                watchdog.Token, id: "job", mode: ShellMode.Async)
            let invalid = await Call(tools, "read_bash", "{\"shellId\":\"job\",\"delay\":120,\"until\":\"[\"}", watchdog.Token)
            let error = "Invalid ECMAScript regular expression pattern."
            Assert.Equal("Invalid until pattern: " + error, invalid.Text)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_112, []StringSlot{StringSlot("error", error)}), invalid.Text)
            Assert.False(clock.Armed.Task.IsCompleted)
            let bytes = Encoding.UTF8.GetBytes("READY\nready")
            execution.Output.Write(ShellStream.Stdout, bytes, bytes.Length)
            let pending = Call(tools, "read_bash", "{\"shellId\":\"job\",\"delay\":120,\"until\":\"^ready$\"}", watchdog.Token)
            let _ = await clock.Armed.Task.WaitAsync(watchdog.Token)
            Assert.False(pending.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(2.5))
            execution.Output.Write(ShellStream.Stdout, []uint8{10}, 1)
            Assert.Equal("READY\nready\n<command with shellId: job is still running; a line matched the until pattern after 2.5 seconds>",
                (await pending.WaitAsync(watchdog.Token)).Text)
            let next = Call(tools, "read_bash", "{\"shellId\":\"job\",\"delay\":120}", watchdog.Token)
            Assert.False(next.IsCompleted)
            let output = Encoding.UTF8.GetBytes("next line\n")
            execution.Output.Write(ShellStream.Stdout, output, output.Length)
            Assert.Equal("READY\nready\nnext line\n<command with shellId: job is still running after 0 seconds. " +
                "The command is still running. Use read_bash to continue waiting for output, or stop_bash to stop it.>",
                (await next.WaitAsync(watchdog.Token)).Text)
        } finally { await manager.CloseAsync().WaitAsync(watchdog.Token) }
    }

    shared {
        private func Call(tools ShellTools, name string, args string, token CancellationToken) Task[TurnToolEffect] ->
            tools.InvokeAsync(TurnToolCall("fixture", name, args, false, nil, nil), nil, token).WaitAsync(token)
    }
}
