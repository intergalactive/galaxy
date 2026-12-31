package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Base.Time
import FeatureFlagResolver = Galaxy.Runtime.Core.FeatureFlagResolver
import ProviderGates = Galaxy.Runtime.Core.ProviderGates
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
    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func ProcessingFailurePublishesExactPlaceholderBeforeFailingThePhase(precomputed bool) Task {
        let messages = List[ToolPhaseMessage]()
        let events = List[ToolPhaseEvent]()
        let order = List[string]()
        let callbacks = ToolResultPostProcessing("turn", "call", "model", "interaction",
            ToolResultImagePolicy(true), publication -> {
                messages.Add(publication.Message)
                order.Add("message")
                events.Add(publication.Receipt)
                order.Add(publication.Receipt.Type)
            }, _ -> {}, rewrite: (_ ToolExecutionEnvelope, _ CancellationToken) -> throw InvalidOperationException("post-processing crashed"))
        let call = Call("one", "echo")
        let backend = PhaseFixture()
        let batch = if precomputed {
            let result = ToolExecutionEnvelope(0, call, ToolResult("private raw output", ToolResultType.Success))
            ToolPhaseBatch([]ToolExecutionEnvelope{result}, []ToolCall{}, Offered(Array.Empty[string]()))
        } else {
            ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{call}, Offered([]string{"echo"}))
        }
        let pending = Run(batch, backend, callbacks)
        if !precomputed {
            let _ = await backend.NextAsync()
            backend.Finish("one")
        }
        let error = await Assert.ThrowsAsync[InvalidOperationException](async () -> {
            let _ = await pending.WaitAsync(TestLiveness.Watchdog)
        })
        Assert.Equal("post-processing crashed", error.Message)
        Assert.Equal[string]([]string{"message", "tool.execution_complete"}, order)
        let message = Assert.Single(messages)
        Assert.Equal("turn", message.Turn)
        Assert.Equal("call", message.CallId)
        let expected = InterfaceStrings.Format(StringKeys.S08_004)
        Assert.Equal(expected, message.Message.GetProperty("content").GetString())
        let completion = Assert.Single(events).Data
        Assert.False(completion.GetProperty("success").GetBoolean())
        Assert.Equal("failure", completion.GetProperty("error").GetProperty("code").GetString())
        Assert.Equal(expected, completion.GetProperty("error").GetProperty("message").GetString())
        Assert.False(completion.TryGetProperty("result", out _))
    }

    @Fact
    public async func CancelledProcessingPublishesAPlaceholderInsteadOfUnfinishedOutput() Task {
        using let cancellation = CancellationTokenSource()
        let publications = List[ToolPhasePublication]()
        let callbacks = ToolResultPostProcessing("turn", nil, nil, nil,
            ToolResultImagePolicy(false), publications.Add, _ -> {}, rewrite: (execution ToolExecutionEnvelope, _ CancellationToken) -> {
                cancellation.Cancel()
                return Task.FromResult(execution.ToolResult)
            })
        let result = ToolExecutionEnvelope(0, Call("one", "echo"), ToolResult("unfinished", ToolResultType.Success))
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{result}, []ToolCall{}, Offered(Array.Empty[string]()))
        await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
            let _ = await Run(batch, PhaseFixture(), callbacks, token: cancellation.Token).WaitAsync(TestLiveness.Watchdog)
        })
        let publication = Assert.Single(publications)
        Assert.False(publication.Receipt.Data.GetProperty("success").GetBoolean())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_004), publication.Message.Message.GetProperty("content").GetString())
    }

    @Fact
    public async func AbortDuringProjectionPublishesTheAlreadyAcceptedPair() Task {
        using let cancellation = CancellationTokenSource()
        let publications = List[ToolPhasePublication]()
        let callbacks = ToolResultPostProcessing("turn", nil, nil, nil, ToolResultImagePolicy(false), publication -> {
            publications.Add(publication)
        }, _ -> {}, occurrence: _ -> {
            cancellation.Cancel()
            return nil
        })
        let result = ToolExecutionEnvelope(0, Call("one", "echo"), ToolResult("output", ToolResultType.Success))
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{result}, []ToolCall{}, Offered(Array.Empty[string]()))
        await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
            let _ = await Run(batch, PhaseFixture(), callbacks, token: cancellation.Token).WaitAsync(TestLiveness.Watchdog)
        })
        let publication = Assert.Single(publications)
        Assert.Equal("output", publication.Message.Message.GetProperty("content").GetString())
        Assert.Equal("one", publication.Receipt.Data.GetProperty("toolCallId").GetString())
    }

    @Theory
    @InlineData("failed", false)
    @InlineData("more context", true)
    public func FailureProjectsModelTextOnlyWhenItDiffers(text string, hasResult bool) {
        let events = List[ToolPhaseEvent]()
        let callbacks = ToolResultPostProcessing("turn", nil, nil, nil,
            ToolResultImagePolicy(false), batch -> events.Add(batch.Receipt), _ -> {})
        let message = callbacks.Deliver(ToolExecutionEnvelope(0, Call("one", "view"),
            ToolResult(text, ToolResultType.Failure, Error: "failed")))
        Assert.Equal(text, message.Value.GetProperty("content").GetString())
        let completion = Assert.Single(events).Data
        Assert.Equal(hasResult, completion.TryGetProperty("result", out let result))
        if hasResult { Assert.Equal(text, result.GetProperty("content").GetString()) }
    }

    @Fact
    public async func RestoresNativeShellIdAndRetainsImagesWithoutVision() Task {
        let binary = Json("[{\"mimeType\":\"image/png\",\"data\":\"eA==\"}]")
        let original = ToolResult("original", ToolResultType.Success, BinaryResultsForLlm: binary,
            StructuredContent: Json("{\"shellId\":\"native\"}"))
        let callbacks = ToolResultPostProcessing("turn", nil, nil, nil, ToolResultImagePolicy(false), _ -> {}, _ -> {},
            rewrite: (_ ToolExecutionEnvelope, _ CancellationToken) -> Task.FromResult(original with { StructuredContent = Json("{\"shellId\":\"changed\",\"new\":true}") }))
        let result = await callbacks.PostProcessAsync(ToolExecutionEnvelope(0, Call("one", "bash"), original), CancellationToken.None)
        let structured = result.ToolResult.StructuredContent.Value
        Assert.Equal("native", structured.GetProperty("shellId").GetString())
        Assert.True(structured.GetProperty("new").GetBoolean())
        Assert.True(JsonElement.DeepEquals(binary, result.ToolResult.BinaryResultsForLlm.Value))
    }

    @Theory
    @InlineData("none")
    @InlineData("fits")
    @InlineData("oversized")
    @InlineData("invalid")
    public async func OversizedToolImagesUseTheOptionalResizePolicyInBothInlineForms(mode string) Task {
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQKLgAAAH8AVl9dcI/AAAAAElFTkSuQmCC"
        let smaller = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="
        let size = Convert.FromBase64String(smaller).Length
        let remote = "https://images.invalid/tool.png"
        let binary = Json("[{\"mimeType\":\"image/png\",\"data\":\"$png\"}," +
            "{\"mimeType\":\"image/png\",\"url\":\"data:image/png;base64,$png\"}," +
            "{\"mimeType\":\"image/png\",\"data\":\"Zm9v\"},{\"mimeType\":\"image/png\",\"url\":\"$remote\"}]")
        let forms = List[string]()
        let resize Func[JsonElement, JsonElement?] = entry -> {
            let field = if entry.TryGetProperty("url", out _) { "url" } else { "data" }
            forms.Add(field)
            let body = if mode == "fits" { smaller } else if mode == "oversized" { png } else { "Zm9v" }
            let value = if field == "url" { "data:image/png;base64,$body" } else { body }
            return Json("{\"mimeType\":\"image/png\",\"$field\":\"$value\"}")
        }
        let events = List[ToolPhaseEvent]()
        let receipts = List[ToolPhasePublication]()
        let callbacks = ToolResultPostProcessing("turn", nil, nil, nil,
            ToolResultImagePolicy(true, size, Resize: if mode != "none" { resize } else { nil }), receipts.Add, events.Add)
        let original = ToolResult("image", ToolResultType.Success, BinaryResultsForLlm: binary)
        let result = await callbacks.PostProcessAsync(ToolExecutionEnvelope(0, Call("one", "view"), original), CancellationToken.None)
        let message = callbacks.Deliver(result).Value.GetProperty("content")
        let processed = Assert.Single(receipts).Receipt.Data.GetProperty("result").GetProperty("binaryResultsForLlm")
        if mode == "none" { Assert.Empty(forms) } else { Assert.Equal[string]([]string{"data", "url"}, forms) }
        if mode == "fits" {
            Assert.Equal(smaller, processed[0].GetProperty("data").GetString())
            Assert.Equal("data:image/png;base64,$smaller", processed[1].GetProperty("url").GetString())
            Assert.Equal(4, message.GetArrayLength())
            for i in 1 ... 3 {
                Assert.Equal("data:image/png;base64,$smaller", message[i].GetProperty("image_url").GetProperty("url").GetString())
            }
        } else {
            Assert.Equal("too_large", processed[0].GetProperty("omittedReason").GetString())
            Assert.Equal("too_large", processed[1].GetProperty("omittedReason").GetString())
            Assert.False(processed[0].TryGetProperty("data", out _))
            Assert.False(processed[1].TryGetProperty("url", out _))
            Assert.Equal(2, message.GetArrayLength())
        }
        Assert.Equal("invalid_data", processed[2].GetProperty("omittedReason").GetString())
        Assert.Equal(remote, message[message.GetArrayLength() - 1].GetProperty("image_url").GetProperty("url").GetString())
        Assert.Equal(3, events.Count)
        Assert.All(events, emission -> Assert.Equal("model.log", emission.Type))
    }

    @Fact
    public async func ValidatesInlineImageUrlsAndRejectsTruncatedOrCorruptImages() Task {
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQKLgAAAH8AVl9dcI/AAAAAElFTkSuQmCC"
        let badIdatCrc = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQKLgAAAH8AVl8dcI/AAAAAElFTkSuQmCC"
        let truncated = png.Substring(0, png.Length - 8)
        let binary = Json("[{\"mimeType\":\"image/png\",\"url\":\"data:image/png;base64,$png\"}," +
            "{\"mimeType\":\"image/png\",\"url\":\"data:image/png;base64,$truncated\"}," +
            "{\"mimeType\":\"image/png\",\"data\":\"$truncated\"}," +
            "{\"mimeType\":\"image/png\",\"data\":\"$badIdatCrc\"}," +
            "{\"mimeType\":\"image/png\",\"url\":\"data:image/jpeg;base64,$png\"}]")
        let callbacks = ToolResultPostProcessing("turn", nil, nil, nil, ToolResultImagePolicy(true), _ -> {}, _ -> {})
        let result = await callbacks.PostProcessAsync(ToolExecutionEnvelope(0, Call("one", "view"),
            ToolResult("image", ToolResultType.Success, BinaryResultsForLlm: binary)), CancellationToken.None)
        let images = result.ToolResult.BinaryResultsForLlm.Value
        Assert.True(JsonElement.DeepEquals(binary[0], images[0]))
        for i in 1 ... binary.GetArrayLength() {
            Assert.Equal("invalid_data", images[i].GetProperty("omittedReason").GetString())
            Assert.False(images[i].TryGetProperty("url", out _))
            Assert.False(images[i].TryGetProperty("data", out _))
        }
    }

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
    @InlineData("[1,2]", "[1,2]")
    @InlineData("a,b", "[\"a,b\"]")
    @InlineData("a\nb", "[\"a\\nb\"]")
    @InlineData("", "[\"\"]")
    @InlineData("  ", "[\"  \"]")
    @InlineData("true", "[\"true\"]")
    @InlineData("null", "[\"null\"]")
    @InlineData("42", "[\"42\"]")
    @InlineData("\"x\"", "[\"\\\"x\\\"\"]")
    @InlineData("{}", "\"{}\"")
    @InlineData("[1,", "\"[1,\"")
    public func StringArgumentsForArrayParametersFollowTheDecisionTable(input string, expectedJson string) {
        let call = Call("search", "grep", "{\"pattern\":\"example\",\"paths\":" + JsonSerializer.Serialize(input) + "}")
        let prepared = ToolBatchPreparation.Prepare(PlannedToolCall(call, false, nil), ToolDispatch(SearchInventory()),
            repair: true)
        let expected = Json(expectedJson)
        let actual = prepared.Arguments.Value.GetProperty("paths")
        Assert.True(JsonElement.DeepEquals(expected, actual), "Expected " + expectedJson + ", got " + actual.GetRawText())
        if expected.ValueKind == JsonValueKind.String {
            Assert.Same(call, prepared.Dispatch)
            Assert.Null(prepared.RepairNote)
        }
    }

    @Theory
    @InlineData(false, true, false)
    @InlineData(true, false, false)
    @InlineData(true, true, true)
    public async func RepairRequiresClaudeAndFlagAndKeepsTheOriginalCall(enabled bool, claude bool, repairs bool) Task {
        let view = ToolMetadata.FromBuiltin(BuiltinToolDescriptor("view", "", false, false,
            InputSchema: Json("{\"type\":\"object\",\"properties\":{\"view_range\":{\"type\":\"array\"}}}")))
        let call = Call("view-id", "view", "{\"path\":\"file\",\"view_range\":\"[2,3]]\"}")
        let overrides = if enabled { Dictionary[string, bool]{["TOOL_CALL_REPAIR"] = true} } else { nil }
        let flags = FeatureFlagResolver.ResolveSession(ProviderGates(false, false), false, nil, nil, overrides)
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{call},
            ToolDispatchInventory([]ToolMetadataEntry{view}, nil, nil), IsClaude: claude,
            ResolvedSessionFlags: flags.Snapshot().Values)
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
            Assert.Equal("view-id\n\nNote: this tool call was repaired before it ran." +
                " Argument 'view_range' was sent as a string and was parsed as a JSON array after dropping unmatched closing brackets." +
                " Use the exact tool names and argument types from the tool schemas.", result.ToolResult.TextResultForLlm)
        }
    }

    @Fact
    public async func AliasThenRepairNotesAppearOnlyOnDispatchAndHistoryKeepsOriginalCalls() Task {
        let backend = PhaseFixture()
        let args = "{\"pattern\":\"example\",\"paths\":\"src\"}"
        let dispatched = Call("dispatched", "rg", args)
        let invalid = Call("invalid", "rg", "{\"paths\":\"src\"}")
        let denied = Call("denied", "rg", args)
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{dispatched, invalid, denied}, SearchInventory(),
            IsClaude: true,
            ResolvedSessionFlags: Dictionary[string, bool]{["TOOL_CALL_REPAIR"] = true})
        let phase = ToolPhaseSequencer(ManualTimeProvider()).InvokeAsync(batch,
            SessionToolInvoker(DenyOneCall("denied")), backend, CancellationToken.None)
        let request = await backend.NextAsync()
        Assert.Equal("dispatched", request.Call.Id)
        Assert.Equal("grep", request.Call.Input.Name)
        Assert.Equal("[\"src\"]", request.Arguments.Value.GetProperty("paths").GetRawText())
        backend.Finish("dispatched")
        let outcome = await phase.WaitAsync(TestLiveness.Watchdog)
        Assert.False(backend.HasStarted())
        let executions = outcome.Executions.ToDictionary(execution -> execution.OriginalCall.Id)
        let success = executions["dispatched"]
        let aliasNote = InterfaceStrings.Format(StringKeys.S08_006,
            []StringSlot{StringSlot("from", "rg"), StringSlot("to", "grep")})
        let repairNote = InterfaceStrings.Format(StringKeys.S08_007) +
            InterfaceStrings.Format(StringKeys.S08_007, 1, []StringSlot{
                StringSlot("arg", "paths"), StringSlot("how", InterfaceStrings.Format(StringKeys.S08_007, 3))
            }) + InterfaceStrings.Format(StringKeys.S08_007, 7)
        Assert.Equal("dispatched\n\n" + aliasNote + "\n\n" + repairNote, success.ToolResult.TextResultForLlm)
        let invalidResult = executions["invalid"].ToolResult
        Assert.Equal(ToolResultType.Failure, invalidResult.ResultType)
        Assert.StartsWith("Invalid input: ", invalidResult.TextResultForLlm)
        Assert.DoesNotContain("\n\n", invalidResult.TextResultForLlm)
        let deniedResult = executions["denied"].ToolResult
        Assert.Equal(ToolResultType.Denied, deniedResult.ResultType)
        Assert.Equal("denied by fixture", deniedResult.TextResultForLlm)
        Assert.Same(dispatched, success.OriginalCall)
        Assert.Same(dispatched, outcome.EffectiveToolCalls[0])
        Assert.Same(invalid, outcome.EffectiveToolCalls[1])
        Assert.Same(denied, outcome.EffectiveToolCalls[2])
    }

    private class DenyOneCall(id string) : IToolPermissionGate {
        public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision ->
            if request.ToolCallId == id { ToolPermissionDecision.Deny("denied by fixture") }
            else { ToolPermissionDecision.Approve() }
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
    public async func AbortDuringPrecomputedProcessingDrainsBothResultsWithoutDispatch() Task {
        using let stop = CancellationTokenSource()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let callbacks = PhaseCallbacks(pause: (id string, token CancellationToken) -> {
            Assert.Equal("first", id)
            entered.SetResult()
            return Task.Delay(Timeout.InfiniteTimeSpan, token)
        })
        let backend = PhaseFixture()
        let pending = ToolPhaseSequencer(ManualTimeProvider()).InvokeAsync(PrecomputedBatch(),
            SessionToolInvoker(AllowAllFixtureGate()), backend, stop.Token, callbacks)
        await entered.Task.WaitAsync(TestLiveness.Watchdog)
        stop.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending.WaitAsync(TestLiveness.Watchdog))
        await AssertPrecomputedDrainedAsync(callbacks, backend)
    }

    @Fact
    public async func FailureDuringPrecomputedProcessingDrainsBothResultsBeforeRethrowing() Task {
        let failure = InvalidOperationException("precomputed processing failed")
        var processedCount = 0
        let callbacks = PhaseCallbacks(pause: (id string, _ CancellationToken) -> {
            processedCount++
            return if id == "first" { Task.FromException(failure) } else { Task.CompletedTask }
        })
        let backend = PhaseFixture()
        let pending = Run(PrecomputedBatch(), backend, callbacks)
        let reported = await Assert.ThrowsAsync[InvalidOperationException](() -> pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Same(failure, reported)
        Assert.Equal(1, processedCount)
        await AssertPrecomputedDrainedAsync(callbacks, backend)
    }

    private func PrecomputedBatch() ToolPhaseBatch ->
        ToolPhaseBatch([]ToolExecutionEnvelope{
            ToolPhaseSequencer.Denied(Call("first", "echo"), "first precomputed result"),
            ToolPhaseSequencer.Denied(Call("second", "echo"), "second precomputed result")
        }, []ToolCall{Call("executable", "echo")}, Offered([]string{"echo"}))

    private async func AssertPrecomputedDrainedAsync(callbacks PhaseCallbacks, backend PhaseFixture) Task {
        Assert.Equal("first", await callbacks.NextAsync())
        Assert.Equal("second", await callbacks.NextAsync())
        Assert.False(callbacks.HasConsumed())
        Assert.False(backend.HasStarted())
        Assert.False(callbacks.Finalized)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AbortCancelsBlockedPostProcessingAndDrainsAlreadyPublishedWritesInOrder(concrete bool) Task {
        using let stop = CancellationTokenSource()
        let backend = PhaseFixture(inlineCompletions: true)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let pause Func[string, CancellationToken, Task] = (id, token) -> if id == "anchor" {
            entered.SetResult()
            Task.Delay(Timeout.InfiniteTimeSpan, token)
        } else { Task.CompletedTask }
        let calls = PhaseCallbacks(pause: pause)
        let edits = List[string]()
        let events = List[ToolPhaseEvent]()
        let callbacks = DrainCallbacks(concrete, calls, pause, edits, events)
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{},
            []ToolCall{Create("anchor", "a"), Create("first", "b"), Create("second", "c"), Create("late", "d")},
            Offered([]string{"create"}))
        let pending = ToolPhaseSequencer(ManualTimeProvider()).InvokeAsync(batch,
            SessionToolInvoker(AllowAllFixtureGate()), backend, stop.Token, callbacks)
        for id in []string{"anchor", "first", "second", "late"} {
            Assert.Equal(id, (await backend.NextAsync()).Call.Id)
        }
        backend.Finish("anchor", committedPath: "anchor")
        await entered.Task.WaitAsync(TestLiveness.Watchdog)
        await PublishAsync(backend, []string{"second", "first"}, true)
        stop.Cancel()
        Assert.True(backend.OperationToken("late").IsCancellationRequested)
        try {
            if !concrete {
                Assert.Equal("anchor", await calls.NextAsync())
                Assert.Equal("second", await calls.NextAsync())
                Assert.Equal("first", await calls.NextAsync())
            }
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending.WaitAsync(TestLiveness.Watchdog))
        } finally {
            backend.Finish("late")
        }
        Assert.False(calls.HasConsumed())
        Assert.False(calls.Finalized)
        if concrete {
            Assert.Equal[string]([]string{"anchor", "second", "first"}, edits)
            Assert.Equal[string](edits, events.Select(event -> event.Data.GetProperty("toolCallId").GetString()!!))
            Assert.All(events, event -> Assert.Equal(InterfaceStrings.Format(StringKeys.S08_004),
                event.Data.GetProperty("error").GetProperty("message").GetString()))
        }
    }

    @Fact
    public async func PublicationRejectsCompletionWhileAnEarlierAbortCallbackIsPaused() Task {
        using let stop = CancellationTokenSource()
        let backend = PhaseFixture(inlineCompletions: true)
        let callbacks = PhaseCallbacks()
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{Create("late", "a")}, Offered([]string{"create"}))
        let pending = ToolPhaseSequencer(ManualTimeProvider()).InvokeAsync(batch,
            SessionToolInvoker(AllowAllFixtureGate()), backend, stop.Token, callbacks)
        Assert.Equal("late", (await backend.NextAsync()).Call.Id)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim(false)
        // Registered last, so this callback runs before the phase can seal the queue.
        using let pause = stop.Token.Register(() -> {
            entered.SetResult()
            let _ = release.Wait(TestLiveness.Watchdog)
        })
        let cancel = Task.Run(() -> stop.Cancel())
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.True(stop.IsCancellationRequested)
            Assert.False(backend.OperationToken("late").IsCancellationRequested)
            await PublishAsync(backend, []string{"late"})
        } finally { release.Set() }
        await cancel.WaitAsync(TestLiveness.Watchdog)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending.WaitAsync(TestLiveness.Watchdog))
        Assert.False(callbacks.HasConsumed())
        Assert.False(callbacks.Finalized)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PostProcessingFailureDeliversQueuedSiblingBeforeRethrowing(concrete bool) Task {
        let backend = PhaseFixture(inlineCompletions: true)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let failure = InvalidOperationException("post-processing failed")
        var processedSibling = false
        let pause Func[string, CancellationToken, Task] = (id, _) -> if id == "throw" {
            entered.SetResult()
            release.Task
        } else {
            processedSibling = true
            Task.CompletedTask
        }
        let calls = PhaseCallbacks(pause: pause)
        let edits = List[string]()
        let events = List[ToolPhaseEvent]()
        let callbacks = DrainCallbacks(concrete, calls, pause, edits, events)
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{},
            []ToolCall{Create("throw", "a"), Create("sibling", "b")}, Offered([]string{"create"}))
        let pending = Run(batch, backend, callbacks)
        Assert.Equal("throw", (await backend.NextAsync()).Call.Id)
        Assert.Equal("sibling", (await backend.NextAsync()).Call.Id)
        backend.Finish("throw", committedPath: "throw")
        await entered.Task.WaitAsync(TestLiveness.Watchdog)
        await PublishAsync(backend, []string{"sibling"}, true)
        release.SetException(failure)
        let reported = await Assert.ThrowsAsync[InvalidOperationException](() -> pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Same(failure, reported)
        if concrete {
            Assert.Equal[string]([]string{"throw", "sibling"}, edits)
            Assert.Equal(2, events.Count)
            Assert.Equal("sibling", events[1].Data.GetProperty("toolCallId").GetString())
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_004),
                events[1].Data.GetProperty("error").GetProperty("message").GetString())
        } else {
            Assert.Equal("throw", await calls.NextAsync())
            Assert.Equal("sibling", await calls.NextAsync())
        }
        Assert.False(processedSibling)
        Assert.False(calls.HasConsumed())
        Assert.False(calls.Finalized)
    }

    private func DrainCallbacks(concrete bool, generic PhaseCallbacks, pause Func[string, CancellationToken, Task],
                                edits List[string], events List[ToolPhaseEvent]) IToolPhaseCallbacks {
        if !concrete { return generic }
        let settle Action[ToolCall, IReadOnlyList[ToolFileEdit]] = (call, paths) -> {
            Assert.Equal(call.Id, Assert.Single(paths).After?.Path)
            edits.Add(call.Id)
        }
        let rewrite Func[ToolExecutionEnvelope, CancellationToken, Task[ToolResult]] = async (execution, token) -> {
            await pause(execution.OriginalCall.Id, token)
            return execution.ToolResult
        }
        return ToolResultPostProcessing("turn", nil, nil, nil, ToolResultImagePolicy(false),
            batch -> events.Add(batch.Receipt), _ -> {}, rewrite: rewrite, settleAccepted: settle)
    }

    private func PublishAsync(backend PhaseFixture, ids []string, commit bool = false) Task ->
        // Default scheduler and inline fixture completions make this a publication signal.
        Task.Run(() -> {
            for id in ids { backend.Finish(id, committedPath: if commit { id } else { nil }) }
        }).WaitAsync(TestLiveness.Watchdog)

    @Theory
    @InlineData("list_bash")
    @InlineData("list_powershell")
    public async func ShellListIgnoresExtraNonStringIdAndDoesNotCancelSibling(name string) Task {
        let backend = PhaseFixture()
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{},
            []ToolCall{Call("list", name, "{\"shellId\":42}"), Call("sibling", "echo")}, Offered([]string{name, "echo"}))
        let pending = Run(batch, backend)
        Assert.Equal("list", (await backend.NextAsync()).Call.Id)
        Assert.Equal("sibling", (await backend.NextAsync()).Call.Id)
        backend.Finish("list")
        backend.Finish("sibling")
        let outcome = await pending.WaitAsync(TestLiveness.Watchdog)
        Assert.All(outcome.Executions, execution -> Assert.Equal(ToolResultType.Success, execution.ToolResult.ResultType))
    }

    @Fact
    public async func ReadAgentOwnsItsCallerSelectedSixtySecondDeadline() Task {
        let clock = ManualTimeProvider()
        let backend = PhaseFixture(readAgentClock: clock)
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{},
            []ToolCall{Call("read", "read_agent", "{\"agent_id\":\"other\",\"wait\":true,\"timeout\":60}")},
            Offered([]string{"read_agent"}))
        let pending = Run(batch, backend, clock: clock)
        let request = await backend.NextAsync()
        Assert.True(request.Arguments.Value.GetProperty("wait").GetBoolean())
        clock.Advance(TimeSpan.FromSeconds(30))
        Assert.False(backend.OperationToken("read").IsCancellationRequested)
        Assert.False(pending.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(30))
        let outcome = await pending.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(ToolResultType.Success, outcome.Executions[0].ToolResult.ResultType)
        Assert.Equal(60000L, outcome.Executions[0].DurationMs)
    }

    @Fact
    public async func BusyShellFailsBeforeDispatchAndGenericTimeoutUsesOnlyInjectedClock() Task {
        let clock = ManualTimeProvider()
        let backend = PhaseFixture()
        let callbacks = PhaseCallbacks()
        let shell = "{\"command\":\"fixture\",\"shellId\":\"same\"}"
        let external = ToolMetadata.FromExternal(Json("{\"name\":\"external_wait\",\"description\":\"External\",\"input_schema\":{\"type\":\"object\"}}"))
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{},
            []ToolCall{Call("shell", "bash", shell), Call("busy", "bash", shell), Call("slow", "sleep"),
                Call("failure", "fail"), Call("external", "external_wait")},
            Offered([]string{"bash", "sleep", "fail"}) with { Live = []ToolMetadataEntry{external} })
        let pending = Run(batch, backend, callbacks, clock)
        Assert.Equal("shell", (await backend.NextAsync()).Call.Id)
        Assert.Equal("slow", (await backend.NextAsync()).Call.Id)
        Assert.Equal("failure", (await backend.NextAsync()).Call.Id)
        let externalRequest = await backend.NextAsync()
        Assert.Equal("external", externalRequest.Call.Id)
        Assert.Equal(ToolDispatchRoute.External, externalRequest.Route)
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
        Assert.Equal("shell", await callbacks.NextAsync())
        clock.Advance(TimeSpan.FromSeconds(30))
        Assert.False(backend.OperationToken("external").IsCancellationRequested)
        Assert.False(pending.IsCompleted)
        backend.Finish("external")
        Assert.Equal("external", await callbacks.NextAsync())
        let outcome = await pending.WaitAsync(TestLiveness.Watchdog)
        Assert.Contains("already running", outcome.Executions[0].ToolResult.TextResultForLlm)
        let timeout = Assert.Single(outcome.Executions.Where(execution -> execution.OriginalCall.Id == "slow"))
        Assert.Equal(ToolResultType.Timeout, timeout.ToolResult.ResultType)
        Assert.Equal(30000L, timeout.DurationMs)
        Assert.Equal("Tool execution timed out after 30000 ms.", timeout.ToolResult.TextResultForLlm)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_177), timeout.ToolResult.TextResultForLlm)
        Assert.Equal(ToolResultType.Success, outcome.Executions[4].ToolResult.ResultType)
        Assert.False(callbacks.HasConsumed())
    }

    @Fact
    public async func AbortWinsWhileExpiredGenericOperationIsStillSettling() Task {
        let clock = ManualTimeProvider()
        using let stop = CancellationTokenSource()
        let backend = PhaseFixture(inlineCompletions: true)
        let callbacks = PhaseCallbacks()
        let batch = ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{Call("slow", "sleep")},
            Offered([]string{"sleep"}))
        let pending = ToolPhaseSequencer(clock).InvokeAsync(batch,
            SessionToolInvoker(AllowAllFixtureGate()), backend, stop.Token, callbacks)
        Assert.Equal("slow", (await backend.NextAsync()).Call.Id)
        clock.Advance(TimeSpan.FromSeconds(30))
        Assert.True(backend.OperationToken("slow").IsCancellationRequested)
        Assert.False(pending.IsCompleted)
        stop.Cancel()
        backend.Finish("slow")
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending.WaitAsync(TestLiveness.Watchdog))
        Assert.False(callbacks.HasConsumed())
        Assert.False(callbacks.Finalized)
    }

    private func Run(batch ToolPhaseBatch, backend PhaseFixture, callbacks IToolPhaseCallbacks? = nil,
                     clock TimeProvider? = nil, token CancellationToken = default(CancellationToken)) Task[ToolPhaseOutcome] ->
        ToolPhaseSequencer(clock ?? ManualTimeProvider(), StringComparer.Ordinal).InvokeAsync(batch,
            SessionToolInvoker(AllowAllFixtureGate()), backend, token, callbacks)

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

    private func SearchInventory() ToolDispatchInventory ->
        ToolDispatchInventory([]ToolMetadataEntry{
            ToolMetadata.FromBuiltin(BuiltinToolDescriptor("grep", "", false, false,
                InputSchema: Json("{\"type\":\"object\",\"properties\":{\"paths\":{\"type\":\"array\"}}}")))
        }, nil, nil)
}

internal class PhaseFixture(inlineCompletions bool = false, readAgentClock TimeProvider? = nil)
    : IToolDispatchBackend, IToolFixtureRoute, IToolMutationPaths {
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
        let completion = TaskCompletionSource[ToolBackendResult](if inlineCompletions { TaskCreationOptions.None }
            else { TaskCreationOptions.RunContinuationsAsynchronously })
        Assert.True(operations.TryAdd(request.Call.Id, Pending(completion, token)))
        let result = if let clock = readAgentClock { WaitForAgentAsync(request, clock, token) }
            else if inlineCompletions { completion.Task } else { completion.Task.WaitAsync(token) }
        Assert.True(started.Writer.TryWrite(request))
        return result
    }

    private async func WaitForAgentAsync(request ToolDispatchRequest, clock TimeProvider, token CancellationToken)
        Task[ToolBackendResult] {
        let wait = TimeSpan.FromSeconds(request.Arguments.Value.GetProperty("timeout").GetDouble())
        await Task.Delay(wait, clock, token).ConfigureAwait(false)
        return ToolBackendResult(int64(wait.TotalMilliseconds), ToolResult(request.Call.Id, ToolResultType.Success))
    }

    internal func NextAsync() Task[ToolDispatchRequest] -> started.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
    internal func HasStarted() bool -> started.Reader.TryPeek(out let _)
    internal func OperationToken(id string) CancellationToken -> operations[id].Token

    internal func Finish(id string, result ToolResultType = ToolResultType.Success, committedPath string? = nil) {
        let edits = if committedPath != nil { []ToolFileEdit{ToolFileEdit(nil, ToolFileSnapshot(committedPath, "written"))} } else { nil }
        operations[id].Completion.SetResult(ToolBackendResult(0, ToolResult(id, result), edits))
    }
}

internal class PhaseCallbacks(onReset Action? = nil, pause Func[string, CancellationToken, Task]? = nil) : IToolPhaseCallbacks {
    private let consumed Channel[string] = Channel.CreateUnbounded[string]()
    internal var Resets int32 = 0
    internal var Finalized bool = false

    public func ResetResponseThrottle() {
        Resets++
        onReset?.Invoke()
    }

    public async func PostProcessAsync(execution ToolExecutionEnvelope, token CancellationToken) Task[ToolExecutionEnvelope] {
        if let wait = pause { await wait(execution.OriginalCall.Id, token).ConfigureAwait(false) }
        return execution
    }

    public func Deliver(execution ToolExecutionEnvelope) JsonElement? {
        let id = execution.OriginalCall.Id
        Assert.True(consumed.Writer.TryWrite(id))
        return JsonSerializer.SerializeToElement(id)
    }

    public func FinalizeAsync(token CancellationToken) Task[ToolPhaseFinalization] {
        Finalized = true
        return Task.FromResult(ToolPhaseFinalization([]JsonElement{JsonSerializer.SerializeToElement("injected")}))
    }

    internal func NextAsync() Task[string] -> consumed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
    internal func HasConsumed() bool -> consumed.Reader.TryPeek(out let _)
}
