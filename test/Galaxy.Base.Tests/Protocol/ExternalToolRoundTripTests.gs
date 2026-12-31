package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Conformance.Patterns
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Buffers
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class ExternalToolRoundTripTests {
    private let watchdog TimeSpan = TestLiveness.Watchdog
    private const SessionId string = "round-trip"
    private const Tools string = "[{\"name\":\"lookup\",\"description\":\"external\",\"parameters\":{\"type\":\"object\"}}]"

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SetReplyPrecedesRequestsUsingTheRegistrationOnTheOwnerWriter(replace bool) Task {
        let beforeReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseReply = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{BeforeToolSetReply: (_, _) -> {
            beforeReply.SetResult()
            return releaseReply.Task
        }}
        await using let rig = Rig.Open(registerAtCreate: replace, requestHooks: hooks)
        using let observer = rig.Engine.OpenConnection(authenticated: true)
        using let attached = observer.AttachSession(rig.Session)
        rig.Owner.RecordClient(nil, false, true)
        let ownerFrames = Channel.CreateUnbounded[JsonElement]()
        let observerFrames = Channel.CreateUnbounded[JsonElement]()
        let ownerWriter = rig.Owner.StartWriter(NdjsonCodec(Pipe().Reader), CaptureToolFrames(ownerFrames), _ -> {})
        let _ = observer.StartWriter(NdjsonCodec(Pipe().Reader), CaptureToolFrames(observerFrames), _ -> {})
        // Use the same on-wire declaration in the replacement case: only the SDK handler may have changed.
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.tools.set\",\"params\":{\"sessionId\":\"$SessionId\",\"tools\":$Tools}}"))))
        let set = rig.Engine.Requests.Start(rig.Owner, request, ownerWriter).Completion
        try {
            await beforeReply.Task.WaitAsync(watchdog)
            let turn = rig.Start("{\"q\":\"x\"}")
            let id = await rig.NextRequestAsync()
            let early = await observerFrames.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(id.ToString(), early.GetProperty("params").GetProperty("event").GetProperty("data").GetProperty("requestId").GetString())
            // Ensure the owner has been evaluated before releasing the reply, regardless of fanout order.
            await rig.Session.EventDelivery.DrainDispatchedAsync().WaitAsync(watchdog)
            releaseReply.SetResult()
            let first = await ownerFrames.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(1, first.GetProperty("id").GetInt32())
            Assert.Equal("{}", first.GetProperty("result").GetRawText())
            let delivered = await ownerFrames.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(id.ToString(), delivered.GetProperty("params").GetProperty("event").GetProperty("data").GetProperty("requestId").GetString())
            let result = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":\"ok\"}")
            Assert.True(result.GetProperty("success").GetBoolean())
            Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        } finally {
            releaseReply.TrySetResult()
            await set.WaitAsync(watchdog)
        }
    }

    private func CaptureToolFrames(frames Channel[JsonElement]) IOutboundFrameSink ->
        InProcessFrameSink(frame -> {
            let body = JsonElement.Parse(frame.Span)
            if body.TryGetProperty("id", out _) ||
               (body.GetProperty("method").ValueEquals("session.event") &&
                body.GetProperty("params").GetProperty("event").GetProperty("type").ValueEquals("external_tool.requested")) {
                let _ = frames.Writer.TryWrite(body)
            }
        })

    @Fact
    public async func FirstOfTwoSubscribedAnswersWinsAndCompletesOnce() Task {
        await using let rig = Rig.Open()
        using let peer = rig.Engine.OpenConnection(authenticated: true)
        using let attached = peer.AttachSession(rig.Session)
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let first = await Rpc(peer, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"from peer\"}")
        Assert.True(first.GetProperty("success").GetBoolean())
        let second = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"from owner\"}")
        Assert.False(second.GetProperty("success").GetBoolean())
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{"from peer"}, rig.Client.ToolMessages)
        let completed = Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
        Assert.Equal(id.ToString(), completed.Snapshot().Data.GetProperty("requestId").GetString())
        let requested = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "external_tool.requested"))
        let data = requested.Snapshot().Data
        Assert.Equal("call-1", data.GetProperty("toolCallId").GetString())
        Assert.Equal("lookup", data.GetProperty("toolName").GetString())
        Assert.Equal("x", data.GetProperty("arguments").GetProperty("q").GetString())
        Assert.Equal(SessionId, data.GetProperty("sessionId").GetString())
        let receipt = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "tool.execution_complete"))
        Assert.True(receipt.Snapshot().Data.GetProperty("success").GetBoolean())
        let late = await Rpc(peer, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"late\"}")
        Assert.False(late.GetProperty("success").GetBoolean())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OwnerDisconnectRejectsTheWaitingCallAndRoutesOnlyWhereTheOwnerAllows(extension bool) Task {
        await using let rig = Rig.Open(registerAtCreate: false)
        let owner = rig.Engine.OpenConnection(authenticated: true, extension: extension)
        try {
            let ownerAttachment = owner.AttachSession(rig.Session)
            let set = await Rpc(owner, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$Tools}")
            Assert.Equal("{}", set.GetRawText())
            let turn = rig.Start("{\"q\":\"x\"}")
            let id = await rig.NextRequestAsync()
            let requested = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "external_tool.requested"))
            let envelope = requested.Snapshot()
            let routed = rig.Engine.Process.SessionHost.FindExternalToolEventRoute(rig.Session, envelope)!!
            Assert.Same(ownerAttachment, routed.Owner)
            Assert.False(routed.Broadcast)
            lock rig.Engine.SessionGate {
                let bystander = rig.Owner.FindAttachmentLocked(rig.Session)!!.EventRecipient
                Assert.True(ownerAttachment.EventRecipient.IncludesEvent(envelope, routed.Owner!!.EventRecipient))
                Assert.Equal(!extension, bystander.IncludesEvent(envelope, routed.Owner!!.EventRecipient))
                Assert.False(bystander.IncludesEvent(envelope, nil))
                Assert.True(bystander.IncludesEvent(envelope, nil, broadcast: true))
            }
            owner.Dispose()
            Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
            let expected = InterfaceStrings.Format(if extension { "S08-011" } else { "S08-009" })
            Assert.Equal(if extension { "Extension disconnected before responding to tool call" }
                else { "External tool request was cancelled" }, expected)
            Assert.Equal[string]([]string{expected}, rig.Client.ToolMessages)
            let receipt = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "tool.execution_complete"))
            Assert.False(receipt.Snapshot().Data.GetProperty("success").GetBoolean())
            Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
            let late = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":\"late\"}")
            Assert.False(late.GetProperty("success").GetBoolean())
        } finally { owner.Dispose() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DisconnectRemovesTheExternalToolRegistration(direct bool) Task {
        await using let rig = Rig.Open(registerAtCreate: false)
        using let registrar = if direct { rig.Engine.OpenDirectConnection() }
                             else { rig.Engine.OpenConnection(authenticated: true) }
        using let attached = if direct { nil } else { registrar.AttachSession(rig.Session) }
        let _ = await Rpc(registrar, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$Tools}")
        Assert.Single(rig.Route.Tools.Configuration.Registrations)

        registrar.Dispose()
        await registrar.CloseCompletion.WaitAsync(watchdog)

        // Inspect before a metadata read can lazily prune the disconnected owner.
        Assert.Empty(rig.Route.Tools.Configuration.Registrations)
        Assert.Same(rig.Session, rig.Engine.FindSession(SessionId))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func StaleDisconnectPreservesTheReplacementExternalToolRegistration(extension bool) Task {
        await using let rig = Rig.Open(registerAtCreate: false)
        using let stale = rig.Engine.OpenConnection(authenticated: true, extension: extension)
        using let attached = stale.AttachSession(rig.Session)
        let _ = await Rpc(stale, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$Tools}")
        let input = Pipe()
        let closing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseCleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let serving = stale.RunFramedAsync(input.Reader, FramingKind.Ndjson, InProcessFrameSink(_ -> {}), rig.Engine.Clock,
            () -> {}, CancellationToken.None, onInputEnd: () -> {
                closing.SetResult()
                releaseCleanup.Task.GetAwaiter().GetResult()
            })
        input.Writer.Complete()
        try {
            await closing.Task.WaitAsync(watchdog)
            // The old connection is fenced, but its registration has not been cleaned up yet.
            Assert.Equal(stale.ExternalToolOwnerId,
                Assert.Single(Assert.Single(rig.Route.Tools.Configuration.Registrations).Tools).ExternalOwnerId)
            let replacement = Tools.Replace("\"external\"", "\"replacement\"", StringComparison.Ordinal)
            let _ = await Rpc(rig.Owner, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$replacement}")
        } finally {
            releaseCleanup.SetResult()
            await serving.WaitAsync(watchdog)
            await stale.CloseCompletion.WaitAsync(watchdog)
        }

        let current = await Rpc(rig.Owner, rig.Session, "session.tools.getCurrentMetadata", "{}")
        let tool = Assert.Single(current.GetProperty("tools").EnumerateArray())
        Assert.Equal("lookup", tool.GetProperty("name").GetString())
        Assert.Equal("replacement", tool.GetProperty("description").GetString())
    }

    @Fact
    public async func KillingTheClientTransportRejectsItsPendingCallAndReapsTheSession() Task {
        await using let rig = Rig.Open(registerAtCreate: false)
        let registrar = rig.Engine.OpenConnection(authenticated: true)
        let registrarInput = Pipe()
        let registrarServing = Serve(registrar, registrarInput)
        let _ = registrar.AttachSession(rig.Session)
        let set = await Rpc(registrar, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$Tools}")
        Assert.Equal("{}", set.GetRawText())
        let turn = rig.Start("{\"q\":\"x\"}")
        let _ = await rig.NextRequestAsync()
        // Killing the registrar's transport rejects the call it owns; the other owner keeps the session.
        registrarInput.Writer.Complete()
        await registrarServing.WaitAsync(watchdog)
        Assert.Equal[ConnectionCloseReason?](ConnectionCloseReason.PeerEof, registrar.CloseReason)
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{InterfaceStrings.Format("S08-009")}, rig.Client.ToolMessages)
        Assert.Empty(rig.Route.PendingRequests.Store.ListPending(ExternalToolPendingRequest.Kind.Name))
        Assert.Same(rig.Session, rig.Engine.FindSession(SessionId))
        Assert.False(rig.Session.IsClosing)
        // Killing the last owner's transport reaps the session.
        let ownerInput = Pipe()
        let ownerServing = Serve(rig.Owner, ownerInput)
        ownerInput.Writer.Complete()
        await ownerServing.WaitAsync(watchdog)
        Assert.Equal[ConnectionCloseReason?](ConnectionCloseReason.PeerEof, rig.Owner.CloseReason)
        await rig.Session.CloseCompletion.WaitAsync(watchdog)
        let shutdown = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "session.shutdown"))
        Assert.Equal("routine", shutdown.Snapshot().Data.GetProperty("shutdownType").GetString())
        Assert.Null(rig.Engine.FindSession(SessionId))
    }

    private func Serve(connection ConnectionScope, input Pipe) Task ->
        connection.RunFramedAsync(input.Reader, FramingKind.Ndjson, InProcessFrameSink(_ -> {}), connection.Engine.Clock,
            () -> {}, CancellationToken.None)

    @Fact
    public async func DirectOwnerRequestIsBroadcastToEverySubscriber() Task {
        await using let rig = Rig.Open()
        let store = rig.Route.PendingRequests.Store
        let opening = store.Open(ExternalToolPendingRequest.Kind.Name, "direct",
            JsonElement.Parse("{\"sessionId\":\"$SessionId\",\"toolName\":\"lookup\"}"), hasDirectResponder: true,
            responder: PendingRequestResponder(0U, nil))
        let plan = opening.Plan!!
        let _ = await rig.Route.PublishPendingRequestAsync(ExternalToolPendingRequest.Kind.Name, plan, CancellationToken.None)
        let requested = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "external_tool.requested"))
        let routed = rig.Engine.Process.SessionHost.FindExternalToolEventRoute(rig.Session, requested.Snapshot())!!
        Assert.Null(routed.Owner)
        Assert.True(routed.Broadcast)
        Assert.True(await store.CancelAsync(ExternalToolPendingRequest.Kind.Name, plan.RequestId, "done"))
    }

    @Theory
    @InlineData("boom", "Tool execution failed")
    @InlineData("Extension disconnected before responding to tool call", "Extension disconnected before responding to tool call")
    public async func ErrorAnswerReachesTheModelAsTheCatalogText(error string, expected string) Task {
        await using let rig = Rig.Open()
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let answered = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"error\":${JsonSerializer.Serialize(error)}}")
        Assert.True(answered.GetProperty("success").GetBoolean())
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        let catalog = if error == "boom" { InterfaceStrings.Format("S08-010") } else { InterfaceStrings.Format("S08-011") }
        Assert.Equal(expected, catalog)
        Assert.Equal[string]([]string{expected}, rig.Client.ToolMessages)
        let receipt = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "tool.execution_complete"))
        Assert.False(receipt.Snapshot().Data.GetProperty("success").GetBoolean())
        Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
    }

    @Fact
    public async func AbortWhileWaitingGivesTheCancelledTextAndSettlesTheRequest() Task {
        await using let rig = Rig.Open()
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        rig.Phase.Stop.Cancel()
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal("External tool request was cancelled", InterfaceStrings.Format("S08-009"))
        Assert.Equal[string]([]string{"External tool request was cancelled"}, rig.Client.ToolMessages)
        Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
        Assert.Empty(rig.Route.PendingRequests.Store.ListPending(ExternalToolPendingRequest.Kind.Name))
        let late = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"late\"}")
        Assert.False(late.GetProperty("success").GetBoolean())
    }

    @Fact
    public async func AnswerRacingTheAbortCompletesOnce() Task {
        await using let rig = Rig.Open()
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        rig.Phase.Stop.Cancel()
        let raced = rig.Route.PendingRequests.Store.TryAnswer(ExternalToolPendingRequest.Kind.AnswerMethod, id,
            JsonElement.Parse("{\"result\":\"raced\"}"))
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        await rig.Route.Events.DrainAsync().WaitAsync(watchdog)
        let effect = Assert.Single(rig.Phase.Effects)
        let expected = if raced == PendingRequestAnswer.Accepted { "raced" } else { "External tool request was cancelled" }
        Assert.Equal(expected, effect.Text)
        Assert.Equal[string]([]string{expected}, rig.Client.ToolMessages)
        Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
        Assert.Empty(rig.Route.PendingRequests.Store.ListPending(ExternalToolPendingRequest.Kind.Name))
    }

    @Fact
    public async func ExtensionLossRacingTheAbortKeepsTheExtensionText() Task {
        await using let rig = Rig.Open(registerAtCreate: false)
        let owner = rig.Engine.OpenConnection(authenticated: true, extension: true)
        try {
            let _ = owner.AttachSession(rig.Session)
            let _ = await Rpc(owner, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$Tools}")
            let turn = rig.Start("{\"q\":\"x\"}")
            let _ = await rig.NextRequestAsync()
            rig.Phase.Stop.Cancel()
            owner.Dispose()
            Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
            await rig.Route.Events.DrainAsync().WaitAsync(watchdog)
            let effect = Assert.Single(rig.Phase.Effects)
            Assert.Contains(effect.Text, []string{
                "External tool request was cancelled", "Extension disconnected before responding to tool call"
            })
            Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
        } finally { owner.Dispose() }
    }

    @Fact
    public async func StaleGenerationRefusesAdmissionWithoutPendingEntryOrEvents() Task {
        let host = PerturbingHost()
        await using let rig = Rig.Open(host: host)
        let _ = await Rpc(rig.Owner, nil, "session.create", "{\"sessionId\":\"other\",\"availableTools\":[]}")
        let stale = rig.Engine.FindSession("other")!!.Route!!
        let current = rig.Route
        host.Before = () -> { rig.Session.Route = stale }
        rig.Phase.AfterInvoke = () -> { rig.Session.Route = current }
        let turn = rig.Start("{\"q\":\"x\"}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        AssertRefused(rig, InterfaceStrings.Format(StringKeys.S08_179))
    }

    @Fact
    public async func StoppingTurnRefusesAdmissionWithoutPendingEntryOrEvents() Task {
        let host = PerturbingHost()
        await using let rig = Rig.Open(host: host)
        host.Before = () -> rig.Phase.Stop.Cancel()
        let turn = rig.Start("{\"q\":\"x\"}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        AssertRefused(rig, InterfaceStrings.Format(StringKeys.S08_179))
    }

    @Fact
    public async func ReplacedStoreOrStoppedLifecycleRefusesAdmission() Task {
        await using let rig = Rig.Open()
        let store = rig.Session.PendingRequests
        Assert.True(ExternalToolDispatch.Admits(rig.Route, rig.Route, store, live: true, stopping: false, ownerLive: true))
        await using let replaced = PendingRequestStore()
        Assert.False(ExternalToolDispatch.Admits(rig.Route, rig.Route, replaced, live: true, stopping: false, ownerLive: true))
        Assert.False(ExternalToolDispatch.Admits(rig.Route, rig.Route, store, live: false, stopping: false, ownerLive: true))
        Assert.False(ExternalToolDispatch.Admits(nil, rig.Route, store, live: true, stopping: false, ownerLive: true))
        Assert.False(ExternalToolDispatch.Admits(rig.Route, rig.Route, store, live: true, stopping: true, ownerLive: true))
        Assert.False(ExternalToolDispatch.Admits(rig.Route, rig.Route, store, live: true, stopping: false, ownerLive: false))
    }

    @Fact
    public async func NonOwnerCloseDoesNotSettleTheCall() Task {
        await using let rig = Rig.Open()
        let peer = rig.Engine.OpenConnection(authenticated: true)
        let _ = peer.AttachSession(rig.Session)
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        peer.Dispose()
        await peer.CloseCompletion.WaitAsync(watchdog)
        Assert.Single(rig.Route.PendingRequests.Store.ListPending(ExternalToolPendingRequest.Kind.Name))
        Assert.False(turn.IsCompleted)
        let answered = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"still here\"}")
        Assert.True(answered.GetProperty("success").GetBoolean())
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{"still here"}, rig.Client.ToolMessages)
        Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
    }

    @Fact
    public async func DisconnectRacingTheAnswerCompletesOnce() Task {
        await using let rig = Rig.Open(registerAtCreate: false)
        let owner = rig.Engine.OpenConnection(authenticated: true)
        try {
            let _ = owner.AttachSession(rig.Session)
            let _ = await Rpc(owner, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$Tools}")
            let turn = rig.Start("{\"q\":\"x\"}")
            let id = await rig.NextRequestAsync()
            let answer = Task.Run(() -> Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":\"answered\"}"))
            owner.Dispose()
            let accepted = (await answer.WaitAsync(watchdog)).GetProperty("success").GetBoolean()
            Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
            await rig.Route.Events.DrainAsync().WaitAsync(watchdog)
            let expected = if accepted { "answered" } else { "External tool request was cancelled" }
            Assert.Equal[string]([]string{expected}, rig.Client.ToolMessages)
            Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
        } finally { owner.Dispose() }
    }

    @Fact
    public async func DirectOwnerDisposalCancelsTheWaitingCall() Task {
        await using let rig = Rig.Open(registerAtCreate: false)
        let direct = rig.Engine.OpenDirectConnection()
        try {
            let _ = await Rpc(direct, rig.Session, ExternalToolRpc.SetMethod, "{\"tools\":$Tools}")
            let turn = rig.Start("{\"q\":\"x\"}")
            let id = await rig.NextRequestAsync()
            direct.Dispose()
            Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
            await rig.Route.Events.DrainAsync().WaitAsync(watchdog)
            Assert.Equal[string]([]string{"External tool request was cancelled"}, rig.Client.ToolMessages)
            Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
            let late = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":\"late\"}")
            Assert.False(late.GetProperty("success").GetBoolean())
        } finally { direct.Dispose() }
    }

    @Fact
    public async func SessionAbortHandsTheCompletionToTheDrain() Task {
        await using let rig = Rig.Open()
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let _ = await Rpc(rig.Owner, rig.Session, "session.abort", "{\"sessionId\":\"$SessionId\"}")
        let _ = await turn.WaitAsync(watchdog)
        await rig.Route.Events.DrainAsync().WaitAsync(watchdog)
        let completed = Assert.Single(rig.Route.Events.TailEphemeral().Where(record -> record.Type == "external_tool.completed"))
        Assert.Equal(id.ToString(), completed.Snapshot().Data.GetProperty("requestId").GetString())
        Assert.Empty(rig.Route.PendingRequests.Store.ListPending(ExternalToolPendingRequest.Kind.Name))
        let late = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"late\"}")
        Assert.False(late.GetProperty("success").GetBoolean())
    }

    @Fact
    public async func ThrownHandlerGivesTheHandlerFailureTextAndErrorLog() Task {
        let host = ThrowingHost()
        await using let rig = Rig.Open(host: host)
        let turn = rig.Start("{\"q\":\"x\"}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        let expected = "Failed to execute `lookup` tool with arguments: {\"q\":\"x\"} due to error: Error: handler exploded"
        Assert.Equal(expected, InterfaceStrings.Format(StringKeys.S08_012, 0, []StringSlot{
            StringSlot("tool", "lookup"), StringSlot("json", "{\"q\":\"x\"}"), StringSlot("message value", "handler exploded")
        }))
        Assert.Equal[string]([]string{expected}, rig.Client.ToolMessages)
        let effect = Assert.Single(rig.Phase.Effects)
        Assert.Equal(TurnToolResult.Failure, effect.ResultType)
        Assert.Equal("<error>Failed to execute `lookup` tool with arguments: {\"q\":\"x\"}</error>", effect.SessionLog)
        Assert.DoesNotContain(rig.Route.Events.Read(nil, 100), record -> record.Type == "external_tool.requested")
    }

    @Fact
    public async func RoundTripExtendsTheToolEventOrderGolden() Task {
        await using let rig = Rig.Open()
        let (snapshot, feed) = rig.Route.Events.SubscribeForGoldenTest()
        using let subscription = feed
        let types = HashSet[string](StringComparer.Ordinal){
            "assistant.message", "tool.execution_start", "external_tool.requested", "external_tool.completed", "tool.execution_complete"
        }
        let actual = await EventOrderGolden.CaptureAsync[RecordedSessionEvent](snapshot, feed.Reader, async () -> {
            let turn = rig.Start("{\"q\":\"x\"}")
            let id = await rig.NextRequestAsync()
            let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":\"found\"}")
            Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
            await rig.Route.Events.DrainAsync().WaitAsync(watchdog)
        }, record -> WithoutOccurrence(JsonSerializer.SerializeToElement(record.Snapshot(),
            SessionEventsJsonContext.Default.SessionEventEnvelope)))
        let timeline = actual.Where(item -> types.Contains(item.GetProperty("type").GetString()!!)).ToArray()
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens",
            "external-tool-round-trip.events.golden.json")
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(path, timeline) }
        EventOrderGolden.MatchesFile(path, timeline)
    }

    @Fact
    public async func ListPendingRequestsShowsWaitingCallsInRequestOrder() Task {
        await using let rig = Rig.Open()
        rig.Phase.OrderedStarts = true
        let turn = rig.Start("{\"q\":\"a\"}", "{\"q\":\"b\"}")
        let first = await rig.NextRequestAsync()
        let second = await rig.NextRequestAsync()
        let listed = await Rpc(rig.Owner, rig.Session, "session.tools.listPendingRequests", "{}")
        let items = listed.GetProperty("items").EnumerateArray().ToArray()
        Assert.Equal(2, items.Length)
        Assert.Equal(first.ToString(), items[0].GetProperty("requestId").GetString())
        Assert.Equal("call-1", items[0].GetProperty("toolCallId").GetString())
        Assert.Equal("lookup", items[0].GetProperty("toolName").GetString())
        Assert.Equal("a", items[0].GetProperty("arguments").GetProperty("q").GetString())
        Assert.Equal(second.ToString(), items[1].GetProperty("requestId").GetString())
        Assert.Equal("call-2", items[1].GetProperty("toolCallId").GetString())
        for id in []Guid{second, first} {
            let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":{\"textResultForLlm\":\"done\"}}")
        }
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        let empty = await Rpc(rig.Owner, rig.Session, "session.tools.listPendingRequests", "{}")
        Assert.Empty(empty.GetProperty("items").EnumerateArray())
        Assert.Equal[string]([]string{"done", "done"}, rig.Client.ToolMessages)
    }

    @Theory
    @InlineData(",\"resultType\":\"future-kind\"", false)
    @InlineData(",\"resultType\":7", false)
    @InlineData("", true)
    @InlineData(",\"resultType\":\"success\"", true)
    public async func ResultTypeIsNormalizedBeforeTheModelSeesTheAnswer(resultType string, success bool) Task {
        await using let rig = Rig.Open()
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let answered = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":{\"textResultForLlm\":\"ok\"$resultType}}")
        Assert.True(answered.GetProperty("success").GetBoolean())
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{"ok"}, rig.Client.ToolMessages)
        let receipt = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "tool.execution_complete"))
        let data = receipt.Snapshot().Data
        Assert.Equal(success, data.GetProperty("success").GetBoolean())
        if success {
            Assert.Equal("ok", data.GetProperty("result").GetProperty("content").GetString())
        } else {
            Assert.Equal("failure", data.GetProperty("error").GetProperty("code").GetString())
        }
    }

    @Fact
    public async func DefaultThresholdSpillsAboveTwentyKilobytesPrivatelyAndCloseDeletesTheFile() Task {
        await using let rig = Rig.Open()
        rig.Phase.OrderedStarts = true
        let turn = rig.Start("{\"q\":\"at\"}", "{\"q\":\"over\"}")
        let atThreshold = String('a', 20480)
        let over = String('b', 20481)
        for text in []string{atThreshold, over} {
            let id = await rig.NextRequestAsync()
            let answered = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":\"$text\"}")
            Assert.True(answered.GetProperty("success").GetBoolean())
        }
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal(2, rig.Client.ToolMessages.Count)
        Assert.Equal(atThreshold, rig.Client.ToolMessages[0])
        let spilled = rig.Client.ToolMessages[1]
        let label = "Saved to: "
        let firstLine = spilled.Substring(0, spilled.IndexOf('\n'))
        let path = firstLine.Substring(firstLine.IndexOf(label) + label.Length)
        Assert.Equal(LargeOutputMessage.Build(over, 20481L, path, "grep", "full"), spilled)
        Assert.Equal("Output too large to read at once (20.0 KB). Saved to: $path", firstLine)
        Assert.EndsWith("Preview (first 500 chars):\n" + String('b', 500), spilled)
        let temp = await LocalWorkspaceFiles.Instance.RealPathAsync(Path.GetTempPath(), CancellationToken.None)
        Assert.Equal(temp, Path.GetDirectoryName(path))
        Assert.Matches("^[0-9]+-galaxy-tool-output-[0-9a-f]{32}\\.txt\\z", Path.GetFileName(path))
        Assert.Equal(over, File.ReadAllText(path))
        LargeOutputSpillTests.AssertPrivate(path)
        Assert.Equal("call-2", rig.Route.LargeOutput.SpillSource(path))

        let logs = rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "tool.execution_complete")
            .ToDictionary(record -> record.Snapshot().Data.GetProperty("toolCallId").GetString()!!,
                record -> record.Snapshot().Data.GetProperty("result").GetProperty("detailedContent").GetString()!!)
        Assert.Equal(String('a', 5000) + "\n\n[Truncated — full output (20.0 KB)]", logs["call-1"])
        Assert.Equal(String('b', 5000) + "\n\n[Truncated — full output (20.0 KB) temporarily saved to $path]", logs["call-2"])
        Assert.Equal(1, rig.Route.LargeOutput.Count())

        let destroyed = await Rpc(rig.Owner, nil, "session.destroy", "{\"sessionId\":\"$SessionId\"}")
        Assert.True(destroyed.GetProperty("success").GetBoolean())
        Assert.False(File.Exists(path))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func LeanModelUsesItsThresholdUnlessTheSettingsExplicitlyOverrideIt(configured bool) Task {
        using let config = TestTempDirectory("large-output-lean")
        if configured {
            File.WriteAllText(config.ChildPath("settings.json"), "{\"tools\":{\"largeOutput\":{\"maxSizeBytes\":20480}}}")
        }
        await using let rig = Rig.Open(configDirectory: config.Path, options:
            ",\"model\":\"test/small\",\"providers\":[{\"name\":\"test\",\"baseUrl\":\"https://model.invalid\"}]," +
            "\"models\":[{\"provider\":\"test\",\"id\":\"small\",\"contextProfile\":\"lean\",\"maxPromptTokens\":32768}]")
        rig.Phase.OrderedStarts = true
        let turn = rig.Start("{\"q\":\"at\"}", "{\"q\":\"over\"}")
        let at = String('a', 10485)
        let over = String('b', 10486)
        for text in []string{at, over} {
            let id = await rig.NextRequestAsync()
            let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"requestId\":\"$id\",\"result\":\"$text\"}")
        }
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal(at, rig.Client.ToolMessages[0])
        if configured { Assert.Equal(over, rig.Client.ToolMessages[1]) }
        else { Assert.Contains("Saved to:", rig.Client.ToolMessages[1]) }
    }

    @Fact
    public async func FailedExternalToolReceiptRetainsItsShapedExplicitLog() Task {
        using let directory = TestTempDirectory("large-output-failure")
        await using let rig = Rig.Open(options: ",\"largeOutput\":{\"outputDir\":${JsonSerializer.Serialize(directory.Path)}}")
        let turn = rig.Start("{\"q\":\"fail\"}")
        let id = await rig.NextRequestAsync()
        let log = String('l', 30000)
        let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":{\"resultType\":\"failure\",\"textResultForLlm\":\"short error\"," +
            "\"error\":\"short error\",\"sessionLog\":\"$log\"}}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal("short error", Assert.Single(rig.Client.ToolMessages))
        let nativeDir = await LocalWorkspaceFiles.Instance.RealPathAsync(directory.Path, CancellationToken.None)
        let path = Assert.Single(Directory.GetFiles(nativeDir))
        Assert.Equal(log, File.ReadAllText(path))
        let complete = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "tool.execution_complete"))
            .Snapshot().Data
        Assert.False(complete.GetProperty("success").GetBoolean())
        Assert.Equal("short error", complete.GetProperty("error").GetProperty("message").GetString())
        Assert.Equal("failure", complete.GetProperty("error").GetProperty("code").GetString())
        Assert.Equal(String('l', 5000) + "\n\n[Truncated — full output (29.3 KB) temporarily saved to $path]",
            complete.GetProperty("result").GetProperty("detailedContent").GetString())
    }

    @Fact
    public async func FailedCleanupRetriesAfterTheRouteIsRemoved() Task {
        using let directory = TestTempDirectory("large-output-retry")
        let host = RetryingSpillHost()
        await using let rig = Rig.Open(host)
        let fs = SpillFaultFiles(delete: (path string, token CancellationToken) -> {
            if rig.Engine.Routes.MatchesGeneration(rig.Route.Key) { throw IOException("Transient deletion failure.") }
            File.Delete(path)
            return ValueTask.CompletedTask
        })
        let registry = LargeOutputRegistry(() -> fs, TimeProvider.System, host.Warnings.Enqueue, () -> false,
            rig.Engine.Process.SpillCleanup)
        host.Registry = registry
        let policy = LargeOutputPolicy.Resolve(LargeOutputConfig(OutputDir: directory.Path), LargeOutputConfig.Unset, nil, nil, 128000L)
        let spill = (await registry.WriteAsync("retry", "output", policy, CancellationToken.None))!!
        await rig.Session.DisposeAsync()
        Assert.False(rig.Engine.Routes.MatchesGeneration(rig.Route.Key))
        Assert.Single(host.Warnings)
        Assert.False(File.Exists(spill.NativePath))
    }

    @Fact
    public async func KeepTempFilesKnobLeavesSpillFilesAfterClose() Task {
        using let directory = TestTempDirectory("large-output-keep")
        await using let rig = Rig.Open(options: ",\"largeOutput\":{\"outputDir\":${JsonSerializer.Serialize(directory.Path)}}",
            environment: Dictionary[string, string?]{["GALAXY_KEEP_TEMP_FILES"] = "true"})
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"${String('k', 30000)}\"}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        let file = Assert.Single(Directory.GetFiles(directory.Path))
        let destroyed = await Rpc(rig.Owner, nil, "session.destroy", "{\"sessionId\":\"$SessionId\"}")
        Assert.True(destroyed.GetProperty("success").GetBoolean())
        Assert.True(File.Exists(file))
    }

    @Fact
    public async func DisposingTheRootSessionWithoutACloseReasonDeletesSpillFiles() Task {
        using let directory = TestTempDirectory("large-output-dispose")
        await using let rig = Rig.Open(options: ",\"largeOutput\":{\"outputDir\":${JsonSerializer.Serialize(directory.Path)}}")
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"${String('z', 30000)}\"}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        let file = Assert.Single(Directory.GetFiles(directory.Path))
        await rig.Session.DisposeAsync()
        Assert.False(File.Exists(file))
        Assert.Equal(0, rig.Route.LargeOutput.Count())
    }

    @Fact
    public async func DisabledLargeOutputNeverSpills() Task {
        using let directory = TestTempDirectory("large-output-disabled")
        await using let rig = Rig.Open(
            options: ",\"largeOutput\":{\"enabled\":false,\"outputDir\":${JsonSerializer.Serialize(directory.Path)}}")
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let text = String('d', 30000)
        let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"$text\"}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{text}, rig.Client.ToolMessages)
        Assert.Empty(Directory.GetFiles(directory.Path))
        let receipt = Assert.Single(rig.Route.Events.Read(nil, 100).Where(record -> record.Type == "tool.execution_complete"))
        Assert.Equal(String('d', 5000) + "\n\n[Truncated — full output (29.3 KB)]",
            receipt.Snapshot().Data.GetProperty("result").GetProperty("detailedContent").GetString())
        Assert.Equal(0, rig.Route.LargeOutput.Count())
    }

    @Fact
    public async func NullResultAnswersWithEmptyText() Task {
        await using let rig = Rig.Open()
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let answered = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":null}")
        Assert.True(answered.GetProperty("success").GetBoolean())
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{""}, rig.Client.ToolMessages)
    }

    @Fact
    public async func BuiltinDescriptorsListEveryBuiltinWithoutChangingTheActiveTools() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await Rpc(connection, nil, "session.create", "{\"sessionId\":\"descriptors\",\"availableTools\":[]}")
        let session = engine.FindSession("descriptors")!!
        let before = await Rpc(connection, session, "session.tools.getCurrentMetadata", "{}")
        let result = await Rpc(connection, session, "session.tools.getBuiltinDescriptors", "{}")
        let tools = result.GetProperty("tools").EnumerateArray().ToArray()
        let catalog = BuiltinToolPlan.Catalog()
        Assert.Equal(catalog.Select(tool -> tool.Name), tools.Select(tool -> tool.GetProperty("name").GetString()!!))
        Assert.Contains(tools, tool -> tool.GetProperty("name").GetString() == "bash")
        Assert.Contains(tools, tool -> tool.GetProperty("name").GetString() == "powershell")
        for tool in tools {
            Assert.False(String.IsNullOrEmpty(tool.GetProperty("description").GetString()))
            let name = tool.GetProperty("name").GetString()!!
            let terminal = if name == "task_complete" { JsonValueKind.True } else { JsonValueKind.False }
            Assert.Equal(terminal, tool.GetProperty("isTerminal").ValueKind)
            let custom = tool.TryGetProperty("type", out let type) && type.GetString() == "custom"
            Assert.Equal(!custom, tool.TryGetProperty("input_schema", out _))
        }
        let summarised = tools.Where(tool -> tool.GetProperty("hasSummariseIntention").GetBoolean())
            .Select(tool -> tool.GetProperty("name").GetString()!!).Order(StringComparer.Ordinal).ToList()
        Assert.Equal[string](List[string]{
            "apply_patch", "bash", "create", "edit", "glob", "grep", "list_bash", "list_powershell", "powershell",
            "read_bash", "read_powershell", "rg", "stop_bash", "stop_powershell", "view", "write_bash", "write_powershell"
        }, summarised)
        for name in []string{"edit_notebook", "web_fetch", "web_search"} { Assert.True(BuiltinToolPlan.HasIntention(name)) }
        Assert.False(BuiltinToolPlan.HasIntention("task_complete"))
        let patch = tools.Single(tool -> tool.GetProperty("name").GetString() == "apply_patch")
        Assert.Equal("custom", patch.GetProperty("type").GetString())
        Assert.Equal("grammar", patch.GetProperty("format").GetProperty("type").GetString())
        Assert.Equal("lark", patch.GetProperty("format").GetProperty("syntax").GetString())
        Assert.StartsWith("start: begin_patch hunk+ end_patch\n", patch.GetProperty("format").GetProperty("definition").GetString())
        Assert.True(patch.GetProperty("hasSummariseIntention").GetBoolean())
        let complete = tools.Single(tool -> tool.GetProperty("name").GetString() == "task_complete")
        Assert.Equal("summary", complete.GetProperty("input_schema").GetProperty("required")[0].GetString())
        let after = await Rpc(connection, session, "session.tools.getCurrentMetadata", "{}")
        Assert.Equal(before.GetRawText(), after.GetRawText())
        Assert.Empty(after.GetProperty("tools").EnumerateArray())
    }

    @Fact
    public async func WarmResumeRebuildsShellGuidanceWithTheIncomingNotificationCapability() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let family = BuiltinToolPlan.ShellName(OperatingSystem.IsWindows())
        let read = "read_" + family
        let _ = await Rpc(connection, nil, "session.create",
            "{\"sessionId\":\"shell-guidance\",\"availableTools\":[\"$family\",\"$read\"],\"sessionCapabilities\":[]}")
        let session = engine.FindSession("shell-guidance")!!
        let before = await Rpc(connection, session, "session.tools.getCurrentMetadata", "{}")
        let beforeRun = before.GetProperty("tools").EnumerateArray().Single(tool -> tool.GetProperty("name").ValueEquals(family))
        Assert.Contains("Poll", beforeRun.GetProperty("description").GetString()!!)
        let _ = await Rpc(connection, nil, "session.resume",
            "{\"sessionId\":\"shell-guidance\",\"sessionCapabilities\":[\"system-notifications\"]}")
        let prompt = session.Route!!.Tools.Configuration.Surface!!.PromptBlocks()
        Assert.StartsWith("<$family>\n", prompt)
        Assert.Contains("Do not poll for completion", prompt)
        let after = await Rpc(connection, session, "session.tools.getCurrentMetadata", "{}")
        let afterRead = after.GetProperty("tools").EnumerateArray().Single(tool -> tool.GetProperty("name").ValueEquals(read))
        Assert.Contains("Wait for the automatic completion notification", afterRead.GetProperty("description").GetString()!!)
    }

    @Fact
    public async func CurrentMetadataCopiesEscapedLoneSurrogatesRaw() Task {
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let metadata = "{\"note\":\"\\ud800\",\"\\udc00\":[1e0]}"
        let schema = "{\"type\":\"object\",\"properties\":{\"\\ud800\":{\"description\":\"\\udc00\"}}}"
        let _ = await Rpc(connection, nil, "session.create", "{\"sessionId\":\"surrogates\",\"availableTools\":[\"custom:*\"]," +
            "\"tools\":[{\"name\":\"lookup\",\"description\":\"external\",\"title\":\"\\ud800\",\"metadata\":$metadata," +
            "\"parameters\":$schema}]}")
        let session = engine.FindSession("surrogates")!!
        let result = await Rpc(connection, session, "session.tools.getCurrentMetadata", "{}")
        let tool = Assert.Single(result.GetProperty("tools").EnumerateArray())
        Assert.Equal("\"\\ud800\"", tool.GetProperty("title").GetRawText())
        Assert.Equal(metadata, tool.GetProperty("metadata").GetRawText())
        Assert.Equal(schema, tool.GetProperty("input_schema").GetRawText())
    }

    @Fact
    public async func LoneSurrogateSystemMessageIsRejectedAtCreateWhileOpaqueToolsStillRunATurn() Task {
        // Expected: the system message becomes prompt text, so create rejects it and no session or turn exists.
        await using let engine = OpenTestEngine(RuntimeCore.CreateStandaloneHostProtocolEngine())
        using let connection = engine.OpenConnection(authenticated: true)
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> Rpc(connection, nil, "session.create",
            "{\"sessionId\":\"system-surrogate\",\"availableTools\":[],\"systemMessage\":{\"content\":\"\\ud800\"}}"))
        Assert.Equal(-32602, error.Error.Code)
        Assert.Equal("systemMessage must contain only valid strings.", error.Error.Message)
        Assert.Null(engine.FindSession("system-surrogate"))

        // Expected: lone surrogates in opaque tool JSON are accepted and a turn with a system message completes.
        await using let rig = Rig.Open(definitions: "[{\"name\":\"lookup\",\"description\":\"external\",\"title\":\"\\ud800\"," +
            "\"metadata\":{\"\\udc00\":\"\\ud800\"},\"parameters\":{\"type\":\"object\",\"description\":\"\\udc00\"}}]",
            options: ",\"systemMessage\":{\"content\":\"Be brief.\"}")
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"answer\"}")
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{"answer"}, rig.Client.ToolMessages)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ExecuteIsAnUnhandledMethod(experimental bool) Task {
        await using let rig = Rig.Open()
        using let connection = rig.Engine.OpenConnection(authenticated: true)
        connection.RecordClient(nil, false, experimental)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let sink = InProcessFrameSink(frame -> { let _ = replies.Writer.TryWrite(JsonElement.Parse(frame.Span)) })
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, rig.Engine.Clock, () -> {}, CancellationToken.None)
        try {
            let request = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.tools.execute\"," +
                "\"params\":{\"sessionId\":\"$SessionId\",\"name\":\"lookup\",\"arguments\":{}}}\n"
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(request)).AsTask().WaitAsync(watchdog)
            var reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            while !reply.TryGetProperty("id", out _) { reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog) }
            Assert.True(reply.TryGetProperty("error", out let error), reply.GetRawText())
            Assert.Equal(-32601, error.GetProperty("code").GetInt32())
            Assert.Equal("Unhandled method session.tools.execute", error.GetProperty("message").GetString())
            Assert.Equal(InterfaceStrings.Format("S02-003", []StringSlot{StringSlot("method", "session.tools.execute")}),
                error.GetProperty("message").GetString())
            Assert.Empty(rig.Route.Events.Read(nil, 100).Where(record -> record.Type.StartsWith("external_tool.")))
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func InvalidAnswersAreRejectedWithoutSettlingTheCall() Task {
        await using let rig = Rig.Open()
        let turn = rig.Start("{\"q\":\"x\"}")
        let id = await rig.NextRequestAsync()
        for body in []string{"\"result\":7", "\"error\":\"\"", "\"result\":\"a\",\"error\":\"b\"", "\"result\":{\"resultType\":\"success\"}"} {
            let _ = await Assert.ThrowsAsync[StructuredRequestException](async () -> {
                let _ = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
                    "{\"requestId\":\"$id\",$body}")
            })
        }
        let unknown = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"${Guid.NewGuid()}\",\"result\":\"x\"}")
        Assert.False(unknown.GetProperty("success").GetBoolean())
        let loneSurrogate = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"\\uD800\",\"result\":\"x\"}")
        Assert.False(loneSurrogate.GetProperty("success").GetBoolean())
        let answered = await Rpc(rig.Owner, rig.Session, ExternalToolPendingRequest.Kind.AnswerMethod,
            "{\"requestId\":\"$id\",\"result\":\"fine\"}")
        Assert.True(answered.GetProperty("success").GetBoolean())
        Assert.IsType[RunResult.Completed](await turn.WaitAsync(watchdog))
        Assert.Equal[string]([]string{"fine"}, rig.Client.ToolMessages)
    }

    shared {
        // The occurrence key embeds a per-run identity, so it cannot appear in a stored golden.
        private func WithoutOccurrence(envelope JsonElement) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            {
                using let writer = Utf8JsonWriter(buffer)
                writer.WriteStartObject()
                for field in envelope.EnumerateObject() {
                    if field.Name != "data" {
                        field.WriteTo(writer)
                        continue
                    }
                    writer.WriteStartObject("data")
                    for member in field.Value.EnumerateObject() {
                        if member.Name != "toolCallOccurrence" { member.WriteTo(writer) }
                    }
                    writer.WriteEndObject()
                }
                writer.WriteEndObject()
            }
            return JsonElement.Parse(buffer.WrittenSpan)
        }

        private func AssertRefused(rig Rig, refused string) {
            let expected = "External tool request refused because the owning turn is stopping."
            Assert.Equal(expected, refused)
            let effect = Assert.Single(rig.Phase.Effects)
            Assert.Equal(expected, effect.Text)
            Assert.Equal(TurnToolResult.Failure, effect.ResultType)
            Assert.Empty(rig.Route.PendingRequests.Store.ListPending(ExternalToolPendingRequest.Kind.Name))
            Assert.DoesNotContain(rig.Route.Events.Read(nil, 100), record -> record.Type == "external_tool.requested")
            Assert.DoesNotContain(rig.Route.Events.TailEphemeral(), record -> record.Type == "external_tool.completed")
        }

        private func OpenTestEngine(host IHostProtocolEngine, phase ITurnToolPhaseFactory? = nil,
                                    environment Dictionary[string, string?]? = nil, configDirectory string? = nil,
                                    requestHooks RequestPipelineHooks? = nil) EngineScope {
            let process = ProcessScope(HostScopeFixture.CreateRegistry(host, toolPhase: phase ?? RecordingPhaseFactory()))
            let knobs = EnvironmentKnobRegistry(LogEnvironment(environment ?? Dictionary[string, string?]()), TimeProvider.System)
            let launch = if configDirectory != nil {
                LaunchConfiguration(dataDirectory: configDirectory, configSources: []string{configDirectory})
            } else { LaunchConfiguration() }
            return process.OpenEngine(launch, knobs: knobs, requestHooks: requestHooks)
        }

        private async func Rpc(connection ConnectionScope, session SessionScope?, method string, args string) Task[JsonElement] {
            let result = Assert.IsType[NativeResult](connection.Dispatch(method, JsonElement.Parse(args), session, CancellationToken.None))
            return await result.Response.WaitAsync(TestLiveness.Watchdog)
        }
    }

    private sealed class Rig : IAsyncDisposable {
        internal let Engine EngineScope
        internal let Owner ConnectionScope
        internal let Session SessionScope
        internal let Route LiveSession
        internal let Phase RecordingPhaseFactory
        internal let Client LookupModel = LookupModel()
        private let requests Channel[Guid] = Channel.CreateUnbounded[Guid]()
        private var run RunCancellation? = nil

        private init(engine EngineScope, owner ConnectionScope, session SessionScope, phase RecordingPhaseFactory) {
            Engine = engine
            Owner = owner
            Session = session
            Route = session.Route!!
            Phase = phase
            Route.PendingRequests.ExternalToolRequestedForTest = id -> {
                let _ = requests.Writer.TryWrite(id)
                phase.Requested(id)
            }
        }

        shared {
            internal func Open(host IHostProtocolEngine? = nil, registerAtCreate bool = true, definitions string = Tools,
                               options string = "", environment Dictionary[string, string?]? = nil,
                               configDirectory string? = nil, requestHooks RequestPipelineHooks? = nil) Rig {
                let phase = RecordingPhaseFactory()
                let engine = OpenTestEngine(host ?? RuntimeCore.CreateStandaloneHostProtocolEngine(), phase, environment,
                    configDirectory, requestHooks)
                let owner = engine.OpenConnection(authenticated: true)
                let tools = if registerAtCreate { ",\"tools\":$definitions" } else { "" }
                let _ = Rpc(owner, nil, "session.create",
                    "{\"sessionId\":\"$SessionId\",\"availableTools\":[\"custom:*\"]$tools$options}").GetAwaiter().GetResult()
                return Rig(engine, owner, engine.FindSession(SessionId)!!, phase)
            }
        }

        internal func Start(arguments ...string) Task[RunResult] {
            Client.CallArguments = arguments
            let work = TurnRunWork(ScriptedModelClient.Config(), Client, ContinuationState())
            let handle = Route.QueueAndTurn.Cancellation.BeginRun()
            run = handle
            return Task.Run(() -> Route.TurnDriver.RunAsync(work, handle))
        }

        internal async func NextRequestAsync() Task[Guid] ->
            await requests.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)

        public async func DisposeAsync() ValueTask {
            run?.Dispose()
            Owner.Dispose()
            await Engine.DisposeAsync()
        }
    }

    private sealed class RetryingSpillHost : SessionHost, IHostProtocolEngine {
        internal var Registry LargeOutputRegistry? = nil
        internal let Warnings ConcurrentQueue[string] = ConcurrentQueue[string]()

        public prop FeatureId string -> "retrying-spill-host"
        public func CreateSessionHost() SessionHost -> this
        internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                             operation SessionConstructionOperation, token CancellationToken) SessionScope ->
            SessionCreate.Construct(connection, settings, operation, token)
        internal override func CleanupLargeOutputAsync(session SessionScope) Task -> Registry?.CleanupAsync() ?? Task.CompletedTask
    }

    // Wraps the runtime tool phase to record each round-trip effect and to stop a waiting call on demand.
    private sealed class RecordingPhaseFactory : ITurnToolPhaseFactory {
        internal let Stop CancellationTokenSource = CancellationTokenSource()
        internal let Effects ConcurrentQueue[TurnToolEffect] = ConcurrentQueue[TurnToolEffect]()
        internal var OrderedStarts bool
        internal var AfterInvoke Action? = nil
        private let firstRequested TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let inner ITurnToolPhaseFactory = Galaxy.Runtime.RuntimeTurnToolPhaseFactory()

        public prop FeatureId string -> "turn-tool-phase"

        internal func Requested(_ Guid) { let _ = firstRequested.TrySetResult() }

        public func Create(clock TimeProvider) ITurnToolPhase -> Phase(this, inner.Create(clock))

        private sealed class Phase(owner RecordingPhaseFactory, inner ITurnToolPhase) : ITurnToolPhase {
            public func RunAsync(batch TurnToolBatch, token CancellationToken) Task[TurnToolOutcome] ->
                inner.RunAsync(batch with { Invoke = async (call TurnToolCall, callToken CancellationToken) -> {
                    if owner.OrderedStarts && call.Id != "call-1" {
                        await owner.firstRequested.Task.WaitAsync(TestLiveness.Watchdog).ConfigureAwait(false)
                    }
                    using let linked = CancellationTokenSource.CreateLinkedTokenSource(callToken, owner.Stop.Token)
                    let effect = await batch.Invoke(call, linked.Token).ConfigureAwait(false)
                    owner.AfterInvoke?.Invoke()
                    owner.Effects.Enqueue(effect)
                    return effect
                } }, token)
        }
    }

    // Changes admission state between the call-start claim and pending-request admission.
    private sealed class PerturbingHost : SessionHost, IHostProtocolEngine {
        internal var Before Action? = nil
        public prop FeatureId string -> "perturbing-external-host"
        public func CreateSessionHost() SessionHost -> this
        internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                             operation SessionConstructionOperation, token CancellationToken) SessionScope ->
            SessionCreate.Construct(connection, settings, operation, token)
        internal override func DispatchExternalToolAtCallStart(claim ExternalToolClaim, call ToolCall) ExternalToolStartResult? {
            Before?.Invoke()
            return nil
        }
    }

    private sealed class ThrowingHost : SessionHost, IHostProtocolEngine {
        public prop FeatureId string -> "throwing-external-host"
        public func CreateSessionHost() SessionHost -> this
        internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                             operation SessionConstructionOperation, token CancellationToken) SessionScope ->
            SessionCreate.Construct(connection, settings, operation, token)
        internal override func DispatchExternalToolAtCallStart(claim ExternalToolClaim, call ToolCall) ExternalToolStartResult? {
            throw InvalidOperationException("handler exploded")
        }
    }

    private sealed class LookupModel : IModelClient {
        internal var CallArguments []string = []string{}
        internal var ToolMessages IReadOnlyList[string] = []string{}
        private var requests int32

        public func AttemptAsync(context TurnAttemptContext, _ Func[StreamingChunk, ValueTask],
                                 token CancellationToken) Task[ModelAttemptResult] {
            token.ThrowIfCancellationRequested()
            requests++
            if requests == 2 {
                let buffer = ArrayBufferWriter[uint8]()
                using let writer = Utf8JsonWriter(buffer)
                context.Conversation!!.WriteModelMessages(writer)
                writer.Flush()
                ToolMessages = JsonElement.Parse(buffer.WrittenSpan).EnumerateArray()
                    .Where(item -> item.GetProperty("role").GetString() == "tool")
                    .Select(item -> item.GetProperty("content").GetString()!!).ToArray()
                return Task.FromResult(ModelAttemptResult(AttemptOutcome.ResponseEmitted(nil), context.Continuation))
            }
            let calls = CallArguments.Select((args, index) -> ToolCall("call-${index + 1}", FunctionInput("lookup", args))).ToArray()
            let choice = CompletionChoice(0, CanonicalMessage(MessageRole.Assistant, NullContent(), ToolCalls: calls), "tool_calls")
            let completion = CanonicalCompletion("response", "fixture", 0L, []CompletionChoice{choice}, nil, ProviderReportedUsage())
            let buffered = AnthropicStreamResult(default(JsonElement), completion,
                calls.Select(call -> CheckedToolCall(ToolArgumentStatus.Ready, call)).ToArray(), calls, []CanonicalMessage{},
                calls.Select(call -> AnthropicToolMetadata("lookup", nil, false)).ToArray())
            return Task.FromResult(ProviderModelClient.CompleteResponse(buffered, context, context.CallId!!))
        }
    }
}
