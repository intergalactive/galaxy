package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Sdk
import Galaxy.Testing.Common
import Microsoft.Extensions.AI
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkCustomToolTests {
    private let timeout TimeSpan = TestWatchdog.Timeout

    @Fact
    public async func NullResultAnswersEmptyStringAndDuplicateRequestRunsOnce() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let started = Signal()
        let release = Signal()
        var runs = 0
        let handler Func[ToolInvocation, Task[object?]] = async (invocation) -> {
            let _ = Interlocked.Increment(ref runs)
            let _ = started.TrySetResult(true)
            await release.Task.ConfigureAwait(false)
            return nil
        }
        try {
            let session = Install(client, GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "probe"}))
            let id = Guid.NewGuid().ToString()
            await RequestedAsync(peer, id, "probe", "{}")
            await started.Task.WaitAsync(timeout)
            await RequestedAsync(peer, id, "probe", "{}")
            await BarrierAsync(client, peer)
            let _ = release.TrySetResult(true)
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            let parameters = answer.GetProperty("params")
            Assert.Equal("known", parameters.GetProperty("sessionId").GetString())
            Assert.Equal(id, parameters.GetProperty("requestId").GetString())
            Assert.Equal(JsonValueKind.String, parameters.GetProperty("result").ValueKind)
            Assert.Equal("", parameters.GetProperty("result").GetString())
            Assert.False(parameters.TryGetProperty("error", out _))
            await ReplyAsync(peer, answer, "{\"success\":true}")
            await BarrierAsync(client, peer)
            Assert.Equal(1, Volatile.Read(in runs))
            GC.KeepAlive(session)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func CompletedEventAbortsHandlerAndSuppressesLateResult() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let started = Signal()
        let aborted = Signal()
        let finished = Signal()
        let handler Func[ToolInvocation, CancellationToken, Task[object?]] = async (invocation, token) -> {
            let _ = started.TrySetResult(true)
            try { await Task.Delay(Timeout.Infinite, token).ConfigureAwait(false) }
            catch (OperationCanceledException) { let _ = aborted.TrySetResult(invocation.CancellationToken.IsCancellationRequested) }
            return "late"
        }
        try {
            let session = Install(client, GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "slow"}))
            using let subscription = session.On[ExternalToolCompletedEvent](_ -> { let _ = finished.TrySetResult(true) })
            let id = Guid.NewGuid().ToString()
            await RequestedAsync(peer, id, "slow", "{}")
            await started.Task.WaitAsync(timeout)
            await EventAsync(peer, "known", "external_tool.completed", "{\"requestId\":\"$id\"}")
            Assert.True(await aborted.Task.WaitAsync(timeout))
            await finished.Task.WaitAsync(timeout)
            await Task.Delay(100)
            await BarrierAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func RedeliveryAfterAnswerDoesNotRunAgain() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        var runs = 0
        let handler Func[string] = () -> {
            let _ = Interlocked.Increment(ref runs)
            return "once"
        }
        try {
            let _ = Install(client, GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "effect"}))
            let id = Guid.NewGuid().ToString()
            Assert.Equal("once", await AnswerAsync(peer, id, "effect"))
            await BarrierAsync(client, peer)
            await RequestedAsync(peer, id, "effect", "{}")
            await Task.Delay(100)
            await BarrierAsync(client, peer)
            Assert.Equal(1, Volatile.Read(in runs))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func CompletedFlagSuppressesResultOfHandlerThatIgnoresCancellation() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let started = Signal()
        let release = Signal()
        let returned = Signal()
        let handler Func[ToolInvocation, Task[object?]] = async (invocation) -> {
            let _ = started.TrySetResult(true)
            await release.Task.ConfigureAwait(false)
            let _ = returned.TrySetResult(true)
            return "late"
        }
        try {
            let _ = Install(client, GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "stubborn"}))
            let id = Guid.NewGuid().ToString()
            await RequestedAsync(peer, id, "stubborn", "{}")
            await started.Task.WaitAsync(timeout)
            await EventAsync(peer, "known", "external_tool.completed", "{\"requestId\":\"$id\"}")
            await BarrierAsync(client, peer)
            let _ = release.TrySetResult(true)
            await returned.Task.WaitAsync(timeout)
            await Task.Delay(100)
            await BarrierAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func EmptyExceptionMessageAnswersErrorText() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let handler Func[ToolInvocation, object?] = _ -> throw Exception("")
        try {
            let _ = Install(client, GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "fails"}))
            let id = Guid.NewGuid().ToString()
            await RequestedAsync(peer, id, "fails", "{}")
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            let parameters = answer.GetProperty("params")
            Assert.Equal("Error", parameters.GetProperty("error").GetString())
            Assert.False(parameters.TryGetProperty("result", out _))
            await ReplyAsync(peer, answer, "{\"success\":true}")
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func FailedErrorDeliveryRetriesOnceThenSwallows() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let handler Func[ToolInvocation, object?] = _ -> throw InvalidOperationException("boom")
        try {
            let _ = Install(client, GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "fails"}))
            await RequestedAsync(peer, Guid.NewGuid().ToString(), "fails", "{}")
            let first = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            Assert.Equal("boom", first.GetProperty("params").GetProperty("error").GetString())
            await ErrorAsync(peer, first, "delivery failed")
            let second = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            Assert.Equal("delivery failed", second.GetProperty("params").GetProperty("error").GetString())
            await ErrorAsync(peer, second, "still failing")
            await BarrierAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func InvocationBindsContextAndApplyPatchStringSchemaInput() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let seen = TaskCompletionSource[ToolInvocation](TaskCreationOptions.RunContinuationsAsynchronously)
        let patch = TaskCompletionSource[string?](TaskCreationOptions.RunContinuationsAsynchronously)
        let probe Func[ToolInvocation, string] = invocation -> {
            let _ = seen.TrySetResult(invocation)
            return "ok"
        }
        let patcher Func[string, string] = input -> {
            let _ = patch.TrySetResult(input)
            return "patched"
        }
        try {
            let tools = []AIFunctionDeclaration{
                GalaxyTool.DefineTool(probe, GalaxyToolOptions{Name: "probe"}),
                StringSchemaTool(GalaxyTool.DefineTool(patcher,
                    GalaxyToolOptions{Name: "apply_patch", OverridesBuiltInTool: true}))
            }
            let _ = Install(client, tools)
            let id = Guid.NewGuid().ToString()
            await EventAsync(peer, "known", "external_tool.requested", "{\"requestId\":\"$id\",\"toolCallId\":\"call\"," +
                "\"toolName\":\"probe\",\"arguments\":{\"x\":1},\"hasHandler\":true,\"traceparent\":\"00-a-b-01\"}", child: true)
            let invocation = await seen.Task.WaitAsync(timeout)
            Assert.Equal("known", invocation.SessionId)
            Assert.Equal(id, invocation.RequestId)
            Assert.Equal("call", invocation.ToolCallId)
            Assert.Equal("probe", invocation.ToolName)
            Assert.Equal(1, invocation.Arguments.GetProperty("x").GetInt32())
            Assert.Equal("00-a-b-01", invocation.Traceparent)
            Assert.Equal("child", invocation.AgentId)
            Assert.Null(invocation.AvailableTools)
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            Assert.Equal("ok", answer.GetProperty("params").GetProperty("result").GetString())
            await ReplyAsync(peer, answer, "{\"success\":true}")
            await RequestedAsync(peer, Guid.NewGuid().ToString(), "apply_patch", "\"*** Begin Patch\"")
            Assert.Equal("*** Begin Patch", await patch.Task.WaitAsync(timeout))
            let patched = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            Assert.Equal("patched", patched.GetProperty("params").GetProperty("result").GetString())
            await ReplyAsync(peer, patched, "{\"success\":true}")
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func ToolSearchOverrideReceivesCurrentToolMetadata() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session.tools\"]")
        let seen = TaskCompletionSource[ToolInvocation](TaskCreationOptions.RunContinuationsAsynchronously)
        let search Func[ToolInvocation, string] = invocation -> {
            let _ = seen.TrySetResult(invocation)
            return "found"
        }
        try {
            let _ = Install(client, GalaxyTool.DefineTool(search,
                GalaxyToolOptions{Name: "tool_search_tool", OverridesBuiltInTool: true}))
            await RequestedAsync(peer, Guid.NewGuid().ToString(), "tool_search_tool", "{\"query\":\"x\"}")
            let metadata = await ReadAsync(peer, "session.tools.getCurrentMetadata")
            Assert.Equal("known", metadata.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, metadata, "{\"tools\":[{\"name\":\"view\"}]}")
            let invocation = await seen.Task.WaitAsync(timeout)
            Assert.Equal("view", Assert.Single(invocation.AvailableTools!!).GetProperty("name").GetString())
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            await ReplyAsync(peer, answer, "{\"success\":true}")
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func OnFiltersByClrTypeAndCallbacksDoNotSeeCreatorActivity() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let messages = ConcurrentQueue[SessionEvent]()
        let delivered = Signal()
        let handlerActivity = TaskCompletionSource[Activity?](TaskCreationOptions.RunContinuationsAsynchronously)
        let subscriberActivity = TaskCompletionSource[Activity?](TaskCreationOptions.RunContinuationsAsynchronously)
        let handler Func[ToolInvocation, string] = _ -> {
            let _ = handlerActivity.TrySetResult(Activity.Current)
            return "ok"
        }
        using let creator = Activity("creator").Start()
        let client = await ConnectAsync(data, peer)
        try {
            let session = Install(client, GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "probe"}))
            using let typed = session.On[AssistantMessageEvent](event -> {
                messages.Enqueue(event)
                let _ = subscriberActivity.TrySetResult(Activity.Current)
                if event.Data.Content == "last" { let _ = delivered.TrySetResult(true) }
            })
            Assert.Same(creator, Activity.Current)
            await EventAsync(peer, "known", "session.idle", "{}")
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"last\"}")
            await delivered.Task.WaitAsync(timeout)
            let only = Assert.Single(messages)
            Assert.IsType[AssistantMessageEvent](only)
            Assert.Null(await subscriberActivity.Task.WaitAsync(timeout))
            await RequestedAsync(peer, Guid.NewGuid().ToString(), "probe", "{}")
            Assert.Null(await handlerActivity.Task.WaitAsync(timeout))
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            await ReplyAsync(peer, answer, "{\"success\":true}")
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func CreateDeclaresToolsAndAppliesDefaultAvailableToolsWithHandlersLive() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let options = GalaxyClientOptions{DataDirectory: data.Path}
        options.DefaultAvailableTools = ToolSet().AddBuiltIn("view").AddCustom("probe")
        let client = GalaxyClient(options, TimeProvider.System, spawn: () -> peer)
        let handler Func[ToolInvocation, string] = _ -> "early"
        let probe = GalaxyTool.DefineTool(handler, GalaxyToolOptions{
            Name: "probe", Description: "Probe", SkipPermission: true, IsTerminal: false, Idempotent: true,
            Defer: "never", Metadata: JsonElement.Parse("{\"k\":1}"), Namespace: GalaxyToolNamespace("ns", "Group")
        })
        let declared = AIFunctionFactory.CreateDeclaration("declared", "Runtime-routed", JsonElement.Parse("{\"type\":\"object\"}"))
        try {
            let create = client.CreateSessionAsync(SessionConfig{Tools: []AIFunctionDeclaration{probe, declared}})
            let connect = await ReadAsync(peer, "connect")
            await ReplyAsync(peer, connect, "{\"ok\":true,\"protocolVersion\":1}")
            let request = await ReadAsync(peer, "session.create")
            let parameters = request.GetProperty("params")
            let id = parameters.GetProperty("sessionId").GetString()!!
            Assert.Equal("[\"builtin:view\",\"custom:probe\"]", parameters.GetProperty("availableTools").GetRawText())
            let tools = parameters.GetProperty("tools")
            Assert.Equal(2, tools.GetArrayLength())
            let first = tools[0]
            Assert.Equal("probe", first.GetProperty("name").GetString())
            Assert.Equal("Probe", first.GetProperty("description").GetString())
            Assert.True(first.GetProperty("skipPermission").GetBoolean())
            Assert.False(first.GetProperty("isTerminal").GetBoolean())
            Assert.True(first.GetProperty("idempotent").GetBoolean())
            Assert.Equal("never", first.GetProperty("defer").GetString())
            Assert.Equal("{\"k\":1}", first.GetProperty("metadata").GetRawText())
            Assert.Equal("{\"name\":\"ns\",\"description\":\"Group\"}", first.GetProperty("namespace").GetRawText())
            Assert.True(first.GetProperty("hasHandler").GetBoolean())
            Assert.False(first.GetProperty("parameters").TryGetProperty("properties", out let properties) &&
                properties.TryGetProperty("invocation", out _))
            Assert.False(tools[1].GetProperty("hasHandler").GetBoolean())
            Assert.Equal("{\"type\":\"object\"}", tools[1].GetProperty("parameters").GetRawText())
            // A request routed before the create reply is already served by the registered handler.
            await EventAsync(peer, id, "external_tool.requested", "{\"requestId\":\"" + Guid.NewGuid().ToString() +
                "\",\"toolName\":\"probe\",\"arguments\":{},\"hasHandler\":true}")
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            Assert.Equal("early", answer.GetProperty("params").GetProperty("result").GetString())
            await ReplyAsync(peer, answer, "{\"success\":true}")
            await ReplyAsync(peer, request, "{\"sessionId\":\"$id\"}")
            await EventAsync(peer, id, "session.start", "{\"sessionId\":\"$id\",\"version\":1,\"producer\":\"fixture\",\"galaxyVersion\":\"1\"}")
            let _ = await create.WaitAsync(timeout)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SessionAvailableToolsWinOverClientDefault() Task {
        let defaults = GalaxyClientOptions{DefaultAvailableTools: ToolSet().AddBuiltIn("view")}
        let wire = SdkSessionConfiguration(SessionConfig{AvailableTools: ToolSet().AddCustom("probe")}, defaults).CreateParameters()
        Assert.Equal("custom:probe", Assert.Single(wire.AvailableTools!!))
        await Task.Yield()
    }

    @Theory
    @InlineData("bad name")
    @InlineData("a*")
    @InlineData("dotted.name")
    public func InvalidToolNamesAreRejected(name string) {
        let tool = AIFunctionFactory.CreateDeclaration(name, nil, JsonElement.Parse("{}"))
        let error = Assert.Throws[ArgumentException](() ->
            SdkSessionConfiguration(SessionConfig{Tools: []AIFunctionDeclaration{tool}, AvailableTools: []string{"custom:*"}}))
        Assert.StartsWith("Tool names must be non-empty", error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func DuplicateNamesBadFlagsAndBareWildcardAreRejected() {
        let one = AIFunctionFactory.CreateDeclaration("same", nil, JsonElement.Parse("{}"))
        let duplicate = Assert.Throws[ArgumentException](() ->
            SdkSessionConfiguration(SessionConfig{Tools: []AIFunctionDeclaration{one, one}, AvailableTools: []string{"custom:*"}}))
        Assert.Contains("Duplicate tool name: same.", duplicate.Message, StringComparison.Ordinal)
        let handler Func[string] = () -> "x"
        Assert.Throws[ArgumentException](() -> GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "x", Defer: "later"}))
        Assert.Throws[ArgumentException](() -> GalaxyTool.DefineTool(handler,
            GalaxyToolOptions{Name: "x", Namespace: GalaxyToolNamespace(String('n', 65))}))
        let wildcard = Assert.Throws[ArgumentException](() -> SdkSessionConfiguration(SessionConfig{AvailableTools: []string{"*"}}).CreatePayload("id"))
        Assert.Contains("bare * tool pattern", wildcard.Message, StringComparison.Ordinal)
        Assert.Contains("ask_user", BuiltInTools.Isolated)
        Assert.All(BuiltInTools.Isolated, name -> Assert.True(SdkToolDeclarations.IsToolName(name)))
    }

    @Fact
    public async func SetToolsIsSerializedAndRequiresFeatureAndConnection() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session.tools\"]")
        let handler Func[string] = () -> "x"
        let session = client.RegisterSession("known")
        try {
            let first = session.SetToolsAsync([]AIFunctionDeclaration{GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "one"})})
            let request = await ReadAsync(peer, "session.tools.set")
            Assert.Equal("one", Assert.Single(request.GetProperty("params").GetProperty("tools").EnumerateArray()).GetProperty("name").GetString())
            let second = session.SetToolsAsync([]AIFunctionDeclaration{})
            await BarrierAsync(client, peer)
            Assert.False(second.IsCompleted)
            await ReplyAsync(peer, request, "{}")
            await first.WaitAsync(timeout)
            let next = await ReadAsync(peer, "session.tools.set")
            Assert.Equal(0, next.GetProperty("params").GetProperty("tools").GetArrayLength())
            await ReplyAsync(peer, next, "{}")
            await second.WaitAsync(timeout)
        } finally { await client.ForceStopAsync() }
        let error = await Assert.ThrowsAsync[SessionDisconnectedException](() -> session.SetToolsAsync([]AIFunctionDeclaration{}))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_027), error.Message)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func EarlyReplacementUsesTheAcceptedHandler(applied bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session.tools\"]")
        try {
            let session = Install(client, Tool("one", "old"))
            let set = session.SetToolsAsync([]AIFunctionDeclaration{Tool("one", "new"), Tool("two", "added")})
            let request = await ReadAsync(peer, "session.tools.set")
            if !applied { await RequestedAsync(peer, "unowned", "two", "{}") }
            await RequestedAsync(peer, "replacement", "one", "{}")
            await RequestedAsync(peer, "replacement", "one", "{}")
            await BarrierAsync(client, peer)
            if applied {
                await ReplyAsync(peer, request, "{}")
                await set.WaitAsync(timeout)
            } else {
                await ErrorAsync(peer, request, "rejected")
                let error = await Assert.ThrowsAnyAsync[Exception](() -> set.WaitAsync(timeout))
                Assert.Contains("rejected", error.Message, StringComparison.Ordinal)
            }
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            await ReplyAsync(peer, answer, "{\"success\":true}")
            Assert.Equal("replacement", answer.GetProperty("params").GetProperty("requestId").GetString())
            Assert.Equal(if applied { "new" } else { "old" }, answer.GetProperty("params").GetProperty("result").GetString())
            Assert.Equal(if applied { "new" } else { "old" }, await AnswerAsync(peer, Guid.NewGuid().ToString(), "one"))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func NewToolRequestBeforeSetReplyWaitsAndUsesNewHandler() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session.tools\"]")
        try {
            let session = Install(client, Tool("one", "old"))
            let set = session.SetToolsAsync([]AIFunctionDeclaration{Tool("one", "new"), Tool("two", "added")})
            let request = await ReadAsync(peer, "session.tools.set")
            // The runtime already uses the new set, so its request arrives before the reply and before any swap.
            await RequestedAsync(peer, "parked", "two", "{}")
            await BarrierAsync(client, peer)
            await ReplyAsync(peer, request, "{}")
            let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
            await ReplyAsync(peer, answer, "{\"success\":true}")
            Assert.Equal("parked", answer.GetProperty("params").GetProperty("requestId").GetString())
            Assert.Equal("added", answer.GetProperty("params").GetProperty("result").GetString())
            await set.WaitAsync(timeout)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func CompletionWhileHeldDiscardsTheRequestAndItsRedelivery() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session.tools\"]")
        try {
            let ran = Signal()
            let handler Func[string] = () -> {
                let _ = ran.TrySetResult(true)
                return "added"
            }
            let session = Install(client, Tool("one", "old"))
            let set = session.SetToolsAsync([]AIFunctionDeclaration{GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "two"})})
            let request = await ReadAsync(peer, "session.tools.set")
            await RequestedAsync(peer, "parked", "two", "{}")
            await EventAsync(peer, "known", "external_tool.completed", "{\"requestId\":\"parked\"}")
            await BarrierAsync(client, peer)
            await ReplyAsync(peer, request, "{}")
            await set.WaitAsync(timeout)
            await RequestedAsync(peer, "parked", "two", "{}")
            await BarrierAsync(client, peer)
            Assert.False(ran.Task.IsCompleted)
            Assert.Equal("added", await AnswerAsync(peer, "live", "two"))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func DisconnectWhileHeldDiscardsTheRequestEvenWhenSetSucceeds() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session.tools\"]")
        try {
            let ran = Signal()
            let handler Func[string] = () -> {
                let _ = ran.TrySetResult(true)
                return "added"
            }
            let session = client.RegisterSession("known")
            let cancelled = Signal()
            using let registration = session.InvocationCancellation.Register(() -> { let _ = cancelled.TrySetResult(true) })
            let set = session.SetToolsAsync([]AIFunctionDeclaration{GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: "two"})})
            let request = await ReadAsync(peer, "session.tools.set")
            await RequestedAsync(peer, "parked", "two", "{}")
            await BarrierAsync(client, peer)
            session.MarkDisconnected()
            await ReplyAsync(peer, request, "{}")
            await set.WaitAsync(timeout)
            await cancelled.Task.WaitAsync(timeout)
            await BarrierAsync(client, peer)
            Assert.False(ran.Task.IsCompleted)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SetToolsCancellationBeforeSendSkipsAndAfterSendWaitsForReply() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session.tools\"]")
        try {
            let session = Install(client, Tool("one", "old"))
            using let sent = CancellationTokenSource()
            using let queued = CancellationTokenSource()
            let first = session.SetToolsAsync([]AIFunctionDeclaration{Tool("one", "new")}, sent.Token)
            let request = await ReadAsync(peer, "session.tools.set")
            let second = session.SetToolsAsync([]AIFunctionDeclaration{}, queued.Token)
            queued.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> second.WaitAsync(timeout))
            sent.Cancel()
            let cancel = await ReadAsync(peer, "$/cancelRequest")
            Assert.Equal(request.GetProperty("id").GetRawText(), cancel.GetProperty("params").GetProperty("id").GetRawText())
            await BarrierAsync(client, peer)
            Assert.False(first.IsCompleted)
            await ReplyAsync(peer, request, "{}")
            await first.WaitAsync(timeout)
            // The runtime applied the set, so the handlers follow it; the queued call never reached the wire.
            Assert.Equal("new", await AnswerAsync(peer, Guid.NewGuid().ToString(), "one"))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SetToolsWithoutFeatureIsFeatureUnavailable() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            let error = await Assert.ThrowsAsync[FeatureUnavailableException](() -> session.SetToolsAsync([]AIFunctionDeclaration{}))
            Assert.Equal("session.tools", error.Feature)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public func NormalizesResultsAndContent() {
        let tool = AIFunctionFactory.Create(() -> 1, "n")
        Assert.Equal("\"\"", SdkSessionTools.Normalize(tool, nil).GetRawText())
        Assert.Equal("\"text\"", SdkSessionTools.Normalize(tool, "text").GetRawText())
        Assert.Equal("{\"textResultForLlm\":\"{\\u0022a\\u0022:1}\",\"resultType\":\"success\"}",
            SdkSessionTools.Normalize(tool, JsonElement.Parse("{\"a\":1}")).GetRawText())
        let valid = JsonElement.Parse("{\"textResultForLlm\":\"t\",\"resultType\":\"denied\"}")
        Assert.Equal(valid.GetRawText(), SdkSessionTools.Normalize(tool, valid).GetRawText())
        let content = SdkSessionTools.Normalize(tool, List[AIContent]{
            TextContent("one"), TextContent("two"), DataContent(Convert.FromBase64String("AQI="), "image/png")
        })
        Assert.Equal("one\ntwo", content.GetProperty("textResultForLlm").GetString())
        let binary = Assert.Single(content.GetProperty("binaryResultsForLlm").EnumerateArray())
        Assert.Equal("AQI=", binary.GetProperty("data").GetString())
        Assert.Equal("image/png", binary.GetProperty("mimeType").GetString())
        Assert.Equal("image", binary.GetProperty("type").GetString())
        let failure = SdkSessionTools.Normalize(tool, ToolResultObject{TextResultForLlm: "no", ResultType: "failure", Error: "bad"})
        Assert.Equal("failure", failure.GetProperty("resultType").GetString())
        Assert.Equal("bad", failure.GetProperty("error").GetString())
        Assert.Equal("Error", SdkSessionTools.ErrorText(Exception("")))
    }

    @Fact
    public func ConvertsMcpCallToolResult() {
        let result = ToolResultObject.FromMcpCallToolResult(JsonElement.Parse("{\"isError\":true,\"content\":[" +
            "{\"type\":\"text\",\"text\":\"a\"},{\"type\":\"image\",\"data\":\"AQI=\",\"mimeType\":\"image/png\"}," +
            "{\"type\":\"resource\",\"resource\":{\"uri\":\"file:///x\",\"text\":\"b\"}}," +
            "{\"type\":\"resource\",\"resource\":{\"uri\":\"file:///y\",\"blob\":\"AA==\"}}]}"))
        Assert.Equal("failure", result.ResultType)
        Assert.Equal("a\nb", result.TextResultForLlm)
        Assert.Equal(2, result.BinaryResultsForLlm!!.Count)
        Assert.Equal("image", result.BinaryResultsForLlm!![0].Type)
        Assert.Equal("resource", result.BinaryResultsForLlm!![1].Type)
        Assert.Equal("application/octet-stream", result.BinaryResultsForLlm!![1].MimeType)
        Assert.Equal("file:///y", result.BinaryResultsForLlm!![1].Description)
    }

    private func Tool(name string, result string) AIFunction {
        let handler Func[string] = () -> result
        return GalaxyTool.DefineTool(handler, GalaxyToolOptions{Name: name})
    }

    private async func AnswerAsync(peer LifecyclePeer, requestId string, name string) Task[string?] {
        await RequestedAsync(peer, requestId, name, "{}")
        let answer = await ReadAsync(peer, "session.tools.handlePendingToolCall")
        await ReplyAsync(peer, answer, "{\"success\":true}")
        Assert.Equal(requestId, answer.GetProperty("params").GetProperty("requestId").GetString())
        return answer.GetProperty("params").GetProperty("result").GetString()
    }

    private func Install(client GalaxyClient, tool AIFunctionDeclaration) GalaxySession ->
        Install(client, []AIFunctionDeclaration{tool})

    private func Install(client GalaxyClient, tools []AIFunctionDeclaration) GalaxySession {
        let session = client.RegisterSession("known")
        let _ = session.InstallTools(SdkToolDeclarations.Handlers(tools))
        return session
    }

    private func StringSchemaTool(inner AIFunction) AIFunction -> StringSchemaFunction(inner)

    private sealed class StringSchemaFunction(inner AIFunction) : DelegatingAIFunction(inner) {
        public override prop JsonSchema JsonElement -> JsonElement.Parse("{\"type\":\"string\"}")
    }

    private async func ConnectAsync(data SdkPrivateDirectory, peer LifecyclePeer, extra string = "") Task[GalaxyClient] {
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, TimeProvider.System, spawn: () -> peer)
        let startup = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1" + extra + "}")
        await startup
        return client
    }

    // A ping round trip proves every earlier outbound frame has been read.
    private async func BarrierAsync(client GalaxyClient, peer LifecyclePeer) Task {
        let ping = client.CallAsync("ping")
        let request = await ReadAsync(peer, "ping")
        await ReplyAsync(peer, request, "{}")
        let _ = await ping.WaitAsync(timeout)
    }

    private async func ReadAsync(peer LifecyclePeer, method string) Task[JsonElement] {
        let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
        Assert.Equal(method, request.GetProperty("method").GetString())
        return request
    }

    private func ReplyAsync(peer LifecyclePeer, request JsonElement, result string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + request.GetProperty("id").GetRawText() + ",\"result\":" + result + "}")

    private func ErrorAsync(peer LifecyclePeer, request JsonElement, message string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + request.GetProperty("id").GetRawText() +
            ",\"error\":{\"code\":-32603,\"message\":\"$message\"}}")

    private func RequestedAsync(peer LifecyclePeer, requestId string, name string, arguments string) Task ->
        EventAsync(peer, "known", "external_tool.requested", "{\"requestId\":\"$requestId\",\"toolName\":\"$name\"," +
            "\"arguments\":$arguments,\"hasHandler\":true}")

    private func EventAsync(peer LifecyclePeer, sessionId string, tag string, data string, child bool = false) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"$sessionId\",\"event\":{" +
            "\"id\":\"e\",\"type\":\"$tag\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":" + data +
            (child ? ",\"agentId\":\"child\"" : "") + "}}}")

    private func Signal() TaskCompletionSource[bool] -> TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
}
