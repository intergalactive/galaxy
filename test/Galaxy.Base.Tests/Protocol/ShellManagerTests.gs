package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Processes
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class ShellManagerTests {
    @OsTheory(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, true)
    public async func SyncWaitPromotesAndReadConsumesOnlyEnabledNotifications(promote bool, enabled bool) Task {
        let timeout = TimeSpan.FromSeconds(30)
        let clock = ShellDrainClock(timeout)
        let exited = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let process = ShellTestProcess(nil, output: "ready\n", exitTask: exited.Task)
        let target = Recorded(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process))
        let notified = TaskCompletionSource[ShellCompletion](TaskCreationOptions.RunContinuationsAsynchronously)
        let changed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let manager = ShellManager((_ string) -> target, ShellResolver(), EnvironmentKnobRegistry.Process, clock,
            ShellKind.Bash, ShellSessionContext(HasSystemNotifications: () -> enabled,
                Notify: (result ShellCompletion) -> { let _ = notified.TrySetResult(result) },
                Publish: (emission EventEmission) -> {
                    if emission.Type == "session.background_tasks_changed" { let _ = changed.TrySetResult() }
                    return Task.CompletedTask
                }))
        try {
            using let waiting = CancellationTokenSource(TestWatchdog.Timeout)
            let started = manager.RunCommandAsync("run", AppContext.BaseDirectory, Empty(), timeout, waiting.Token, id: "1")
            let _ = await clock.Armed.Task.WaitAsync(waiting.Token)
            Assert.Empty(manager.List(backgroundOnly: true))
            if promote { Assert.True(manager.Promote("1", 1)) }
            else { clock.Advance(timeout) }
            let result = await started.WaitAsync(waiting.Token)
            Assert.Equal(ShellWaitOutcome.Background, result.Outcome)
            Assert.Equal(!enabled, result.Poll)
            Assert.True(result.Execution!!.State.PromotedFromSync)
            await changed.Task.WaitAsync(waiting.Token)
            Assert.Single(manager.List(backgroundOnly: true))
            exited.SetResult(0)
            using let completing = CancellationTokenSource(TestWatchdog.Timeout)
            await result.Execution!!.Done.Task.WaitAsync(completing.Token)
            Assert.Empty(manager.List(backgroundOnly: true))
            Assert.True(Assert.Single(manager.List()).Unread)
            if enabled { Assert.Equal("1", (await notified.Task.WaitAsync(completing.Token)).ShellId) }
            else { Assert.Empty(manager.CompletionNotifications()) }
            let output = await manager.ReadAsync("1", TimeSpan.Zero, nil, completing.Token)
            Assert.Equal("ready\n", output!!.Output)
            Assert.False(Assert.Single(manager.List()).Unread)
            Assert.Empty(manager.CompletionNotifications())
        } finally {
            let _ = exited.TrySetResult(0)
            await manager.CloseAsync()
        }
        Assert.Equal(enabled, notified.Task.IsCompletedSuccessfully)
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func ReadMatchesUnreadLinesAndDoesNotMatchAcknowledgedHistory() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let process = ShellTestProcess(nil, output: "not yet\nready 42\n")
        let manager = Manager(Recorded(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process)), ManualTimeProvider())
        try {
            let execution = await manager.StartAsync("run", AppContext.BaseDirectory, Empty(), watchdog.Token, id: "1")
            await process.Waiting.Task.WaitAsync(watchdog.Token)
            let matched = await manager.ReadAsync("1", TimeSpan.Zero, "^ready [0-9]+$", watchdog.Token)
            Assert.True(matched!!.Matched)
            Assert.Equal("not yet\nready 42\n", matched!!.Output)
            let again = await manager.ReadAsync("1", TimeSpan.Zero, "^ready", watchdog.Token)
            Assert.False(again!!.Matched)
            let invalid = await Assert.ThrowsAsync[StructuredRequestException](() ->
                manager.ReadAsync("1", TimeSpan.Zero, "[", watchdog.Token))
            let prefix = InterfaceStrings.Format(StringKeys.S08_112, []StringSlot{StringSlot("error", "")})
            Assert.StartsWith(prefix, invalid.Message, StringComparison.Ordinal)
            Assert.True(await manager.StopAsync("1", execution.Id))
            Assert.Equal(ShellStatus.Cancelled, Assert.Single(manager.List()).State!!.Status)
        } finally { await manager.CloseAsync() }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func BlockingReadWaitsForLineCommitAndSuppressesCompletionNotice() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let delay = TimeSpan.FromSeconds(10)
        let clock = ShellDrainClock(delay)
        let exited = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let process = ShellTestProcess(nil, exitTask: exited.Task)
        let target = Recorded(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process))
        let notice = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let manager = ShellManager((_ string) -> target, ShellResolver(), EnvironmentKnobRegistry.Process, clock,
            ShellKind.Bash, ShellSessionContext(HasSystemNotifications: () -> true,
                Notify: (_ ShellCompletion) -> { let _ = notice.TrySetResult() }))
        try {
            let execution = await manager.StartAsync("run", AppContext.BaseDirectory, Empty(), watchdog.Token,
                id: "1", mode: ShellMode.Async)
            await process.Waiting.Task.WaitAsync(watchdog.Token)
            let match = manager.ReadAsync("1", delay, "^ready$", watchdog.Token)
            let _ = await clock.Armed.Task.WaitAsync(watchdog.Token)
            let ready = Encoding.UTF8.GetBytes("ready")
            execution.Output.Write(ShellStream.Stdout, ready, ready.Length)
            Assert.False(match.IsCompleted)
            execution.Output.Write(ShellStream.Stdout, []uint8{10}, 1)
            Assert.True((await match.WaitAsync(watchdog.Token))!!.Matched)
            let completion = manager.ReadAsync("1", delay, nil, watchdog.Token)
            exited.SetResult(0)
            Assert.Equal(ShellStatus.Completed, (await completion.WaitAsync(watchdog.Token))!!.State.Status)
            Assert.Empty(manager.CompletionNotifications())
        } finally {
            let _ = exited.TrySetResult(0)
            await manager.CloseAsync()
        }
        Assert.False(notice.Task.IsCompleted)
    }

    @Fact
    public func KillNamesInOrdinaryArgumentsAreAllowed() {
        for command in []string{"grep -r kill src", "rg taskkill", "rg \"Stop-Process\"", "grep 'kill'",
                                "echo \"don't kill it; kill 1\"", "bash -lc \"grep 'kill' src\"",
                                "GIT_PAGER=cat git log -S killall"} {
            Assert.True(ShellKillGuard.Allows(command, ShellKind.Bash), command)
        }
    }

    @Fact
    public async func NameBasedAndProtectedPidKillsNeverReachTheTarget() Task {
        let manager = Manager(Recorded(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> throw InvalidOperationException())),
            TimeProvider.System)
        try {
            let ancestors = ProcessAncestors.Capture()
            Assert.NotNull(ancestors)
            var parent = 0
            for item in ancestors!! {
                if item != Environment.ProcessId {
                    parent = item
                    break
                }
            }
            Assert.True(parent > 1)
            Assert.True(ShellKillGuard.Allows("kill -TERM 2147483647", ShellKind.Bash))
            for command in []string{"pkill node", "kill ${Environment.ProcessId}", "kill $parent",
                                    "taskkill /IM node.exe", "Stop-Process -Name node", "echo ready; kill 1",
                                    "sudo -u nobody kill 1", "bash -c \"kill 1\"", "xargs kill 2147483647",
                                    "if true; then pkill node; fi", "for p in x; do kill -9 $$PPID; done",
                                    "{ pkill node; }", "! killall node", "echo \"$$(kill -9 $$PPID)\"",
                                    "x=\"$$(pkill node)\"", "echo \"`pkill node`\"",
                                    "echo it\\'s; pkill node", "echo \\\"; kill -9 $$PPID",
                                    "bash -o pipefail -c 'pkill node'", "bash -euo pipefail -c 'pkill node'",
                                    "bash --rcfile x -c 'pkill node'", "bash +e -c 'pkill node'",
                                    "pwsh -NoProfile -ExecutionPolicy Bypass -Command \"Stop-Process -Name node\"",
                                    "X=1 pkill node", "echo 'pkill node' | sh", "echo 'pkill node' |& sh",
                                    "(echo 'pkill node') | sh", "echo 'pkill node' | (sh)",
                                    "powershell \"Stop-Process -Name node\"", "eval pkill node",
                                    "find . -exec kill {} +", "find . -execdir kill {} +", "find . -ok kill {} \\;",
                                    "doas pkill node", "stdbuf -oL pkill node", "ionice -c 3 pkill node",
                                    "chrt -i 0 pkill node", "taskset 1 pkill node", "watch 'pkill node'",
                                    "parallel pkill node", "flock lockfile pkill node", "busybox pkill node",
                                    "Get-Process node | ForEach-Object { Stop-Process -Id $$_.Id }",
                                    "& { Stop-Process -Name node }", "iex 'Stop-Process -Name node'", "echo \"pkill node"} {
                let _ = await Assert.ThrowsAsync[StructuredRequestException](() ->
                    manager.StartAsync(command, AppContext.BaseDirectory, Empty(), CancellationToken.None))
            }
        } finally { await manager.CloseAsync() }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable with a recording target.")
    public async func ReconfigurationDuringSpawnReturnsRetryAfterCleaningUp() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let pending = TaskCompletionSource[IExecutionProcess](TaskCreationOptions.RunContinuationsAsynchronously)
        let late = ShellTestProcess(nil)
        let backing = RecordingExecutionTarget(spawnAsync: (request ExecutionSpawn, _ CancellationToken) -> {
            if request.Argv[^1] != "first" { return Task.FromResult[IExecutionProcess](ShellTestProcess(0)) }
            started.SetResult()
            return pending.Task
        })
        let manager = Manager(Recorded(backing), TimeProvider.System)
        try {
            let first = manager.RunCommandAsync("first", AppContext.BaseDirectory, Empty(), TimeSpan.FromSeconds(30),
                watchdog.Token, id: "1")
            await started.Task.WaitAsync(watchdog.Token)
            manager.Configure(ShellOptions(ToolFlags: ImmutableArray.Create("-f")))
            pending.SetResult(late)
            let result = await first.WaitAsync(watchdog.Token)
            Assert.Equal(ShellWaitOutcome.Retry, result.Outcome)
            Assert.Equal("<shell context is being reconfigured; retry the command>", result.RetryMessage)
            Assert.True(late.Disposing.Task.IsCompletedSuccessfully)
            let second = await manager.RunCommandAsync("retry", AppContext.BaseDirectory, Empty(), TimeSpan.FromSeconds(30),
                watchdog.Token, id: "1")
            Assert.Equal(ShellWaitOutcome.Finished, second.Outcome)
            Assert.Contains("-f", backing.Requests[^1].Argv)
        } finally {
            let _ = pending.TrySetResult(late)
            await manager.CloseAsync()
        }
    }

    @Theory
    @InlineData(false, "{}", "")
    @InlineData(false, "{\"shellProcessFlags\":[\"-f\"]}", "-f")
    @InlineData(false, "{\"shellProcessFlags\":[],\"shellToolProcessFlags\":[\"-f\"]}", "-f")
    @InlineData(false, "{\"shellProcessFlags\":[\"-f\"],\"shellToolProcessFlags\":[]}", "")
    @InlineData(true, "{}", "-NoLogo")
    @InlineData(true, "{\"shellProcessFlags\":[\"-NOLOGO\"]}", "-NoLogo")
    @InlineData(true, "{\"shellProcessFlags\":[],\"shellToolProcessFlags\":[\"-nologo\"]}", "-NoLogo")
    @InlineData(true, "{\"shellToolProcessFlags\":[]}", "")
    public func BuildsLiteralArgv(windows bool, json string, optional string) {
        let kind = if windows { ShellKind.PowerShell } else { ShellKind.Bash }
        let command = "echo 'a quoted value'; exit 3"
        let flags = ShellOptions.Read(JsonElement.Parse(json), kind).Flags(kind, true)
        let args = ShellCommand.Argv(kind, "resolved-shell", flags, command)
        let expected = List[string]{"resolved-shell"}
        if windows { expected.Add("-NoProfile") }
        else { expected.AddRange([]string{"--norc", "--noprofile"}) }
        if optional.Length != 0 { expected.Add(optional) }
        if windows { expected.AddRange([]string{"-NonInteractive", "-Command"}) }
        else { expected.Add("-c") }
        Assert.Equal(expected, args.RemoveAt(args.Length - 1))
        if windows {
            Assert.DoesNotContain(command, args[^1], StringComparison.Ordinal)
            Assert.Contains(Convert.ToBase64String(Encoding.UTF8.GetBytes(command)), args[^1], StringComparison.Ordinal)
        }
        else { Assert.Equal(command, args[^1]) }
    }

    @Theory
    @InlineData(false, "\"-f\"")
    @InlineData(false, "null")
    @InlineData(false, "[true]")
    @InlineData(false, "[\"-f\",\"-f\"]")
    @InlineData(false, "[\"-f -c\"]")
    @InlineData(false, "[\"-c\"]")
    @InlineData(false, "[\"\"]")
    @InlineData(false, "[\"-NoLogo\"]")
    @InlineData(true, "[\"-NoLogo\",\"-NOLOGO\"]")
    @InlineData(true, "[\"-f\"]")
    @InlineData(true, "[\"-Command\"]")
    public func InvalidShadowedFlagsAreRejected(windows bool, bad string) {
        let kind = if windows { ShellKind.PowerShell } else { ShellKind.Bash }
        let input = JsonElement.Parse("{\"shellProcessFlags\":" + bad + ",\"shellToolProcessFlags\":[]}")
        let failure = Assert.Throws[StructuredRequestException](() -> { let _ = ShellOptions.Read(input, kind) })
        Assert.Equal("Invalid shell option: shellProcessFlags.", failure.Message)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_181,
            []StringSlot{StringSlot("name value", "shellProcessFlags")}), failure.Message)
    }

    @Fact
    public func MissingBashUsesCatalogDiagnostic() {
        let failure = Assert.Throws[FileNotFoundException](() -> {
            let _ = ShellResolver().Bash(EnvironmentKnobRegistry.Process, _ -> false)
        })
        Assert.Equal("Could not locate an executable for bash.", failure.Message)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_184), failure.Message)
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func RestoredIdsStaleStopsAndRingUseTheExecutionSeam() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let hold = ShellTestProcess(nil)
        let recording = RecordingExecutionTarget(spawn: (request ExecutionSpawn) ->
            if request.Argv[^1] == "hold" { hold } else { ShellTestProcess(0) })
        let target = Recorded(recording)
        let clock = ManualTimeProvider()
        let manager = Manager(target, clock)
        let cwd = AppContext.BaseDirectory
        let signal = watchdog.Token
        manager.RestoreEnded("7", cwd, Empty())
        Assert.True(manager.Inspect("7").Item1)
        manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"shellToolProcessFlags\":[\"-f\"]}"), ShellKind.Bash))
        try {
            let first = await manager.StartAsync("first", cwd, Empty(), signal)
            Assert.Equal("8", first.ShellId)
            await first.Done.Task.WaitAsync(signal)
            let created = clock.GetUtcNow()
            clock.Advance(TimeSpan.FromSeconds(5))
            manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"shellToolProcessFlags\":[]}"), ShellKind.Bash))
            let current = await manager.StartAsync("hold", cwd, Empty(), signal, id: first.ShellId)
            Assert.True(first.Id < current.Id)
            Assert.Equal(created, manager.List().Single(entry -> entry.ShellId == current.ShellId).CreatedAt)
            Assert.False(await manager.StopAsync(first.ShellId, first.Id))
            Assert.Equal(ShellStatus.Running, manager.Inspect(current.ShellId).Item2!!.Status)
            let busy = await Assert.ThrowsAsync[InvalidOperationException](() ->
                manager.StartAsync("not launched", cwd, Empty(), signal, id: current.ShellId))
            Assert.Equal("This shell already has a running execution.", busy.Message)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_182), busy.Message)
            Assert.Equal(2, recording.Requests.Count)
            Assert.True(await manager.StopAsync(current.ShellId, current.Id).WaitAsync(signal))
            Assert.Equal(ShellStatus.Cancelled, manager.Inspect(current.ShellId).Item2!!.Status)
            Assert.Equal("-f", recording.Requests[0].Argv[3])
            Assert.Equal("-f", recording.Requests[1].Argv[3])
            for i in 0 ... 101 {
                let later = await manager.StartAsync("later", cwd, Empty(), signal)
                await later.Done.Task.WaitAsync(signal)
            }
            Assert.Equal("-c", recording.Requests[2].Argv[3])
            Assert.All(recording.Requests, (request ExecutionSpawn) -> Assert.True(request.Shell))
            Assert.Equal(103, recording.Requests.Count)
            let shutdowns = manager.Shutdowns()
            Assert.Equal(100, shutdowns.Length)
            Assert.Equal(0, shutdowns[^1].ExitCode)
            Assert.Equal(64, shutdowns[^1].CommandSha256.Length)
            Assert.True(manager.Inspect(first.ShellId).Item1)
        } finally { await manager.CloseAsync().WaitAsync(signal) }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func SameShellIdUsesFreshProcessesAndNullInput() Task {
        using let cwd = TestTempDirectory("shell")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let _ = Directory.CreateDirectory(cwd.ChildPath("sub"))
        let manager = Manager(Local(), TimeProvider.System)
        let token = watchdog.Token
        let env = []KeyValuePair[string, string]{KeyValuePair[string, string]("SHELL_TEST_LEFT", "a"),
            KeyValuePair[string, string]("SHELL_TEST_RIGHT", "b")}
        try {
            let first = await manager.StartAsync("cd sub; if read -r line; then exit 13; fi; pwd", cwd.Path, env, token)
            await first.Done.Task.WaitAsync(token)
            Assert.Equal("sub", Path.GetFileName(Assert.Single(manager.Inspect(first.ShellId).Item3)))
            let second = await manager.StartAsync("[[ \"$$SHELL_TEST_LEFT$$SHELL_TEST_RIGHT\" == ab ]] || exit 14; pwd",
                cwd.ChildPath("sub"), Empty(), token, id: first.ShellId)
            await second.Done.Task.WaitAsync(token)
            Assert.Equal(0, first.State.ExitCode)
            Assert.Equal(0, second.State.ExitCode)
            Assert.NotEqual(first.State.Pid, second.State.Pid)
            Assert.Equal(Path.GetFileName(cwd.Path), Path.GetFileName(Assert.Single(manager.Inspect(first.ShellId).Item3)))
        } finally { await manager.CloseAsync().WaitAsync(TestWatchdog.Timeout) }
    }

    @OsTheory(TestOs.Unix, "Uses the native Bash executable.")
    @InlineData(false)
    @InlineData(true)
    public async func CancelledPendingSpawnCannotPublishAnOwnedHandle(closeSession bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let caller = CancellationTokenSource.CreateLinkedTokenSource(watchdog.Token)
        let token = watchdog.Token
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let spawn = TaskCompletionSource[IExecutionProcess](TaskCreationOptions.RunContinuationsAsynchronously)
        let child = ShellTestProcess(nil)
        let recording = RecordingExecutionTarget(spawnAsync: async (_ ExecutionSpawn, launchToken CancellationToken) -> {
            using let registration = launchToken.Register(() -> { let _ = cancelled.TrySetResult() })
            entered.SetResult()
            return await spawn.Task.WaitAsync(token)
        })
        let manager = Manager(Recorded(recording), TimeProvider.System)
        let start = manager.StartAsync("pending", AppContext.BaseDirectory, Empty(), caller.Token, id: "late")
        try {
            await entered.Task.WaitAsync(token)
            let closing = if closeSession { manager.CloseAsync() } else { Task.CompletedTask }
            if !closeSession { caller.Cancel() }
            await cancelled.Task.WaitAsync(token)
            spawn.SetResult(child)
            let failure = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> start.WaitAsync(token))
            if !closeSession { Assert.Equal(caller.Token, failure.CancellationToken) }
            await closing.WaitAsync(token)
            Assert.True(start.IsCanceled)
            Assert.True(child.Disposing.Task.IsCompletedSuccessfully)
            Assert.False(child.Waiting.Task.IsCompleted)
            let state = manager.Inspect("late").Item2!!
            Assert.Equal(ShellStatus.Cancelled, state.Status)
            Assert.Null(state.Pid)
            Assert.Equal(if closeSession { ShellShutdownKind.AutoCleanup } else { ShellShutdownKind.Aborted },
                Assert.Single(manager.Shutdowns()).Reason)
            if !closeSession {
                let tools = ShellTools(manager, () -> AppContext.BaseDirectory, TimeProvider.System, ShellKind.Bash)
                let call = TurnToolCall("fixture", "read_bash", "{\"shellId\":\"late\",\"delay\":0}", false, nil, nil)
                let result = await tools.InvokeAsync(call, nil, token).WaitAsync(token)
                Assert.StartsWith("shellId: late is no longer available.\nActive shell sessions:", result.Text)
            }
        } finally {
            let _ = spawn.TrySetResult(child)
            await manager.CloseAsync().WaitAsync(token)
        }
    }

    @OsTheory(TestOs.Unix, "Uses the native Bash executable.")
    @InlineData(false, false, false)
    @InlineData(true, false, false)
    @InlineData(false, true, false)
    @InlineData(true, true, false)
    @InlineData(false, false, true)
    public async func ShellShutdownPreservesCleanupOutcomeWithUncancellableReads(closeSession bool, cleanupFails bool,
                                                                                rootExited bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let failure = IOException("Unconfirmed cleanup.")
        using let stream = ShellReadUntilDisposed()
        var attempts = 0
        let child = ShellTestProcess(if rootExited { 0 } else { nil }, outputStream: stream, dispose: () -> {
            if Interlocked.Increment(ref attempts) == 1 {
                if cleanupFails { return Task.FromException(failure) }
                stream.Close()
            }
            return Task.CompletedTask
        })
        let recording = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> child)
        let router = RecordedRouter(recording)
        let manager = Manager(BindRecorded(router), TimeProvider.System)
        let cwd = AppContext.BaseDirectory
        let execution = await manager.StartAsync("pending", cwd, Empty(), token)
        try {
            await child.Waiting.Task.WaitAsync(token)
            await stream.Reading.Task.WaitAsync(token)
            let shutdown Task = if closeSession { manager.CloseAsync() } else { manager.StopAsync(execution.ShellId, execution.Id) }
            await child.Disposing.Task.WaitAsync(token)
            if cleanupFails {
                Assert.Same(failure, await Assert.ThrowsAsync[IOException](() -> shutdown.WaitAsync(token)))
                Assert.True(execution.Done.Task.IsFaulted)
                Assert.False(stream.Released.Task.IsCompleted)
                Assert.Equal(ShellStatus.Failed, manager.Inspect(execution.ShellId).Item2!!.Status)
                if !closeSession {
                    let _ = await Assert.ThrowsAsync[InvalidOperationException](
                        () -> manager.StartAsync("not launched", cwd, Empty(), token, id: execution.ShellId))
                }
                Assert.Same(failure, await Assert.ThrowsAsync[IOException](() -> manager.CloseAsync().WaitAsync(token)))
                // This target would return success on a second call without releasing the reader.
                Assert.Same(failure, await Assert.ThrowsAsync[IOException](() -> router.CloseAsync().WaitAsync(token)))
            } else {
                await shutdown.WaitAsync(token)
                Assert.True(stream.Released.Task.IsCompleted)
                let state = manager.Inspect(execution.ShellId).Item2!!
                Assert.Equal(ShellStatus.Cancelled, state.Status)
                if rootExited { Assert.Equal(0, state.ExitCode) }
                await manager.CloseAsync().WaitAsync(token)
                await router.CloseAsync().WaitAsync(token)
            }
            Assert.Equal(1, attempts)
            Assert.Single(recording.Requests)
        } finally {
            stream.Close()
        }
    }

    @OsTheory(TestOs.Unix, "Uses the native Bash executable.")
    @InlineData(false)
    @InlineData(true)
    public async func InterruptedDrainFinishesAfterDisposalWhileReaderIsStillPending(closeSession bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let clock = ShellDrainClock()
        using let stream = ShellReadUntilDisposed()
        let disposed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let child = ShellTestProcess(0, cleanup: disposed.Task, outputStream: stream)
        let router = RecordedRouter(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> child))
        let manager = Manager(BindRecorded(router), clock)
        let execution = await manager.StartAsync("pending", AppContext.BaseDirectory, Empty(), token)
        try {
            await stream.Reading.Task.WaitAsync(token)
            let _ = await clock.Armed.Task.WaitAsync(token)
            let shutdown Task = if closeSession { manager.CloseAsync() } else { manager.StopAsync(execution.ShellId, execution.Id) }
            await child.Disposing.Task.WaitAsync(token)
            Assert.False(shutdown.IsCompleted)
            Assert.False(execution.Done.Task.IsCompleted)
            disposed.SetResult()
            await shutdown.WaitAsync(token)
            Assert.True(execution.Done.Task.IsCompletedSuccessfully)
            Assert.False(stream.Released.Task.IsCompleted)
            let state = manager.Inspect(execution.ShellId).Item2!!
            Assert.Equal(ShellStatus.Cancelled, state.Status)
            Assert.Equal(0, state.ExitCode)
            Assert.Equal(if closeSession { ShellShutdownKind.AutoCleanup } else { ShellShutdownKind.Stopped },
                Assert.Single(manager.Shutdowns()).Reason)
            if closeSession { stream.Released.SetException(IOException("Late reader fault.")) }
            else { stream.Released.SetResult(0) }
            await router.CloseAsync().WaitAsync(token)
        } finally {
            let _ = disposed.TrySetResult()
        }
    }

    @OsTheory(TestOs.Unix, "Uses the native Bash executable.")
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(false, true)
    public async func NormalExitDrainsBufferedOutputOrFinishesAtDeadline(drainCompletes bool, cleanupFails bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let clock = ShellDrainClock()
        using let stream = ShellReadUntilDisposed(if drainCompletes { "buffered output\n" } else { nil })
        let cleanupError = IOException("Unconfirmed cleanup after exit.")
        let process = ShellTestProcess(0, outputStream: stream, dispose: () -> {
            if cleanupFails { return Task.FromException(cleanupError) }
            stream.Close()
            return Task.CompletedTask
        })
        let router = RecordedRouter(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process))
        let manager = Manager(BindRecorded(router), clock)
        let execution = await manager.StartAsync("pending", AppContext.BaseDirectory, Empty(), token)
        await stream.Reading.Task.WaitAsync(token)
        Assert.Equal(TimeSpan.FromMilliseconds(500), await clock.Armed.Task.WaitAsync(token))
        clock.Advance(TimeSpan.FromMilliseconds(400))
        Assert.False(execution.Done.Task.IsCompleted)
        Assert.False(process.Disposing.Task.IsCompleted)
        if drainCompletes { stream.Released.SetResult(0) }
        else { clock.Advance(TimeSpan.FromMilliseconds(100)) }
        await process.Disposing.Task.WaitAsync(token)
        if cleanupFails {
            Assert.Same(cleanupError, await Assert.ThrowsAsync[IOException](() -> execution.Done.Task.WaitAsync(token)))
            Assert.False(stream.Released.Task.IsCompleted)
            Assert.Same(cleanupError, await Assert.ThrowsAsync[IOException](() -> router.CloseAsync().WaitAsync(token)))
        } else {
            await execution.Done.Task.WaitAsync(token)
            Assert.True(stream.Released.Task.IsCompleted)
        }
        let (_, snapshot, output) = manager.Inspect(execution.ShellId)
        let state = snapshot!!
        Assert.Equal(0, state.ExitCode)
        // A drain that reaches its deadline still reports the exit code; only failed cleanup is an error.
        Assert.Equal(if cleanupFails { ShellStatus.Failed } else { ShellStatus.Completed }, state.Status)
        if drainCompletes { Assert.Equal("buffered output", Assert.Single(output)) }
        else { Assert.Empty(output) }
        Assert.Equal(if cleanupFails { ShellShutdownKind.Error } else { ShellShutdownKind.Completed },
            Assert.Single(manager.Shutdowns()).Reason)
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func FailedExitObservationDisposesWithUncancellableReads() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let stream = ShellReadUntilDisposed()
        let token = watchdog.Token
        let exit = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let child = ShellTestProcess(nil, outputStream: stream, exitTask: exit.Task, dispose: () -> {
            stream.Close()
            return Task.CompletedTask
        })
        let manager = Manager(Recorded(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> child)), TimeProvider.System)
        let execution = await manager.StartAsync("pending", AppContext.BaseDirectory, Empty(), token)
        await stream.Reading.Task.WaitAsync(token)
        exit.SetException(IOException("Could not observe exit."))
        await child.Disposing.Task.WaitAsync(token)
        await execution.Done.Task.WaitAsync(token)
        Assert.Equal(ShellStatus.Failed, manager.Inspect(execution.ShellId).Item2!!.Status)
        await manager.CloseAsync().WaitAsync(token)
    }

    @OsFact(TestOs.Unix, "Verifies execute access for the effective Unix identity.")
    public func BashOverrideRequiresExecuteAccessForTheOwner() {
        using let temp = TestTempDirectory("bash-access")
        let path = temp.ChildPath("bash")
        File.WriteAllText(path, "#!/bin/bash\n:")
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]{["GALAXY_BASH_PATH"] = path}),
            TimeProvider.System)
        let resolver = ShellResolver()
        let fallback = resolver.Bash(EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), TimeProvider.System))
        File.SetUnixFileMode(path, UnixFileMode.UserRead)
        Assert.Equal(fallback, resolver.Bash(knobs))
        File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserExecute)
        Assert.Equal(path, resolver.Bash(knobs))
        File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.OtherExecute)
        Assert.Equal(if UnixFilePermissions.EffectiveUser() == 0 { path } else { fallback }, resolver.Bash(knobs))
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func CloseWaitsForDisposalAndRejectsNewStarts() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let cleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let child = ShellTestProcess(nil, cleanup.Task)
        let recording = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> child)
        let manager = Manager(Recorded(recording), TimeProvider.System)
        let cwd = AppContext.BaseDirectory
        try {
            let execution = await manager.StartAsync("pending", cwd, Empty(), token, mode: ShellMode.Async)
            await child.Waiting.Task.WaitAsync(token)
            let close = manager.CloseAsync()
            await child.Disposing.Task.WaitAsync(token)
            let secondClose = manager.CloseAsync()
            Assert.False(close.IsCompleted)
            Assert.False(secondClose.IsCompleted)
            Assert.False(execution.Done.Task.IsCompleted)
            let _ = await Assert.ThrowsAsync[ObjectDisposedException](() -> manager.StartAsync("not launched", cwd, Empty(), token))
            cleanup.SetResult()
            await Task.WhenAll(close, secondClose).WaitAsync(token)
            Assert.Equal(ShellStatus.Cancelled, manager.Inspect(execution.ShellId).Item2!!.Status)
            Assert.Equal(ShellShutdownKind.AutoCleanup, Assert.Single(manager.Shutdowns()).Reason)
            Assert.False(await manager.StopAsync(execution.ShellId, execution.Id))
            Assert.Single(recording.Requests)
        } finally {
            let _ = cleanup.TrySetResult()
            await manager.CloseAsync().WaitAsync(token)
        }
    }

    @OsFact(TestOs.Unix, "Observes Linux or Darwin process sessions.")
    public async func ShellLeadsUnixSessionAndLinuxOomScoreIsRaised() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let local = Local()
        let path = ShellResolver().Bash(EnvironmentKnobRegistry.Process)
        let command = if OperatingSystem.IsLinux() {
            "IFS= read -r score < /proc/self/oom_score_adj; echo \"$$score\"; /bin/sleep 300"
        } else { "echo ready; /bin/sleep 300" }
        let token = watchdog.Token
        let child = await local.SpawnAsync(ExecutionSpawn.ForShell([]string{path, "--norc", "--noprofile", "-c", command},
            AppContext.BaseDirectory, Empty()), token)
        try {
            using let output = StreamReader(child.StandardOutput, leaveOpen: true)
            let marker = await output.ReadLineAsync(token)
            let pid = child.ProcessId ?? throw InvalidOperationException()
            Assert.Equal(pid, if OperatingSystem.IsMacOS() { MacGetSid(pid) } else { LinuxGetSid(pid) })
            if OperatingSystem.IsLinux() { Assert.True(Int32.Parse(marker!!) >= 500) }
            else { Assert.Equal("ready", marker) }
        } finally { await child.DisposeAsync() }
    }

    @Fact
    public async func MissingCwdNamesTheDirectory() Task {
        let cwd = Path.Combine(AppContext.BaseDirectory, Guid.NewGuid().ToString("N"))
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let failure = await Assert.ThrowsAsync[DirectoryNotFoundException](() ->
            Local().SpawnAsync(ExecutionSpawn.ForShell([]string{ExecutionTests.Dotnet()}, cwd, Empty()), watchdog.Token))
        Assert.Equal("Shell working directory does not exist: $cwd", failure.Message)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_183, []StringSlot{StringSlot("cwd", cwd)}), failure.Message)
    }

    @Fact
    public async func LaunchProbeTimesOutAtFortySecondsAndFailureIsNotCached() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let hung = ShellTestProcess(nil)
        let processes = Queue[ShellTestProcess]()
        processes.Enqueue(hung)
        processes.Enqueue(ShellTestProcess(0, output: "7\n/pshome\n"))
        let recording = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> processes.Dequeue())
        let target = Recorded(recording)
        let resolver = ShellResolver()
        let path = Path.Combine(AppContext.BaseDirectory, "pwsh")
        let pending = resolver.PowerShellAsync(target, path, AppContext.BaseDirectory, Empty(), clock, watchdog.Token)
        await hung.Waiting.Task.WaitAsync(watchdog.Token)
        clock.Advance(TimeSpan.FromSeconds(39))
        Assert.False(pending.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(1))
        let failure = await Assert.ThrowsAsync[PowerShellUnavailableException](() -> pending.WaitAsync(watchdog.Token))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_180), failure.Message)
        Assert.True(hung.Disposing.Task.IsCompletedSuccessfully)
        Assert.Equal([]string{path, "-NoProfile", "-NonInteractive", "-Command", "$$PSVersionTable.PSVersion.Major; $$PSHOME"},
            recording.Requests[0].Argv)
        let install = await resolver.PowerShellAsync(target, path, AppContext.BaseDirectory, Empty(), clock, watchdog.Token)
        Assert.Equal(PowerShellInstallation(path, "/pshome"), install)
        Assert.Equal(2, recording.Requests.Count)
    }

    @Fact
    public async func PrewarmIsBoundedAtFiveSecondsAndDoesNotReplaceLaunchValidation() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let hung = ShellTestProcess(nil)
        let processes = Queue[ShellTestProcess]()
        processes.Enqueue(hung)
        processes.Enqueue(ShellTestProcess(0, output: "7\n/pshome\n"))
        let recording = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> processes.Dequeue())
        let target = Recorded(recording)
        let resolver = ShellResolver()
        let path = Path.Combine(AppContext.BaseDirectory, "pwsh")
        let prewarm = resolver.PrewarmAsync(target, path, AppContext.BaseDirectory, Empty(), clock, watchdog.Token)
        await hung.Waiting.Task.WaitAsync(watchdog.Token)
        clock.Advance(TimeSpan.FromSeconds(4))
        Assert.False(prewarm.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(1))
        Assert.False(await prewarm.WaitAsync(watchdog.Token))
        let install = await resolver.PowerShellAsync(target, path, AppContext.BaseDirectory, Empty(), clock, watchdog.Token)
        Assert.Equal(path, install.Path)
        Assert.Equal(2, recording.Requests.Count)
        Assert.True(await resolver.PrewarmAsync(target, path, AppContext.BaseDirectory, Empty(), clock, watchdog.Token))
        Assert.Equal(2, recording.Requests.Count)
    }

    @Theory
    @InlineData("5\n/legacy\n", 0)
    @InlineData("8\n/pshome\n", 0)
    @InlineData("6\n/pshome\n", 0)
    @InlineData("7.4.1\n/pshome\n", 0)
    @InlineData("seven\n/pshome\n", 0)
    @InlineData("7\n", 0)
    @InlineData("", 0)
    @InlineData("7\n/pshome\nextra\n", 0)
    @InlineData("7\n/pshome\n", 1)
    public async func RejectedProbeFailsAndOnlyVerifiedMajorSevenIsCached(output string, code int32) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let processes = Queue[ShellTestProcess]()
        processes.Enqueue(ShellTestProcess(code, output: output))
        processes.Enqueue(ShellTestProcess(0, output: "7\r\n/pshome\r\n"))
        processes.Enqueue(ShellTestProcess(0, output: "7\n/other\n"))
        let recording = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> processes.Dequeue())
        let router = RecordedRouter(recording)
        let target = BindRecorded(router)
        let resolver = ShellResolver()
        let path = Path.Combine(AppContext.BaseDirectory, "pwsh")
        let failure = await Assert.ThrowsAsync[PowerShellUnavailableException](() ->
            resolver.PowerShellAsync(target, path, AppContext.BaseDirectory, Empty(), TimeProvider.System, token))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_180), failure.Message)
        let install = await resolver.PowerShellAsync(target, path, AppContext.BaseDirectory, Empty(), TimeProvider.System, token)
        Assert.Equal(PowerShellInstallation(path, "/pshome"), install)
        Assert.Same(install, await resolver.PowerShellAsync(BindRecorded(router), path, AppContext.BaseDirectory, Empty(),
            TimeProvider.System, token))
        Assert.Equal(2, recording.Requests.Count)
        let other = await resolver.PowerShellAsync(BindRecorded(router, "other"), path, AppContext.BaseDirectory, Empty(),
            TimeProvider.System, token)
        Assert.Equal("/other", other.Home)
        Assert.Equal(3, recording.Requests.Count)
    }

    @Fact
    public async func ProbeSpawnFailureIsUnavailable() Task {
        let recording = RecordingExecutionTarget(spawnAsync: (_ ExecutionSpawn, _ CancellationToken) ->
            Task.FromException[IExecutionProcess](IOException("No such executable.")))
        let failure = await Assert.ThrowsAsync[PowerShellUnavailableException](() -> ShellResolver().PowerShellAsync(
            Recorded(recording), "/missing/pwsh", AppContext.BaseDirectory, Empty(), TimeProvider.System, CancellationToken.None))
        Assert.IsType[IOException](failure.InnerException)
    }

    @Theory
    @InlineData("\"C:\\Program Files\\PowerShell\\7\"", true, "C:\\Program Files\\PowerShell\\7")
    @InlineData("C:\\Program Files\\PowerShell\\7", true, "C:\\Program Files\\PowerShell\\7")
    @InlineData("\"", true, "\"")
    @InlineData("\"/opt/pwsh\"", false, "\"/opt/pwsh\"")
    public func QuotedWindowsPathEntriesAreUnquoted(entry string, windows bool, expected string) {
        Assert.Equal(expected, ShellResolver.PathEntry(entry, windows))
    }

    @OsFact(TestOs.Windows, "Windows PATH entries may be quoted.")
    public func QuotedWindowsPathEntryResolvesPwsh() {
        using let temp = TestTempDirectory("quoted path")
        let file = temp.ChildPath("pwsh.exe")
        File.WriteAllText(file, "fixture")
        let env = ImmutableArray.Create(KeyValuePair[string, string]("Path", "\"" + temp.Path + "\""))
        Assert.Equal(file, ShellResolver.FindPowerShell(env))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func MissingOrLegacyOnlyPowerShellFailsBeforeSpawn(legacyOnly bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let temp = TestTempDirectory("no-pwsh")
        let token = watchdog.Token
        if legacyOnly {
            // A host with only Windows PowerShell 5.1 must not fall back to it.
            for name in []string{"powershell.exe", "powershell"} {
                let file = temp.ChildPath(name)
                File.WriteAllText(file, "legacy fixture")
                if !OperatingSystem.IsWindows() { File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.UserExecute) }
            }
        }
        let workspace = RecordingExecutionTarget()
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]{["PATH"] = temp.Path}), TimeProvider.System)
        let manager = ShellManager(_ -> Recorded(workspace), ShellResolver(), knobs, TimeProvider.System, ShellKind.PowerShell)
        let failure = await Assert.ThrowsAsync[PowerShellUnavailableException](
            () -> manager.StartAsync("Write-Output ok", temp.Path, Empty(), token, id: "missing").WaitAsync(token))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_180), failure.Message)
        Assert.Empty(workspace.Requests)
        Assert.Equal(ShellStatus.Failed, manager.Inspect("missing").Item2!!.Status)
        await manager.CloseAsync().WaitAsync(token)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func UnconfirmedPowerShellProbeCleanupBlocksShellLaunch(probeFails bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let temp = TestTempDirectory("probe-cleanup")
        let token = watchdog.Token
        let name = if OperatingSystem.IsWindows() { "pwsh.exe" } else { "pwsh" }
        let dirs = []string{temp.ChildPath("first"), temp.ChildPath("second")}
        for dir in dirs {
            let _ = Directory.CreateDirectory(dir)
            let file = Path.Combine(dir, name)
            File.WriteAllText(file, "recording fixture")
            if !OperatingSystem.IsWindows() { File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.UserExecute) }
        }
        let cleanup = IOException("Unconfirmed probe cleanup.")
        let probeError = IOException("Failed probe observation.")
        let probe = ShellTestProcess(0, output: "7\n/pshome\n",
            exitTask: if probeFails { Task.FromException[int32](probeError) } else { nil },
            dispose: () -> Task.FromException(cleanup))
        let workspace = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> probe)
        let router = RecordedRouter(workspace)
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]{
            ["PATH"] = string.Join(Path.PathSeparator, dirs)}), TimeProvider.System)
        let manager = ShellManager(_ -> BindRecorded(router), ShellResolver(), knobs, TimeProvider.System, ShellKind.PowerShell)
        let failure = await Assert.ThrowsAsync[ContainmentCleanupUnconfirmedException](
            () -> manager.StartAsync("Write-Output ok", temp.Path, Empty(), token, id: "probe").WaitAsync(token))
        Assert.Same(cleanup, failure.InnerExceptions[1])
        if probeFails { Assert.Same(probeError, failure.InnerExceptions[0]) }
        Assert.Equal(Path.Combine(dirs[0], name), Assert.Single(workspace.Requests).Argv[0])
        Assert.Same(failure, await Assert.ThrowsAsync[ContainmentCleanupUnconfirmedException](
            () -> manager.CloseAsync().WaitAsync(token)))
        Assert.Same(cleanup, await Assert.ThrowsAsync[IOException](() -> router.CloseAsync().WaitAsync(token)))
    }

    // Required on Windows CI (win-x64 and win-arm64); elsewhere it runs when pwsh 7 is on PATH.
    // Each phase starts a cold pwsh (several seconds on a loaded runner), so each phase has its own
    // watchdog rather than sharing one for the whole test (intergalactive/galaxy#762).
    @SkippableFact
    public async func NativePowerShell7RunsCommandsThroughTheShellManager() Task {
        using let temp = TestTempDirectory("native-pwsh")
        let probe = ShellResolver.ProbeEnvironment(EnvironmentKnobRegistry.Process)
        let path = ShellResolver.FindPowerShell(probe)
        // The manager reuses this verification instead of probing pwsh a second time.
        let resolver = ShellResolver()
        {
            using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
            var available = path != nil
            if available {
                try {
                    let _ = await resolver.PowerShellAsync(Local(), path, AppContext.BaseDirectory, probe,
                        TimeProvider.System, watchdog.Token)
                } catch (PowerShellUnavailableException) when !OperatingSystem.IsWindows() { available = false }
            }
            if !OperatingSystem.IsWindows() { Skip.If(!available, "PowerShell 7 (pwsh) is not on PATH.") }
        }
        Assert.NotNull(path)
        File.WriteAllText(temp.ChildPath("listed.txt"), "")
        let manager = ShellManager(_ -> Local(), resolver, EnvironmentKnobRegistry.Process, TimeProvider.System,
            ShellKind.PowerShell)
        let env = NativeEnvironment()
        let cases = [](string, int32, []string){
            ("Write-Output 'gx-ok'; Get-ChildItem -Name", 0, []string{"gx-ok", "listed.txt"}),
            ("Write-Output \"it’s ‘ordinary’ café\"", 0, []string{"it’s ‘ordinary’ café"}),
            ("Write-Output 'before exit'; exit 3", 3, []string{"before exit"}),
            ("Write-Output 'before throw'; throw 'wrapper café'", 1, []string{"before throw"})}
        try {
            for (command, code, output) in cases {
                using let launching = CancellationTokenSource(TestWatchdog.Timeout)
                let execution = await manager.StartAsync(command, temp.Path, env, launching.Token, id: "native")
                using let running = CancellationTokenSource(TestWatchdog.Timeout)
                await execution.Done.Task.WaitAsync(running.Token)
                let (_, state, lines) = manager.Inspect("native")
                Assert.Equal(code, state!!.ExitCode)
                // Output interleaves stdout and stderr; the thrown message is the only stderr line.
                let error = lines.RemoveAll(line -> line != "wrapper café")
                Assert.Equal(if command.Contains("throw", StringComparison.Ordinal) { 1 } else { 0 }, error.Length)
                Assert.Equal(output, lines.RemoveAll(line -> line == "wrapper café" || line.Length == 0))
            }
        } finally {
            // A fresh bound: an expired case watchdog must not mask that case's failure, and close stays bounded.
            using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(watchdog.Token)
        }
    }

    @Fact
    public async func ClosingShellReapsThreeNestedProcessesOnEveryPlatform() Task {
        let fixture = Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll")
        let argv = []string{ExecutionTests.Dotnet(), fixture, "shell-tree"}
        let clock = ShellEscalationClock()
        using let launch = CancellationTokenSource(TestWatchdog.Timeout)
        let child = await Local().SpawnAsync(ExecutionSpawn.ForShell(argv, AppContext.BaseDirectory, NativeEnvironment(), clock),
            launch.Token)
        var disposal Task? = nil
        try {
            using let running = CancellationTokenSource(TestWatchdog.Timeout)
            let pids = await ReadTreePidsAsync(child, running.Token)
            using let root = Process.GetProcessById(pids[0])
            using let middle = Process.GetProcessById(pids[1])
            using let descendant = Process.GetProcessById(pids[2])
            Assert.False(root.HasExited)
            Assert.False(middle.HasExited)
            Assert.False(descendant.HasExited)
            using let stopping = CancellationTokenSource(TestWatchdog.Timeout)
            let draining = child.DisposeAsync().AsTask()
            disposal = draining
            if !OperatingSystem.IsWindows() {
                await clock.NextPollAsync(stopping.Token)
                clock.Advance(TimeSpan.FromMilliseconds(4999))
                Assert.False(root.HasExited)
                Assert.False(middle.HasExited)
                Assert.False(descendant.HasExited)
                clock.Advance(TimeSpan.FromMilliseconds(1))
            }
            await clock.DriveUntilAsync(draining, stopping.Token)
            for member in []Process{root, middle, descendant} { await member.WaitForExitAsync(stopping.Token) }
        } finally {
            using let cleanup = CancellationTokenSource(TestWatchdog.Timeout)
            let pending = disposal ?? child.DisposeAsync().AsTask()
            if !OperatingSystem.IsWindows() && disposal == nil {
                using let next = CancellationTokenSource.CreateLinkedTokenSource(cleanup.Token)
                let first = await Task.WhenAny(pending, clock.NextPollAsync(next.Token)).WaitAsync(cleanup.Token)
                if first != pending { clock.Advance(TimeSpan.FromSeconds(5)) }
                else { next.Cancel() }
            }
            await clock.DriveUntilAsync(pending, cleanup.Token)
        }
    }

    shared {
        internal async func ReadTreePidsAsync(child IExecutionProcess, token CancellationToken) Task[[]int32] {
            using let output = StreamReader(child.StandardOutput, leaveOpen: true)
            let pids = []int32{0, 0, 0}
            for index in 0 ... pids.Length {
                let line = await output.ReadLineAsync(token)
                if !Int32.TryParse(line, out let pid) || pid <= 1 {
                    using let errors = StreamReader(child.StandardError, leaveOpen: true)
                    let diagnostic = if line == nil { await errors.ReadToEndAsync(token) } else { line }
                    throw InvalidOperationException("The shell fixture did not report PID ${index + 1}: $diagnostic")
                }
                pids[index] = pid
            }
            return pids
        }

        internal func Manager(target BoundExecutionTarget, clock TimeProvider) ShellManager ->
            ShellManager(_ -> target, ShellResolver(), EnvironmentKnobRegistry.Process, clock, ShellKind.Bash)

        internal func Local() BoundExecutionTarget ->
            ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionTests.LocalLaunchers()).Bind(ExecutionPlacement.Workspace)

        internal func Recorded(target RecordingExecutionTarget) BoundExecutionTarget -> BindRecorded(RecordedRouter(target))

        private func RecordedRouter(target RecordingExecutionTarget) ExecutionRouter {
            let registry = SeamRegistry()
            let hooks = ExecutionSessionHooks()
            registry.SessionConstruction.Register(hooks)
            registry.SessionControl.Register(hooks)
            registry.NativeSessionExecution.Register(hooks)
            registry.MethodInvocation.Register(hooks)
            registry.LifecycleProvider.Register(hooks)
            registry.ExecutionTargets.Register(target)
            registry.Build()
            return ExecutionRouter(registry, ExecutionLaunchers())
        }

        private func BindRecorded(router ExecutionRouter, container string = "test") BoundExecutionTarget ->
            router.Bind(ExecutionPlacement.Workspace,
                ExecutionTargetDescriptor("container", "test-engine", container, workdir: "/work"))

        internal func Empty() ImmutableArray[KeyValuePair[string, string]] -> ImmutableArray[KeyValuePair[string, string]].Empty

        internal func NativeEnvironment() ImmutableArray[KeyValuePair[string, string]] {
            if OperatingSystem.IsWindows() { return WindowsEnvironment() }
            let result = ImmutableArray.CreateBuilder[KeyValuePair[string, string]]()
            for name in []string{"PATH", "HOME", "TMPDIR"} {
                if let value = Environment.GetEnvironmentVariable(name) { result.Add(KeyValuePair[string, string](name, value)) }
            }
            return result.ToImmutable()
        }

        private func WindowsEnvironment() ImmutableArray[KeyValuePair[string, string]] {
            let result = ImmutableArray.CreateBuilder[KeyValuePair[string, string]]()
            for name in []string{"SystemRoot", "PROCESSOR_ARCHITECTURE", "TEMP", "TMP", "PATH"} {
                if let value = Environment.GetEnvironmentVariable(name) { result.Add(KeyValuePair[string, string](name, value)) }
            }
            return result.ToImmutable()
        }

        @DllImport("libc", EntryPoint: "getsid")
        private func LinuxGetSid(pid int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getsid")
        private func MacGetSid(pid int32) int32;
    }
}

internal sealed class ShellTestProcess(code int32?, cleanup Task? = nil, dispose Func[Task]? = nil,
                                    output string? = nil, outputStream Stream? = nil, exitTask Task[int32]? = nil) : IExecutionProcess {
    internal let Waiting TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Disposing TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private let exit TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
    public prop StandardInput Stream -> Stream.Null
    public prop StandardOutput Stream -> outputStream ??
        (if output == nil { Stream.Null } else { MemoryStream(Encoding.UTF8.GetBytes(output)) })
    public prop StandardError Stream -> Stream.Null
    public func WaitForExitAsync(token CancellationToken) Task[int32] {
        let _ = Waiting.TrySetResult()
        return exitTask ?? (if let status = code { Task.FromResult(status) } else { exit.Task.WaitAsync(token) })
    }

    internal sealed class ShellReadUntilDisposed(text string? = nil) : MemoryStream {
        internal let Reading TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Released TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        private var sent bool

        public override func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] {
            let _ = Reading.TrySetResult()
            if text != nil && !sent {
                sent = true
                return BufferedReadAsync(buffer, text!!)
            }
            return ValueTask[int32](Released.Task)
        }

        private async func BufferedReadAsync(buffer Memory[uint8], value string) ValueTask[int32] {
            await Released.Task
            let bytes = Encoding.UTF8.GetBytes(value)
            bytes.AsMemory().CopyTo(buffer)
            return bytes.Length
        }

        protected override func Dispose(disposing bool) {
            base.Dispose(disposing)
            if disposing { let _ = Released.TrySetResult(0) }
        }
    }

    public func KillTreeAsync() Task -> Task.CompletedTask
    public func DisposeAsync() ValueTask {
        let _ = Disposing.TrySetResult()
        return ValueTask(dispose?.Invoke() ?? cleanup ?? Task.CompletedTask)
    }
}

internal sealed class ShellDrainClock(watched TimeSpan? = nil) : TimeProvider {
    private let inner ManualTimeProvider = ManualTimeProvider()
    internal let Armed TaskCompletionSource[TimeSpan] = TaskCompletionSource[TimeSpan](TaskCreationOptions.RunContinuationsAsynchronously)

    internal func Advance(delta TimeSpan) -> inner.Advance(delta)
    public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
    public override func GetTimestamp() int64 -> inner.GetTimestamp()
    public override prop TimestampFrequency int64 { get -> inner.TimestampFrequency }

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let timer = inner.CreateTimer(callback, state, dueTime, period)
        if dueTime == (watched ?? ShellManager.DrainGrace) { let _ = Armed.TrySetResult(dueTime) }
        return timer
    }

}

internal sealed class ShellEscalationClock(driveOutputGrace bool = false) : TimeProvider {
    private let inner ManualTimeProvider = ManualTimeProvider()
    private let polls Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()
    internal func Advance(delta TimeSpan) -> inner.Advance(delta)
    public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
    public override func GetTimestamp() int64 -> inner.GetTimestamp()
    public override prop TimestampFrequency int64 { get -> inner.TimestampFrequency }

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let timer = inner.CreateTimer(callback, state, dueTime, period)
        if dueTime == TimeSpan.FromMilliseconds(10) || dueTime == TimeSpan.FromMilliseconds(20) ||
           (driveOutputGrace && dueTime == ShellManager.DrainGrace) { let _ = polls.Writer.TryWrite(dueTime) }
        return timer
    }

    internal func NextPollAsync(token CancellationToken) Task[TimeSpan] -> polls.Reader.ReadAsync(token).AsTask()

    internal async func DriveUntilAsync(done Task, token CancellationToken) Task {
        while !done.IsCompleted {
            using let next = CancellationTokenSource.CreateLinkedTokenSource(token)
            let poll = NextPollAsync(next.Token)
            let result = await Task.WhenAny(done, poll).WaitAsync(token)
            if result == done {
                next.Cancel()
                break
            }
            Advance(await poll)
        }
        await done
    }
}
