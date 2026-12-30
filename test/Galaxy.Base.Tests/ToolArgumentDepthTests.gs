package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

// The tool phase must accept model tool-call arguments up to the wire nesting limit,
// not the System.Text.Json default depth of 64.
public class ToolArgumentDepthTests {
    private const Depth int32 = 80

    private func Nested(depth int32) string -> String('[', depth) + "0" + String(']', depth)

    @Fact
    public async func ToolPhaseValidatesDeepBarePatchArguments() Task {
        let raw = "{\"input\":\"*** Begin Patch\\n*** End Patch\",\"deep\":${Nested(Depth)}}"
        var validated string? = nil
        var invoked string? = nil
        let batch = TurnToolBatch([]TurnToolCall{TurnToolCall("call", "apply_patch", raw, false, nil, nil)},
            []TurnToolDefinition{TurnToolDefinition("apply_patch", "external", JsonElement.Parse("{\"name\":\"apply_patch\"}"),
                true, false, JsonElement.Parse("{\"type\":\"string\"}"))},
            "turn", nil, nil, nil, false, nil, false,
            (_ TurnToolCall, args JsonElement) -> {
                validated = args.GetRawText()
                return nil
            },
            (call TurnToolCall, _ CancellationToken) -> {
                invoked = call.Input
                return Task.FromResult(TurnToolEffect("applied", TurnToolResult.Success))
            },
            (_ JsonElement, _ JsonElement) -> Task.CompletedTask)
        let _ = await Galaxy.Runtime.RuntimeTurnToolPhase(ManualTimeProvider()).RunAsync(batch, CancellationToken.None)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(raw, validated)
        Assert.Equal("*** Begin Patch\n*** End Patch", invoked)
    }

    @Fact
    public func RewriteAppliesDeepToolArguments() {
        let session = RegistryKey.Issue("depth")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(session, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let writer = core.AdmitRun()!!
        using let run = writer.BeginConversation()
        let start = run.MessageCount
        run.AddRetained(CanonicalMessage(MessageRole.Assistant, TextContent(""),
            ToolCalls: []ToolCall{ToolCall("call", FunctionInput("fixture", "{}"))}))
        let deep = "{\"deep\":${Nested(Depth)}}"
        run.RewriteToolCalls(start, []TurnToolCall{TurnToolCall("call", "fixture", "{}", false, nil, nil)},
            []TurnToolCall{TurnToolCall("call", "fixture", deep, false, nil, nil)})
        let assistant = core.ReadConversation().ChatMessages.Last(message -> message.ToolCalls?.Count > 0)
        Assert.Equal(deep, Assert.IsType[FunctionInput](Assert.Single(assistant.ToolCalls!!).Input).Arguments)
    }

    @Fact
    public func RewriteStillRejectsArgumentsBeyondTheWireLimit() {
        let session = RegistryKey.Issue("depth-limit")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(session, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let writer = core.AdmitRun()!!
        using let run = writer.BeginConversation()
        let start = run.MessageCount
        run.AddRetained(CanonicalMessage(MessageRole.Assistant, TextContent(""),
            ToolCalls: []ToolCall{ToolCall("call", FunctionInput("fixture", "{}"))}))
        let tooDeep = Nested(Limits.MaxJsonNestingDepth + 1)
        let _ = Assert.ThrowsAny[JsonException](() -> run.RewriteToolCalls(start,
            []TurnToolCall{TurnToolCall("call", "fixture", "{}", false, nil, nil)},
            []TurnToolCall{TurnToolCall("call", "fixture", tooDeep, false, nil, nil)}))
    }

    @Fact
    public func ModelSwitchConvertsDeepPatchArgumentsToCustomInput() {
        let raw = "{\"input\":\"*** Begin Patch\\n*** End Patch\",\"deep\":${Nested(Depth)}}"
        let history = ImmutableList.Create(CanonicalMessage(MessageRole.Assistant, TextContent(""),
            ToolCalls: []ToolCall{ToolCall("call", FunctionInput("apply_patch", raw))}))
        let reshaped = HistoryPreparation.ReshapeForModelSwitch(history,
            HistoryPreparationOptions(ClientKind.Responses, ProviderType.OpenAi, "fixture", true, CustomTools: true), false, true)
        let input = Assert.IsType[CustomInput](Assert.Single(reshaped[0].ToolCalls!!).Input)
        Assert.Equal("apply_patch", input.Name)
        Assert.Equal("*** Begin Patch\n*** End Patch", input.Input)
    }
}
