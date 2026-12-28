package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime.Tools
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class ToolPhaseTests {
    @Fact
    public async func PrecomputedFirstThenCompletionOrderWithHistoryInModelOrder() Task {
        let backend = PhaseFixture()
        let callbacks = PhaseCallbacks()
        let search = Call("search", "rg", "{\"pattern\":\"example\"}")
        let echo = Call("echo", "echo")
        let precomputed = ToolPhaseSequencer.Denied(Call("pre", "fail"), "denied before dispatch")
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{precomputed}, []ToolCall{search, echo},
            Offered([]string{"grep", "echo"}), HistoryOrder: []int{1, 0, 2})
        let pending = Run(batch, backend, callbacks)
        Assert.Equal("pre", await callbacks.NextAsync())
        let searchRequest = await backend.NextAsync()
        Assert.Equal("grep", searchRequest.Call.Input.Name)
        Assert.Equal("echo", (await backend.NextAsync()).Call.Id)
        backend.Finish("echo")
        Assert.Equal("echo", await callbacks.NextAsync())
        backend.Finish("search")
        let outcome = await pending.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0L, outcome.Executions[0].DurationMs)
        Assert.Equal(ToolResultType.Denied, outcome.Executions[0].ToolResult.ResultType)
        Assert.Equal("search\n\n" + InterfaceStrings.Format(StringKeys.S08_006,
            []StringSlot{StringSlot("from", "rg"), StringSlot("to", "grep")}), outcome.Executions[2].ToolResult.TextResultForLlm)
        Assert.Same(search, outcome.Executions[2].OriginalCall)
        Assert.Same(search, outcome.EffectiveToolCalls[0])
        Assert.Equal[string]([]string{"search", "pre", "echo", "injected"},
            outcome.AppendedMessages.Select(message -> message.GetString()!!))
        Assert.Equal(1, callbacks.Resets)
    }

    @Fact
    public async func ExternalSearchNameIsNotAnAliasTarget() Task {
        let external = ToolMetadata.FromExternal(Json("{\"name\":\"grep\",\"description\":\"External\",\"input_schema\":{\"type\":\"object\"}}"))
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{Call("call", "rg", "{\"pattern\":\"example\"}")},
            ToolDispatchInventory([]ToolMetadataEntry{external}, nil, nil))
        let backend = PhaseFixture()
        let result = await Run(batch, backend).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(ToolResultType.Failure, result.Executions[0].ToolResult.ResultType)
        Assert.False(backend.HasStarted())
    }

    @Theory
    @InlineData(false, true, false)
    @InlineData(true, false, false)
    @InlineData(true, true, true)
    public async func RepairRequiresClaudeAndFlagAndKeepsTheOriginalCall(enabled bool, claude bool, repairs bool) Task {
        let view = ToolMetadata.FromBuiltin(BuiltinToolDescriptor("view", "", false, false,
            InputSchema: Json("{\"type\":\"object\",\"properties\":{\"view_range\":{\"type\":\"array\"}}}")))
        let call = Call("view-id", "view", "{\"path\":\"file\",\"view_range\":\"[2,3]]\"}")
        let original = ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{call},
            ToolDispatchInventory([]ToolMetadataEntry{view}, nil, nil), IsClaude: claude)
        let batch = if enabled { original with { ToolCallRepairEnabled = true } } else { original }
        let backend = PhaseFixture()
        let pending = Run(batch, backend)
        if repairs {
            let request = await backend.NextAsync()
            Assert.Equal("[2,3]", request.Arguments.Value.GetProperty("view_range").GetRawText())
            backend.Finish("view-id")
        }
        let outcome = await pending.WaitAsync(TestLiveness.Watchdog)
        let result = outcome.Executions[0]
        Assert.Same(call, result.OriginalCall)
        Assert.Same(call, outcome.EffectiveToolCalls[0])
        if !repairs {
            Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
            Assert.False(backend.HasStarted())
        } else {
            let note = InterfaceStrings.Format(StringKeys.S08_007) +
                InterfaceStrings.Format(StringKeys.S08_007, 1, []StringSlot{
                    StringSlot("arg", "view_range"), StringSlot("how", InterfaceStrings.Format(StringKeys.S08_007, 5))
                }) + InterfaceStrings.Format(StringKeys.S08_007, 7)
            Assert.Equal("view-id\n\n" + note, result.ToolResult.TextResultForLlm)
        }
    }

    @Fact
    public async func CanonicalWritesInAnotherMemberSerializeWhileIndependentWritesOverlap() Task {
        let backend = PhaseFixture()
        let member = Path.Combine(backend.Workspace, "member-b")
        let calls = []ToolCall{
            Create("first", Path.Combine(member, "a")),
            Create("second", Path.Combine("..", "member-b", ".", "a")),
            Create("other", Path.Combine(member, "b"))
        }
        let pending = Run(ToolPhaseBatch([]ToolExecutionEnvelope{}, calls, Offered([]string{"create"})), backend)
        Assert.Equal("first", (await backend.NextAsync()).Call.Id)
        Assert.Equal("other", (await backend.NextAsync()).Call.Id)
        Assert.False(backend.HasStarted())
        backend.Finish("first")
        Assert.Equal("second", (await backend.NextAsync()).Call.Id)
        backend.Finish("second")
        backend.Finish("other")
        let _ = await pending.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func QueuedPatchReservesBothPathsBeforeALaterWrite() Task {
        let backend = PhaseFixture()
        let calls = []ToolCall{Create("first", "a"), Call("patch", "apply_patch", "{\"input\":\"fixture\"}"), Create("last", "b")}
        let pending = Run(ToolPhaseBatch([]ToolExecutionEnvelope{}, calls, Offered([]string{"create", "apply_patch"})), backend)
        Assert.Equal("first", (await backend.NextAsync()).Call.Id)
        Assert.False(backend.HasStarted())
        backend.Finish("first")
        Assert.Equal("patch", (await backend.NextAsync()).Call.Id)
        Assert.False(backend.HasStarted())
        backend.Finish("patch")
        Assert.Equal("last", (await backend.NextAsync()).Call.Id)
        backend.Finish("last")
        let _ = await pending.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func CancellationDuringPreparationSkipsDispatchAndFinalization() Task {
        using let stop = CancellationTokenSource()
        let backend = PhaseFixture()
        let callbacks = PhaseCallbacks(() -> stop.Cancel())
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{Call("call", "echo")}, Offered([]string{"echo"}))
        let phase = ToolPhaseSequencer(ManualTimeProvider()).InvokeAsync(batch,
            SessionToolInvoker(AllowAllFixtureGate()), backend, stop.Token, callbacks)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> phase.WaitAsync(TestLiveness.Watchdog))
        Assert.False(backend.HasStarted())
        Assert.False(callbacks.Finalized)
    }

    @Fact
    public async func BusyShellFailsBeforeDispatchAndGenericTimeoutUsesOnlyInjectedClock() Task {
        let clock = ManualTimeProvider()
        let backend = PhaseFixture()
        let callbacks = PhaseCallbacks()
        let shell = "{\"command\":\"fixture\",\"shellId\":\"same\"}"
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{},
            []ToolCall{Call("shell", "bash", shell), Call("busy", "bash", shell), Call("slow", "sleep"), Call("failure", "fail")},
            Offered([]string{"bash", "sleep", "fail"}))
        let pending = Run(batch, backend, callbacks, clock)
        Assert.Equal("shell", (await backend.NextAsync()).Call.Id)
        Assert.Equal("slow", (await backend.NextAsync()).Call.Id)
        Assert.Equal("failure", (await backend.NextAsync()).Call.Id)
        Assert.Equal("busy", await callbacks.NextAsync())
        backend.Finish("failure", ToolResultType.Failure)
        Assert.Equal("failure", await callbacks.NextAsync())
        clock.Advance(TimeSpan.FromMilliseconds(29999))
        Assert.False(backend.OperationToken("slow").IsCancellationRequested)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        Assert.Equal("slow", await callbacks.NextAsync())
        Assert.True(backend.OperationToken("slow").IsCancellationRequested)
        Assert.False(backend.OperationToken("shell").IsCancellationRequested)
        backend.Finish("shell")
        let outcome = await pending.WaitAsync(TestLiveness.Watchdog)
        Assert.Contains("already running", outcome.Executions[0].ToolResult.TextResultForLlm)
        Assert.Equal(ToolResultType.Timeout, outcome.Executions[2].ToolResult.ResultType)
        Assert.Equal(30000L, outcome.Executions[2].DurationMs)
    }

    private func Run(batch ToolPhaseBatch, backend PhaseFixture, callbacks IToolPhaseCallbacks? = nil,
                     clock TimeProvider? = nil) Task[ToolPhaseOutcome] ->
        ToolPhaseSequencer(clock ?? ManualTimeProvider(), StringComparer.Ordinal).InvokeAsync(batch,
            SessionToolInvoker(AllowAllFixtureGate()), backend, CancellationToken.None, callbacks)

    private func Json(value string) JsonElement {
        using let document = JsonDocument.Parse(value)
        return document.RootElement.Clone()
    }

    private func Call(id string, name string, args string = "{}") ToolCall -> ToolCall(id, FunctionInput(name, args))

    private func Create(id string, path string) ToolCall ->
        Call(id, "create", "{\"path\":" + JsonSerializer.Serialize(path) + ",\"file_text\":\"fixture\"}")

    private func Offered(names []string) ToolDispatchInventory ->
        ToolDispatchInventory(names.Select(name -> ToolMetadata.FromBuiltin(BuiltinToolDescriptor(name, "", false, false)))
            .ToArray(), nil, nil)
}

internal class PhaseFixture : IToolDispatchBackend, IToolFixtureRoute, IToolMutationPaths {
    private data class Pending(Completion TaskCompletionSource[ToolBackendResult], Token CancellationToken)
    private let started Channel[ToolDispatchRequest] = Channel.CreateUnbounded[ToolDispatchRequest]()
    private let operations ConcurrentDictionary[string, Pending] = ConcurrentDictionary[string, Pending]()
    internal let Workspace string = Path.GetFullPath("fixture-workspace", AppContext.BaseDirectory)

    public func AcceptsFixture(name string) bool -> name is "echo" or "sleep" or "fail"

    public func CanonicalWritePaths(request ToolDispatchRequest) IReadOnlyList[string] {
        let cwd = Path.Combine(Workspace, "member-a")
        if request.Call.Input.Name == "apply_patch" {
            return []string{Path.Combine(cwd, "b"), Path.Combine(cwd, "a"), Path.Combine(cwd, "b")}
        }
        return []string{Path.GetFullPath(request.Arguments.Value.GetProperty("path").GetString()!!, cwd)}
    }

    public func PreparePermission(request ToolDispatchRequest) ToolPermissionRequest ->
        CustomToolPermissionRequest(request.Call.Input.Name!!, "", Args: request.Arguments, ToolCallId: request.Call.Id)

    public func DispatchAsync(request ToolDispatchRequest, token CancellationToken) Task[ToolBackendResult] {
        let completion = TaskCompletionSource[ToolBackendResult](TaskCreationOptions.RunContinuationsAsynchronously)
        Assert.True(operations.TryAdd(request.Call.Id, Pending(completion, token)))
        Assert.True(started.Writer.TryWrite(request))
        return completion.Task.WaitAsync(token)
    }

    internal func NextAsync() Task[ToolDispatchRequest] -> started.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
    internal func HasStarted() bool -> started.Reader.TryPeek(out let _)
    internal func OperationToken(id string) CancellationToken -> operations[id].Token

    internal func Finish(id string, result ToolResultType = ToolResultType.Success) {
        operations[id].Completion.SetResult(ToolBackendResult(0, ToolResult(id, result)))
    }
}

internal class PhaseCallbacks(onReset Action? = nil) : IToolPhaseCallbacks {
    private let consumed Channel[string] = Channel.CreateUnbounded[string]()
    internal var Resets int32 = 0
    internal var Finalized bool = false

    public func ResetResponseThrottle() {
        Resets++
        onReset?.Invoke()
    }

    public func ConsumeAsync(execution ToolExecutionEnvelope, token CancellationToken) Task[JsonElement?] {
        let id = execution.OriginalCall.Id
        Assert.True(consumed.Writer.TryWrite(id))
        return Task.FromResult[JsonElement?](JsonSerializer.SerializeToElement(id))
    }

    public func FinalizeAsync(token CancellationToken) Task[ToolPhaseFinalization] {
        Finalized = true
        return Task.FromResult(ToolPhaseFinalization([]JsonElement{JsonSerializer.SerializeToElement("injected")}))
    }

    internal func NextAsync() Task[string] -> consumed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
}
