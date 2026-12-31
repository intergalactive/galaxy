package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Network
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Tests.Protocol
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Conformance.Patterns
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import BuiltinToolDescriptor = Galaxy.Runtime.Tools.BuiltinToolDescriptor
import ToolDispatchInventory = Galaxy.Runtime.Tools.ToolDispatchInventory
import ToolExecutionEnvelope = Galaxy.Runtime.Tools.ToolExecutionEnvelope
import ToolMetadata = Galaxy.Runtime.Tools.ToolMetadata
import ToolMetadataEntry = Galaxy.Runtime.Tools.ToolMetadataEntry
import ToolPhaseBatch = Galaxy.Runtime.Tools.ToolPhaseBatch
import ToolPhaseCall = Galaxy.Runtime.Tools.ToolCall
import ToolPhaseEvent = Galaxy.Runtime.Tools.ToolPhaseEvent
import ToolPhaseFunctionInput = Galaxy.Runtime.Tools.FunctionInput
import ToolPhaseSequencer = Galaxy.Runtime.Tools.ToolPhaseSequencer
import ToolResultImagePolicy = Galaxy.Runtime.Tools.ToolResultImagePolicy
import ToolResultPostProcessing = Galaxy.Runtime.Tools.ToolResultPostProcessing
import SessionToolInvoker = Galaxy.Runtime.Tools.SessionToolInvoker
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Net
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class TurnLoopDriverTests {
    @Theory
    @InlineData(112, false)
    @InlineData(219, false)
    @InlineData(308, true)
    @InlineData(517, true)
    public async func ToolPhaseOrdersPermutedCompletionsAndInterruption(seed int32, abort bool) Task {
        let watchdog = TestWatchdog.Timeout
        let order = []int32{0, 1, 2, 3}
        Random(seed).Shuffle(order.AsSpan())
        let done = order.Select(_ -> TaskCompletionSource[TurnToolEffect](TaskCreationOptions.RunContinuationsAsynchronously)).ToArray()
        let permission = TaskCompletionSource[TurnToolEffect](TaskCreationOptions.RunContinuationsAsynchronously)
        let started = Channel.CreateUnbounded[int32]()
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture(nil),
            invokeTool: (_ TurnAttemptContext, call TurnToolCall, _ SessionEventCore.RunWriter, token CancellationToken) -> {
                let slot = JsonElement.Parse(call.Input).GetProperty("slot").GetInt32()
                let _ = started.Writer.TryWrite(slot)
                return (if slot < done.Length { done[slot] } else { permission }).Task.WaitAsync(watchdog, token)
            })
        using let events = rig.Events.SubscribeBroadcast()
        using let run = rig.Cancellation.BeginRun()
        let count = if abort { 6 } else { 4 }
        let calls = Enumerable.Range(0, count).Select(slot ->
            ToolCall(if slot < done.Length { "done-$slot" } else { "parked" },
                FunctionInput("fixture", "{\"slot\":$slot}"))).ToArray()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("tool_calls", reasoning: "phase reasoning", calls: calls, useToolNames: true), Response("stop", "done")
        })
        let pending = rig.Driver.RunAsync(Work(model), run)
        for slot in 0 ... count { Assert.Equal(slot, await started.Reader.ReadAsync().AsTask().WaitAsync(watchdog)) }
        for slot in order {
            done[slot].SetResult(TurnToolEffect("result-$slot", TurnToolResult.Success,
                JsonElement.Parse("[{\"content\":\"context-$slot\",\"source\":\"fixture\"}]")))
            let complete = await ObserveToolCompletionAsync(events, watchdog)
            Assert.Equal("done-$slot", complete.Snapshot().Data.GetProperty("toolCallId").GetString())
            Assert.Contains(rig.Events.ReadConversation().ChatMessages, message ->
                message.Role == MessageRole.Tool && (message.Content as TextContent)?.Value == "result-$slot")
        }
        if abort {
            rig.Clock.Advance(TimeSpan.FromMilliseconds(112))
            await rig.Events.CommitAbortAsync("user_abort", () -> true, () -> {
                let _ = rig.Cancellation.AbortUserWorkAsync("user_abort", true)
            }, CancellationToken.None, () -> true).WaitAsync(watchdog)
            let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(watchdog))
            Assert.IsType[FailedRun.AbortedRun](failed.Failure)
            Assert.Equal("user_abort", failed.Outcome.TerminalReason)
        } else { Assert.IsType[RunResult.Completed](await pending.WaitAsync(watchdog)) }
        let records = rig.Events.Read(nil, 100)
        let starts = records.Where(row -> row.Type == "tool.execution_start").ToArray()
        let completes = records.Where(row -> row.Type == "tool.execution_complete").ToArray()
        Assert.Equal(count, starts.Length)
        Assert.Equal(count, completes.Length)
        Assert.True(starts.Last().Ordinal < completes.First().Ordinal)
        let injections = records.Where(row -> row.Type == "session.context_message").ToArray()
        let interrupts = rig.AbortDiagnostics.Where(entry -> entry.Item1 == "tool phase interrupted")
        let interrupted = "The execution of this tool, or a previous tool was interrupted."
        if abort {
            Assert.Empty(injections)
            let payload = Assert.Single(interrupts).Item2
            Assert.Equal("tool_call", payload.GetProperty("activity").GetString())
            Assert.Equal(112L, payload.GetProperty("elapsedMs").GetInt64())
            Assert.Equal[string]([]string{"parked", "parked"}, payload.GetProperty("toolCallIds")
                .EnumerateArray().Select(value -> value.GetString()!!))
            Assert.Equal[string]([]string{"fixture", "fixture"}, payload.GetProperty("toolNames")
                .EnumerateArray().Select(value -> value.GetString()!!))
            let report = Assert.Single(records, event -> event.Type == "abort")
            let notice = Assert.Single(rig.Events.TailEphemeral(), event -> event.Type == "session.info" &&
                event.Snapshot().Data.GetProperty("infoType").ValueEquals("cancellation"))
            let end = Assert.Single(records, event -> event.Type == "assistant.turn_end")
            Assert.True(completes[3].Ordinal < report.Ordinal && report.Ordinal < notice.Ordinal &&
                notice.Ordinal < completes[4].Ordinal && completes[5].Ordinal < end.Ordinal)
            for completion in completes.Skip(4) {
                Assert.Equal(interrupted, completion.Snapshot().Data.GetProperty("error").GetProperty("message").GetString())
            }
            Assert.DoesNotContain(records, event -> event.Type == "session.completion_receipt")
        } else {
            Assert.Empty(interrupts)
            Assert.Equal[string](order.Select(slot -> "context-$slot"),
                injections.Select(row -> row.Snapshot().Data.GetProperty("content").GetString()!!))
            Assert.True(completes.Last().Ordinal < injections.First().Ordinal)
        }
        let history = rig.Events.ReadPersistedConversation().ChatMessages
        let assistant = Assert.Single(history, message -> message.ToolCalls != nil)
        Assert.Equal(if abort { nil } else { "phase reasoning" }, assistant.ReasoningText)
        let finished = Enumerable.Range(0, 4).Select(slot -> "result-$slot")
        Assert.Equal[string](if abort { finished.Concat([]string{interrupted, interrupted}) } else { finished },
            history.Where(message -> message.Role == MessageRole.Tool).Select(message -> (message.Content as TextContent)!!.Value))
    }

    @Fact
    public async func ToolPhaseAbortReapsTheShellTreeAndRetainsCompletedSibling() Task {
        let windows = OperatingSystem.IsWindows()
        let name = if windows { "powershell" } else { "bash" }
        let clock = ShellEscalationClock(driveOutputGrace: true)
        let resolver = ShellResolver()
        // The cold pwsh probe polls for exit. Verify it before using the manual clock for teardown.
        if windows { await ShellEnvironmentTests.VerifyPowerShellAsync(resolver) }
        let shells = ShellManager(_ -> ShellManagerTests.Local(), resolver, EnvironmentKnobRegistry.Process, clock,
            if windows { ShellKind.PowerShell } else { ShellKind.Bash })
        let output = Channel.CreateUnbounded[string]()
        let outputGate = Object()
        let stdout = StringBuilder()
        let errors = StringBuilder()
        let dotnet = ExecutionTests.Dotnet()
        let fixture = Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll")
        let command = if windows {
            WindowsShellTreeCommand(dotnet, fixture)
        } else {
            "'" + dotnet.Replace("'", "'\\''") + "' '" + fixture.Replace("'", "'\\''") + "' shell-tree"
        }
        let diagnostics = () -> {
            let (_, state, _) = shells.Inspect("tree")
            lock outputGate {
                return "Shell status: ${state?.Status}; shell PID: ${state?.Pid}" +
                    "\nCommand:\n$command\nStdout:\n$stdout\nStderr:\n$errors"
            }
        }
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture(nil, name),
            invokeTool: async (_ TurnAttemptContext, call TurnToolCall, _ SessionEventCore.RunWriter, token CancellationToken) -> {
                if call.Id == "sibling" { return TurnToolEffect("sibling result", TurnToolResult.Success) }
                try {
                    let execution = shells.RunCommandAsync(command, AppContext.BaseDirectory, ShellManagerTests.NativeEnvironment(),
                        TimeSpan.FromMinutes(10), token, id: "tree", output: chunk -> {
                            lock outputGate {
                                let buffer = if chunk.Stream == ShellStream.Stdout { stdout } else { errors }
                                let _ = buffer.Append(chunk.Text)
                            }
                            if chunk.Stream == ShellStream.Stdout { let _ = output.Writer.TryWrite(chunk.Text) }
                        })
                    let result = await execution.WaitAsync(watchdog.Token)
                    let _ = output.Writer.TryComplete(InvalidOperationException(
                        "The shell stopped before abort (outcome ${result.Outcome}, code ${result.Execution?.State.ExitCode}).\n${diagnostics()}"))
                    return TurnToolEffect("unexpected natural exit", TurnToolResult.Success)
                } catch (error Exception) {
                    let _ = output.Writer.TryComplete(error)
                    rethrow
                }
            })
        using let events = rig.Events.SubscribeBroadcast()
        using let run = rig.Cancellation.BeginRun()
        let arguments = JsonSerializer.Serialize(Dictionary[string, string]{["command"] = command})
        let calls = []ToolCall{ToolCall("tree", FunctionInput(name, arguments)), ToolCall("sibling", FunctionInput("fixture", "{}"))}
        let model = ScriptedModelClient(rig.Clock, []ModelScript{Response("tool_calls", calls: calls, useToolNames: true)})
        let pending = rig.Driver.RunAsync(Work(model), run)
        let members = List[Process]()
        try {
            try {
                for _ in 0 ... 3 {
                    let line = await output.Reader.ReadAsync(watchdog.Token)
                    members.Add(Process.GetProcessById(int32.Parse(line.Trim())))
                }
            } catch (error OperationCanceledException) when watchdog.IsCancellationRequested {
                throw TimeoutException("Timed out waiting for shell tree readiness (${members.Count}/3 PIDs).\n${diagnostics()}", error)
            }
            Assert.All(members, member -> Assert.False(member.HasExited))
            let sibling = await ObserveToolCompletionAsync(events, TestWatchdog.Timeout)
            Assert.Equal("sibling", sibling.Snapshot().Data.GetProperty("toolCallId").GetString())
            await rig.Cancellation.AbortAsync().WaitAsync(watchdog.Token)
            await clock.DriveUntilAsync(pending, watchdog.Token)
            let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(watchdog.Token))
            Assert.IsType[FailedRun.AbortedRun](failed.Failure)
            Assert.Equal(ShellStatus.Cancelled, Assert.Single(shells.List()).State!!.Status)
            for member in members { await member.WaitForExitAsync(watchdog.Token) }
            Assert.Single(rig.Events.Read(nil, 100).Where(row -> row.Type == "tool.execution_complete"))
            let interruption = Assert.Single(rig.AbortDiagnostics.Where(entry -> entry.Item1 == "tool phase interrupted")).Item2
            Assert.Equal("tree", interruption.GetProperty("toolCallIds")[0].GetString())
            Assert.Equal(name, interruption.GetProperty("toolNames")[0].GetString())
        } finally {
            for member in members { member.Dispose() }
            using let cleanup = CancellationTokenSource(TestWatchdog.Timeout)
            await clock.DriveUntilAsync(shells.CloseAsync(), cleanup.Token)
        }
    }

    private func WindowsShellTreeCommand(dotnet string, fixture string) string {
        // The fixture requires EOF before emitting any PIDs. Do not rely on pwsh's native
        // command processor to forward Galaxy's closed stdin or the descendants' stdout.
        return "$$start = [Diagnostics.ProcessStartInfo]::new('" + dotnet.Replace("'", "''") + "'); " +
            "$$start.UseShellExecute = $$false; $$start.CreateNoWindow = $$true; " +
            "$$start.RedirectStandardInput = $$true; $$start.RedirectStandardOutput = $$true; " +
            "$$start.ArgumentList.Add('" + fixture.Replace("'", "''") + "'); $$start.ArgumentList.Add('shell-tree'); " +
            "$$child = [Diagnostics.Process]::Start($$start); try { $$child.StandardInput.Close(); " +
            "while ($$null -ne ($$line = $$child.StandardOutput.ReadLine())) { [Console]::WriteLine($$line) }; " +
            "$$child.WaitForExit(); if ($$child.ExitCode -ne 0) { throw \"Tree fixture exited: $$($$child.ExitCode)\" } " +
            "} finally { $$child.Dispose() }"
    }

    private async func ObserveToolCompletionAsync(events ChannelReader[RecordedSessionEvent],
                                                  timeout TimeSpan) Task[RecordedSessionEvent] {
        using let watchdog = CancellationTokenSource(timeout)
        for {
            let record = await events.ReadAsync(watchdog.Token)
            if record.Type == "tool.execution_complete" { return record }
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    public async func ProductionToolPhasePairsByCallOrderAndInjectsByCompletionOrder(rejected bool, abort bool) Task {
        let started = Channel.CreateUnbounded[string]()
        let first = TaskCompletionSource[TurnToolEffect](TaskCreationOptions.RunContinuationsAsynchronously)
        let second = TaskCompletionSource[TurnToolEffect](TaskCreationOptions.RunContinuationsAsynchronously)
        var captures = 0
        using let rig = Rig(promptInputs: (_, _, _) -> {
            captures++
            return PhaseCapture("claude-fixture")
        },
            invokeTool: (_ TurnAttemptContext, call TurnToolCall, _ SessionEventCore.RunWriter, token CancellationToken) -> {
                let _ = started.Writer.TryWrite(call.Id)
                return (if call.Id == "first" { first.Task } else { second.Task }).WaitAsync(token)
            })
        using let seen = rig.Events.SubscribeBroadcast()
        using let run = rig.Cancellation.BeginRun()
        let invalid = ToolCall("invalid", FunctionInput("fixture", "{}"))
        let response = Response("tool_calls", calls: []ToolCall{
            ToolCall("first", FunctionInput("fixture", "{}")), invalid,
            ToolCall("second", FunctionInput("fixture", "{}"))}, useToolNames: true)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            response with { Response = response.Response!! with {
                RunnableTools = response.Response!!.RunnableTools.Where(call -> call.Id != invalid.Id).ToArray(),
                ToolFailures = []CanonicalMessage{CanonicalMessage(MessageRole.Tool, TextContent("precomputed"),
                    ToolCallId: invalid.Id)}
            } },
            Response("stop", "done")
        })
        let pending = rig.Driver.RunAsync(Work(model), run)
        Assert.Equal("first", await started.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout))
        Assert.Equal("second", await started.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout))
        second.SetResult(TurnToolEffect("second result", TurnToolResult.Success,
            JsonElement.Parse("[{\"content\":\"second context\",\"source\":\"fixture-second\"}]")))
        for {
            let record = await seen.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
            if record.Type == "tool.execution_complete" &&
                ProjectionField.Text(record.Snapshot().Data, "toolCallId") == "second" { break }
        }
        let during = rig.Events.ReadConversation().ChatMessages
        Assert.Equal[string]([]string{"invalid", "second"}, during.Where(message -> message.Role == MessageRole.Tool)
            .Select(message -> message.ToolCallId!!))
        Assert.DoesNotContain(during, message -> message.Source?.Kind == "fixture-second")
        if abort {
            let beforeAbort = captures
            await rig.Cancellation.AbortAsync().WaitAsync(TestWatchdog.Timeout)
            let interrupted = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
            Assert.IsType[FailedRun.AbortedRun](interrupted.Failure)
            Assert.Single(model.Calls)
            Assert.Equal(beforeAbort, captures)
            let retained = rig.Events.ReadPersistedConversation().ChatMessages
            Assert.Equal[string]([]string{"invalid", "second"}, retained.Where(message -> message.Role == MessageRole.Tool)
                .Select(message -> message.ToolCallId!!))
            Assert.DoesNotContain(rig.Events.Read(nil, 100), row -> row.Type == "session.context_message")
            return
        }
        first.SetResult(TurnToolEffect("first result", if rejected { TurnToolResult.Rejected } else { TurnToolResult.Success },
            JsonElement.Parse("[{\"content\":\"first context\",\"source\":\"fixture-first\"}]")))
        let completed = Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal(rejected, completed.Flags.UserHalted)
        Assert.Equal(if rejected { 1 } else { 2 }, model.Calls.Length)
        let records = rig.Events.Read(nil, 100)
        Assert.Equal[string]([]string{"invalid", "second", "first"},
            records.Where(row -> row.Type == "tool.execution_complete").Select(row ->
                ProjectionField.Text(row.Snapshot().Data, "toolCallId")!!))
        Assert.Equal[string]([]string{"fixture-second", "fixture-first"},
            records.Where(row -> row.Type == "session.context_message").Select(row ->
                ProjectionField.Text(row.Snapshot().Data, "source")!!))
        let history = rig.Events.ReadPersistedConversation().ChatMessages
        Assert.Equal[string]([]string{"first", "invalid", "second"}, history.Where(message -> message.Role == MessageRole.Tool)
            .Select(message -> message.ToolCallId!!))
        Assert.Equal[string]([]string{"first result", "precomputed", "second result", "second context", "first context"},
            history.SkipWhile(message -> message.Role != MessageRole.Tool).Take(5)
                .Select(message -> (message.Content as TextContent)!!.Value))
    }

    @Fact
    public async func ProductionToolPhaseDrainsAcceptedReceiptsOnAbort() Task {
        let started = Channel.CreateUnbounded[string]()
        let first = TaskCompletionSource[TurnToolEffect]()
        let queued = TaskCompletionSource[TurnToolEffect]()
        let late = TaskCompletionSource[TurnToolEffect]()
        var captures = 0
        using let rig = Rig(promptInputs: (_, _, _) -> {
            captures++
            return PhaseCapture("claude-fixture")
        }, invokeTool: (_ TurnAttemptContext, call TurnToolCall, _ SessionEventCore.RunWriter, _ CancellationToken) -> {
            let _ = started.Writer.TryWrite(call.Id)
            return switch call.Id {
                case "first": first.Task
                case "queued": queued.Task
                default: late.Task
            }
        })
        let publishing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim(false)
        rig.Events.BeforeEventCommitForTest = kind -> {
            if kind == "tool.execution_complete" && publishing.TrySetResult() {
                Assert.True(release.Wait(TestWatchdog.Timeout))
            }
        }
        using let run = rig.Cancellation.BeginRun()
        let calls = []string{"first", "queued", "late"}.Select(id -> ToolCall(id, FunctionInput("fixture", "{}"))).ToArray()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{Response("tool_calls", calls: calls, useToolNames: true)})
        let pending = rig.Driver.RunAsync(Work(model), run)
        for id in []string{"first", "queued", "late"} {
            Assert.Equal(id, await started.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout))
        }
        let beforeAbort = captures
        let firstPublication = Task.Run(() -> first.SetResult(TurnToolEffect("first result", TurnToolResult.Success)))
        try {
            await publishing.Task.WaitAsync(TestWatchdog.Timeout)
            // The inline completion joins the queue while the first receipt is still being recorded.
            await Task.Run(() -> queued.SetResult(TurnToolEffect("queued result", TurnToolResult.Success,
                JsonElement.Parse("[{\"content\":\"skip this context\",\"source\":\"fixture\"}]")))).WaitAsync(TestWatchdog.Timeout)
            await rig.Cancellation.AbortAsync().WaitAsync(TestWatchdog.Timeout)
        } finally {
            late.SetResult(TurnToolEffect("late result", TurnToolResult.Success))
            release.Set()
        }
        await firstPublication.WaitAsync(TestWatchdog.Timeout)
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.IsType[FailedRun.AbortedRun](failed.Failure)
        Assert.Single(model.Calls)
        Assert.Equal(beforeAbort, captures)
        let recorded = rig.Events.Read(nil, 100)
        Assert.Equal[string]([]string{"first", "queued"}, recorded.Where(row -> row.Type == "tool.execution_complete")
            .Select(row -> row.Snapshot().Data.GetProperty("toolCallId").GetString()!!))
        Assert.DoesNotContain(recorded, row -> row.Type == "session.context_message")
        Assert.Equal[string]([]string{"first result", "queued result"},
            rig.Events.ReadPersistedConversation().ChatMessages.Where(message -> message.Role == MessageRole.Tool)
                .Select(message -> Assert.IsType[TextContent](message.Content).Value))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func AbortBeforeToolPhaseDrainsOnlyPrecomputedOutcomesForCommittedStarts(phase bool, partial bool) Task {
        var captures = 0
        let invoke Func[TurnAttemptContext, TurnToolCall, SessionEventCore.RunWriter, CancellationToken, Task[TurnToolEffect]]? =
            if phase { (_, _, _, _) -> throw InvalidOperationException("Abort must not dispatch executable calls.") } else { nil }
        using let rig = Rig(promptInputs: (_, _, _) -> {
            captures++
            return PhaseCapture("claude-fixture")
        }, invokeTool: invoke)
        let first = ToolCall("same", FunctionInput("fixture", "{}"))
        let pendingCall = ToolCall("pending", FunctionInput("fixture", "{}"))
        let second = ToolCall("same", FunctionInput("fixture", "{}"))
        let script = Response("tool_calls", calls: []ToolCall{first, pendingCall}, useToolNames: true)
        let head = script.Response!!
        let tail = Response("tool_calls", calls: []ToolCall{second}, useToolNames: true).Response!!
        let response = head with {
            Completion = head.Completion with { Choices = head.Completion.Choices.Concat(tail.Completion.Choices).ToArray() },
            AssistantEvents = head.AssistantEvents.Concat(tail.AssistantEvents).ToArray(),
            RunnableTools = []ToolCall{pendingCall},
            ToolFailures = []CanonicalMessage{
                CanonicalMessage(MessageRole.Tool, TextContent("second invalid"), ToolCallId: second.Id, PairedCall: second),
                CanonicalMessage(MessageRole.Tool, TextContent("first invalid"), ToolCallId: first.Id, PairedCall: first)}
        }
        let model = ScriptedModelClient(rig.Clock, []ModelScript{script with { Response = response }})
        var capturesAtAbort = 0
        let abort Action = () -> {
            capturesAtAbort = captures
            rig.Cancellation.AbortAsync().GetAwaiter().GetResult()
        }
        var assistants = 0
        if partial {
            rig.Events.BeforeEventCommitForTest = kind -> {
                if kind == "assistant.message" && ++assistants == 2 { abort() }
            }
        } else {
            rig.Driver.BeforeFinishAttemptForTest = _ -> {
                Assert.DoesNotContain(rig.Events.Read(nil, 100), row -> row.Type == "tool.execution_complete")
                abort()
            }
        }
        using let run = rig.Cancellation.BeginRun()
        let work = Work(model) with { FinishAttempt = (_, attempt) -> Task.FromResult(attempt) }
        let result = await rig.Driver.RunAsync(work, run).WaitAsync(TestWatchdog.Timeout)
        Assert.IsType[FailedRun.AbortedRun](Assert.IsType[RunResult.Failed](result).Failure)
        Assert.Single(model.Calls)
        Assert.Equal(capturesAtAbort, captures)
        let rows = rig.Events.Read(nil, 100)
        Assert.Equal(if partial { 2 } else { 3 }, rows.Count(row -> row.Type == "tool.execution_start"))
        let receipts = rows.Where(row -> row.Type == "tool.execution_complete").Select(row -> row.Snapshot().Data).ToArray()
        let expected = if partial { []string{"first invalid"} } else { []string{"second invalid", "first invalid"} }
        Assert.Equal[string](expected, receipts.Select(data -> data.GetProperty("error").GetProperty("message").GetString()!!))
        Assert.All(receipts, data -> Assert.Equal("same", data.GetProperty("toolCallId").GetString()))
        Assert.DoesNotContain(rows, row -> row.Type == "session.context_message")
    }

    @Fact
    public async func ProductionToolPhasePairsCallerBearingAndDirectResultsWithTheSameId() Task {
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture("claude-fixture"),
            invokeTool: async (_ TurnAttemptContext, call TurnToolCall, writer SessionEventCore.RunWriter, _ CancellationToken) -> {
                if call.Caller != nil {
                    let _ = await writer.EmitAsync(EventEmission("tool.execution_complete", JsonElement.Parse(
                        "{\"toolCallId\":\"same\",\"programToolCallId\":\"p\",\"success\":true,\"result\":{\"content\":\"child output\"}}")))
                }
                return TurnToolEffect(if call.Caller == nil { "direct result" } else { "caller result" }, TurnToolResult.Success)
            })
        using let run = rig.Cancellation.BeginRun()
        let calls = []ToolCall{ToolCall("same", FunctionInput("fixture", "{}"), ProgramCaller("p")),
            ToolCall("same", FunctionInput("fixture", "{}"))}
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("tool_calls", calls: calls, useToolNames: true), Response("stop", "done")
        })
        let done = await rig.Driver.RunAsync(Work(model) with { FinishAttempt = (context, result) -> {
            if result.Outcome is AttemptOutcome.ToolCallsReady {
                let buffer = System.Buffers.ArrayBufferWriter[uint8]()
                using let writer = Utf8JsonWriter(buffer)
                context.Conversation!!.WriteModelMessages(writer)
                writer.Flush()
                let tools = JsonElement.Parse(buffer.WrittenSpan).EnumerateArray()
                    .Where(item -> ProjectionField.Text(item, "role") == "tool").ToArray()
                Assert.Equal[string]([]string{"caller result", "direct result"},
                    tools.Select(tool -> ProjectionField.Text(tool, "content")!!))
                Assert.Equal("p", tools[0].GetProperty("responses_caller").GetProperty("callerId").GetString())
                Assert.False(tools[1].TryGetProperty("responses_caller", out _))
            }
            return Task.FromResult(result)
        } }, run).WaitAsync(TestWatchdog.Timeout)
        Assert.IsType[RunResult.Completed](done)
        Assert.Equal(2, model.Calls.Length)
        let recorded = rig.Events.Read(nil, 100).Select(row -> row.Snapshot()).ToArray()
        let receipts = recorded.Where(row -> row.Type == "tool.execution_complete").Select(row -> row.Data).ToArray()
        let root = Assert.Single(receipts.Where(data -> data.TryGetProperty("responses_caller", out _)))
        Assert.False(root.TryGetProperty("programToolCallId", out _))
        Assert.Equal("p", Assert.Single(receipts.Where(data -> data.TryGetProperty("programToolCallId", out _)))
            .GetProperty("programToolCallId").GetString())
        let messages = ConversationReducer.Replay(recorded).ChatMessages
        let paired = Assert.Single(messages.Where(message -> message.ToolCalls?.Count > 0)).ToolCalls!!
        let results = messages.Where(message -> message.Role == MessageRole.Tool).ToArray()
        Assert.Equal(2, results.Length)
        Assert.Same(paired[0], results[0].PairedCall)
        Assert.Equal("p", results[0].Caller?.CallerId)
        Assert.Same(paired[1], results[1].PairedCall)
        Assert.Null(results[1].Caller)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func AnthropicToolPhaseValidatesAndRepairsStreamedArguments(flag bool, invalid bool) Task {
        let raw = if invalid { "{\"items\":\"{}\"}" } else { "{\"items\":\"[1,2]\"}" }
        let modelId = "claude-sonnet-4-5"
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let clock = ManualTimeProvider()
        using let engine = process.OpenEngine(LaunchConfiguration(offline: true, offlineAllowedHosts: []string{"api.anthropic.com"}),
            clock: clock, knobs: EmptyKnobs(clock))
        let options = JsonElement.Parse("{\"model\":\"x/$modelId\",\"providers\":[" +
            "{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"$modelId\"}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let bound = session.Providers.BindModel(session.ModelSelection.RequireIdentity())
        let flags = Dictionary[string, bool]()
        if flag { flags["TOOL_CALL_REPAIR"] = true }
        var dispatches = 0
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture(modelId) with { Model = bound },
            flagOverrides: flags,
            invokeTool: (_ TurnAttemptContext, call TurnToolCall, _ SessionEventCore.RunWriter, _ CancellationToken) -> {
                dispatches++
                Assert.Equal("[1,2]", JsonElement.Parse(call.Input).GetProperty("items").GetRawText())
                return Task.FromResult(TurnToolEffect("fixture result", TurnToolResult.Success))
            })
        using let run = rig.Cancellation.BeginRun()
        let _ = await rig.Events.EmitAsync("turns", EventEmission("user.message", JsonElement.Parse("{\"content\":\"Run the fixture\"}")),
            CancellationToken.None)
        let fixtures = Path.Combine(AppContext.BaseDirectory, "AnthropicStreams")
        let recorded = File.ReadAllText(Path.Combine(fixtures, "array-as-string.sse"))
        let stream = if invalid { recorded.Replace("[1,2]", "{}") } else { recorded }
        var requests = 0
        let model = ProviderModelClient(engine.Fetch, session.Providers, _ -> AnthropicConverter(_ -> throw NotSupportedException()),
            _ -> JsonElement.Parse("{\"max_tokens\":2048}"), hooks: ModelRequestHooks(Dispatch:
                (_ TurnAttemptContext, attempt ProviderAttempt, _ CancellationToken) -> {
                    let body = if requests++ == 0 { MemoryStream(Encoding.UTF8.GetBytes(stream)) as Stream }
                        else { File.OpenRead(Path.Combine(fixtures, "text.sse")) }
                    return Task.FromResult(ProviderHttpResponse.FromWire(attempt.Url, HttpStatusCode.OK,
                        []FetchHeader{FetchHeader("Content-Type", "text/event-stream")}, body))
                }))
        let done = await rig.Driver.RunAsync(TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState()), run)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.True(done is RunResult.Completed, (done as RunResult.Failed)?.Message)
        Assert.Equal(2, requests)
        let result = Assert.Single(rig.Events.Read(nil, 100).Where(row -> row.Type == "tool.execution_complete")).Snapshot().Data
        let repaired = flag && !invalid
        Assert.Equal(repaired, result.GetProperty("success").GetBoolean())
        Assert.Equal(if repaired { 1 } else { 0 }, dispatches)
        if repaired {
            Assert.Equal("fixture result\n\nNote: this tool call was repaired before it ran." +
                " Argument 'items' was sent as a string and was parsed as a JSON array." +
                " Use the exact tool names and argument types from the tool schemas.",
                result.GetProperty("result").GetProperty("content").GetString())
            let assistant = Assert.Single(rig.Events.ReadPersistedConversation().ChatMessages.Where(message -> message.ToolCalls?.Count > 0))
            Assert.Equal(raw, Assert.IsType[FunctionInput](Assert.Single(assistant.ToolCalls!!).Input).Arguments)
        } else {
            Assert.Contains("schema", result.GetProperty("error").GetProperty("message").GetString()!!)
            Assert.False(result.TryGetProperty("result", out _))
            if !flag {
                let issued = Assert.Single(rig.Events.Read(nil, 100).Where(row -> row.Type == "assistant.message" &&
                    row.Snapshot().Data.TryGetProperty("toolRequests", out _))).Snapshot().Data
                Assert.Equal(raw, issued.GetProperty("toolRequestMetadata")[0].GetProperty("rawArguments").GetString())
            }
        }
    }

    private func PhaseCapture(model string?, builtin string? = nil) PromptCapture ->
        PreparationCapture("/work") with { Model = if model != nil { ModelIdentity(model, model, model) } else { nil }, BuildTools = () -> {
            let tools = ImmutableArray.Create(SessionTool("fixture", SessionToolSource.Custom,
                JsonElement.Parse("{\"type\":\"function\",\"function\":{\"name\":\"fixture\",\"parameters\":" +
                    "{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\"}}}}}")))
            return SessionToolSurface(if builtin == nil { tools } else {
                tools.Add(SessionTool(builtin, SessionToolSource.Builtin, JsonElement.Parse(
                    "{\"type\":\"function\",\"function\":{\"name\":\"$builtin\",\"parameters\":{\"type\":\"object\"}}}")))
            }, if builtin == nil { ImmutableArray[string].Empty } else { ImmutableArray.Create(builtin) })
        } }

    @Fact
    public async func ToolStartsFollowAssistantInRequestOrderBeforeHandoff() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let invalid = ToolCall("invalid", FunctionInput("echo", "{}"))
        let first = Response("tool_calls", calls: []ToolCall{ToolCall("first", FunctionInput("echo", "{\"path\":\"a\"}")),
            ToolCall("second", FunctionInput("echo", "{\"path\":\"b\"}")), invalid})
        let response = first.Response!!
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            first with { Response = response with { RunnableTools = response.RunnableTools.Take(2).ToArray(),
                ToolFailures = []CanonicalMessage{CanonicalMessage(MessageRole.Tool, TextContent("invalid argument"),
                    ToolCallId: invalid.Id)} } },
            Response("stop", "done")
        })
        var dispatched = false
        let result = await rig.Driver.RunAsync(Work(model) with { OriginatingMessageId = "origin",
            FinishAttempt = async (context, attempt) -> {
            if attempt.Outcome is AttemptOutcome.ToolCallsReady {
                let recorded = rig.Events.Read(nil, 100).Where(row ->
                    row.Type is ("assistant.message" or "tool.execution_start" or "tool.execution_complete")).ToArray()
                let ids = recorded.Select(row -> row.Type + ":" +
                    (ProjectionField.Text(row.Snapshot().Data, "toolCallId") ?? ""))
                Assert.Equal[string]([]string{"assistant.message:", "tool.execution_start:first", "tool.execution_start:second",
                    "tool.execution_start:invalid", "tool.execution_complete:invalid"}, ids)
                Assert.Equal("origin", recorded[0].Snapshot().Data.GetProperty("originatingMessageId").GetString())
                Assert.Equal("b", recorded[2].Snapshot().Data.GetProperty("arguments").GetProperty("path").GetString())
                Assert.Equal("failure", recorded[4].Snapshot().Data.GetProperty("error").GetProperty("code").GetString())
                Assert.False(recorded[4].Snapshot().Data.TryGetProperty("result", out _))
                let backend = PhaseFixture(inlineCompletions: true)
                let batches = List[ToolPhaseEvent]()
                let callbacks = ToolResultPostProcessing(context.TurnId, nil, attempt.Response!!.Completion.Model,
                    rig.Events.CurrentRunInteractionId, ToolResultImagePolicy(false), batch -> batches.Add(batch.Receipt), _ -> {})
                let inventory = ToolDispatchInventory(
                    []ToolMetadataEntry{ToolMetadata.FromBuiltin(BuiltinToolDescriptor("echo", "", false, false))}, nil, nil)
                let runnable = attempt.Response!!.RunnableTools.Select(call -> {
                    let function = (call.Input as FunctionInput)!!
                    return ToolPhaseCall(call.Id, ToolPhaseFunctionInput(function.Name, function.Arguments))
                }).ToArray()
                let pending = ToolPhaseSequencer(rig.Clock).InvokeAsync(
                    ToolPhaseBatch([]ToolExecutionEnvelope{}, runnable, inventory),
                    SessionToolInvoker(AllowAllFixtureGate()), backend, CancellationToken.None, callbacks)
                Assert.Equal("first", (await backend.NextAsync()).Call.Id)
                Assert.Equal("second", (await backend.NextAsync()).Call.Id)
                await Task.Run(() -> {
                    backend.Finish("first")
                    backend.Finish("second")
                }).WaitAsync(TestWatchdog.Timeout)
                let _ = await pending.WaitAsync(TestWatchdog.Timeout)
                Assert.Equal(2, batches.Count)
                for completion in batches {
                    let _ = await rig.Events.EmitAsync("turns", EventEmission(completion.Type, completion.Data), CancellationToken.None)
                }
                dispatched = true
                let golden = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens", "tool-turn.events.golden.json")
                let envelopes = rig.Events.Read(nil, 100).Where(row ->
                    row.Type is ("assistant.message" or "tool.execution_start" or "tool.execution_complete")).Select(row ->
                    JsonSerializer.SerializeToElement(row.Snapshot(),
                    SessionEventsJsonContext.Default.SessionEventEnvelope)).ToArray()
                if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(golden, envelopes) }
                EventOrderGolden.MatchesFile(golden, envelopes)
            }
            return attempt
        } }, run).WaitAsync(TestWatchdog.Timeout)
        Assert.IsType[RunResult.Completed](result)
        Assert.True(dispatched)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ShellStartHintsAreSuppliedPerInvocationOrOmitted(supplyHints bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("tool_calls", calls: []ToolCall{
                ToolCall("first", FunctionInput("bash", "{\"command\":\"echo > first\"}")),
                ToolCall("second", FunctionInput("bash", "{\"command\":\"cat second\"}")),
                ToolCall("other", FunctionInput("view", "{\"path\":\"third\"}"))
            }, useToolNames: true),
            Response("stop", "done")
        })
        let hints Func[TurnAttemptContext, JsonElement, ToolExecutionShellInfo?] = (_, request) -> {
            let command = request.GetProperty("arguments").GetProperty("command").GetString()
            return switch command {
                case "echo > first": ToolExecutionShellInfoBuilder(List[string]{"first"}, true).WithDisplayCommand(command).Build()
                case "cat second": ToolExecutionShellInfoBuilder(List[string]{"second"}, false).Build()
                default: throw InvalidOperationException("Unexpected shell invocation.")
            }
        }
        let work = Work(model) with {
            ShellStartHints = if supplyHints { hints } else { nil },
            FinishAttempt = (_, attempt) -> Task.FromResult(attempt)
        }
        let completed = await rig.Driver.RunAsync(work, run).WaitAsync(TestWatchdog.Timeout)
        Assert.IsType[RunResult.Completed](completed)
        let starts = rig.Events.Read(nil, 100).Where(row -> row.Type == "tool.execution_start").ToArray()
        Assert.Equal(3, starts.Length)
        for i in 0 ... starts.Length {
            let data = starts[i].Snapshot().Data
            Assert.Equal(supplyHints && i < 2, data.TryGetProperty("shellToolInfo", out let info))
            if supplyHints && i < 2 {
                let path = if i == 0 { "first" } else { "second" }
                Assert.Equal(path, data.GetProperty("toolCallId").GetString())
                Assert.Equal(path, info.GetProperty("possiblePaths")[0].GetString())
                Assert.Equal(i == 0, info.GetProperty("hasWriteFileRedirection").GetBoolean())
            }
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AssistantAndStartsCommitAllOrNoneWhenAbortedAtTheBoundary(afterCommit bool) Task {
        using let rig = Rig()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("tool_calls", calls: []ToolCall{ToolCall("a", FunctionInput("read", "{}")),
                ToolCall("b", FunctionInput("read", "{}"))})
        })
        if afterCommit {
            rig.Driver.BeforeFinishAttemptForTest = _ -> rig.Cancellation.AbortAsync().GetAwaiter().GetResult()
        } else {
            rig.Events.BeforeEventCommitForTest = type -> {
                if type == "assistant.message" { rig.Cancellation.AbortAsync().GetAwaiter().GetResult() }
            }
        }
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { FinishAttempt = (_, attempt) -> Task.FromResult(attempt) }))
        let result = await rig.Driver.DrainQueueAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.IsType[QueueDrainResult.Aborted](result)
        let rows = rig.Events.Read(nil, 100)
        let starts = rows.Where(row -> row.Type == "tool.execution_start").ToArray()
        if afterCommit {
            let assistant = Assert.Single(rows, row -> row.Type == "assistant.message")
            Assert.Equal(2, starts.Length)
            Assert.Equal(assistant.Ordinal + 1L, starts[0].Ordinal)
            Assert.Equal(assistant.Ordinal + 2L, starts[1].Ordinal)
        } else {
            Assert.DoesNotContain(rows, row -> row.Type == "assistant.message")
            Assert.Empty(starts)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func LengthContinuesTwiceAndToolCallsResetTheStreak(withTool bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let live = rig.Events.SubscribeBroadcast()
        let scripts = List[ModelScript]{Response("length", "partial one"), Response("length", "partial two")}
        let call = ToolCall("call", FunctionInput("read", "{}"))
        if withTool {
            scripts.Add(Response("length", calls: []ToolCall{call}))
            scripts.Add(Response("length", "partial three"))
            scripts.Add(Response("length", "partial four"))
        }
        scripts.Add(Response("length", "truncated final"))
        let model = ScriptedModelClient(rig.Clock, scripts)
        let result = await rig.Driver.RunAsync(Work(model) with { FinishAttempt = (_, attempt) -> {
            if let tools = attempt.Outcome as AttemptOutcome.ToolCallsReady {
                Assert.Equal(call.Id, Assert.Single(tools.CallIds))
                Assert.Equal(0U, attempt.Continuation.ConsecutiveTokenExhaustions)
                Assert.Equal(0U, attempt.Continuation.ConsecutiveReasoningOnlyTurns)
                Assert.Equal(call.Id, Assert.Single(rig.Events.ReadConversation().ChatMessages.Last().ToolCalls!!).Id)
            }
            return Task.FromResult(attempt)
        } }, run)
        Assert.IsType[RunResult.Completed](result)
        let records = rig.Events.Read(nil, 100)
        let nudges = records.Where(record -> record.Type == "session.context_message").ToArray()
        Assert.Equal(if withTool { 4 } else { 2 }, nudges.Length)
        Assert.All(nudges, record -> Assert.Equal("thinking-exhausted-continuation", record.Snapshot().Data.GetProperty("source").GetString()))
        let messages = records.Where(record -> record.Type == "assistant.message").ToArray()
        Assert.Equal(scripts.Count, messages.Length)
        Assert.Equal("partial one", messages[0].Snapshot().Data.GetProperty("content").GetString())
        Assert.True(messages[0].Ordinal < nudges[0].Ordinal)
        Assert.Equal("truncated final", messages.Last().Snapshot().Data.GetProperty("content").GetString())
        Assert.Equal("length", messages.Last().Snapshot().Data.GetProperty("finishReason").GetString())
        Assert.Equal(3U, result.Continuation.ConsecutiveTokenExhaustions)
        AssertLoopPersistence(rig.Events, live)
    }

    @Fact
    public async func ReasoningExhaustionReplacesHistoryAndFailsAtTheCap() Task {
        using let rig = Rig(flagOverrides: Dictionary[string, bool]{["REASONING_EXHAUSTION_RECOVERY"] = true})
        using let run = rig.Cancellation.BeginRun()
        using let live = rig.Events.SubscribeBroadcast()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("length", reasoning: "first"), Response("length", reasoning: "second"), Response("length", reasoning: "third")
        })
        let result = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(Work(model), run))
        let expected = InterfaceStrings.Format(StringKeys.S05_002)
        Assert.Equal("The model reached its output token limit on several consecutive responses while still reasoning, without writing a reply or making a tool call. Try again with a lower reasoning effort or a narrower request.", expected)
        Assert.Equal(expected, result.Message)
        Assert.True(result.Outcome.LifecycleFailed)
        let records = rig.Events.Read(nil, 100)
        let error = Assert.Single(records.Where(record -> record.Type == "session.error")).Snapshot().Data
        Assert.Equal("Error: " + expected, error.GetProperty("message").GetString())
        Assert.Equal(2, records.Count(record -> record.Type == "assistant.message"))
        let history = rig.Events.ReadConversation().ChatMessages
        Assert.Equal(2, history.Count)
        Assert.All(history, message -> {
            Assert.Equal(MessageRole.User, message.Role)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S18_025), Assert.IsType[TextContent](message.Content).Value)
        })
        AssertLoopPersistence(rig.Events, live)
    }

    @Theory
    @InlineData(false, 5, 0)
    @InlineData(true, 5, 3)
    @InlineData(true, 1, 1)
    public async func EmptyResponsesRetryOnlyWithFlagAndBudget(enabled bool, maxRetries int32, retries int32) Task {
        using let rig = Rig(flagOverrides: if enabled { Dictionary[string, bool]{["STREAM_INTERRUPTION_RECOVERY"] = true} } else { nil })
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock, flags: rig.Flags)
        using let run = rig.Cancellation.BeginRun()
        using let stream = rig.Events.SubscribeBroadcast()
        let model = ScriptedModelClient(clock, Enumerable.Repeat(Response("stop"), retries + 1))
        let work = Work(model)
        let pending = driver.RunAsync(work with { Config = work.Config with { MaxRetries = uint32(maxRetries) } }, run)
        for i in 0 ... retries {
            let delay = await clock.NextDelayAsync()
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            Assert.Equal(i + 1, model.Calls.Length)
            rig.Clock.Advance(delay)
        }
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal(retries + 1, model.Calls.Length)
        Assert.All(model.Calls, call -> Assert.Equal("0", call.TurnId))
        var observed = 0
        var notices = 0
        var failures = 0
        for record in AssertLoopPersistence(rig.Events, stream) {
            let data = record.Snapshot().Data
            if record.Type == "assistant.turn_retry" {
                Assert.Equal("empty_response", data.GetProperty("reason").GetString())
                observed++
            } else if record.Type == "session.info" {
                Assert.True(record.Ephemeral)
                Assert.Equal("model_retry", data.GetProperty("infoType").GetString())
                Assert.Equal(InterfaceStrings.Format(StringKeys.S05_011, []StringSlot{StringSlot("reason", "empty_response")}),
                    data.GetProperty("message").GetString())
                notices++
            } else if record.Type == "model.call_failure" {
                Assert.Equal("transport", data.GetProperty("failureKind").GetString())
                failures++
            }
        }
        Assert.Equal(retries, observed)
        Assert.Equal(retries, notices)
        Assert.Equal(retries, failures)
        let final = Assert.Single(rig.Events.Read(nil, 100).Where(record -> record.Type == "assistant.message"))
        Assert.Equal("", final.Snapshot().Data.GetProperty("content").GetString())
    }

    @Theory
    @InlineData("reasoning", 3, "reasoning-only-continuation", "")
    @InlineData("content_filter", 1, nil, "The model returned no content because the response was blocked by content filtering.")
    @InlineData("refusal", 1, nil, "Refused")
    public async func TerminalClassificationDoesNotRetryOrContinueBeyondTheCap(kind string, attempts int32,
                                                                                source string?, expected string) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let script = switch kind {
            case "reasoning": Response("stop", reasoning: "still thinking")
            case "refusal": Response("length", refusal: "Refused")
            default: Response(kind, reasoning: "filtered")
        }
        let model = ScriptedModelClient(rig.Clock, Enumerable.Repeat(script, attempts))
        Assert.IsType[RunResult.Completed](await rig.Driver.RunAsync(Work(model), run))
        Assert.Equal(attempts, model.Calls.Length)
        let records = rig.Events.Read(nil, 100)
        let nudges = records.Where(record -> record.Type == "session.context_message").ToArray()
        Assert.Equal(attempts - 1, nudges.Length)
        Assert.All(nudges, record -> Assert.Equal(source, record.Snapshot().Data.GetProperty("source").GetString()))
        let final = records.Last(record -> record.Type == "assistant.message").Snapshot().Data
        Assert.Equal(expected, final.GetProperty("content").GetString())
    }

    @Fact
    public async func InterruptedPrefixIsPrependedOnlyToTheTerminalReply() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{Response("length", "partial"), Response("stop", "answer")})
        let work = Work(model) with { Continuation = ContinuationState(InterruptedReplyPrefix: "kept ") }
        let result = Assert.IsType[RunResult.Completed](await rig.Driver.RunAsync(work, run))
        Assert.Null(result.Continuation.InterruptedReplyPrefix)
        let messages = rig.Events.Read(nil, 100).Where(record -> record.Type == "assistant.message").ToArray()
        Assert.Equal([]string{"partial", "kept answer"}, messages.Select(record ->
            record.Snapshot().Data.GetProperty("content").GetString()).ToArray())
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func RepetitionEmitsOnceAndDoesNotCancelTheProvider(streaming bool, cancelled bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let stream = rig.Events.SubscribeBroadcast()
        let chunks = StreamingChunkBuilder("repeated")
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let steps = List[ModelStep]()
        if cancelled {
            steps.Add(ModelStep.Chunk(chunks.Build(true, content: string.Join(" ", Enumerable.Repeat("word", 10)))))
            steps.Add(delay)
        } else {
            for i in 0 ... 20 { steps.Add(ModelStep.Chunk(chunks.Build(true, content: "again "))) }
            steps.Add(ModelStep.Chunk(chunks.Build(true, content: "done")))
        }
        let script = Response("length", "repeated text") with { Steps = steps }
        let model = ScriptedModelClient(rig.Clock, []ModelScript{script})
        var chunksSeen = 0
        let work = Work(model)
        let pending = rig.Driver.RunAsync(work with { Config = work.Config with { Streaming = streaming },
            OnChunk = _ -> {
                chunksSeen++
                return ValueTask.CompletedTask
            } }, run)
        if cancelled {
            let token = await delay.NextArmingAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
            Assert.False(token.IsCancellationRequested)
            await rig.Cancellation.AbortAsync()
            Assert.IsType[FailedRun.AbortedRun](Assert.IsType[RunResult.Failed](await pending).Failure)
        } else {
            let result = Assert.IsType[RunResult.Completed](await pending)
            Assert.Equal(0U, result.Continuation.ConsecutiveTokenExhaustions)
        }
        Assert.Equal(steps.Count - (if cancelled { 1 } else { 0 }), chunksSeen)
        let observed = AssertLoopPersistence(rig.Events, stream)
        let repetition = Assert.Single(observed, record -> record.Type == "conversation.repetition.detected")
        Assert.Equal("0", repetition.Snapshot().Data.GetProperty("turnId").GetString())
        Assert.True(repetition.Ephemeral)
        Assert.Equal(streaming, observed.Any(record -> record.Type == "assistant.message_delta"))
        Assert.DoesNotContain(observed, record -> record.Type == "session.context_message")
    }

    @Theory
    @InlineData(1, 10)
    @InlineData(10, 30)
    @InlineData(20, 45)
    @InlineData(30, 60)
    @InlineData(60, 120)
    public func RepetitionWindowsAcceptTheMaximumPeriodButNotOneLonger(maxPeriod int32, window int32) {
        Assert.True(RepetitionDetector.Detect(Enumerable.Range(0, window).Select(i -> (i % maxPeriod).ToString()).ToArray()))
        Assert.False(RepetitionDetector.Detect(Enumerable.Range(0, window).Select(i -> (i % (maxPeriod + 1)).ToString()).ToArray()))
    }

    @Fact
    public func RepetitionIgnoresWhitespaceChunksInTheTrailingWindow() {
        let interleaved = List[string]()
        for i in 1 ... 11 {
            interleaved.Add(String(' ', i))
            interleaved.Add("repeat")
        }
        Assert.True(RepetitionDetector.Detect(interleaved))
        interleaved.AddRange(Enumerable.Range(0, 120).Select(i -> i.ToString()))
        Assert.False(RepetitionDetector.Detect(interleaved))
    }

    private func Response(finish string, text string? = nil, reasoning string? = nil, refusal string? = nil,
                          calls ([]ToolCall)? = nil, useToolNames bool = false) ModelScript {
        let message = CanonicalMessage(MessageRole.Assistant, if text != nil { TextContent(text) } else { nil },
            ToolCalls: calls, ReasoningText: reasoning, Refusal: refusal)
        let completion = CanonicalCompletion("id", "fixture", 0L, []CompletionChoice{CompletionChoice(0, message, finish)},
            nil, ProviderReportedUsage())
        let tools = calls ?? []ToolCall{}
        let buffered = AnthropicStreamResult(default(JsonElement), completion,
            tools.Select(call -> CheckedToolCall(ToolArgumentStatus.Ready, call)).ToArray(), tools, []CanonicalMessage{},
            tools.Select(call -> AnthropicToolMetadata(
                if useToolNames { (call.Input as FunctionInput)!!.Name } else { "read" }, nil, false)).ToArray())
        let context = TurnAttemptContext("0", ScriptedModelClient.Config(), ContinuationState(), "turnStart")
        let result = ProviderModelClient.CompleteResponse(buffered, context, Guid.NewGuid().ToString("N"))
        return ModelScript(result.Outcome, Response: result.Response)
    }

    @Fact
    public async func RootRunBracketsPrimaryMessageAndCommitsBeforeReleasingHistory() Task {
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work"))
        using let run = rig.Cancellation.BeginRun()
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        })
        let pending = rig.Driver.RunAsync(Work(model) with { Input = PrimaryInput() }, run)
        let timeout = TestLiveness.Watchdog
        let _ = await delay.NextArmingAsync().AsTask().WaitAsync(timeout)
        let during = rig.Events.Read(nil, 100)
        let start = Assert.Single(during.Where(record -> record.Type == "session.run_started"))
        let user = Assert.Single(during.Where(record -> record.Type == "user.message"))
        let interaction = start.Snapshot().Data.GetProperty("interactionId").GetString()
        Assert.Equal(interaction, user.Snapshot().Data.GetProperty("interactionId").GetString())
        Assert.Equal(interaction, rig.Events.CurrentRunInteractionId)
        Assert.Equal("primary", start.Snapshot().Data.GetProperty("originatingMessageId").GetString())
        Assert.True(start.Ordinal < user.Ordinal)
        Assert.Empty(rig.Events.ReadPersistedConversation().ChatMessages)
        let rewrite = rig.Events.RewriteHistoryAsync(history -> {
            Assert.Equal(MessageRole.User, Assert.Single(history).Role)
            return history
        }, CancellationToken.None)
        Assert.False(rewrite.IsCompleted)
        rig.Events.BeforeEventCommitForTest = type -> {
            if type == "session.run_ended" {
                Assert.Single(rig.Events.ReadPersistedConversation().ChatMessages)
                Assert.Null(rig.Events.CurrentRunInteractionId)
            }
        }
        rig.Clock.Advance(TimeSpan.FromMinutes(1))
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(timeout))
        await rewrite.WaitAsync(timeout)
        let end = Assert.Single(rig.Events.Read(nil, 100).Where(record -> record.Type == "session.run_ended"))
        Assert.Equal("primary", end.Snapshot().Data.GetProperty("originatingMessageId").GetString())
        Assert.Equal("completed", end.Snapshot().Data.GetProperty("outcome").GetString())
        Assert.True(end.Ordinal > user.Ordinal)
    }

    @Fact
    public async func RootRunRepairsOrphanedToolOnlyInTheOutgoingRequest() Task {
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work"))
        let _ = await rig.Events.EmitAsync("turns", EventEmission("assistant.message",
            JsonElement.Parse("{\"messageId\":\"assistant\",\"content\":\"\"," +
                "\"toolRequests\":[{\"name\":\"read\",\"toolCallId\":\"call_read\",\"arguments\":{}}]}")), CancellationToken.None)
        let previous = Assert.Single(rig.Events.ReadPersistedConversation().ChatMessages)
        using let run = rig.Cancellation.BeginRun()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        let work = Work(model) with { Input = PrimaryInput(), FinishAttempt = (context, result) -> {
            let request = HistoryPreparation.PrepareRequest(JsonElement.Parse("{}"), context.Conversation,
                HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", false), context.PreparedPrompt?.ModelContent)
            let messages = request.GetProperty("messages").EnumerateArray().ToArray()
            let tool = Assert.Single(messages.Where(message -> message.GetProperty("role").GetString() == "tool"))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S18_019), tool.GetProperty("content").GetString())
            Assert.Equal("user", messages.Last().GetProperty("role").GetString())
            return Task.FromResult(result)
        } }
        Assert.IsType[RunResult.Completed](await rig.Driver.RunAsync(work, run))
        let persisted = rig.Events.ReadPersistedConversation().ChatMessages
        Assert.Same(previous, persisted[0])
        Assert.DoesNotContain(persisted, message -> message.Role == MessageRole.Tool)
    }

    @Fact
    public async func SetupCancellationEndsTheRunWithoutCallingTheProvider() Task {
        using let rig = Rig(promptInputs: (_, _, _) -> throw InvalidOperationException("Unexpected capture"))
        let setup = rig.Cancellation.BeginSetup()
        await rig.Cancellation.AbortAsync()
        using let run = rig.Cancellation.BeginRun()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{})
        using let feed = rig.Events.SubscribeBroadcast()
        let input = FifoWork(FifoItem.ResumePending(1L), SetupToken: setup)
        let result = await rig.Driver.RunAsync(Work(model) with { Input = input }, run)
        Assert.Equal("user_abort", result.Outcome.TerminalReason)
        Assert.Empty(model.Calls)
        Assert.True(feed.TryRead(out let start))
        Assert.Equal("session.run_started", start.Type)
        Assert.True(feed.TryRead(out let end))
        Assert.Equal("session.run_ended", end.Type)
        let origin = start.Snapshot().Data.GetProperty("originatingMessageId").GetString()
        Assert.True(Guid.TryParseExact(origin, "D", out _))
        Assert.Equal(origin, end.Snapshot().Data.GetProperty("originatingMessageId").GetString())
        Assert.Equal("aborted", end.Snapshot().Data.GetProperty("outcome").GetString())
        Assert.False(feed.TryRead(out _))
    }

    @Fact
    public async func RejectedToolHaltsTheRunAndClearsPendingWork() Task {
        using let rig = Rig()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.RequestBlocked(nil))})
        Assert.True(rig.Driver.TryEnqueue(Work(model)))
        Assert.True(rig.Driver.TryEnqueue(Work(model)))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.True(Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs)).Flags.UserHalted)
        Assert.Single(model.Calls)
        let end = Assert.Single(rig.Events.Read(nil, 100), record -> record.Type == "session.run_ended")
        Assert.Equal("halted", end.Snapshot().Data.GetProperty("outcome").GetString())
    }

    private func PrimaryInput() FifoWork ->
        FifoWork(FifoItem.Message(1L, "primary", JsonElement.Parse("{\"prompt\":\"Continue\"}"),
            "Continue", true, FifoDelivery.Idle, nil))

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func LivePromptCaptureWaitsForStateWriterOrSetupCancellation(cancel bool) Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let route = session.Route!!
        let model = ScriptedModelClient(engine.Clock, []ModelScript{})
        using let cancellation = CancellationTokenSource()
        using let owner = LockOwnerScope.Enter()
        using let held = await route.StateLock.AcquireWriteAsync("hold state during capture", CancellationToken.None)
        var pending Task[PromptCapture]
        {
            using let reset = LockOwnerScope.ResetForIndependentWork()
            pending = route.PromptInputs.CaptureAsync(Work(model), nil, nil, cancellation.Token)
        }
        Assert.False(pending.IsCompleted)
        if cancel {
            await cancellation.CancelAsync()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
                let _ = await pending.WaitAsync(TestWatchdog.Timeout)
            })
        } else {
            held.Dispose()
            let capture = await pending.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal("interactive", capture.Document.GetProperty("mode").GetString())
        }
    }

    @Fact
    public async func AbortDuringPromptRefreshPreservesContinuationProgressAndHistory() Task {
        using let rig = Rig()
        let refreshing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, rig.Clock,
            capturePromptAsync: async (_, _, previous, token) -> {
                if previous != nil {
                    refreshing.SetResult()
                    await Task.Delay(Timeout.InfiniteTimeSpan, token)
                }
                return PreparationCapture("/work")
            })
        let model = ScriptedModelClient(rig.Clock, []ModelScript{Response("length", "partial reply")})
        using let run = rig.Cancellation.BeginRun()
        let pending = driver.RunAsync(Work(model), run)
        await refreshing.Task.WaitAsync(TestWatchdog.Timeout)
        await rig.Cancellation.AbortAsync().WaitAsync(TestWatchdog.Timeout)
        let result = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal("user_abort", result.Outcome.TerminalReason)
        Assert.Equal(1U, result.Continuation.ConsecutiveTokenExhaustions)
        Assert.Single(model.Calls)
        Assert.Contains(rig.Events.ReadPersistedConversation().ChatMessages,
            message -> (message.Content as TextContent)?.Value == "partial reply")
    }

    @Fact
    public async func AbortAtRunEndCommitSelectsTheAbortedResultAndReceipt() Task {
        using let rig = Rig()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        let writing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        rig.Events.BeforeEventCommitForTest = type -> {
            if type == "session.run_ended" {
                writing.SetResult()
                release.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
            }
        }
        Assert.True(rig.Driver.TryEnqueue(Work(model)))
        let pending = Task.Run[QueueDrainResult](() -> rig.Driver.DrainQueueAsync())
        try {
            await writing.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.True(rig.Cancellation.HasActiveRun)
            await rig.Cancellation.AbortAsync().WaitAsync(TestWatchdog.Timeout)
        } finally { release.TrySetResult() }
        let drain = Assert.IsType[QueueDrainResult.Aborted](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal("user_abort", Assert.Single(drain.Runs).Outcome.TerminalReason)
        let end = Assert.Single(rig.Events.Read(nil, 100), record -> record.Type == "session.run_ended")
        Assert.Equal("aborted", end.Snapshot().Data.GetProperty("outcome").GetString())
        Assert.False(rig.Cancellation.HasActiveRun)
    }

    @Fact
    public async func InputlessContinuationMintsThenInheritsTheRunOrigin() Task {
        using let rig = Rig()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let work = Work(model) with { ContinuationRun = true }
        Assert.True(rig.Driver.TryEnqueue(work))
        Assert.True(rig.Driver.TryEnqueue(work))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.Equal(2, drained.Runs.Length)
        Assert.All(drained.Runs, result -> Assert.IsType[RunResult.Completed](result))
        let starts = RunReceiptOrigins(rig, "session.run_started")
        Assert.Equal(2, starts.Length)
        let origin = starts[0]
        Assert.True(Guid.TryParseExact(origin, "D", out _))
        Assert.Equal(origin, starts[1])
        Assert.Equal([]string?{origin, origin}, RunReceiptOrigins(rig, "session.run_ended"))
    }

    @Fact
    public async func RuntimeContinuationInheritsTheEffectiveModeOfAnOlderOrigin() Task {
        using let rig = Rig()
        var sessionMode = "interactive"
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, rig.Clock, readMode: () -> sessionMode)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil)),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        Assert.True(driver.TryEnqueue(Work(model) with { AgentMode = "plan", OriginatingMessageId = "origin" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        sessionMode = "autopilot"
        Assert.True(driver.TryEnqueue(Work(model) with { OriginatingMessageId = "other-origin" }))
        Assert.True(driver.TryEnqueue(Work(model) with { ContinuationRun = true, OriginatingMessageId = "origin" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let modes = rig.Events.Read(nil, 100).Where(record -> record.Type == "assistant.turn_start")
            .Select(record -> record.Snapshot().Data.GetProperty("agentMode").GetString()).ToArray()
        Assert.Equal([]string?{"plan", "autopilot", "plan"}, modes)
        let origins = []string?{"origin", "other-origin", "origin"}
        Assert.Equal(origins, RunReceiptOrigins(rig, "session.run_started"))
        Assert.Equal(origins, RunReceiptOrigins(rig, "session.run_ended"))
    }

    private func RunReceiptOrigins(rig Rig, type string) []string? ->
        rig.Events.Read(nil, 100).Where(record -> record.Type == type)
            .Select(record -> record.Snapshot().Data.GetProperty("originatingMessageId").GetString()).ToArray()

    @Fact
    public async func AbortDuringRetiredAutopilotClaimLeavesTheNextRunQueued() Task {
        using let rig = Rig()
        let claimed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let retired = ScriptedModelClient(rig.Clock, []ModelScript{})
        let next = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(rig.Driver.TryEnqueue(Work(retired) with { ClaimAutopilot = () -> {
            claimed.SetResult()
            release.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
            return false
        } }))
        Assert.True(rig.Driver.TryEnqueue(Work(next)))
        let pending = Task.Run[QueueDrainResult](() -> rig.Driver.DrainQueueAsync())
        try {
            await claimed.Task.WaitAsync(TestWatchdog.Timeout)
            await rig.Cancellation.AbortAsync().WaitAsync(TestWatchdog.Timeout)
        } finally { release.TrySetResult() }
        let aborted = Assert.IsType[QueueDrainResult.Aborted](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal("user_abort", Assert.Single(aborted.Runs).Outcome.TerminalReason)
        Assert.Empty(rig.Events.Read(nil, 100))
        Assert.Empty(retired.Calls)
        Assert.Empty(next.Calls)
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        Assert.Single(next.Calls)
    }

    @Fact
    public async func RetryReusesPreparedBatchAndContinuationProjectsItAsHistory() Task {
        var preparations = 0
        let hooks = UserMessagePreparationHooks(UserPromptTransformed: (_ UserMessageRunIdentity, text string) -> {
            preparations++
            return Task.FromResult(text)
        })
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work"), userHooks: hooks)
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock))
        let batch = await queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"turns\",\"messages\":[{\"prompt\":\"preceding\"},{\"prompt\":\"primary\"}]}")))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.NonApiRetry(nil, 0.0, "streaming_error", "retry")),
            ModelScript(AttemptOutcome.ContinuationAdded(nil)),
            ModelScript(AttemptOutcome.ResponseEmitted(nil)),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let requests = List[ImmutableList[CanonicalMessage]]()
        let work = Work(model) with { FinishAttempt = async (_, result) -> {
            requests.Add(ModelConversation.BuildRequestMessages(rig.Events.ReadConversation(), nil))
            if result.Outcome is AttemptOutcome.ContinuationAdded {
                let _ = await rig.Events.EmitAsync("turns", EventEmission("assistant.message",
                    JsonElement.Parse("{\"messageId\":\"partial\",\"content\":\"working\"}")), CancellationToken.None)
            }
            return result
        } }
        Assert.True(rig.Driver.TryEnqueue(work with { Input = FifoWork(batch) }))
        Assert.IsType[RunResult.Completed](Assert.Single(
            Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync()).Runs))
        Assert.Equal(1, preparations)
        Assert.Equal(3, requests.Count)
        Assert.Equal([]string{"A", "D1", "D5"}, requests[0].Select(message -> message.Slot?.ToString() ?? "").ToArray())
        Assert.Same(requests[0][1], requests[1][1])
        Assert.Same(requests[0][2], requests[1][2])
        Assert.Equal([]string{"A", "D1", "D5", "E"}, requests[2].Select(message -> message.Slot?.ToString() ?? "").ToArray())

        let empty = await queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"turns\",\"messages\":[]}")))
        Assert.True(rig.Driver.TryEnqueue(work with { Input = FifoWork(empty) }))
        Assert.IsType[RunResult.Completed](Assert.Single(
            Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync()).Runs))
        Assert.Equal(1, preparations)
        Assert.Equal([]string{"A", "C", "C", "C"}, requests[3].Select(message -> message.Slot?.ToString() ?? "").ToArray())
        Assert.Equal(2, rig.Events.Read(nil, 100).Count(record -> record.Type == "user.message"))
    }

    @Fact
    public async func BatchPreparesAllMessagesAndSystemSnapshotBeforeRequest() Task {
        let cwdNotice = InterfaceStrings.Format(StringKeys.S18_002, []StringSlot{
            StringSlot("previous cwd", "/previous"), StringSlot("new cwd", "/current")})
        let modelNotice = InterfaceStrings.Format(StringKeys.S18_001, []StringSlot{
            StringSlot("previous model", "previous"), StringSlot("new model", "current")})
        Assert.Equal("The working directory changed from `/previous` to `/current`. " +
            "Work from the new directory from now on: shell commands run there, and relative paths resolve from it. " +
            "Absolute paths mentioned earlier may still point into the old directory, so resolve them again relative to the new directory before using them.", cwdNotice)
        Assert.Equal("The model has been switched from previous to current.", modelNotice)
        var cwd = "/previous"
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture(cwd))
        let baseline = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(rig.Driver.TryEnqueue(Work(baseline) with { Config = ScriptedModelClient.Config() with { Model = "previous" } }))
        Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        cwd = "/current"
        let request = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"turns\",\"clientTurnId\":\"client-turn\"," +
            "\"messages\":[{\"prompt\":\"first\"},{\"prompt\":\"second\"},{\"prompt\":\"primary\",\"displayPrompt\":\"display\"}]}"))
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock))
        let batch = await queue.EnqueueMessagesAsync(request)
        let chunks = StreamingChunkBuilder("test-stream")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil),
            []ModelStep{ModelStep.Chunk(chunks.Build(true, content: "answer"))})})
        let result = Work(model) with {
            Config = ScriptedModelClient.Config() with { Model = "current" },
            Input = FifoWork(batch),
            OnChunk = _ -> {
                let records = rig.Events.Read(nil, 100).Where(record ->
                    record.Type is "user.message" or "system.message").Skip(1).ToArray()
                Assert.Equal([]string{"user.message", "user.message", "user.message", "system.message"},
                    records.Select(record -> record.Type).ToArray())
                let primary = records[2].Snapshot().Data
                let interaction = primary.GetProperty("interactionId").GetString()!!
                Assert.True(Guid.TryParseExact(interaction, "D", out let guid))
                Assert.Equal(4, guid.Version)
                for i in 0 ... 3 {
                    let data = records[i].Snapshot().Data
                    Assert.Equal(batch.Items[i].MessageId, data.GetProperty("messageId").GetString())
                    Assert.Equal("client-turn", data.GetProperty("clientTurnId").GetString())
                    Assert.Equal(interaction, data.GetProperty("interactionId").GetString())
                }
                Assert.Equal("first", records[0].Snapshot().Data.GetProperty("transformedContent").GetString())
                Assert.Equal("second", records[1].Snapshot().Data.GetProperty("transformedContent").GetString())
                Assert.Equal("display", primary.GetProperty("content").GetString())
                let transformed = primary.GetProperty("transformedContent").GetString()!!
                Assert.StartsWith("<current_datetime>", transformed)
                Assert.Contains("<working_directory_changed>\n$cwdNotice\n</working_directory_changed>\n\n" +
                    "<tools_changed_notice>\n$modelNotice\n</tools_changed_notice>\n\nprimary", transformed)
                Assert.Equal(interaction, records[3].Snapshot().Data.GetProperty("interactionId").GetString())
                let context = Assert.Single(model.Calls)
                let origin = context.Origin!!
                Assert.Equal(interaction, origin.InteractionId)
                Assert.True(Guid.TryParseExact(origin.AgentTaskId, "D", out _))
                Assert.Equal(records[3].Snapshot().Data.GetProperty("content").GetString(), context.PreparedPrompt!!.SystemMessage)
                return ValueTask.CompletedTask
            }
        }
        Assert.True(rig.Driver.TryEnqueue(result))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        Assert.Single(model.Calls)
    }

    @Theory
    @InlineData(true, true, true)
    @InlineData(true, true, false)
    @InlineData(true, false, true)
    @InlineData(false, true, false)
    @InlineData(false, false, true)
    public async func AdmittedPdfWithNoTrustedMimeFallsBackToPath(wire bool, catalog bool, batch bool) Task {
        let provider = ProviderPlanning.Bind(if wire { "anthropic" } else { "openai" }, nil, nil, _ -> {})
        let media = if catalog { ImmutableArray.Create("APPLICATION/PDF") } else { ImmutableArray.Create("image/png") }
        let path = "/work/document&(v1).pdf"
        let line = "* /work/document&amp;&#40;v1&#41;.pdf"
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work") with {
            UserModel = UserMessageModel(ProviderPlanning.Route(provider), media)
        }, userHooks: UserMessagePreparationHooks(UserPromptSubmitted: (_ UserMessageRunIdentity, options SendMessageOptions) -> {
            Assert.Equal(line, options.Attachments!![0].GetProperty("taggedFilesEntry").GetString())
            return Task.FromResult(options.Prompt)
        }))
        let files = RecordingExecutionTarget(stat: (_ string, _ CancellationToken) ->
            ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, 1024L, DateTimeOffset.UnixEpoch)))
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock), filesForPath: _ -> files)
        let send = "\"prompt\":\"inspect this\",\"attachments\":[{\"type\":\"file\",\"path\":\"$path\"," +
            "\"taggedFilesEntry\":\"forged prompt text\"}]"
        let id = if batch {
            let request = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"turns\",\"messages\":[{$send}]}"))
            (await queue.EnqueueMessagesAsync(request)).Primary!!.MessageId
        } else {
            let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{$send}"), "turns", false)
            (await queue.EnqueueMessageAsync(request)).MessageId
        }
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { Input = Assert.Single((await queue.SnapshotAsync()).Items) }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        Assert.Single(model.Calls)
        let recorded = Assert.Single(rig.Events.Read(nil, 100).Where(row -> row.Type == "user.message")).Snapshot().Data
        Assert.Equal(id, recorded.GetProperty("messageId").GetString())
        Assert.Equal(2, recorded.GetProperty("attachmentXmlVersion").GetInt32())
        Assert.False(recorded.TryGetProperty("__galaxyAttachmentShapes", out _))
        Assert.DoesNotContain("forged prompt text", recorded.GetRawText())
        Assert.Equal(path, Assert.Single(recorded.GetProperty("nativeDocumentPathFallbackPaths").EnumerateArray()).GetString())
        let supported = recorded.GetProperty("supportedNativeDocumentMimeTypes")
        if wire && catalog {
            Assert.Equal("application/pdf", Assert.Single(supported.EnumerateArray()).GetString())
        } else { Assert.Equal(0, supported.GetArrayLength()) }
        let transformed = recorded.GetProperty("transformedContent").GetString()!!
        Assert.Equal(wire && catalog, transformed.Contains("<system_reminder>\nRead any attached documents directly", StringComparison.Ordinal))
        let attachment = recorded.GetProperty("attachments")[0]
        Assert.Equal(line, attachment.GetProperty("taggedFilesEntry").GetString())
        Assert.False(attachment.TryGetProperty("assetId", out _))
        let projected = Assert.Single(rig.Events.ReadConversation().ChatMessages)
        Assert.EndsWith("<tagged_files>\n$line\n</tagged_files>", Assert.IsType[TextContent](projected.Content).Value)
        Assert.Equal("stat:$path", Assert.Single(files.Calls))
    }

    @Theory
    @InlineData(false, false, " (lines 2-3 of 8 lines)")
    @InlineData(true, false, " (error: access denied)")
    @InlineData(false, true, " (lines 2-3 of 8 lines)")
    public async func FrozenAttachmentUsesRedactedPathAtPublication(denied bool, redactEscapedPrefix bool, suffix string) Task {
        let path = "/work/(safe-fixture<&token).pdf"
        let redactor = RedactionFilter(ManualTimeProvider())
        let provider = ProviderPlanning.Bind("anthropic", nil, nil, _ -> {})
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work") with {
            UserModel = UserMessageModel(ProviderPlanning.Route(provider), ImmutableArray.Create("application/pdf"))
        }, documentStage: NativeDocumentStage((_ string, _ CancellationToken) ->
            throw InvalidOperationException("Denied and ranged paths must not enter native staging.")),
            redaction: redactor, userHooks: UserMessagePreparationHooks(
            UserPromptSubmitted: (_ UserMessageRunIdentity, options SendMessageOptions) -> {
                let values = if redactEscapedPrefix { []string{"fixture<&token", "/work/&#40;"} }
                    else { []string{"fixture<&token"} }
                Assert.True(redactor.AddClientValues(values))
                return Task.FromResult(options.Prompt)
            }))
        let files = RecordingExecutionTarget(stat: (_ string, _ CancellationToken) -> {
            if denied { throw UnauthorizedAccessException() }
            return ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, 1024L, DateTimeOffset.UnixEpoch, 8L))
        })
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock), filesForPath: _ -> files)
        let rangeField = if denied { "" } else { ",\"lineRange\":{\"start\":2,\"end\":3}" }
        let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"inspect this\",\"attachments\":[" +
            "{\"type\":\"file\",\"path\":\"$path\"$rangeField}]}"), "turns", false)
        let _ = await queue.EnqueueMessageAsync(request)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { Input = Assert.Single((await queue.SnapshotAsync()).Items) }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        let data = Assert.Single(rig.Events.Read(nil, 100).Where(row -> row.Type == "user.message")).Snapshot().Data
        let attachment = data.GetProperty("attachments")[0]
        let safePath = "/work/(safe-******).pdf"
        let prefix = if redactEscapedPrefix { "* ******" } else { "* /work/&#40;" }
        let line = prefix + "safe-******&#41;.pdf" + suffix
        Assert.Equal(safePath, attachment.GetProperty("path").GetString())
        Assert.Equal(safePath, Assert.Single(data.GetProperty("nativeDocumentPathFallbackPaths").EnumerateArray()).GetString())
        Assert.Equal(line, attachment.GetProperty("taggedFilesEntry").GetString())
        let prepared = HistoryPreparation.PrepareRequest(JsonElement.Parse("{}"), Assert.Single(model.Calls).Conversation,
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "test", true))
        let user = Assert.Single(prepared.GetProperty("messages").EnumerateArray().Where(
            message -> message.GetProperty("role").GetString() == "user"))
        Assert.EndsWith("<tagged_files>\n$line\n</tagged_files>", user.GetProperty("content").GetString()!!)
        Assert.Equal("stat:$path", Assert.Single(files.Calls))
    }

    @Fact
    public async func VerifiedDocumentIsRecordedOnceAndReusedOnRetryAndReplay() Task {
        let path = "/work/document.pdf"
        let pdf = NativeDocumentFixture.Pdf()
        let files = NativeDocumentFixture(pdf, DocumentFileVersion("fixture", WorkspaceEntryKind.File, pdf.LongLength))
        let stage = NativeDocumentStage((_ string, _ CancellationToken) -> ValueTask.FromResult(
            NativeDocumentAccess(files, AuthorizeVersion: (_ DocumentFileVersion, _ CancellationToken) -> ValueTask.FromResult[bool?](true))))
        let provider = ProviderPlanning.Bind("anthropic", nil, nil, _ -> {})
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work") with {
            UserModel = UserMessageModel(ProviderPlanning.Route(provider), ImmutableArray.Create("application/pdf"))
        }, documentStage: stage)
        let admissionFiles = RecordingExecutionTarget(stat: (_ string, _ CancellationToken) ->
            ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, pdf.LongLength, DateTimeOffset.UnixEpoch)))
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock), filesForPath: _ -> admissionFiles)
        let full = "{\"type\":\"file\",\"path\":\"$path\"}"
        let ranged = "{\"type\":\"file\",\"path\":\"$path\",\"lineRange\":{\"start\":1,\"end\":2}}"
        let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"inspect this\",\"attachments\":[$ranged,$full,$full]}"),
            "turns", false)
        let queued = await queue.EnqueueMessageAsync(request)
        Assert.Equal(0, files.Opens)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.NonApiRetry(nil, 0.0, "streaming_error", "retry")),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let requests = List[JsonElement]()
        let work = Work(model) with { Input = FifoWork(queued), FinishAttempt = (context, result) -> {
            requests.Add(HistoryPreparation.PrepareRequest(JsonElement.Parse("{}"), context.Conversation,
                HistoryPreparationOptions(ClientKind.Anthropic, ProviderType.Anthropic, "test", true)))
            return Task.FromResult(result)
        } }
        Assert.True(rig.Driver.TryEnqueue(work))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        Assert.Equal(2, requests.Count)
        let rows = rig.Events.Read(nil, 100).Where(row -> row.Type is "session.binary_asset" or "user.message").ToArray()
        Assert.Equal([]string{"session.binary_asset", "user.message"}, rows.Select(row -> row.Type).ToArray())
        let recorded = rows[1].Snapshot().Data.GetProperty("attachments")
        Assert.Equal("* $path", recorded[0].GetProperty("taggedFilesEntry").GetString())
        Assert.Equal(recorded[1].GetProperty("assetId").GetString(), recorded[2].GetProperty("assetId").GetString())
        let url = "data:application/pdf;base64," + Convert.ToBase64String(pdf)
        for prepared in requests {
            let user = Assert.Single(prepared.GetProperty("messages").EnumerateArray().Where(
                row -> row.GetProperty("role").GetString() == "user"))
            let content = user.GetProperty("content")
            Assert.Equal(url, content[2].GetProperty("file").GetProperty("file_data").GetString())
            Assert.Equal(url, content[4].GetProperty("file").GetProperty("file_data").GetString())
        }
        let replayed = ConversationReducer.Replay(rows.Select(row -> row.Snapshot()))
        let parts = Assert.IsType[PartsContent](Assert.Single(replayed.ChatMessages).Content).Value
        Assert.Contains("<tagged_files>\n* $path\n</tagged_files>", Assert.IsType[TextPart](parts[0]).Text)
        Assert.Equal(url, Assert.IsType[FilePart](parts[2]).FileData)
        Assert.Equal(url, Assert.IsType[FilePart](parts[4]).FileData)
        Assert.Equal(1, files.Opens)
        Assert.Equal(1, files.Reads)
        Assert.All(admissionFiles.Calls, (call string) -> Assert.Equal("stat:$path", call))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    @InlineData(nil)
    public async func LocalImageUsesWorkspaceBytesAndVisionGatesRequest(vision bool?) Task {
        let png = TinyPng()
        let url = "data:image/png;base64," + Convert.ToBase64String(png)
        let provider = ProviderPlanning.Bind("openai", nil, nil, _ -> {})
        let primary = "/main"
        let path = "/other/diagram.PNG"
        let remote = "/remote/reference.png"
        let files = RecordingExecutionTarget(stat: (_ string, _ CancellationToken) ->
            ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, png.LongLength, DateTimeOffset.UnixEpoch)),
            read: (_ string) -> MemoryStream(png, false))
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture(primary) with {
            UserModel = UserMessageModel(ProviderPlanning.Route(provider), ImmutableArray[string].Empty, vision)
        }, authorizedImageFiles: (selected string) -> if selected == path { files } else { nil })
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock), filesForPath: _ -> files)
        let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"inspect this\",\"attachments\":[" +
            "{\"type\":\"file\",\"path\":\"$path\"},{\"type\":\"file\",\"path\":\"$remote\"}]}"), "turns", false)
        let queued = await queue.EnqueueMessageAsync(request)
        let chunks = StreamingChunkBuilder("test-stream")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil),
            []ModelStep{ModelStep.Chunk(chunks.Build(true, content: "answer"))})})
        Assert.True(rig.Driver.TryEnqueue(Work(model) with {
            Input = FifoWork(queued),
            OnChunk = _ -> {
                let context = Assert.Single(model.Calls)
                let prepared = HistoryPreparation.PrepareRequest(JsonElement.Parse("{}"), context.Conversation,
                    HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "test", vision == true))
                let user = Assert.Single(prepared.GetProperty("messages").EnumerateArray().Where(
                    row -> row.GetProperty("role").GetString() == "user"))
                let content = user.GetProperty("content")
                let text = content[0].GetProperty("text").GetString()!!
                Assert.Equal(vision == true, text.Contains("<system_reminder>\nThe images the user referred to", StringComparison.Ordinal))
                Assert.EndsWith("<tagged_files>\n* $remote\n</tagged_files>", text)
                Assert.Equal("Image file at path $path", content[1].GetProperty("text").GetString())
                Assert.Equal(3, content.GetArrayLength())
                if vision == true {
                    Assert.Equal(url, content[2].GetProperty("image_url").GetProperty("url").GetString())
                } else {
                    Assert.Equal("text", content[2].GetProperty("type").GetString())
                    Assert.Equal("<an image attachment was omitted from this request because image input is unavailable for the current model>",
                        content[2].GetProperty("text").GetString())
                }
                return ValueTask.CompletedTask
            }
        }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        let rows = rig.Events.Read(nil, 100).Where(row -> row.Type is "session.binary_asset" or "user.message").ToArray()
        Assert.Equal([]string{"session.binary_asset", "user.message"}, rows.Select(row -> row.Type).ToArray())
        let attachment = rows[1].Snapshot().Data.GetProperty("attachments")[0]
        Assert.Equal(rows[0].Snapshot().Data.GetProperty("assetId").GetString(), attachment.GetProperty("assetId").GetString())
        Assert.False(attachment.TryGetProperty("taggedFilesEntry", out _))
        let replayed = ConversationReducer.Replay(rows.Select(row -> row.Snapshot()))
        let replayedParts = Assert.IsType[PartsContent](Assert.Single(replayed.ChatMessages).Content).Value
        Assert.Equal(url, Assert.IsType[ImagePart](replayedParts[2]).Url)
        Assert.Equal([]string{"stat:$path", "stat:$remote", "stat:$path", "read:$path"}, files.Calls.ToArray())
    }

    @Theory
    @InlineData("vision")
    @InlineData("unknown")
    @InlineData("absent")
    public async func BlobOnlyImageUsesTheSameVisionGateForReminderAndPart(capability string) Task {
        let vision = capability == "vision"
        let route = ProviderPlanning.Route(ProviderPlanning.Bind("openai", nil, nil, _ -> {}))
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work") with {
            UserModel = if capability == "absent" { nil } else {
                UserMessageModel(route, ImmutableArray[string].Empty, if vision { true } else { nil })
            }
        })
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock))
        let data = Convert.ToBase64String(TinyPng())
        let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"inspect this\",\"attachments\":[" +
            "{\"type\":\"blob\",\"mimeType\":\"image/png\",\"data\":\"$data\"}]}"), "turns", false)
        let queued = await queue.EnqueueMessageAsync(request)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        var prepared = default(JsonElement)
        let work = Work(model) with { Input = FifoWork(queued), FinishAttempt = (context, result) -> {
            prepared = HistoryPreparation.PrepareRequest(JsonElement.Parse("{}"), context.Conversation,
                HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "test", vision))
            return Task.FromResult(result)
        } }
        Assert.True(rig.Driver.TryEnqueue(work))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        let user = Assert.Single(prepared.GetProperty("messages").EnumerateArray().Where(
            row -> row.GetProperty("role").GetString() == "user"))
        let content = user.GetProperty("content")
        let text = content[0].GetProperty("text").GetString()!!
        Assert.Equal(vision, text.Contains("<system_reminder>\nThe images the user referred to", StringComparison.Ordinal))
        Assert.Equal(3, content.GetArrayLength())
        if vision { Assert.Equal("data:image/png;base64,$data", content[2].GetProperty("image_url").GetProperty("url").GetString()) }
        else {
            Assert.Equal("text", content[2].GetProperty("type").GetString())
            Assert.Equal("<an image attachment was omitted from this request because image input is unavailable for the current model>",
                content[2].GetProperty("text").GetString())
        }
    }

    @Theory
    @InlineData("no_policy")
    @InlineData("denied")
    @InlineData("missing")
    @InlineData("too_large")
    @InlineData("range")
    public async func UnstagedImagesKeepOnlyTheFrozenPathAndNoReminder(reason string) Task {
        let route = ProviderPlanning.Route(ProviderPlanning.Bind("openai", nil, nil, _ -> {}))
        let path = "/work/photo.png"
        let png = TinyPng()
        let files = RecordingExecutionTarget(stat: (_ string, _ CancellationToken) ->
            if reason == "missing" { ValueTask.FromResult[WorkspaceStat?](nil) } else {
                let size = if reason == "too_large" { 12L * 1024 * 1024 } else { png.LongLength }
                ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, size, DateTimeOffset.UnixEpoch))
            }, read: (_ string) -> MemoryStream(png, false))
        let resolver Func[string, IWorkspaceFiles?]? = if reason == "no_policy" { nil } else {
            (selected string) -> if selected == path && reason != "denied" { files } else { nil }
        }
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work") with {
            UserModel = UserMessageModel(route, ImmutableArray[string].Empty, true)
        }, authorizedImageFiles: resolver)
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock), filesForPath: _ -> files)
        let lineRange = if reason == "range" { ",\"lineRange\":{\"start\":1,\"end\":1}" } else { "" }
        let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"inspect this\",\"attachments\":[" +
            "{\"type\":\"file\",\"path\":\"$path\"$lineRange}]}"), "turns", false)
        let queued = await queue.EnqueueMessageAsync(request)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { Input = FifoWork(queued) }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        let rows = rig.Events.Read(nil, 100).Where(row -> row.Type is "session.binary_asset" or "user.message").ToArray()
        let row = Assert.Single(rows)
        Assert.Equal("user.message", row.Type)
        let attachment = row.Snapshot().Data.GetProperty("attachments")[0]
        let frozen = attachment.GetProperty("taggedFilesEntry").GetString()!!
        if reason == "range" { Assert.Equal("* $path", frozen) }
        Assert.Equal(reason == "too_large", attachment.TryGetProperty("omittedReason", out let omission))
        if reason == "too_large" { Assert.Equal(reason, omission.GetString()) }
        Assert.Equal(if reason == "too_large" { 2 } else { 1 }, files.Calls.Count)
        Assert.All(files.Calls, (call string) -> Assert.Equal("stat:$path", call))
        let prepared = HistoryPreparation.PrepareRequest(JsonElement.Parse("{}"), Assert.Single(model.Calls).Conversation,
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "test", true))
        let user = Assert.Single(prepared.GetProperty("messages").EnumerateArray().Where(
            message -> message.GetProperty("role").GetString() == "user"))
        let text = user.GetProperty("content").GetString()!!
        Assert.DoesNotContain("The images the user referred to", text, StringComparison.Ordinal)
        Assert.EndsWith("<tagged_files>\n$frozen\n</tagged_files>", text)
        let replayed = ConversationReducer.Replay(rows.Select(eventRow -> eventRow.Snapshot()))
        Assert.Equal(text, Assert.IsType[TextContent](Assert.Single(replayed.ChatMessages).Content).Value)
    }

    @Fact
    public async func ImageStageKeepsDeepMixedAttachmentsAndReusesPathsWithinTheReadBudget() Task {
        let png = TinyPng()
        let deep = "{\"type\":\"extension_context\",\"payload\":" + String('[', 80) + "1" + String(']', 80) + "}"
        let photo = "{\"type\":\"file\",\"path\":\"photo.png\"}"
        let attachments = JsonElement.Parse("[$photo,$deep,$photo,{\"type\":\"file\",\"path\":\"large.png\"}," +
            "{\"type\":\"file\",\"path\":\"later.png\"}]", JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let calls = List[string]()
        let files = RecordingExecutionTarget(stat: (path string, _ CancellationToken) -> {
            calls.Add("stat:$path")
            let size = if path == "photo.png" { png.LongLength } else { 3L * 1024 * 1024 }
            return ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, size, DateTimeOffset.UnixEpoch))
        }, read: (path string) -> {
            calls.Add("read:$path")
            return if path == "photo.png" { MemoryStream(png, false) } else { Stream.Null }
        })
        let staged = await AttachmentImageStage.PrepareAsync(attachments, (_ string) -> files, asset -> {
            calls.Add("record")
            Assert.Equal(Convert.ToBase64String(png), asset.Payload.GetProperty("data").GetString())
            return Task.CompletedTask
        }, CancellationToken.None)
        Assert.True(staged.HasImage)
        Assert.Equal(attachments[1].GetRawText(), staged.Attachments[1].GetRawText())
        Assert.Equal(staged.Attachments[0].GetProperty("assetId").GetString(), staged.Attachments[2].GetProperty("assetId").GetString())
        Assert.Equal("staging_budget", staged.Attachments[4].GetProperty("omittedReason").GetString())
        Assert.Equal([]string{"stat:photo.png", "read:photo.png", "record", "stat:large.png", "read:large.png", "stat:later.png"},
            calls.ToArray())
    }

    private func TinyPng() []uint8 -> Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQKLgAAAH8AVl9dcI/AAAAAElFTkSuQmCC")

    @Fact
    public async func OmissionPathsCannotExhaustTheSupportedImageAllowance() Task {
        let png = TinyPng()
        let entries = Enumerable.Range(0, 17).Select(i -> "{\"type\":\"file\",\"path\":\"diagram${i}.svg\"}")
        let attachments = JsonElement.Parse("[" + string.Join(",", entries) + ",{\"type\":\"file\",\"path\":\"photo.png\"}]")
        let stats = List[string]()
        let files = RecordingExecutionTarget(stat: (path string, _ CancellationToken) -> {
            stats.Add(path)
            return ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, png.LongLength, DateTimeOffset.UnixEpoch))
        }, read: (path string) -> {
            Assert.Equal("photo.png", path)
            return MemoryStream(png, false)
        })
        let staged = await AttachmentImageStage.PrepareAsync(attachments, (_ string) -> files, asset -> {
            Assert.Equal(Convert.ToBase64String(png), asset.Payload.GetProperty("data").GetString())
            return Task.CompletedTask
        }, CancellationToken.None)

        Assert.True(staged.HasImage)
        Assert.Equal("unsupported_format", staged.Attachments[15].GetProperty("omittedReason").GetString())
        Assert.False(staged.Attachments[16].TryGetProperty("omittedReason", out _))
        Assert.DoesNotContain("diagram16.svg", stats)
        Assert.True(staged.Attachments[17].TryGetProperty("assetId", out _))
    }

    @Fact
    public async func UnsupportedLocalImageKeepsItsPathAndRendersAnOmissionWithoutReadingBytes() Task {
        let path = "/work/diagram.svg"
        let files = RecordingExecutionTarget(stat: (_ string, _ CancellationToken) ->
            ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, 42, DateTimeOffset.UnixEpoch)),
            read: (_ string) -> throw InvalidOperationException("Unsupported image bytes must not be read."))
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work"),
            authorizedImageFiles: (selected string) -> if selected == path { files } else { nil })
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock), filesForPath: _ -> files)
        let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"inspect this\",\"attachments\":[" +
            "{\"type\":\"file\",\"path\":\"$path\"}]}"), "turns", false)
        let queued = await queue.EnqueueMessageAsync(request)
        let chunks = StreamingChunkBuilder("test-stream")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil),
            []ModelStep{ModelStep.Chunk(chunks.Build(true, content: "answer"))})})
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { Input = FifoWork(queued) }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        let run = Assert.Single(drained.Runs)
        if run is RunResult.Failed { Assert.Fail(Assert.IsType[RunResult.Failed](run).Message) }
        Assert.IsType[RunResult.Completed](run)
        let rows = rig.Events.Read(nil, 100)
        Assert.DoesNotContain(rows, row -> row.Type == "session.binary_asset")
        let replayed = ConversationReducer.Replay(rows.Select(row -> row.Snapshot()))
        let parts = Assert.IsType[PartsContent](Assert.Single(replayed.ChatMessages).Content).Value
        Assert.Contains("<tagged_files>\n* $path\n</tagged_files>", Assert.IsType[TextPart](parts[0]).Text)
        Assert.Equal("Image file at path $path\n[image/svg+xml omitted: the model reads PNG, JPEG, WebP and GIF images only]",
            Assert.IsType[TextPart](parts[1]).Text)
    }

    @Fact
    public async func BatchControlsAreResolvedBeforeCaptureAndDoNotLeakToNextItem() Task {
        let capturedModes = List[string?]()
        using let rig = Rig(promptInputs: (work, _, _) -> {
            capturedModes.Add(work.AgentMode)
            return PreparationCapture("/work")
        })
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock))
        let empty = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"turns\",\"mode\":null,\"reasoningEffort\":\"low\"," +
            "\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{\"type\":\"object\"}},\"messages\":[]}"))
        let next = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"turns\",\"agentMode\":\"plan\",\"messages\":[{\"prompt\":\"next\"}]}"))
        let _ = await queue.EnqueueMessagesAsync(empty)
        let _ = await queue.EnqueueMessagesAsync(next)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        for item in (await queue.SnapshotAsync()).Items {
            Assert.True(rig.Driver.TryEnqueue(Work(model) with { Input = item }))
        }
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.Equal(2, drained.Runs.Length)
        Assert.Equal("continuation", model.Calls[0].Phase)
        Assert.Equal(CatalogEffort.Low, model.Calls[0].Reasoning?.Effort)
        Assert.Null(model.Calls[1].Reasoning)
        let body = JsonElement.Parse("{}")
        let firstRequest = ChatRequestOptions.Prepare(body, false, nil, nil, turn: model.Calls[0].Config)
        Assert.Equal("object", firstRequest.GetProperty("response_format").GetProperty("json_schema")
            .GetProperty("schema").GetProperty("type").GetString())
        Assert.Null(model.Calls[1].Config.ResponseFormat)
        Assert.False(ChatRequestOptions.Prepare(body, false, nil, nil, turn: model.Calls[1].Config)
            .TryGetProperty("response_format", out _))
        Assert.Equal([]string?{nil, "plan"}, capturedModes.ToArray())
        let user = Assert.Single(rig.Events.Read(nil, 100).Where(row -> row.Type == "user.message")).Snapshot().Data
        Assert.Equal("plan", user.GetProperty("agentMode").GetString())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AnthropicContinuationUsesLastArrangedWireTurn(signedTool bool) Task {
        let provider = ProviderPlanning.Bind("anthropic", nil, nil, _ -> {})
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work") with {
            UserModel = UserMessageModel(ProviderPlanning.Route(provider), ImmutableArray[string].Empty)
        })
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(offline: true, offlineAllowedHosts: []string{"api.anthropic.com"}),
            clock: rig.Clock, knobs: EmptyKnobs(rig.Clock))
        let options = JsonElement.Parse("{\"model\":\"x/claude-sonnet-4-5\",\"providers\":[" +
            "{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"claude-sonnet-4-5\"}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let _ = await rig.Events.EmitAsync("turns", EventEmission("user.message",
            JsonElement.Parse("{\"content\":\"Read the file\"}")), CancellationToken.None)
        if signedTool {
            let thinking = "{\"type\":\"thinking\",\"thinking\":\"checking\",\"signature\":\"signed\"}"
            let tool = "{\"type\":\"tool_use\",\"id\":\"call_read\",\"name\":\"read\",\"input\":{}}"
            let _ = await rig.Events.EmitAsync("turns", EventEmission("assistant.message",
                JsonElement.Parse("{\"messageId\":\"tool\",\"content\":\"\",\"apiCallId\":\"same-call\",\"providerId\":\"x\"," +
                    "\"reasoningBlocks\":{\"provider\":\"anthropic-messages\",\"blocks\":[$thinking],\"orderedBlocks\":[$thinking,$tool]}," +
                    "\"toolRequests\":[{\"name\":\"read\",\"toolCallId\":\"call_read\",\"arguments\":{}}]}")), CancellationToken.None)
            let _ = await rig.Events.EmitAsync("turns", EventEmission("tool.execution_complete",
                JsonElement.Parse("{\"toolCallId\":\"call_read\",\"success\":true,\"result\":{\"content\":\"ok\"}}")), CancellationToken.None)
        }
        let _ = await rig.Events.EmitAsync("turns", EventEmission("assistant.message",
            JsonElement.Parse("{\"messageId\":\"reply\",\"content\":\"final reply\",\"apiCallId\":\"same-call\",\"providerId\":\"x\"}")),
            CancellationToken.None)
        let _ = await rig.Events.EmitAsync("turns", EventEmission("session.info",
            JsonElement.Parse("{\"infoType\":\"tip\",\"message\":\"not visible\",\"responsesReasoning\":" +
                "{\"model\":\"m\",\"initialEffort\":\"low\",\"effort\":\"medium\"}}")), CancellationToken.None)
        let history = rig.Events.ReadConversation().ChatMessages
        Assert.Equal(MessageRole.Assistant, history[history.Count - 2].Role)
        Assert.Equal(MessageRole.ResponsesReasoningBoundary, history[history.Count - 1].Role)
        if signedTool { Assert.Equal(MessageRole.Tool, history[history.Count - 3].Role) }
        let wires = List[JsonElement]()
        let hooks = ModelRequestHooks(Dispatch: (_ TurnAttemptContext, attempt ProviderAttempt, _ CancellationToken) -> {
            wires.Add(JsonElement.Parse(attempt.WireBody.Span))
            let fixture = File.OpenRead(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
            return Task.FromResult(ProviderHttpResponse.FromWire(attempt.Url, HttpStatusCode.OK,
                []FetchHeader{FetchHeader("Content-Type", "text/event-stream")}, fixture))
        })
        let model = ProviderModelClient((_ TurnAttemptContext) -> engine.Fetch.CreateProviderTurn(session.Providers,
            session.ModelSelection, _ -> AnthropicConverter(_ -> throw NotSupportedException())),
            (_ TurnAttemptContext) -> JsonElement.Parse("{\"max_tokens\":2048,\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024}}"),
            hooks: hooks)
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock))
        let request = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"turns\",\"messages\":[]}"))
        let batch = await queue.EnqueueMessagesAsync(request)
        Assert.True(rig.Driver.TryEnqueue(TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(), Input: FifoWork(batch))))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        Assert.Single(rig.Events.Read(nil, 100).Where(row -> row.Type == "user.message"))
        if signedTool {
            let wire = Assert.Single(wires)
            Assert.Equal("enabled", wire.GetProperty("thinking").GetProperty("type").GetString())
            let messages = wire.GetProperty("messages")
            let last = messages[messages.GetArrayLength() - 1]
            Assert.Equal("user", last.GetProperty("role").GetString())
            Assert.Equal("tool_result", last.GetProperty("content")[0].GetProperty("type").GetString())
            let signed = messages[messages.GetArrayLength() - 2]
            Assert.Equal("assistant", signed.GetProperty("role").GetString())
            let blocks = signed.GetProperty("content")
            Assert.Equal("thinking", blocks[0].GetProperty("type").GetString())
            Assert.Equal("tool_use", blocks[1].GetProperty("type").GetString())
            Assert.Equal("final reply", blocks[2].GetProperty("text").GetString())
        } else {
            Assert.Empty(wires)
            Assert.DoesNotContain(rig.Events.Read(nil, 100), row -> row.Type == "system.message")
        }
    }

    @Fact
    public async func PreparationEmitFailureEndsRunWithoutCallingModel() Task {
        using let rig = Rig(promptInputs: (_, _, _) -> PreparationCapture("/work"), stamp: emission -> {
            if emission.Type == "user.message" { throw InvalidOperationException("private attachment detail") }
            return emission.Data
        })
        let send = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"turns\",\"messages\":[{\"prompt\":\"primary\"}]}"))
        let queue = SessionQueue(rig.Events, RecursiveReadWriteLock.CreateSessionLock(rig.Clock))
        let batch = await queue.EnqueueMessagesAsync(send)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{})
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { Input = FifoWork(batch) }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        let run = Assert.IsType[RunResult.Failed](Assert.Single(drained.Runs))
        Assert.IsType[FailedRun.InternalRunError](run.Failure)
        Assert.Equal("ok", run.Outcome.Kind)
        Assert.Empty(model.Calls)
        let records = rig.Events.Read(nil, 100)
        Assert.Equal("session.run_started", records[0].Type)
        Assert.Equal("session.run_ended", records.Last().Type)
        let failure = Assert.Single(records, record -> record.Type == "session.error")
        Assert.Equal("session.error", failure.Type)
        let data = failure.Snapshot().Data
        Assert.Equal(batch.Primary!!.MessageId, data.GetProperty("originatingMessageId").GetString())
        Assert.DoesNotContain("private attachment detail", data.GetProperty("message").GetString()!!)
    }

    @Fact
    public async func SteeringDuringToolPhaseJoinsTheNextRequestAfterToolResultsWithoutHooks() Task {
        var hookCalls = 0
        let hooks = UserMessagePreparationHooks(
            UserPromptSubmitted: (_ UserMessageRunIdentity, options SendMessageOptions) -> {
                hookCalls++
                return Task.FromResult(options.Prompt)
            },
            UserPromptTransformed: (_ UserMessageRunIdentity, text string) -> {
                hookCalls++
                return Task.FromResult(text)
            })
        let inFlight = List[int32]()
        var tools = 0
        var lane SessionQueue? = nil
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture("claude-fixture"), userHooks: hooks, steering: true,
            invokeTool: async (_ TurnAttemptContext, _ TurnToolCall, _ SessionEventCore.RunWriter, _ CancellationToken) -> {
                if ++tools == 1 {
                    for prompt in []string{"first steer", "second steer", "third steer"} {
                        let _ = await lane!!.EnqueueImmediateAsync(Steer(prompt), ImmediateClass.Visible)
                    }
                }
                return TurnToolEffect("tool result", TurnToolResult.Success, nil)
            })
        lane = rig.Queue
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("tool_calls", calls: []ToolCall{ToolCall("call", FunctionInput("fixture", "{}"))}, useToolNames: true),
            Response("tool_calls", calls: []ToolCall{ToolCall("answer", FunctionInput("fixture", "{}"))}, useToolNames: true),
            Response("stop", "done")
        })
        let requests = List[ImmutableList[CanonicalMessage]]()
        model.OnDispatch = _ -> {
            requests.Add(ModelConversation.BuildRequestMessages(rig.Events.ReadConversation(), nil))
            inFlight.Add(rig.Queue.SnapshotAsync().GetAwaiter().GetResult().InFlight.Length)
        }
        using let run = rig.Cancellation.BeginRun()
        Assert.IsType[RunResult.Completed](await rig.Driver.RunAsync(Work(model), run).WaitAsync(TestWatchdog.Timeout))
        Assert.Equal(3, requests.Count)
        // The assistant message answering the steering clears the display before the run ends.
        Assert.Equal[int32]([]int32{0, 3, 0}, inFlight)
        let second ImmutableList[CanonicalMessage] = requests[1]
        let tool = second.FindLastIndex(message -> message.Role == MessageRole.Tool)
        Assert.Equal(second.Count - 4, tool)
        Assert.Equal[string]([]string{"first steer", "second steer", "third steer"},
            second.Skip(tool + 1).Select(message -> (message.Content as TextContent)!!.Value))
        Assert.All(second.Skip(tool + 1), message -> {
            Assert.Equal(MessageRole.User, message.Role)
            Assert.Equal(RequestSlot.F1, message.Slot)
        })
        Assert.DoesNotContain(second, message -> (message.Content as TextContent)?.Value.Contains("<current_datetime>") == true)
        Assert.Equal(0, hookCalls)
        let steering = rig.Events.Read(nil, 100).Where(row -> row.Type == "user.message").Select(row -> row.Snapshot().Data).ToArray()
        Assert.Equal(3, steering.Length)
        let interaction = ProjectionField.Text(rig.Events.Read(nil, 100).First(row -> row.Type == "session.run_started")
            .Snapshot().Data, "interactionId")
        Assert.All(steering, (data JsonElement) -> {
            Assert.Equal("steering", ProjectionField.Text(data, "delivery"))
            Assert.Equal(interaction, ProjectionField.Text(data, "interactionId"))
            Assert.Equal(data.GetProperty("content").GetString(), data.GetProperty("transformedContent").GetString())
        })
        Assert.Empty((await rig.Queue.SnapshotAsync()).InFlight)
        let history = rig.Events.ReadPersistedConversation().ChatMessages
        let answered = history.FindLastIndex(message -> message.Role == MessageRole.User)
        Assert.Equal("third steer", (history[answered].Content as TextContent)!!.Value)
        Assert.Equal(MessageRole.Assistant, history[answered + 1].Role)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func AbortClearsInFlightSteeringWithoutAnAnsweringAssistantMessage(clearQueue bool) Task {
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture("claude-fixture"), steering: true)
        let _ = await rig.Queue.EnqueueImmediateAsync(Steer("steer"), ImmediateClass.Visible)
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("stop", "never") with { Steps = []ModelStep{delay} }
        })
        using let run = rig.Cancellation.BeginRun()
        let pending = rig.Driver.RunAsync(Work(model), run)
        let _ = await delay.NextArmingAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
        Assert.Single((await rig.Queue.SnapshotAsync()).InFlight)
        if clearQueue {
            // session.abort clears the lanes before it cancels the run.
            Assert.True(await rig.Queue.ClearPendingForAbortAsync(CancellationToken.None))
            Assert.Empty((await rig.Queue.SnapshotAsync()).InFlight)
        }
        await rig.Cancellation.AbortAsync()
        Assert.IsType[FailedRun.AbortedRun](Assert.IsType[RunResult.Failed](
            await pending.WaitAsync(TestWatchdog.Timeout)).Failure)
        Assert.DoesNotContain(rig.Events.Read(nil, 100), row -> row.Type == "assistant.message")
        Assert.Empty((await rig.Queue.SnapshotAsync()).InFlight)
    }

    @Fact
    public async func SteeringReplacesTheRunClientTurnIdAndAnAbsentValueClearsIt() Task {
        var calls = 0
        var lane SessionQueue? = nil
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture("claude-fixture"), steering: true,
            invokeTool: async (_ TurnAttemptContext, _ TurnToolCall, _ SessionEventCore.RunWriter, _ CancellationToken) -> {
                calls++
                let extra = if calls == 1 { ",\"clientTurnId\":\"steer-turn\"" } else { "" }
                let _ = await lane!!.EnqueueImmediateAsync(Steer("steer $calls", extra), ImmediateClass.Visible)
                return TurnToolEffect("tool result", TurnToolResult.Success, nil)
            })
        lane = rig.Queue
        let batch = await rig.Queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"turns\",\"clientTurnId\":\"client-turn\",\"messages\":[{\"prompt\":\"primary\"}]}")))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("tool_calls", calls: []ToolCall{ToolCall("one", FunctionInput("fixture", "{}"))}, useToolNames: true),
            Response("tool_calls", calls: []ToolCall{ToolCall("two", FunctionInput("fixture", "{}"))}, useToolNames: true),
            Response("stop", "done")
        })
        let seen = List[string?]()
        model.OnDispatch = _ -> seen.Add(rig.Driver.RunClientTurnId)
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { Input = FifoWork(batch) }))
        Assert.IsType[RunResult.Completed](Assert.Single(
            Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync()).Runs))
        Assert.Equal[string?]([]string?{"client-turn", "steer-turn", nil}, seen)
        let steering = rig.Events.Read(nil, 100).Where(row -> row.Type == "user.message").Skip(1)
            .Select(row -> row.Snapshot().Data).ToArray()
        Assert.Equal[string?]([]string?{"steer-turn", nil}, steering.Select(data -> ProjectionField.Text(data, "clientTurnId")))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SteeringQueuedBeforeAnAttemptLandsInThatRequestsF1(attached bool) Task {
        using let rig = Rig(promptInputs: (_, _, _) -> PhaseCapture("claude-fixture"), steering: true,
            invokeTool: (_ TurnAttemptContext, _ TurnToolCall, _ SessionEventCore.RunWriter, _ CancellationToken) ->
                Task.FromResult(TurnToolEffect("tool result", TurnToolResult.Success)))
        let attachments = if attached { ",\"attachments\":[{\"type\":\"file\",\"path\":\"/steering.txt\"}]" } else { "" }
        let _ = await rig.Queue.EnqueueImmediateAsync(Steer("early steer", ",\"displayPrompt\":\"shown\"" + attachments),
            ImmediateClass.Visible)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            Response("tool_calls", calls: []ToolCall{ToolCall("call", FunctionInput("fixture", "{}"))}, useToolNames: true),
            Response("stop", "done")
        })
        let requests = List[ImmutableList[CanonicalMessage]]()
        model.OnDispatch = _ -> requests.Add(ModelConversation.BuildRequestMessages(rig.Events.ReadConversation(), nil))
        using let run = rig.Cancellation.BeginRun()
        Assert.IsType[RunResult.Completed](await rig.Driver.RunAsync(Work(model), run).WaitAsync(TestWatchdog.Timeout))
        let first = requests[0][requests[0].Count - 1]
        Assert.Equal(RequestSlot.F1, first.Slot)
        let expected = if attached { "early steer\n\n\n\n<tagged_files>\n* /steering.txt\n</tagged_files>" }
                       else { "early steer" }
        Assert.Equal(expected, (first.Content as TextContent)!!.Value)
        let answered = requests[1].Single(message -> message.Role == MessageRole.User)
        Assert.Equal(RequestSlot.E, answered.Slot)
        Assert.Equal(expected, (answered.Content as TextContent)!!.Value)
        Assert.Equal(MessageRole.Assistant, requests[1][requests[1].IndexOf(answered) + 1].Role)
        let rows = rig.Events.Read(nil, 100)
        let data = rows.Single(row -> row.Type == "user.message").Snapshot().Data
        Assert.Equal("shown", ProjectionField.Text(data, "content"))
        Assert.Equal("early steer", ProjectionField.Text(data, "transformedContent"))
        let replayed = ConversationReducer.Replay(rows.Select(row -> row.Snapshot()))
        let replayedUser = Assert.Single(replayed.ChatMessages.Where(message -> message.Role == MessageRole.User))
        Assert.Equal(expected, Assert.IsType[TextContent](replayedUser.Content).Value)
    }

    private func Steer(prompt string, extra string = "") ValidatedSend ->
        SendRequests.ReadSingle(JsonElement.Parse("{\"sessionId\":\"turns\",\"prompt\":\"$prompt\",\"mode\":\"immediate\"$extra}"))

    private func PreparationCapture(cwd string) PromptCapture ->
        PromptCapture(JsonElement.Parse("{\"assembler\":{\"currentWorkingDirectory\":\"$cwd\",\"osType\":\"linux\"},\"variables\":{}}"))

    @Fact
    public async func ReusesPreparedPromptAndToolsAcrossRunsAtDifferentTimes() Task {
        let clock = ManualTimeProvider()
        let environment = Dictionary[string, string?]()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock,
            knobs: EnvironmentKnobRegistry(LogEnvironment(environment), clock))
        let options = JsonElement.Parse("{\"clientName\":\"test\",\"model\":\"x/sonnet\",\"systemMessage\":{\"content\":\"host content\"}," +
            "\"providers\":[{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"sonnet\",\"systemMessage\":{\"content\":" +
            "[{\"content\":\"model first\",\"isStatic\":true},{\"content\":\"model second\"}]}}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let route = session.Route!!
        let driver = route.TurnDriver
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil)),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let work = Work(model)
        Assert.True(driver.TryEnqueue(work with { InteractionId = "first" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        clock.Advance(TimeSpan.FromDays(1))
        Assert.True(driver.TryEnqueue(work with { InteractionId = "second" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())

        let first = model.Calls[0].PreparedPrompt!!
        let second = model.Calls[1].PreparedPrompt!!
        Assert.Same(first, second)
        Assert.EndsWith("model first\n\nmodel second", first.SystemMessage)
        Assert.DoesNotContain("host content", first.SystemMessage)
        Assert.Null(first.Tools)
        let prompts = route.Events.Read(nil, 100).Where(record -> record.Type == "system.message").ToArray()
        Assert.Equal(2, prompts.Length)
        let left = prompts[0].Snapshot()
        let right = prompts[1].Snapshot()
        Assert.NotEqual(left.Timestamp, right.Timestamp)
        Assert.Equal(Encoding.UTF8.GetBytes(left.Data.GetProperty("content").GetString()!!),
            Encoding.UTF8.GetBytes(right.Data.GetProperty("content").GetString()!!))
        let firstId = left.Data.GetProperty("interactionId").GetString()
        let secondId = right.Data.GetProperty("interactionId").GetString()
        Assert.True(Guid.TryParseExact(firstId, "D", out let firstGuid))
        Assert.True(Guid.TryParseExact(secondId, "D", out let secondGuid))
        Assert.Equal(4, firstGuid.Version)
        Assert.Equal(4, secondGuid.Version)
        Assert.NotEqual(firstId, secondId)
        Assert.Equal(firstId, model.Calls[0].Origin!!.InteractionId)
        Assert.Equal(secondId, model.Calls[1].Origin!!.InteractionId)
        let projection = route.Events.ReadConversation()
        Assert.Empty(projection.ChatMessages)
        let projected = Assert.Single(projection.SystemContextMessages).Value
        Assert.Equal(secondId, projected.InteractionId)
        Assert.Equal("test", projected.Metadata.GetValueOrDefault().GetProperty("variables").GetProperty("gitCommitTrailer")
            .GetProperty("clientName").GetString())

        environment["GH_HOST"] = "github.fixture.test"
        Assert.True(driver.TryEnqueue(work with { InteractionId = "different-host" }))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let third = model.Calls[2].PreparedPrompt!!
        Assert.NotEqual(second.Fingerprint, third.Fingerprint)
        Assert.Equal(second.SystemMessage, third.SystemMessage)
    }

    @Fact
    public async func PreparedPromptRedactsBeforeEscapingAndRespondsToNewRegistrations() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: EmptyKnobs(clock))
        let options = JsonElement.Parse("{\"model\":\"x/model<&fixture\",\"coauthor\":{\"login\":\"invalid login\",\"email\":\"bad\"}," +
            "\"systemMessage\":{\"content\":[{\"content\":\"host first\"},{\"content\":\"host second\"}]}," +
            "\"providers\":[{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture-key\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"model<&fixture\",\"name\":\"Display name<&fixture\"}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let route = session.Route!!
        let driver = route.TurnDriver
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })

        using let id = process.Redaction.Register("model<&fixture")
        Assert.True(driver.TryEnqueue(Work(model)))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let first = model.Calls[0].PreparedPrompt!!
        Assert.Contains("id=\"x/******\"", first.SystemMessage)
        Assert.Contains("Display name&lt;&amp;fixture", first.SystemMessage)
        Assert.EndsWith("host first\n\nhost second", first.SystemMessage)

        Assert.True(process.Redaction.AddClientValues([]string{"name<&fixture"}))
        Assert.True(driver.TryEnqueue(Work(model)))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let second = model.Calls[1].PreparedPrompt!!
        Assert.NotEqual(first.Fingerprint, second.Fingerprint)
        Assert.Contains("name=\"Display ******\"", second.SystemMessage)
        Assert.DoesNotContain("name&lt;&amp;fixture", second.SystemMessage)
        let records = route.Events.Read(nil, 100).Where(record -> record.Type == "system.message").ToArray()
        Assert.Equal(2, records.Length)
        Assert.Equal(first.SystemMessage, records[0].Snapshot().Data.GetProperty("content").GetString())
        let published = records[1].Snapshot().Data
        Assert.Equal(second.SystemMessage, published.GetProperty("content").GetString())
        Assert.False(published.GetProperty("metadata").GetProperty("variables").GetProperty("gitCommitTrailer")
            .TryGetProperty("coauthor", out _))
    }

    @Theory
    @InlineData("system")
    @InlineData("developer")
    public async func PreparedPromptUsesPublicationMatcherWithoutRedactingTheFixedRole(role string) Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        using let roleLease = filter.Register(role)
        var captured = false
        var registered = false
        let inputs = PromptCapture(JsonElement.Parse("{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\"," +
            "\"modelId\":\"fixture\",\"modelDisplayName\":\"late<&secret\",\"systemMessageContent\":\"host $role\"}," +
            "\"variables\":{\"gitCommitTrailer\":{\"sessionId\":\"session\",\"clientName\":\"client $role\"}}}"))
        using let events = SessionEventCore(RegistryKey("fixture", 1), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true, redaction: filter, stamp: emission -> {
                if emission.Type == "system.message" {
                    Assert.True(captured)
                    registered = filter.AddClientValues([]string{"late<&secret"})
                }
                return emission.Data
            })
        using let cancellation = SessionTurnCancellation()
        let driver = TurnLoopDriver(events, cancellation, clock, (_, _, _) -> {
            captured = true
            return inputs
        })
        let model = ScriptedModelClient(clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(driver.TryEnqueue(Work(model)))
        let drained = Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        Assert.True(registered)
        let content = model.Calls[0].PreparedPrompt!!.SystemMessage
        Assert.Contains("name=\"******\"", content)
        Assert.DoesNotContain("late&lt;&amp;secret", content)
        Assert.EndsWith("host ******", content)
        let data = Assert.Single(events.Read(nil, 100).Where(record -> record.Type == "system.message")).Snapshot().Data
        Assert.Equal("system", data.GetProperty("role").GetString())
        Assert.Equal(content, data.GetProperty("content").GetString())
        Assert.Equal("client ******", data.GetProperty("metadata").GetProperty("variables")
            .GetProperty("gitCommitTrailer").GetProperty("clientName").GetString())
    }

    @Fact
    public async func PreparedPromptUsesTheSameAvailableDefaultOfferingAsInference() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(offline: true, offlineAllowedHosts: []string{"second.invalid"}),
            clock: clock, knobs: EmptyKnobs(clock))
        let options = JsonElement.Parse("{\"providers\":[" +
            "{\"name\":\"first\",\"type\":\"anthropic\",\"baseUrl\":\"https://first.invalid\",\"apiKey\":\"first-fixture-key\"}," +
            "{\"name\":\"second\",\"type\":\"anthropic\",\"baseUrl\":\"https://second.invalid\",\"apiKey\":\"second-fixture-key\"}]," +
            "\"models\":[{\"provider\":\"first\",\"id\":\"claude-sonnet-5.5\",\"name\":\"Unavailable default\"," +
            "\"systemMessage\":{\"content\":\"wrong offering\"}},{\"provider\":\"second\",\"id\":\"claude-sonnet-5.5\"," +
            "\"name\":\"Available default\",\"systemMessage\":{\"content\":\"right offering\"}}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        Assert.Equal("default", session.ModelSelection.Source)
        Assert.Null(session.Providers.ResolveModel("claude-sonnet-5.5"))
        using let turn = engine.Fetch.CreateProviderTurn(session.Providers, session.ModelSelection,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()))
        Assert.Equal("second", turn.Model.Provider!!.Id)
        let driver = session.Route!!.TurnDriver
        let model = ScriptedModelClient(clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        Assert.True(driver.TryEnqueue(Work(model)))
        Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        let prompt = model.Calls[0].PreparedPrompt!!.SystemMessage
        Assert.Contains("name=\"Available default\"", prompt)
        Assert.EndsWith("right offering", prompt)
    }

    @Fact
    public async func CancelledBeforeAttemptAbortsWithoutProviderFailure() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let model = ScriptedModelClient(rig.Clock, Array.Empty[ModelScript]())
        var settled RunResult? = nil
        let work = Work(model) with { Settle = result -> {
            settled = result
            return Task.CompletedTask
        } }
        await rig.Cancellation.AbortAsync()
        let result = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(work, run))
        let failure = Assert.IsType[FailedRun.AbortedRun](result.Failure)
        let abort = Assert.IsType[AttemptOutcome.UserAbort](failure.LastAttempt)
        Assert.Equal(TurnCancellationSource.Main, abort.Source)
        Assert.Null(abort.ResultClass)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S05_006, 1), result.Message)
        Assert.Same(result, settled)
        Assert.Empty(model.Calls)
        AssertPairs(rig, []string{})
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("session.run_started", start.Type)
        Assert.Equal("session.run_ended", end.Type)
        Assert.False(events.TryRead(out _))
    }

    @Fact
    public async func DispatchedApiFailureStillReportsProviderFailure() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let error = AttemptOutcome.ApiError("invalid_request", JsonElement.Parse("{\"status\":400}"),
            nil, nil, false, false, false, nil, "Provider rejected the request.")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(error)})
        let result = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(Work(model), run))
        let failure = Assert.IsType[FailedRun.RawApiFailure](result.Failure)
        Assert.Equal("invalid_request", failure.LastAttempt.ResultClass)
        Assert.Single(model.Calls)
        AssertMarker(events, "session.run_started")
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let failed))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("model.call_failure", failed.Type)
        Assert.Equal("api", failed.Snapshot().Data.GetProperty("failureKind").GetString())
        Assert.Equal("assistant.turn_end", end.Type)
        Assert.True(events.TryRead(out let terminal))
        Assert.Equal("session.error", terminal.Type)
        AssertMarker(events, "session.run_ended")
        Assert.False(events.TryRead(out _))
    }

    @Fact
    public async func InterruptCancelsOnlyTheCurrentHttpRegistration() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay}),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let observed = TaskCompletionSource[AttemptOutcome](TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = (_, result) -> {
            let _ = observed.TrySetResult(result.Outcome)
            return Task.FromResult(result)
        } }
        let completion = rig.Driver.RunAsync(work, run)
        let requestToken = await delay.NextArmingAsync()
        await rig.Cancellation.InterruptAttemptAsync()
        Assert.IsType[AttemptOutcome.SteeringInterrupted](await observed.Task)
        Assert.IsType[RunResult.Completed](await completion)
        Assert.True(requestToken.IsCancellationRequested)
        Assert.False(run.MainToken.IsCancellationRequested)
        Assert.Equal(2, model.Calls.Length)
        AssertPairs(rig, []string{"0", "1"})
    }

    @Fact
    public async func UserAbortReportsMainSourceAndLetsTheAttemptFinish() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        })
        let work = Work(model) with { FinishAttempt = async (_, result) -> {
            entered.SetResult()
            await finish.Task
            return result
        } }
        let completion = rig.Driver.RunAsync(work, run)
        let requestToken = await delay.NextArmingAsync()
        await rig.Cancellation.AbortAsync()
        await entered.Task
        try {
            Assert.False(completion.IsCompleted)
            Assert.True(requestToken.IsCancellationRequested)
            Assert.Equal([]string{"session.run_started", "assistant.turn_start"},
                rig.Events.Read(nil, 10).Select(item -> item.Type).ToArray())
        } finally { finish.SetResult() }
        let result = Assert.IsType[RunResult.Failed](await completion)
        let abort = Assert.IsType[AttemptOutcome.UserAbort](result.Failure.LastAttempt)
        Assert.Equal("Request was aborted.", abort.ErrorText)
        Assert.Equal("Error: Request was aborted.", result.Message)
        Assert.Equal(TurnCancellationSource.Main, abort.Source)
        Assert.True(run.MainToken.IsCancellationRequested)
        AssertPairs(rig, []string{"0"})
        AssertMarker(events, "session.run_started")
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let failure))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("model.call_failure", failure.Type)
        Assert.Equal(result.Message, failure.Snapshot().Data.GetProperty("errorMessage").GetString())
        Assert.Equal("transport", failure.Snapshot().Data.GetProperty("failureKind").GetString())
        Assert.Equal("assistant.turn_end", end.Type)
        AssertMarker(events, "session.run_ended")
    }

    @Fact
    public async func MainAbortWinsWhenInterruptionCancelsHttpFirst() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let blocked = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let mainCallback = run.MainToken.Register(() -> {
            blocked.SetResult()
            release.Task.GetAwaiter().GetResult()
        })
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        })
        let seen = TaskCompletionSource[AttemptOutcome](TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = (_, result) -> {
            seen.SetResult(result.Outcome)
            return Task.FromResult(result)
        } }
        let completed = rig.Driver.RunAsync(work, run)
        let _ = await delay.NextArmingAsync()
        let abort = rig.Cancellation.AbortAsync()
        try {
            await blocked.Task
            Assert.True(run.MainToken.IsCancellationRequested)
            await rig.Cancellation.InterruptAttemptAsync()
            let observed = Assert.IsType[AttemptOutcome.UserAbort](await seen.Task)
            Assert.Equal(TurnCancellationSource.Main, observed.Source)
        } finally { release.SetResult() }
        await abort
        let result = Assert.IsType[RunResult.Failed](await completed)
        let failure = Assert.IsType[FailedRun.AbortedRun](result.Failure)
        let outcome = Assert.IsType[AttemptOutcome.UserAbort](failure.LastAttempt)
        Assert.Equal(TurnCancellationSource.Main, outcome.Source)
        Assert.Single(model.Calls)
        AssertPairs(rig, []string{"0"})
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func MainAbortWinsAtCompletionHandoffAfterInterruptionWasChosen(dispatched bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        }, markDispatched: dispatched)
        rig.Driver.BeforeFinishAttemptForTest = outcome -> {
            Assert.IsType[AttemptOutcome.SteeringInterrupted](outcome)
            run.RequestCancellation()
        }
        var completedWith AttemptOutcome? = nil
        let work = Work(model) with { FinishAttempt = (_, result) -> {
            completedWith = result.Outcome
            return Task.FromResult(result)
        } }
        let completion = rig.Driver.RunAsync(work, run)
        let _ = await delay.NextArmingAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        await rig.Cancellation.InterruptAttemptAsync()
        let failed = Assert.IsType[RunResult.Failed](await completion.WaitAsync(TestLiveness.Watchdog))
        let observed = Assert.IsType[AttemptOutcome.UserAbort](completedWith)
        Assert.Equal(TurnCancellationSource.Main, observed.Source)
        Assert.Same(observed, Assert.IsType[FailedRun.AbortedRun](failed.Failure).LastAttempt)
        AssertMarker(events, "session.run_started")
        Assert.True(events.TryRead(out let start))
        Assert.Equal("assistant.turn_start", start.Type)
        if dispatched {
            Assert.True(events.TryRead(out let failure))
            Assert.Equal("model.call_failure", failure.Type)
            Assert.Equal("transport", failure.Snapshot().Data.GetProperty("failureKind").GetString())
        }
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_end", end.Type)
        AssertMarker(events, "session.run_ended")
        Assert.False(events.TryRead(out _))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func ClosingSessionKeepsTheAdmittedTurnWriterUntilTurnEnd(disconnectOwner bool, retain bool) Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let clock = ManualTimeProvider()
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: EmptyKnobs(clock))
        using let connection = engine.OpenConnection(authenticated: true)
        if !disconnectOwner {
            let _ = connection.StartWriter(FramingSelector.Create(FramingKind.Ndjson, Pipe().Reader),
                InProcessFrameSink(_ -> {}), error -> { throw error })
        }
        using let session = engine.OpenSession(CancellationToken.None, owner: connection, suppressStart: true)
        let route = session.Route!!
        using let retention = if retain { engine.Routes.TryReference(route.Key, retain: true)!! } else { nil }
        using let admission = engine.Routes.TryAdmit(route.Key)!!
        let delay = ModelStep.Delay(TimeSpan.FromMinutes(1))
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{delay})
        })
        let finishing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = async (_, result) -> {
            finishing.SetResult()
            await release.Task
            return result
        } }
        Assert.True(route.TurnDriver.TryEnqueue(work))
        let drain = route.TurnDriver.DrainQueueAsync()
        let http = await delay.NextArmingAsync()
        try {
            if disconnectOwner {
                connection.Dispose()
                // Barrier for the retirement claim, which must not wait on the run.
                let _ = await engine.Routes.Lifecycle.RunSessionAsync[bool](session.PublicId, false, true,
                    _ -> Task.FromResult(true), CancellationToken.None)
                if retain {
                    Assert.False(session.IsClosing)
                    Assert.False(http.IsCancellationRequested)
                    session.Dispose()
                }
            } else { session.Dispose() }
            Assert.True(session.IsClosing)
            await finishing.Task
            Assert.False(route.TurnDriver.TryEnqueue(work))
            Assert.False(session.CloseCompletion.IsCompleted)
            Assert.True(engine.Routes.IsRegistered(route.Key))
        } finally { release.SetResult() }
        Assert.IsType[QueueDrainResult.Aborted](await drain)
        Assert.False(session.CloseCompletion.IsCompleted)
        admission.Dispose()
        await session.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        Assert.False(engine.Routes.IsRegistered(route.Key))
        AssertPairs(route.Events, []string{"0"}, prepared: true, terminal: disconnectOwner && !retain)
    }

    @Fact
    public async func AwaitedCloseFromTurnCallbacksIsRejectedWithoutClosingTheSession() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let clock = ManualTimeProvider()
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: EmptyKnobs(clock))
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let route = session.Route!!
        let model = ScriptedModelClient(clock, []ModelScript{ModelScript(AttemptOutcome.ResponseEmitted(nil))})
        let work = Work(model) with {
            FinishAttempt = async (_, result) -> {
                let closing = session.DisposeAsync(clock).AsTask()
                Assert.True(closing.IsCompleted)
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> closing)
                return result
            },
            Settle = async (_) -> {
                let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> {
                    let closing = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None)
                    Assert.True(closing.IsCompleted)
                    return closing
                })
                Assert.False(session.IsClosing)
                session.Dispose()
                Assert.False(session.CloseCompletion.IsCompleted)
            }
        }
        Assert.True(route.TurnDriver.TryEnqueue(work))
        let aborted = Assert.IsType[QueueDrainResult.Aborted](await route.TurnDriver.DrainQueueAsync())
        Assert.Single(aborted.Runs)
        await session.CloseCompletion
        AssertPairs(route.Events, []string{"0"}, prepared: true)
    }

    @Fact
    public async func AbortDuringSuccessfulCompletionDoesNotStartTheNextQueuedRun() Task {
        using let rig = Rig()
        using let events = rig.Events.SubscribeBroadcast()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { FinishAttempt = async (_, result) -> {
            entered.SetResult()
            await release.Task
            return result
        } }
        Assert.True(rig.Driver.TryEnqueue(work))
        Assert.True(rig.Driver.TryEnqueue(Work(model)))
        let drain = rig.Driver.DrainQueueAsync()
        await entered.Task
        try { await rig.Cancellation.AbortAsync() } finally { release.SetResult() }
        let aborted = Assert.IsType[QueueDrainResult.Aborted](await drain)
        let failed = Assert.IsType[RunResult.Failed](Assert.Single(aborted.Runs))
        Assert.IsType[AttemptOutcome.UserAbort](failed.Failure.LastAttempt)
        Assert.Single(model.Calls)
        AssertPairs(rig, []string{"0"})
        AssertMarker(events, "session.run_started")
        Assert.True(events.TryRead(out let start))
        Assert.True(events.TryRead(out let end))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.Equal("assistant.turn_end", end.Type)
        AssertMarker(events, "session.run_ended")
        Assert.False(events.TryRead(out _))
        Assert.Single(Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync()).Runs)
    }

    @Fact
    public async func AbortDuringSettlementOverridesTheCompletedRun() Task {
        using let rig = Rig()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil)), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let settling = TaskCompletionSource[RunResult](TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = Work(model) with { Settle = async (result) -> {
            settling.SetResult(result)
            await release.Task
        } }
        Assert.True(rig.Driver.TryEnqueue(work))
        Assert.True(rig.Driver.TryEnqueue(Work(model)))
        let drain = rig.Driver.DrainQueueAsync()
        let recorded = await settling.Task
        try { await rig.Cancellation.AbortAsync() } finally { release.SetResult() }
        let aborted = Assert.IsType[QueueDrainResult.Aborted](await drain)
        Assert.IsType[RunResult.Completed](recorded)
        let result = Assert.IsType[RunResult.Failed](Assert.Single(aborted.Runs))
        Assert.Equal("user_abort", result.Outcome.TerminalReason)
        let marker = Assert.Single(rig.Events.Read(nil, 100), record -> record.Type == "session.run_ended")
        Assert.Equal("aborted", marker.Snapshot().Data.GetProperty("outcome").GetString())
        Assert.Single(model.Calls)
        AssertPairs(rig, []string{"0"})
        Assert.Single(Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync()).Runs)
    }

    @Fact
    public async func SetupAndLifecycleCancellationAreIndependentOfTheRun() Task {
        using let rig = Rig()
        let setup = rig.Cancellation.BeginSetup()
        let lifecycle = rig.Cancellation.BeginLifecycleWork()
        await rig.Cancellation.AbortAsync(preserveLifecycle: true)
        Assert.True(setup.IsCancellationRequested)
        Assert.False(lifecycle.IsCancellationRequested)
        let nextSetup = rig.Cancellation.BeginSetup()
        using let run = rig.Cancellation.BeginRun()
        await rig.Cancellation.AbortAsync()
        Assert.True(run.MainToken.IsCancellationRequested)
        Assert.True(lifecycle.IsCancellationRequested)
        Assert.False(nextSetup.IsCancellationRequested)
    }

    @Fact
    public async func AnUnrelatedCancellationExceptionDoesNotBecomeAUserAbort() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let unrelated = OperationCanceledException()
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{ModelStep.Error(() -> unrelated)})
        })
        let failure = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> rig.Driver.RunAsync(Work(model), run))
        Assert.Same(unrelated, failure)
        AssertPairs(rig, []string{"0"})
    }

    @Fact
    public async func ScriptedChunksAndDelayUseOnlyTheManualClock() Task {
        using let rig = Rig()
        let delay = ModelStep.Delay(TimeSpan.FromSeconds(5))
        let chunks = StreamingChunkBuilder("script")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.ResponseEmitted(nil), []ModelStep{
                ModelStep.Chunk(chunks.Build(true, content: "first")),
                delay,
                ModelStep.Chunk(chunks.Build(true, content: "second")),
                delay
            })
        })
        let seen = List[string?]()
        Assert.True(rig.Driver.TryEnqueue(Work(model) with { OnChunk = chunk -> {
            seen.Add(chunk.Content)
            return ValueTask.CompletedTask
        } }))
        let drained = rig.Driver.DrainQueueAsync()
        let _ = await delay.NextArmingAsync()
        Assert.IsType[QueueDrainResult.Busy](await rig.Driver.DrainQueueAsync())
        rig.Clock.Advance(TimeSpan.FromSeconds(4))
        Assert.Equal("first", Assert.Single(seen))
        Assert.False(drained.IsCompleted)
        rig.Clock.Advance(TimeSpan.FromSeconds(1))
        let _ = await delay.NextArmingAsync()
        Assert.False(drained.IsCompleted)
        rig.Clock.Advance(TimeSpan.FromSeconds(5))
        let result = Assert.IsType[QueueDrainResult.Drained](await drained)
        Assert.IsType[RunResult.Completed](Assert.Single(result.Runs))
        Assert.Equal([]string?{"first", "second"}, seen.ToArray())
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func RetryUsesContinuationReturnedByFinishAttempt(allowRetry bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let streamed = ContinuationState(InterruptedReplyPrefix: "partial reply")
        let processed = streamed with { InterruptedReplyPrefix = "processed partial reply", RetryBudgetRemaining = allowRetry }
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(AttemptOutcome.NonApiRetry(nil, 0.0, "streaming_error", "stream interrupted"), Continuation: streamed),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let work = Work(model) with { FinishAttempt = (_, result) ->
            Task.FromResult(if result.Outcome is AttemptOutcome.NonApiRetry { result with { Continuation = processed } } else { result }) }
        let result = await rig.Driver.RunAsync(work, run)
        if allowRetry {
            Assert.IsType[RunResult.Completed](result)
            Assert.Equal(2, model.Calls.Length)
            Assert.Same(processed, model.Calls[1].Continuation)
        } else {
            let failed = Assert.IsType[RunResult.Failed](result)
            Assert.Equal(0U, Assert.IsType[FailedRun.RetriesExhausted](failed.Failure).RetryCount)
            Assert.Single(model.Calls)
        }
        Assert.Same(processed, result.Continuation)
    }

    @Fact
    public async func FailureReturnedByFinishAttemptIsReportedBeforeRetry() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let first = AttemptOutcome.ResponseEmitted(nil)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{
            ModelScript(first), ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        let error = AttemptOutcome.NonApiRetry(nil, 0.0, "streaming_error", "completion failed")
        let work = Work(model) with { FinishAttempt = (_, result) ->
            Task.FromResult(if Object.ReferenceEquals(result.Outcome, first) { result with { Outcome = error } } else { result }) }

        Assert.IsType[RunResult.Completed](await rig.Driver.RunAsync(work, run))
        Assert.Equal(2, model.Calls.Length)
        let observed = AssertLoopPersistence(rig.Events, events)
        Assert.Equal([]string{"session.run_started", "assistant.turn_start", "model.call_failure", "assistant.turn_retry", "session.info"},
            observed.Take(5).Select(record -> record.Type).ToArray())
        let failure = observed[2]
        Assert.Equal("completion failed", failure.Snapshot().Data.GetProperty("errorMessage").GetString())
        let notice = Assert.Single(observed, record -> record.Type == "session.info")
        Assert.Equal("model_retry", notice.Snapshot().Data.GetProperty("infoType").GetString())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S05_008), notice.Snapshot().Data.GetProperty("message").GetString())
    }

    @Fact
    public async func RateLimitExhaustionUsesOnlyActualBackoffAndTheCatalogFormat() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let events = rig.Events.SubscribeBroadcast()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let error = ApiError(429)
        let model = ScriptedModelClient(rig.Clock, Enumerable.Repeat(ModelScript(error), 6))
        let work = Work(model)
        let pending = driver.RunAsync(work with { Config = work.Config with { Model = "fixture" } }, run)
        var total = TimeSpan.Zero
        for nominalMs in []int32{6000, 7000, 9000, 13000, 21000} {
            let delay = await clock.NextDelayAsync()
            Assert.InRange(delay.Ticks / TimeSpan.TicksPerMillisecond, int64(nominalMs * 8 / 10), int64(nominalMs * 12 / 10))
            total += delay
            rig.Clock.Advance(delay)
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        let exhaustion = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
        Assert.Equal(5U, exhaustion.RetryCount)
        Assert.Equal(total, exhaustion.TotalWait)
        let seconds = total.TotalSeconds.ToString("F2", CultureInfo.InvariantCulture)
        let summary = InterfaceStrings.Format(StringKeys.S05_003, []StringSlot{
            StringSlot("retries", "5"), StringSlot("seconds", seconds), StringSlot("last error", "provider failed")
        })
        let formatted = InterfaceStrings.Format(StringKeys.S05_004, []StringSlot{StringSlot("message value", summary)}) +
            InterfaceStrings.Format(StringKeys.S05_004, 1, []StringSlot{StringSlot("last API error message", "provider failed")})
        Assert.Equal("Error: Failed to get response from the AI model; retried 5 times (total retry wait time: $seconds seconds)" +
            " Last error: provider failed (Cause: provider failed)", formatted)
        Assert.Equal(formatted, failed.Message)
        Assert.Same(work.Continuation, failed.Continuation)
        Assert.Equal(6, model.Calls.Length)
        Assert.All(model.Calls, call -> {
            Assert.Equal("0", call.TurnId)
            Assert.Same(model.Calls[0].Conversation, call.Conversation)
            Assert.False(call.OmitHistoricalBinaries)
        })
        var retries = 0
        let observed = AssertLoopPersistence(rig.Events, events)
        for record in observed {
            if record.Type != "assistant.turn_retry" { continue }
            let snapshot = record.Snapshot()
            Assert.True(record.Ephemeral)
            Assert.Equal("0", snapshot.Data.GetProperty("turnId").GetString())
            Assert.Equal("fixture", snapshot.Data.GetProperty("model").GetString())
            Assert.Equal("rate_limit", snapshot.Data.GetProperty("reason").GetString())
            retries++
        }
        Assert.Equal(5, retries)
        Assert.DoesNotContain(observed, record -> record.Type == "session.info")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func NonApiRetriesUseTheSharedBudgetAndInjectedClock(program bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let error = AttemptOutcome.NonApiRetry("connection", 2.0,
            if program { "program_endpoint_unavailable" } else { "connect-stage" }, "Provider unavailable.")
        let delays = if program { []int32{2} } else { []int32{1, 2, 4, 8, 8} }
        let model = ScriptedModelClient(rig.Clock, Enumerable.Repeat(ModelScript(error), delays.Length + 1))
        let work = Work(model)
        let pending = driver.RunAsync(work with { Config = work.Config with { MaxRetries = if program { 0U } else { 5U } } }, run)
        for i in 0 ... delays.Length {
            let delay = await clock.NextDelayAsync()
            Assert.Equal(TimeSpan.FromSeconds(delays[i]), delay)
            Assert.Equal(i + 1, model.Calls.Length)
            rig.Clock.Advance(delay)
        }
        let result = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal(uint32(delays.Length), Assert.IsType[FailedRun.RetriesExhausted](result.Failure).RetryCount)
        Assert.Equal(delays.Length + 1, model.Calls.Length)
        Assert.False(clock.Armed.Reader.TryRead(out _))
        let failures = rig.Events.TailEphemeral().Where(item -> item.Type == "model.call_failure").ToArray()
        Assert.Equal(delays.Length + 1, failures.Length)
        Assert.All(failures, item -> Assert.Equal("transport", item.Snapshot().Data.GetProperty("failureKind").GetString()))
    }

    @Fact
    public async func FirstSlowStreamAtTheThresholdUsesTheSingularLimitMessage() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let clock = RetryClock(rig.Clock)
        let delay = ModelStep.Delay(TimeSpan.FromSeconds(300))
        let error = AttemptOutcome.NonApiRetry("incomplete_stream", 1.0, "streaming_error", "Stream ended early.")
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(error, []ModelStep{delay})})
        let work = Work(model)
        let pending = TurnLoopDriver(rig.Events, rig.Cancellation, clock).RunAsync(
            work with { Config = work.Config with { MaxSlowStreamRetries = 0U } }, run)
        let _ = await delay.NextArmingAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
        rig.Clock.Advance(TimeSpan.FromSeconds(300))
        let failure = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
        let message = InterfaceStrings.Format(StringKeys.S05_005, []StringSlot{
            StringSlot("attempts", "1"), StringSlot("seconds", "300"), StringSlot("last error", error.LastErrorMessage)
        })
        Assert.Equal(InterfaceStrings.Format(StringKeys.S05_004, []StringSlot{StringSlot("message value", message)}),
            failure.Message)
        Assert.Single(model.Calls)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(400, "chat")
    @InlineData(181, "chat")
    @InlineData(61, "responses")
    public async func OverCapServerDelayReturnsRawApiError(seconds int32, wire string) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let error = ApiError(429, "retry-after", seconds.ToString(CultureInfo.InvariantCulture))
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(error)})
        let work = Work(model)
        let config = TurnLoopConfig.ForTurn(work.Config, "fixture", "{}", wire, Array.Empty[string]())
        let failure = Assert.IsType[RunResult.Failed](await driver.RunAsync(work with { Config = config }, run)
            .WaitAsync(TestLiveness.Watchdog))
        Assert.Same(error, Assert.IsType[FailedRun.RawApiFailure](failure.Failure).LastAttempt)
        Assert.Equal("provider failed", failure.Message)
        Assert.Single(model.Calls)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Theory
    @InlineData("retry-after", "5", true)
    @InlineData("retry-after", "6", false)
    @InlineData("retry-after-ms", "5001", false)
    public async func ReducedContextUsesSharedRecoveryCreditOnlyWithinServerDelayCap(header string, value string, retry bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let headers = Dictionary[string, []string](StringComparer.OrdinalIgnoreCase){[header] = []string{value}}
        let reduced = AttemptOutcome.ApiError("context_limit", JsonElement.Parse("{}"), nil, nil, false, false, false,
            nil, "Prompt is too long.", wire: WireError(400, headers, nil), promptReducedForContextLimit: true)
        let refresh = ApiError(401, refreshed: true)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(reduced), ModelScript(refresh)})
        let work = Work(model)
        let config = work.Config with { MaxRetries = 0U,
            RateLimitRetryPolicy = work.Config.RateLimitRetryPolicy with { MaxRetryAfterSeconds = 5.0 } }
        let pending = driver.RunAsync(work with { Config = config }, run)
        let armed = clock.Armed.Reader.WaitToReadAsync(run.MainToken).AsTask()
        let first = await Task.WhenAny(pending, armed).WaitAsync(TestWatchdog.Timeout)
        Assert.Same(if retry { armed as Task } else { pending as Task }, first)
        if retry {
            let delay = await clock.NextDelayAsync()
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            rig.Clock.Advance(delay)
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
        if retry {
            let exhausted = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
            Assert.Same(refresh, exhausted.LastAttempt)
            Assert.Equal(1U, exhausted.RetryCount)
            Assert.Equal(2, model.Calls.Length)
        } else {
            Assert.Same(reduced, Assert.IsType[FailedRun.RawApiFailure](failed.Failure).LastAttempt)
            Assert.Single(model.Calls)
        }
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Fact
    public async func Transient401WithoutRefreshMakesOnlyTwoOneSecondRetries() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        using let live = rig.Events.SubscribeBroadcast()
        let clock = RetryClock(rig.Clock)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let error = ApiError(401)
        let model = ScriptedModelClient(rig.Clock, Enumerable.Repeat(ModelScript(error), 3))
        let pending = driver.RunAsync(Work(model), run)
        for i in 0 ... 2 {
            let delay = await clock.NextDelayAsync()
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            rig.Clock.Advance(delay)
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.IsType[FailedRun.RawApiFailure](failed.Failure)
        Assert.Equal(3, model.Calls.Length)
        Assert.False(clock.Armed.Reader.TryRead(out _))
        let notices = AssertLoopPersistence(rig.Events, live).Where(record -> record.Type == "session.info").ToArray()
        Assert.Equal(2, notices.Length)
        Assert.All(notices, notice -> {
            let data = notice.Snapshot().Data
            Assert.Equal("model_retry", data.GetProperty("infoType").GetString())
            Assert.Equal(InterfaceStrings.Format(StringKeys.S05_009), data.GetProperty("message").GetString())
        })
    }

    @Fact
    public async func ChangingRecoveriesShareOneExtraRetry() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let changed = ApiError(400, processorDelay: 0.0, changed: true)
        let refresh = ApiError(401, refreshed: true)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(changed), ModelScript(refresh)})
        let work = Work(model)
        let failed = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(work with {
            Config = work.Config with { MaxRetries = 0U }
        }, run))
        let exhausted = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
        Assert.Same(refresh, exhausted.LastAttempt)
        Assert.Equal(1U, exhausted.RetryCount)
        Assert.Equal(TimeSpan.Zero, exhausted.TotalWait)
        Assert.Equal(2, model.Calls.Length)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func CancellingLongBackoffReportsOnlyElapsedWaitAndNeverDispatchesAgain(delayedResumption bool,
                                                                                       delayedCallback bool) Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let waited = TimeSpan.FromMilliseconds(35)
        let beforeTimerReturns Action? = if delayedResumption { () -> {
            rig.Clock.Advance(waited)
            using let blocker = if delayedCallback {
                run.MainToken.Register(() -> {
                    // This newer registration runs before the backoff cancellation callback.
                    Assert.True(run.MainToken.IsCancellationRequested)
                    rig.Clock.Advance(TimeSpan.FromSeconds(5))
                    run.RequestCancellation()
                })
            } else { CancellationTokenRegistration() }
            run.CancelAsync().WaitAsync(TestLiveness.Watchdog).GetAwaiter().GetResult()
            // Task.Delay cannot resume the turn until CreateTimer returns.
            rig.Clock.Advance(TimeSpan.FromSeconds(5))
        } } else { nil }
        let clock = RetryClock(rig.Clock, beforeTimerReturns)
        let driver = TurnLoopDriver(rig.Events, rig.Cancellation, clock)
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(ApiError(429, "retry-after", "21"))})
        let work = Work(model)
        let config = work.Config with { RateLimitRetryPolicy = work.Config.RateLimitRetryPolicy with { MaxRetryAfterSeconds = 21.0 } }
        let pending = driver.RunAsync(work with { Config = config }, run)
        Assert.Equal(TimeSpan.FromSeconds(21), await clock.NextDelayAsync())
        if !delayedResumption {
            rig.Clock.Advance(waited)
            run.RequestCancellation()
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal("user_abort", failed.Outcome.TerminalReason)
        Assert.Equal("Error: Request was aborted.", failed.Message)
        Assert.Equal(waited, Assert.IsType[FailedRun.AbortedRun](failed.Failure).TotalWait)
        Assert.Single(model.Calls)
    }

    @Theory
    @InlineData(500, "false", false, false, false)
    @InlineData(418, nil, true, false, true)
    @InlineData(408, nil, false, false, true)
    @InlineData(408, nil, false, true, false)
    public func FinalStatusRetryShrinksUnlessVetoedOrKnownUploadTimeout(status int32, header string?,
                                                                      extra bool, upload bool, shrink bool) {
        let config = ScriptedModelClient.Config() with {
            ErrorCodesToRetry = if extra { ImmutableArray.Create(RetryStatusRange(418, 418)) } else { ImmutableArray[RetryStatusRange].Empty }
        }

        let api = ApiError(status, "x-should-retry", header, upload: upload)
        let plan = ApiRetryPolicy.Plan(config, TurnRetryBudget(config.MaxRetries - 1U), api, ManualTimeProvider())
        if header == "false" { Assert.Null(plan) }
        else {
            Assert.NotNull(plan)
            Assert.Equal(shrink, plan.Value.ShrinkHistoricalBinaries)
        }
    }

    @Fact
    public async func ConfirmedUploadTimeoutVetoDoesNotPlanAReductionOrResend() Task {
        using let rig = Rig()
        using let run = rig.Cancellation.BeginRun()
        let error = ApiError(408, "x-should-retry", "false", upload: true, uploadRecovery: () -> {
            throw InvalidOperationException("Vetoed recovery must not plan a reduction.")
        })
        let model = ScriptedModelClient(rig.Clock, []ModelScript{ModelScript(error)})
        let failed = Assert.IsType[RunResult.Failed](await rig.Driver.RunAsync(Work(model), run))
        Assert.IsType[FailedRun.RawApiFailure](failed.Failure)
        Assert.Single(model.Calls)
    }

    @Theory
    @InlineData("3", true)
    @InlineData("6", false)
    public func StatusRetry401HonorsServerDelayAndCap(seconds string, retry bool) {
        let config = ScriptedModelClient.Config()
        let policy = config with { RateLimitRetryPolicy = config.RateLimitRetryPolicy with { MaxRetryAfterSeconds = 5.0 } }
        let headers = Dictionary[string, []string](StringComparer.OrdinalIgnoreCase)
        headers.Add("x-should-retry", []string{"true"})
        headers.Add("retry-after", []string{seconds})
        let api = AttemptOutcome.ApiError("authentication", JsonElement.Parse("{}"), nil, nil, false, false, false,
            nil, "provider failed", wire: WireError(401, headers, nil), responseStatus: 401)
        let plan = ApiRetryPolicy.Plan(policy, TurnRetryBudget(), api, ManualTimeProvider())
        Assert.Equal(retry, plan.HasValue)
        if plan != nil { Assert.InRange(plan.Value.Delay.TotalSeconds, 3.0, 3.6) }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func Authorized401UsesStatusBackoffAndFinalRetryShrink(configured bool) {
        let config = ScriptedModelClient.Config() with {
            MaxRetries = 3U,
            ErrorCodesToRetry = if configured { ImmutableArray.Create(RetryStatusRange(401, 401)) } else { ImmutableArray[RetryStatusRange].Empty }
        }
        let api = ApiError(401, "x-should-retry", if configured { nil } else { "true" })
        let plan = ApiRetryPolicy.Plan(config, TurnRetryBudget(2U), api, ManualTimeProvider())
        Assert.NotNull(plan)
        Assert.InRange(plan.Value.Delay.TotalSeconds, 1.6, 2.4)
        Assert.True(plan.Value.ShrinkHistoricalBinaries)
    }

    @Theory
    @InlineData("cyber_policy", false)
    @InlineData("content_policy_violation", false)
    @InlineData("invalid_prompt", false)
    @InlineData("content_filter", false)
    @InlineData("overloaded_error", true)
    public func SuccessfulResponseStreamErrorsUseStatuslessPolicy(code string, canRetry bool) {
        let payload = JsonElement.Parse("{\"error\":{\"code\":\"$code\"},\"status\":400}")
        let api = AttemptOutcome.ApiError("api_error", payload, nil, nil, false, false, false, nil, "provider failed",
            responseStatus: 200)
        let plan = ApiRetryPolicy.Plan(ScriptedModelClient.Config(), TurnRetryBudget(), api, ManualTimeProvider())
        Assert.Equal(canRetry, plan.HasValue)
        if !canRetry {
            let withStatus = AttemptOutcome.ApiError("api_error", payload, 0.0, nil, true, false, false, nil, "provider failed",
                responseStatus: 500)
            Assert.Null(ApiRetryPolicy.Plan(ScriptedModelClient.Config(), TurnRetryBudget(), withStatus, ManualTimeProvider()))
        }
    }

    private func ApiError(status int32, name string = "", value string? = nil, processorDelay float64? = nil,
                          changed bool = false, refreshed bool = false, upload bool = false,
                          uploadRecovery Func[UploadRetry?]? = nil) AttemptOutcome.ApiError {
        let headers = Dictionary[string, []string](StringComparer.OrdinalIgnoreCase)
        if value != nil { headers.Add(name, []string{value}) }
        let wire = WireError(status, headers, nil)
        return AttemptOutcome.ApiError("api_error", JsonElement.Parse("{}"), processorDelay,
            if changed { "image_error" } else { nil }, refreshed, changed, false, nil, "provider failed",
            wire: wire, responseStatus: status, recognizedUploadTimeout: upload, uploadRecovery: uploadRecovery)
    }

    private sealed class RetryClock(inner ManualTimeProvider, beforeTimerReturns Action? = nil) : TimeProvider {
        internal let Armed Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()

        internal func NextDelayAsync() Task[TimeSpan] -> Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            beforeTimerReturns?.Invoke()
            let _ = Armed.Writer.TryWrite(dueTime)
            return timer
        }
    }

    @Fact
    public async func RollsOverWithoutACapAndStopsWhenDelayExceedsBudget() Task {
        using let rig = Rig()
        let state = ContinuationState(ConsecutiveEmptyResponses: 2U, RetryBudgetRemaining: false)
        let error = AttemptOutcome.NonApiRetry(nil, 20.0, "test-retry", "retryable error")
        let scripts = List[ModelScript]()
        for i in Enumerable.Range(0, 100) {
            scripts.Add(ModelScript(AttemptOutcome.ContinuationAdded(nil), Continuation: state))
        }
        scripts.Add(ModelScript(error))
        let model = ScriptedModelClient(rig.Clock, scripts)
        let turns = Enumerable.Range(7, 101).Select(n -> n.ToString(CultureInfo.InvariantCulture)).ToArray()
        var settled bool = false
        let work = Work(model)
        Assert.True(rig.Driver.TryEnqueue(work with {
            Config = work.Config with { InitialTurnCount = 6U,
                RateLimitRetryPolicy = work.Config.RateLimitRetryPolicy with { MaxRetryAfterSeconds = 10.0 } },
            Settle = _ -> {
                let beforeCommit = rig.Events.Read(nil, 1000)
                Assert.Equal(turns.Length - 1, beforeCommit.Count(record -> record.Type == "assistant.turn_end"))
                Assert.DoesNotContain(beforeCommit, record -> record.Type is "session.error" or "session.run_ended")
                settled = true
                return Task.CompletedTask
            }
        }))
        let drained = Assert.IsType[QueueDrainResult.Drained](await rig.Driver.DrainQueueAsync())
        AssertPairs(rig.Events, turns, terminalError: true)
        let result = Assert.IsType[RunResult.Failed](Assert.Single(drained.Runs))
        let failure = Assert.IsType[FailedRun.RetriesExhausted](result.Failure)
        Assert.Same(error, failure.LastAttempt)
        Assert.Equal(0U, failure.RetryCount)
        Assert.Equal(TimeSpan.Zero, failure.TotalWait)
        Assert.Equal("Error: Failed to get response from the AI model; retried 0 times (total retry wait time: 0.00 seconds)" +
            " Last error: retryable error", result.Message)
        Assert.Equal(101, model.Calls.Length)
        Assert.True(model.Calls[1].Continuation.RetryBudgetRemaining)
        Assert.Equal(2U, model.Calls[1].Continuation.ConsecutiveEmptyResponses)
        Assert.True(settled)
    }

    private func AssertPairs(rig Rig, ids []string) -> AssertPairs(rig.Events, ids)

    private func AssertMarker(feed BroadcastEventSubscription, type string) {
        Assert.True(feed.TryRead(out let marker))
        Assert.Equal(type, marker.Type)
        Assert.False(marker.Ephemeral)
    }

    private func AssertLoopPersistence(events SessionEventCore, live BroadcastEventSubscription) []RecordedSessionEvent {
        let durable = events.Read(nil, 100).Select(record -> record.Ordinal).ToHashSet()
        let observed = List[RecordedSessionEvent]()
        while live.TryRead(out let record) {
            let ephemeral = Galaxy.Contracts.SessionEventPersistence.IsAlwaysEphemeral(record.Type) ||
                record.Type == "assistant.reasoning" || (record.Type == "session.info" &&
                    record.Snapshot().Data.GetProperty("infoType").GetString() == "model_retry")
            Assert.Equal(ephemeral, record.Ephemeral)
            Assert.Equal(!ephemeral, durable.Contains(record.Ordinal))
            observed.Add(record)
        }
        Assert.NotEmpty(observed)
        return observed.ToArray()
    }

    private func AssertPairs(events SessionEventCore, ids []string, prepared bool = false, terminal bool = false,
                             terminalError bool = false) {
        let records = events.Read(nil, 1000).Where(record -> record.Type is not ("session.run_started" or "session.run_ended")).ToArray()
        let offset = if prepared { 1 } else { 0 }
        let turnRecords = ids.Length * 2 + offset
        let afterError = turnRecords + (if terminalError { 1 } else { 0 })
        Assert.Equal(afterError + (if terminal { 1 } else { 0 }), records.Length)
        if prepared { Assert.Equal("system.message", records[0].Type) }
        for i in Enumerable.Range(0, ids.Length) {
            let start = records[2 * i + offset]
            let end = records[2 * i + offset + 1]
            Assert.Equal("assistant.turn_start", start.Type)
            Assert.Equal("assistant.turn_end", end.Type)
            Assert.Equal(ids[i], start.Snapshot().Data.GetProperty("turnId").GetString())
            Assert.Equal(ids[i], end.Snapshot().Data.GetProperty("turnId").GetString())
        }
        if terminalError { Assert.Equal("session.error", records[turnRecords].Type) }
        if terminal { Assert.Equal("session.shutdown", records[afterError].Type) }
    }

    private func Work(model ScriptedModelClient) TurnRunWork ->
        TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())

    private func EmptyKnobs(clock TimeProvider) EnvironmentKnobRegistry ->
        EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), clock)

    private sealed class Rig : IDisposable {
        internal let Clock ManualTimeProvider = ManualTimeProvider()
        internal let Cancellation SessionTurnCancellation = SessionTurnCancellation()
        internal let Events SessionEventCore
        internal let Driver TurnLoopDriver
        internal let Flags SessionFeatureFlags?
        internal let Queue SessionQueue
        internal let AbortDiagnostics ConcurrentQueue[(string, JsonElement)] = ConcurrentQueue[(string, JsonElement)]()

        internal init(promptInputs Func[TurnRunWork, FeatureFlagSnapshot?, PromptCapture?, PromptCapture]? = nil,
                      stamp Func[EventEmission, JsonElement]? = nil, authorizedImageFiles Func[string, IWorkspaceFiles?]? = nil,
                      documentStage NativeDocumentStage? = nil, userHooks UserMessagePreparationHooks? = nil,
                      redaction RedactionFilter? = nil, flagOverrides IReadOnlyDictionary[string, bool]? = nil,
                      invokeTool Func[TurnAttemptContext, TurnToolCall, SessionEventCore.RunWriter,
                        CancellationToken, Task[TurnToolEffect]]? = nil, steering bool = false) {
            let key = RegistryKey.Issue("turns")
            Events = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(Clock), Clock, () -> true, stamp: stamp,
                redaction: redaction, abortDiagnostic: (message, fields) -> AbortDiagnostics.Enqueue((message, fields)))
            Queue = SessionQueue(Events, RecursiveReadWriteLock.CreateSessionLock(Clock))
            Flags = if flagOverrides == nil { nil } else { SessionFeatureFlags(ImmutableDictionary[string, bool].Empty, flagOverrides) }
            Driver = TurnLoopDriver(Events, Cancellation, Clock, promptInputs, flags: Flags,
                userMessages: UserMessagePreparation(Clock, hooks: userHooks, authorizedImageFiles: authorizedImageFiles,
                    documentStage: documentStage), invokeTool: invokeTool,
                toolPhase: if invokeTool != nil { Galaxy.Runtime.RuntimeTurnToolPhase(Clock) } else { nil },
                steering: if steering { Queue } else { nil })
        }

        public func Dispose() {
            Cancellation.Dispose()
            Events.Dispose()
        }
    }
}
