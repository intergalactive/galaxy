package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime.Tools
import System
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ToolResultTests {
    @Theory
    @InlineData("\"ok\"", "ok", ToolResultType.Success, nil, nil)
    @InlineData("{\"textResultForLlm\":\"ok\",\"structuredContent\":{\"version\":1}}",
                "ok", ToolResultType.Success, nil, "{\"version\":1}")
    @InlineData("{\"textResultForLlm\":\"ok\",\"error\":\"\"}", "ok", ToolResultType.Success, "", nil)
    @InlineData("{\"textResultForLlm\":\"bad\",\"error\":\"E\"}", "bad", ToolResultType.Failure, "E", nil)
    @InlineData("{\"textResultForLlm\":\"bad\",\"error\":true}", "bad", ToolResultType.Failure, nil, nil)
    @InlineData("{\"textResultForLlm\":\"bad\",\"resultType\":\"future\"}", "bad", ToolResultType.Failure, nil, nil)
    @InlineData("{\"textResultForLlm\":\"ok\",\"resultType\":\"\\uD800\"}", "ok", ToolResultType.Failure, nil, nil)
    @InlineData("{\"textResultForLlm\":\"ok\",\"resultType\":\"succ\\u0065ss\"}", "ok", ToolResultType.Success, nil, nil)
    @InlineData("{\"textResultForLlm\":\"bad\",\"resultType\":null}", "bad", ToolResultType.Failure, nil, nil)
    @InlineData("{\"textResultForLlm\":\"ok\",\"resultType\":\"failure\",\"resultType\":\"success\",\"error\":\"old\",\"error\":\"\",\"structuredContent\":null,\"structuredContent\":{\"version\":1},\"\\uD800longUnrelatedName\":0}",
                "ok", ToolResultType.Success, "", "{\"version\":1}")
    public func NormalizesBackendResults(raw string, text string, kind ToolResultType, error string?, structured string?) {
        let result = ReadResult(raw)
        Assert.Equal(kind, result.ResultType)
        Assert.Equal(text, result.TextResultForLlm)
        Assert.Equal(text, result.DetailedContent())
        Assert.Equal(error, result.Error)
        Assert.Equal(structured, result.StructuredContent?.GetRawText())
    }

    private func ReadResult(raw string) ToolResult {
        using let doc = JsonDocument.Parse(raw)
        return ToolResultNormalization.Read(doc.RootElement)
    }

    @Fact
    public func PreservesLoneSurrogatesInBackendText() {
        let bare = ReadResult("\"a\\uD800\\n\"")
        Assert.Equal("a" + char(0xD800) + "\n", bare.TextResultForLlm)
        let result = ReadResult("{\"textResultForLlm\":\"a\\uD800\\n\",\"error\":\"\\uDC00\",\"sessionLog\":\"\\uD801\"," +
            "\"toolReferences\":[\"\\uD802\"]}")
        Assert.Equal(ToolResultType.Failure, result.ResultType)
        Assert.Equal(bare.TextResultForLlm, result.TextResultForLlm)
        Assert.Equal(char(0xDC00).ToString(), result.Error)
        Assert.Equal(char(0xD801).ToString(), result.SessionLog)
        Assert.Equal(char(0xD802).ToString(), Assert.Single(result.ToolReferences!!))
        let events = System.Collections.Generic.List[ToolPhaseEvent]()
        let publisher = ToolResultPostProcessing("turn", nil, nil, nil, ToolResultImagePolicy(false),
            batch -> events.Add(batch.Receipt), _ -> {})
        let call = ToolCall("one", FunctionInput("echo", "{}"))
        let message = publisher.Deliver(ToolExecutionEnvelope(0, call, result with { ToolReferences = nil })).Value
        Assert.Contains("\\uD800", message.GetProperty("content").GetRawText())
        let failed = Assert.Single(events).Data
        Assert.Contains("\\uD800", failed.GetProperty("result").GetProperty("content").GetRawText())
        Assert.Contains("\\uDC00", failed.GetProperty("error").GetProperty("message").GetRawText())
        events.Clear()
        publisher.Deliver(ToolExecutionEnvelope(0, call, bare with { SessionLog = result.SessionLog }))
        Assert.Contains("\\uD801", Assert.Single(events).Data.GetProperty("result").GetProperty("detailedContent").GetRawText())
    }

    @Theory
    @InlineData("success", ToolResultType.Success, true)
    @InlineData("failure", ToolResultType.Failure, true)
    @InlineData("timeout", ToolResultType.Timeout, true)
    @InlineData("denied", ToolResultType.Denied, true)
    @InlineData("rejected", ToolResultType.Rejected, false)
    public async func OnlyRejectedHaltsAfterPhase(kind string, expected ToolResultType, shouldContinue bool) Task {
        using let raw = JsonDocument.Parse("{\"textResultForLlm\":\"message\",\"resultType\":\"$kind\",\"sessionLog\":\"UI\"}")
        let first = ToolCall("first", FunctionInput("edit", "{\"changed\":true}"))
        let second = ToolCall("second", FunctionInput("view", "{}"))
        let computed = []ToolExecutionEnvelope{
            ToolExecutionEnvelope(17, first, ToolResultNormalization.Read(raw.RootElement),
                []ToolFileEdit{ToolFileEdit(ToolFileSnapshot("doc", "before"), ToolFileSnapshot("doc", "after"))},
                raw.RootElement.Clone()),
            ToolExecutionEnvelope(1, second, ToolResult("ok", ToolResultType.Success))
        }
        let phase = await ToolPhaseSequencer(ManualTimeProvider()).InvokeAsync(
            ToolPhaseBatch(computed, []ToolCall{}, ToolDispatchInventory(nil, nil, nil)),
            SessionToolInvoker(), DispatchFixture(), CancellationToken.None).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(!shouldContinue, phase.UserHalted)
        Assert.Equal(2, phase.Executions.Count)
        let execution = phase.Executions[0]
        Assert.Equal(expected, execution.ToolResult.ResultType)
        Assert.Equal("UI", execution.ToolResult.DetailedContent())
        Assert.Equal(17L, execution.DurationMs)
        Assert.Equal("{\"changed\":true}", Assert.IsType[FunctionInput](execution.OriginalCall.Input).Arguments)
        Assert.Equal("after", Assert.Single(execution.CommittedFileEdits!!).After?.Content)
        Assert.Equal(kind, execution.ToolUsage?.GetProperty("resultType").GetString())
        Assert.Same(second, phase.Executions[1].OriginalCall)
    }

    @Theory
    @InlineData("sample_01-Name", ToolNameValidation.Valid)
    @InlineData("0123456789012345678901234567890123456789012345678901234567890123", ToolNameValidation.Valid)
    @InlineData("01234567890123456789012345678901234567890123456789012345678901234", ToolNameValidation.TooLong)
    @InlineData("with space", ToolNameValidation.InvalidCharacters)
    @InlineData("naïve", ToolNameValidation.InvalidCharacters)
    @InlineData("", ToolNameValidation.InvalidCharacters)
    public func ValidatesModelNamesAndExternalDefinitions(name string, expected ToolNameValidation) {
        Assert.Equal(expected, ToolNames.Validate(name))
        using let definition = JsonDocument.Parse("{\"name\":\"$name\"}")
        if expected == ToolNameValidation.Valid {
            Assert.Equal(name, ToolMetadata.FromExternal(definition.RootElement).Name)
        } else {
            let error = Assert.Throws[JsonException](() -> ToolMetadata.FromExternal(definition.RootElement))
            Assert.Contains(if expected == ToolNameValidation.TooLong { "exceeds 64" } else { "contains invalid characters" }, error.Message)
        }
    }

    @Theory
    @InlineData("rg", "grep")
    @InlineData("grep", "rg")
    public func ResolvesSearchAliasOnlyForBuiltin(name string, alternative string) {
        let builtin = ToolMetadata.FromBuiltin(BuiltinToolDescriptor(alternative, "Search", false, false))
        using let definition = JsonDocument.Parse("{\"name\":\"$alternative\"}")
        let external = ToolMetadata.FromExternal(definition.RootElement)
        Assert.True(ToolNames.BuiltinNamesMatch(name, alternative))
        Assert.Same(builtin, ToolNames.ResolveOffered(name, []ToolMetadataEntry{builtin}))
        Assert.Null(ToolNames.ResolveOffered(name, []ToolMetadataEntry{external}))
    }

    @Theory
    @InlineData("shell")
    @InlineData("write")
    @InlineData("read")
    @InlineData("url")
    @InlineData("mcp")
    @InlineData("memory")
    @InlineData("custom-tool")
    public func PermissionBuildersCarryKindSpecificFields(kind string) {
        using let doc = JsonDocument.Parse("{\"arg\":1}")
        let args = doc.RootElement
        let id = "call"
        let request ToolPermissionRequest = switch kind {
            case "shell": ShellPermissionRequest("echo text", "Show text", []ShellPermissionCommand{ShellPermissionCommand("echo", true, "echo")},
                []string{"doc"}, []ShellPermissionUrl{ShellPermissionUrl("https://example.test")}, true, true, id,
                true, true, "needs access", args, ShellPermissionStdin("shell", "echo text"))
            case "write": WritePermissionRequest("doc", "+text", "Edit file", true, id, "text",
                []ToolFileEdit{ToolFileEdit(ToolFileSnapshot("doc", ""), ToolFileSnapshot("doc", "text"))})
            case "read": ReadPermissionRequest("doc", "Read file: doc", id)
            case "url": UrlPermissionRequest("https://example.test", "Read source", true, "https://redirect.test", id)
            case "mcp": McpPermissionRequest("server", "server-tool", "Tool", true, args, id)
            case "memory": MemoryPermissionRequest("subject", "fact", "source", id)
            case "custom-tool": CustomToolPermissionRequest("demo", "Demo", args, true, id)
            default: throw InvalidOperationException(kind)
        }
        Assert.Equal(kind, request.Kind)
        Assert.Equal(id, request.ToolCallId)
        switch request {
            case shell is ShellPermissionRequest: {
                Assert.Equal(("echo text", "Show text", true, true),
                    (shell.FullCommandText, shell.Intention, shell.HasWriteFileRedirection, shell.CanOfferSessionApproval))
                Assert.Equal(ShellPermissionCommand("echo", true, "echo"), Assert.Single(shell.Commands))
                Assert.Equal("doc", Assert.Single(shell.PossiblePaths))
                Assert.Equal("https://example.test", Assert.Single(shell.PossibleUrls).Url)
                Assert.True(shell.RequestSandboxBypass)
                Assert.True(shell.RequestSandboxPermissive)
                Assert.Equal("needs access", shell.RequestSandboxBypassReason)
                Assert.Equal(args, shell.SandboxPathGrant)
                Assert.Equal(ShellPermissionStdin("shell", "echo text"), shell.StdinFor)
            }
            case write is WritePermissionRequest: {
                Assert.Equal(("doc", "+text", "Edit file", true),
                    (write.FileName, write.Diff, write.Intention, write.CanOfferSessionApproval))
                Assert.Equal("text", write.NewFileContents)
                let edit = Assert.Single(write.FileEdits!!)
                Assert.Equal(ToolFileSnapshot("doc", ""), edit.Before)
                Assert.Equal(ToolFileSnapshot("doc", "text"), edit.After)
            }
            case read is ReadPermissionRequest: Assert.Equal(("doc", "Read file: doc"), (read.Path, read.Intention))
            case url is UrlPermissionRequest: {
                Assert.Equal(("https://example.test", "Read source"), (url.Url, url.Intention))
                Assert.True(url.RequestSandboxBypass)
                Assert.Equal("https://redirect.test", url.RedirectedFrom)
            }
            case mcp is McpPermissionRequest: {
                Assert.Equal(("server", "server-tool", "Tool", true), (mcp.ServerName, mcp.ToolName, mcp.ToolTitle, mcp.ReadOnly))
                Assert.Equal(args, mcp.Args)
            }
            case memory is MemoryPermissionRequest: Assert.Equal(("subject", "fact", "source"), (memory.Subject, memory.Fact, memory.Citations))
            case custom is CustomToolPermissionRequest: {
                Assert.Equal(("demo", "Demo"), (custom.ToolName, custom.ToolDescription))
                Assert.True(custom.SkipPermission)
                Assert.Equal(args, custom.Args)
            }
            default: throw InvalidOperationException("Unexpected permission request.")
        }
    }

    @Fact
    public func WriteWithoutGateDoesNotDispatch() {
        let call = ToolCall("write-id", FunctionInput("edit", "{}"))
        let request = WritePermissionRequest("doc", "+text", "Edit file", true, call.Id)
        let invoker = SessionToolInvoker()
        Assert.Equal(ToolPermissionOutcome.UserNotAvailable, invoker.Evaluate(request).Outcome)
        var dispatched = 0
        let dispatch Func[ToolCall, ToolExecutionEnvelope] = effective -> {
            dispatched++
            return ToolExecutionEnvelope(1, effective, ToolResult("ok", ToolResultType.Success))
        }
        let execution = invoker.Invoke(call, request, dispatch)
        let expected = InterfaceStrings.Format("S09-003")
        let detail = "Permission denied and could not request permission from user"
        Assert.Equal(0, dispatched)
        Assert.Equal(0L, execution.DurationMs)
        Assert.Same(call, execution.OriginalCall)
        Assert.Null(execution.CommittedFileEdits)
        Assert.Equal(ToolResultType.Denied, execution.ToolResult.ResultType)
        Assert.Equal(detail + ". The agent needed the user's approval and no one could answer.", expected)
        Assert.Equal(expected, execution.ToolResult.TextResultForLlm)
        Assert.Equal(detail, execution.ToolResult.Error)
        Assert.Equal(detail, execution.ToolResult.SessionLog)

        let approved = SessionToolInvoker(AllowAllFixtureGate()).Invoke(call, request, dispatch)
        Assert.Equal(1, dispatched)
        Assert.Equal(ToolResultType.Success, approved.ToolResult.ResultType)
    }

    @Theory
    @InlineData(false, ToolResultType.Denied, true)
    @InlineData(true, ToolResultType.Rejected, false)
    public async func GateRefusalPreservesMessageWithoutDispatching(reject bool, kind ToolResultType, shouldContinue bool) Task {
        let message = "Permission refused. Follow-up detail."
        let call = ToolCall("read-id", FunctionInput("view", "{\"path\":\"doc\"}"))
        let decision = if reject { ToolPermissionDecision.Reject(message) } else { ToolPermissionDecision.Deny(message) }
        let invoker = SessionToolInvoker(FixedFixtureGate(decision))
        let backend = DispatchFixture()
        let phase = await ToolPhaseSequencer(ManualTimeProvider()).InvokeAsync(
            ToolPhaseBatch([]ToolExecutionEnvelope{}, []ToolCall{call}, ToolDispatchInventory(nil, nil, nil)),
            invoker, backend, CancellationToken.None).WaitAsync(TestLiveness.Watchdog)
        let result = Assert.Single(phase.Executions).ToolResult
        Assert.Null(backend.Request)
        Assert.Equal(!shouldContinue, phase.UserHalted)
        Assert.Equal(kind, result.ResultType)
        Assert.Equal(message, result.TextResultForLlm)
        Assert.Equal(message, result.SessionLog)
        Assert.Equal(message, result.Error)
    }
}

internal class AllowAllFixtureGate : IToolPermissionGate {
    public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision -> ToolPermissionDecision.Approve()
}

internal class FixedFixtureGate(decision ToolPermissionDecision) : IToolPermissionGate {
    public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision -> decision
}
