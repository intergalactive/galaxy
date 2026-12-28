package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Tools
import Galaxy.Testing.Common
import System
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ToolDispatchTests {
    @Fact
    public async func ParsesNestedStringsAndReplacesOnlyLoneSurrogates() Task {
        let raw = "{\"path\":\"\\uD800p\\uDC00 \\uD83D\\uDE00 \\\\uD800\",\"\\uD800\":true}"
        let wrapped = JsonSerializer.Serialize(JsonSerializer.Serialize(raw))
        let backend = DispatchFixture()
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(Call("view", wrapped),
            Offered("view"), backend, CancellationToken.None)
        let request = backend.Request!!
        let args = request.Arguments.Value
        Assert.Equal("�p� 😀 \\uD800", args.GetProperty("path").GetString())
        Assert.True(args.GetProperty("�").GetBoolean())
        Assert.False(pending.IsCompleted)
        backend.Complete()
        let result = await pending.ConfigureAwait(false)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
    }

    @Theory
    @InlineData("[]", "array")
    @InlineData("null", "null")
    @InlineData("false", "boolean")
    @InlineData("\"not JSON\"", "string")
    public async func RejectsNonObjectsWithCatalogKind(raw string, kind string) Task {
        let backend = DispatchFixture()
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(Call("view", raw),
            Offered("view"), backend, CancellationToken.None)
        let result = await pending.ConfigureAwait(false)
        let expected = "Invalid input: Expected JSON object but got " + kind
        Assert.Equal(expected, result.ToolResult.TextResultForLlm)
        Assert.Equal("Invalid input: " + InterfaceStrings.Format("SX-028", []StringSlot{StringSlot("kind", kind)}), expected)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        Assert.Equal(0L, result.DurationMs)
        Assert.Null(backend.PermissionRequest)
    }

    @Theory
    @InlineData("{\"path\":\"test\",\"view_range[0]\":1}", "view_range[1]", "Required")
    @InlineData("{\"path\":\"test\",\"view_range\":[1,\"2\"]}", "view_range.1", "Expected integer, received string")
    public async func RejectsIncompleteOrMistypedViewRange(raw string, field string, reason string) Task {
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(Call("view", raw),
            Offered("view"), DispatchFixture(), CancellationToken.None)
        let result = await pending.ConfigureAwait(false)
        let expected = "Invalid input: \"$field\": $reason"
        Assert.Equal(expected, result.ToolResult.TextResultForLlm)
        let formatted = if reason == "Required" { InterfaceStrings.Format("SX-060", []StringSlot{StringSlot("field", field)}) }
            else { InterfaceStrings.Format("SX-060", 1, []StringSlot{StringSlot("field", field),
                StringSlot("type", "integer"), StringSlot("received type", "string")}) }
        Assert.Equal("Invalid input: " + formatted, expected)
    }

    @Theory
    @InlineData("view", "{\"path\":\"test\",\"view_range[1]\":-1,\"view_range[0]\":2}", "view_range", "[2,-1]")
    @InlineData("stop_bash", "{\"shellId\":10}", "shellId", "\"10\"")
    @InlineData("bash", "{\"command\":\"ls\",\"shellId\":10.0,\"description\":null}", "shellId", "\"10.0\"")
    @InlineData("stop_bash", "{\"shellId\":1e1}", "shellId", "\"1e1\"")
    @InlineData("stop_bash", "{\"shellId\":-0}", "shellId", "\"-0\"")
    @InlineData("stop_bash", "{\"shellId\":9007199254740993}", "shellId", "\"9007199254740993\"")
    @InlineData("stop_bash", "{\"shellId\":12345678901234567890.0}", "shellId", "\"12345678901234567890.0\"")
    @InlineData("stop_bash", "{\"shellId\":\"10.0\"}", "shellId", "\"10.0\"")
    @InlineData("bash", "{\"command\":\"ls\"}", "description", "\"\"")
    @InlineData("list_bash", "", "", "{}")
    public async func NormalizesModelQuirksBeforePermissions(name string, raw string, field string, expected string) Task {
        let backend = DispatchFixture()
        let pending = SessionToolInvoker().InvokeAsync(Call(name, raw), Offered(name), backend, CancellationToken.None)
        let result = await pending.ConfigureAwait(false)
        let args = backend.PermissionRequest!!.Arguments.Value
        Assert.Equal(expected, if field == "" { args.GetRawText() } else { args.GetProperty(field).GetRawText() })
        Assert.False(args.TryGetProperty("view_range[0]", out let _))
        Assert.Equal(ToolResultType.Denied, result.ToolResult.ResultType)
        Assert.Null(backend.Request)
    }

    @Fact
    public async func UnknownToolListsCallableNamesFromAllThreeInventories() Task {
        let inventory = ToolDispatchInventory(
            []ToolMetadataEntry{Builtin("bash"), Builtin("web_fetch"), Builtin("view")},
            []ToolMetadataEntry{Builtin("view"), External("client"), External("extensions_reload")},
            []string{"tool_search_tool", "run_program", "curate_memories", "send_inbox"})
        let backend = DispatchFixture()
        let invoker = SessionToolInvoker(AllowAllFixtureGate())
        let pending = invoker.InvokeAsync(Call("ghost_tool", "malformed input"), inventory, backend, CancellationToken.None)
        let result = await pending.ConfigureAwait(false)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        let expected = "Tool 'ghost_tool' does not exist. Available tools that can be called are bash, view, client, tool_search_tool."
        Assert.Equal(expected, result.ToolResult.TextResultForLlm)
        Assert.Equal(expected, InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", "ghost_tool"), StringSlot("joined names", "bash, view, client, tool_search_tool")
        }))
        Assert.Null(backend.PermissionRequest)
        let unsupported = invoker.InvokeAsync(Call("web_fetch", "{}"), inventory, backend, CancellationToken.None)
        let unsupportedResult = await unsupported.ConfigureAwait(false)
        Assert.Equal(ToolResultType.Failure, unsupportedResult.ToolResult.ResultType)
        Assert.Null(backend.PermissionRequest)
    }

    @Fact
    public async func ReportIntentWithoutHostIsUnknown() Task {
        let backend = DispatchFixture()
        let result = await SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(
            Call("report_intent", "{\"intent\":\"Reading files\"}"), ToolDispatchInventory(nil, nil, nil),
            backend, CancellationToken.None).ConfigureAwait(false)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", "report_intent"), StringSlot("joined names", "")
        }), result.ToolResult.TextResultForLlm)
        Assert.Null(backend.PermissionRequest)
    }

    @Fact
    public async func MissingNameIsAnInvalidInputBeforePermission() Task {
        let backend = DispatchFixture()
        let result = await SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(
            ToolCall("call", FunctionInput(nil, "malformed input")), Offered("view"),
            backend, CancellationToken.None).ConfigureAwait(false)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        Assert.Equal("Invalid input: " + InterfaceStrings.Format("SX-027"), result.ToolResult.TextResultForLlm)
        Assert.Null(backend.PermissionRequest)
    }

    @Theory
    @InlineData("view", "{\"parameters\":{\"type\":\"object\"},\"overridesBuiltInTool\":true}", "{\"path\":5}", ToolDispatchRoute.External, nil)
    @InlineData("client", "{}", "{\"path\":5}", ToolDispatchRoute.External, nil)
    @InlineData("apply_patch", "{\"parameters\":{\"type\":\"string\"},\"overridesBuiltInTool\":true}", "{\"input\":\"patch text\"}", ToolDispatchRoute.External, "patch text")
    @InlineData("glob", nil, "{\"pattern\":\"*.gs\"}", ToolDispatchRoute.Search, nil)
    @InlineData("tool_search_tool", nil, "{\"query\":\"files\"}", ToolDispatchRoute.Native, nil)
    public async func FirstMatchingDispatchRowWins(name string, definition string?, raw string, route ToolDispatchRoute,
                                                    freeform string?) Task {
        let inventory = if definition != nil {
            ToolDispatchInventory([]ToolMetadataEntry{Builtin(name)}, []ToolMetadataEntry{External(name, definition)}, nil)
        } else { Offered(name) }
        let backend = DispatchFixture()
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(Call(name, raw), inventory, backend, CancellationToken.None)
        let request = backend.Request!!
        Assert.Equal(route, request.Route)
        Assert.Equal(freeform, request.Freeform)
        if freeform == nil { Assert.Equal(raw, request.Arguments.Value.GetRawText()) }
        else { Assert.False(request.Arguments.HasValue) }
        backend.Complete()
        let _ = await pending.ConfigureAwait(false)
    }

    @Fact
    public async func ForwardsRawFreeformWithoutParsing() Task {
        let backend = DispatchFixture()
        let call = ToolCall("call", CustomInput("apply_patch", "raw { patch"))
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(call, Offered("apply_patch"),
            backend, CancellationToken.None)
        Assert.Equal("raw { patch", backend.Request!!.Freeform)
        Assert.False(backend.Request!!.Arguments.HasValue)
        backend.Complete()
        let _ = await pending.ConfigureAwait(false)
    }

    @Theory
    @InlineData("write_agent", "{\"message\":\"hello\"}", "agent_id")
    @InlineData("write_agent", "{\"message\":\"hello\",\"agent_id\":\"x\",\"scope\":\"siblings\"}", "agent_id")
    @InlineData("write_agent", "{\"message\":\"hello\",\"agent_ids\":[\"x\",5]}", "agent_ids.1")
    @InlineData("write_agent", "{\"message\":\"hello\",\"agent_ids\":[\"x\",\"x\"]}", "agent_ids.1")
    @InlineData("run_dynamic_workflow", "{}", "name")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"resumeFromRunId\":\"y\"}", "name")
    @InlineData("run_dynamic_workflow", "{\"resumeFromRunId\":\"x\",\"args\":{}}", "args")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"limits\":{\"maxTotalSubagents\":1.5}}", "limits.maxTotalSubagents")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"limits\":{\"maxTotalSubagents\":4294967296}}", "limits.maxTotalSubagents")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"limits\":{\"maxConcurrentSubagents\":0}}", "limits.maxConcurrentSubagents")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"limits\":{\"timeoutSeconds\":-1}}", "limits.timeoutSeconds")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"limits\":{\"timeoutSeconds\":2147483.648}}", "limits.timeoutSeconds")
    @InlineData("manage_schedule", "{\"action\":\"stop\"}", "id")
    @InlineData("manage_schedule", "{\"action\":\"create\"}", "prompt")
    @InlineData("manage_schedule", "{\"action\":\"create\",\"prompt\":\"hello\"}", "interval")
    @InlineData("manage_schedule", "{\"action\":\"create\",\"prompt\":\"hello\",\"interval\":\"5m\",\"cron\":\"0 9 * * *\"}", "interval")
    @InlineData("manage_schedule", "{\"action\":\"wakeup\",\"id\":1,\"delaySeconds\":60}", "reason")
    public async func RejectsInvalidNativeAlternativesBeforePermission(name string, raw string, path string) Task {
        let backend = DispatchFixture()
        let result = await SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(Call(name, raw), Offered(name),
            backend, CancellationToken.None).ConfigureAwait(false)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        Assert.StartsWith("Invalid input: \"$path\": ", result.ToolResult.TextResultForLlm)
        Assert.Null(backend.PermissionRequest)
    }

    @Theory
    @InlineData("write_agent", "{\"message\":\"hello\",\"agent_ids\":[\"x\",\"y\"]}")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"args\":null}")
    @InlineData("run_dynamic_workflow", "{\"resumeFromRunId\":\"x\"}")
    @InlineData("run_dynamic_workflow", "{\"name\":\"x\",\"limits\":{\"maxConcurrentSubagents\":4097,\"maxTotalSubagents\":4294967295.0,\"timeoutSeconds\":2147483.647}}")
    @InlineData("manage_schedule", "{\"action\":\"create\",\"prompt\":\"hello\",\"cron\":\"0 9 * * *\"}")
    @InlineData("manage_schedule", "{\"action\":\"stop\",\"id\":1}")
    @InlineData("manage_schedule", "{\"action\":\"wakeup\",\"id\":1}")
    public async func AcceptsSupportedNativeAlternatives(name string, raw string) Task {
        let backend = DispatchFixture()
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(Call(name, raw), Offered(name),
            backend, CancellationToken.None)
        Assert.Equal(ToolDispatchRoute.Native, backend.Request!!.Route)
        backend.Complete()
        let _ = await pending.ConfigureAwait(false)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func BuildsEnvelopeFromBackendFacts(programChild bool) Task {
        let call = ToolCall("edit-1", FunctionInput("create", "{\"path\":\"doc\",\"file_text\":\"after\"}"),
            if programChild { ProgramCaller("program") } else { nil })
        let edits = []ToolFileEdit{ToolFileEdit(nil, ToolFileSnapshot("doc", "after"))}
        let usage = JsonElement.Parse("{\"requestId\":\"metered\"}")
        let raw = ToolResult("model text", ToolResultType.Success, SessionLog: "client text",
            StructuredContent: JsonElement.Parse("{\"preserved\":true}"))
        let backend = DispatchFixture()
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(call, Offered("create"),
            backend, CancellationToken.None)
        backend.Pending.SetResult(ToolBackendResult(19, raw, edits, usage))
        let envelope = await pending.ConfigureAwait(false)
        Assert.Same(call, envelope.OriginalCall)
        Assert.Same(raw, envelope.ToolResult)
        Assert.Equal(19L, envelope.DurationMs)
        Assert.Equal("after", Assert.Single(envelope.CommittedFileEdits!!).After!!.Content)
        Assert.Equal("metered", envelope.ToolUsage.Value.GetProperty("requestId").GetString())
    }

    @Fact
    public async func AbortDiscardsInflightCompletionEvenIfBackendReturns() Task {
        using let cancel = CancellationTokenSource()
        let backend = DispatchFixture()
        let pending = SessionToolInvoker(AllowAllFixtureGate()).InvokeAsync(Call("view", "{\"path\":\"doc\"}"),
            Offered("view"), backend, cancel.Token)
        Assert.NotNull(backend.Request)
        cancel.Cancel()
        backend.Complete()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending).ConfigureAwait(false)
    }

    @Fact
    public func CatalogRowsIdentifyTheirEmittingSlices() {
        using let catalogMap = JsonDocument.Parse(File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "strings", "strings.map.json")))
        let ids = []string{"S08-001", "S08-002", "S08-003", "S08-004", "S08-005", "S08-006", "S08-007",
            "S08-008", "S08-009", "S08-010", "S08-011", "S08-012", "S08-013", "S08-109", "S08-110"}
        let emitters = []string{"P03.83", "P05.61", "P06.39", "P03.86", "P07.24", "P03.85", "P03.85",
            "P03.88", "P03.89", "P03.89", "P03.89", "P03.89", "P03.102", "P07.113", "P07.116"}
        for i in 0 ... ids.Length {
            Assert.Equal(emitters[i], catalogMap.RootElement.GetProperty(ids[i]).GetProperty("sliceId").GetString())
        }
    }

    private func Call(name string, raw string) ToolCall -> ToolCall("call", FunctionInput(name, raw))
    private func Offered(name string) ToolDispatchInventory -> ToolDispatchInventory(nil, nil, []string{name})
    private func Builtin(name string) ToolMetadataEntry -> ToolMetadata.FromBuiltin(BuiltinToolDescriptor(name, "", false, false))
    private func External(name string, definition string = "{}") ToolMetadataEntry ->
        ToolMetadata.FromExternal(JsonElement.Parse("{\"name\":\"$name\"" +
            (if definition == "{}" { "}" } else { "," + definition.Substring(1) })))
}

internal class DispatchFixture : IToolDispatchBackend {
    internal let Pending TaskCompletionSource[ToolBackendResult] =
        TaskCompletionSource[ToolBackendResult](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Request ToolDispatchRequest? = nil
    internal var PermissionRequest ToolDispatchRequest? = nil

    public func PreparePermission(request ToolDispatchRequest) ToolPermissionRequest {
        PermissionRequest = request
        return CustomToolPermissionRequest(request.Call.Input.Name!!, "", Args: request.Arguments, ToolCallId: request.Call.Id)
    }

    public func DispatchAsync(request ToolDispatchRequest, token CancellationToken) Task[ToolBackendResult] {
        Request = request
        return Pending.Task
    }

    internal func Complete() {
        Pending.SetResult(ToolBackendResult(0, ToolResult("", ToolResultType.Success)))
    }
}
