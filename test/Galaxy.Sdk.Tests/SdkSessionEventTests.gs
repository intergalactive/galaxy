package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Sdk
import Microsoft.Extensions.Logging
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkSessionEventTests {
    @Fact
    public async func SendReturnsAtAdmissionWithoutAnyTurnEvents() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let create = client.CreateSessionAsync(SessionConfig{SessionId: "known", AvailableTools: []string{}})
            let creation = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.create", creation.GetProperty("method").GetString())
            await ReplyToSendTestAsync(peer, creation, "{\"sessionId\":\"known\"}")
            let session = await create.WaitAsync(timeout)
            let send = session.SendAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", request.GetProperty("method").GetString())
            let args = request.GetProperty("params")
            Assert.Equal("known", args.GetProperty("sessionId").GetString())
            Assert.Equal("hello", args.GetProperty("prompt").GetString())
            Assert.False(args.TryGetProperty("mode", out _))
            Assert.False(send.IsCompleted)
            await ReplyToSendTestAsync(peer, request, "{\"messageId\":\"admitted\"}")
            Assert.Equal("admitted", await send.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SendWithWaitSurvivesTheSendAndWaitDeadline() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.SendAndWaitMilliseconds)
        let client = await ConnectAsync(data, peer, clock)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            let options = MessageOptions("hello")
            options.Wait = true
            let send = session.SendAsync(options)
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", request.GetProperty("method").GetString())
            Assert.True(request.GetProperty("params").GetProperty("wait").GetBoolean())
            clock.Advance(61_000)
            Assert.False(send.IsCompleted)
            await ReplyToSendTestAsync(peer, request, "{\"messageId\":\"processed\"}")
            Assert.Equal("processed", await send.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData("immediate")
    @InlineData("interrupt")
    public async func SendRejectsSchemaOnSteeringLanesWithoutSending(mode string) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            let invalid = MessageOptions("hello")
            invalid.Mode = mode
            invalid.ResponseSchema = JsonElement.Parse("{}")
            let _ = Assert.Throws[ArgumentException](() -> { let _ = session.SendAsync(invalid) })
            let ping = client.CallAsync("ping")
            let next = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("ping", next.GetProperty("method").GetString())
            await ReplyToSendTestAsync(peer, next, "true")
            Assert.True((await ping.WaitAsync(timeout)).GetBoolean())
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SendOptionsReachTheWireWithStructuredOutputAndTraceContext() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, wrappedResponseSchema: true)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            using let activity = Activity("send").SetIdFormat(ActivityIdFormat.W3C).Start()
            activity.TraceStateString = "galaxy=test"
            let file = SendAttachmentFileData{Path: "/workspace/diagram.png", TaggedFilesEntry: "not trusted"}
            let directory = SendAttachmentDirectoryData{Path: "/workspace", TaggedFilesEntry: "also not trusted"}
            let headers = Dictionary[string, string]()
            headers.Add("X-Turn", "one")
            let options = MessageOptions("hello")
            options.Attachments = []SendAttachment{SendAttachmentFile(file), SendAttachmentDirectory(directory)}
            options.Mode = "enqueue"
            options.AgentMode = "plan"
            options.DisplayPrompt = "Hello"
            options.ClientTurnId = "opaque"
            options.ReasoningEffort = "high"
            options.RequestHeaders = headers
            options.Prepend = true
            options.Wait = true
            options.RequiredTool = "lookup"
            options.ResponseSchema = JsonElement.Parse("{\"type\":\"object\",\"properties\":{\"answer\":{\"type\":\"string\"}}}")
            let send = session.SendAsync(options)
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            let golden = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "send-response-format.golden.json"))
            let id = request.GetProperty("id").GetInt64()
            let expected = JsonElement.Parse("{\"jsonrpc\":\"2.0\",\"id\":" + id.ToString() +
                ",\"method\":\"session.send\",\"galaxyWrappedResponseSchema\":true,\"params\":{" +
                "\"sessionId\":\"known\",\"prompt\":\"hello\",\"displayPrompt\":\"Hello\",\"clientTurnId\":\"opaque\"," +
                "\"mode\":\"enqueue\",\"agentMode\":\"plan\",\"reasoningEffort\":\"high\",\"requiredTool\":\"lookup\"," +
                "\"prepend\":true,\"wait\":true,\"requestHeaders\":{\"X-Turn\":\"one\"}," +
                "\"traceparent\":\"" + activity.Id + "\",\"tracestate\":\"galaxy=test\",\"attachments\":[" +
                "{\"type\":\"file\",\"path\":\"/workspace/diagram.png\"},{\"type\":\"directory\",\"path\":\"/workspace\"}]," +
                "\"responseFormat\":" + golden + "}}")
            Assert.True(JsonElement.DeepEquals(expected, request), request.GetRawText())
            Assert.Equal("not trusted", file.TaggedFilesEntry)
            await ReplyToSendTestAsync(peer, request, "{\"messageId\":\"processed\"}")
            Assert.Equal("processed", await send.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData("{}")
    @InlineData("true")
    @InlineData("false")
    public async func UnsupportedResponseSchemaDoesNotWriteAFrame(schema string) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let booleanSchema = schema != "{}"
        let client = await ConnectAsync(data, peer, wrappedResponseSchema: booleanSchema)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            let options = MessageOptions("hello")
            options.ResponseSchema = JsonElement.Parse(schema)
            if booleanSchema {
                let _ = Assert.Throws[ArgumentException](() -> { let _ = session.SendAsync(options) })
            } else {
                let _ = await Assert.ThrowsAsync[FeatureUnavailableException](() -> session.SendAsync(options).WaitAsync(timeout))
            }
            let plain = session.SendAsync("plain send")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", request.GetProperty("method").GetString())
            Assert.False(request.TryGetProperty("galaxyWrappedResponseSchema", out _))
            let args = request.GetProperty("params")
            Assert.Equal("plain send", args.GetProperty("prompt").GetString())
            Assert.False(args.TryGetProperty("responseFormat", out _))
            await ReplyToSendTestAsync(peer, request, "{\"messageId\":\"accepted\"}")
            Assert.Equal("accepted", await plain.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public func MessageOptionsDoesNotExposeSource() {
        Assert.DoesNotContain(typeof(MessageOptions).GetMembers(),
            member -> string.Equals(member.Name, "source", StringComparison.OrdinalIgnoreCase))
    }

    private func ReplyToSendTestAsync(peer LifecyclePeer, request JsonElement, result string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + request.GetProperty("id").GetRawText() + ",\"result\":" + result + "}")

    @Fact
    public async func UnreadableNotificationMemberDoesNotHideTheLastSessionAndEvent() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let seen = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            using let subscriber = session.On[AssistantMessageEvent](event -> { let _ = seen.TrySetResult(event.Data.Content) })
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{" +
                "\"sessionId\":\"missing\",\"event\":null,\"sessionId\":\"known\",\"event\":{\"id\":\"e\"," +
                "\"type\":\"assistant.message\",\"timestamp\":\"2026-01-01T00:00:00Z\"," +
                "\"data\":{\"messageId\":\"m\",\"content\":\"last\"}},\"\\uD800extension\":0}}")
            let call = client.CallAsync("ping")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            let id = request.GetProperty("id").GetRawText()
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":true}")
            Assert.True((await call.WaitAsync(timeout)).GetBoolean())
            Assert.Equal("last", await seen.Task.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func DisconnectWaitPostsOutsideTheSessionGate() Task {
        let session = GalaxySession("known", nil, nil)
        using let pending = session.RegisterWait("target")
        let context = ReenterSessionContext(session)
        let previous = SynchronizationContext.Current
        SynchronizationContext.SetSynchronizationContext(context)
        try { pending.Completion.GetAwaiter().OnCompleted(() -> {}) }
        finally { SynchronizationContext.SetSynchronizationContext(previous) }

        session.MarkDisconnected()

        Assert.True(await context.Reentered.Task.WaitAsync(TimeSpan.FromSeconds(10)))
        let failure = await Assert.ThrowsAsync[GalaxyError](() -> pending.Completion)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), failure.Message)
    }

    @Fact
    public func DeltaUsesLastContentDespiteAnUnreadableMember() {
        using let data = JsonDocument.Parse("{\"deltaContent\":\"first\",\"deltaContent\":\"hi\",\"\\uD800extension\":0}")
        let event = UnknownSessionEvent(SessionEventEnvelope{Type: "assistant.message_delta"}, data.RootElement)
        let streamed = StringBuilder()

        Assert.True(SessionEventDeltas.TryAppend(event, streamed))
        Assert.Equal("hi", streamed.ToString())
    }

    @Fact
    public async func RoutesKnownSessionsToSubscribersInOrder() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let dispatched = Signal()
        try {
            let session = client.RegisterSession("known")
            let order = List[string]()
            let streamed = StringBuilder()
            using let wildcardFirst = session.On[SessionEvent](event -> {
                if SessionEventDeltas.TryAppend(event, streamed) { order.Add("delta") }
                else { order.Add("wildcard-first") }
            })
            let removed = session.On[AssistantMessageEvent](_ -> order.Add("removed"))
            removed.Dispose()
            using let typedFirst = session.On[AssistantMessageEvent](_ -> {
                order.Add("typed-first")
                throw InvalidOperationException("subscriber")
            })
            using let typedSecond = session.On[AssistantMessageEvent](event -> order.Add(event.Data.Content))
            using let wildcardLast = session.On[SessionEvent](event -> {
                if event is AssistantMessageEvent {
                    order.Add("wildcard-last")
                    let _ = dispatched.TrySetResult(true)
                }
            })
            await EventAsync(peer, "missing", "assistant.message", "{\"messageId\":\"m\",\"content\":\"wrong session\"}")
            await EventAsync(peer, "known", "assistant.message_delta", "{\"messageId\":\"m\",\"deltaContent\":\"hel\"}")
            await EventAsync(peer, "known", "assistant.message_delta", "{\"messageId\":\"m\",\"deltaContent\":\"lo\"}")
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"typed-second\"}")
            await dispatched.Task.WaitAsync(TimeSpan.FromSeconds(10))
            Assert.Equal([]string{"delta", "delta", "typed-first", "typed-second", "wildcard-first", "wildcard-last"}, order)
            Assert.Equal("hello", streamed.ToString())
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func BroadcastStartsBeforeSubscribersButDoesNotDelayThemUntilCompletion() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let started = Signal()
        let workEntered = Signal()
        let finish = Signal()
        let seen = Signal()
        let later = Signal()
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            session.RegisterBroadcast("assistant.message", (_, _) -> {
                let _ = workEntered.TrySetResult(true)
                let _ = finish.Task.GetAwaiter().GetResult()
                return Task.CompletedTask
            }, start: _ -> {
                let _ = started.TrySetResult(true)
            })
            using let subscriber = session.On[AssistantMessageEvent](_ -> {
                let _ = seen.TrySetResult(started.Task.IsCompleted && !finish.Task.IsCompleted)
            })
            using let warning = session.On[SessionWarningEvent](_ -> { let _ = later.TrySetResult(true) })
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"first\"}")
            await workEntered.Task.WaitAsync(timeout)
            await EventAsync(peer, "known", "session.warning", "{\"warningType\":\"policy_blocked\",\"message\":\"next\"}")
            Assert.True(await seen.Task.WaitAsync(timeout))
            await later.Task.WaitAsync(timeout)
            Assert.False(finish.Task.IsCompleted)
        } finally {
            let _ = finish.TrySetResult(true)
            await client.ForceStopAsync()
        }
    }

    @Fact
    public async func BlockedSubscriberDoesNotDelayLaterPermissionBroadcast() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let blocked = Signal()
        let release = Signal()
        let handled = Signal()
        let delivered = Signal()
        let firstTool = Signal()
        let secondTool = Signal()
        let finishTool = Signal()
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            session.RegisterBroadcast("permission.requested", (_, _) -> {
                let _ = handled.TrySetResult(true)
                return Task.CompletedTask
            })
            session.RegisterBroadcast("external_tool.requested", (event, _) -> {
                if event.RawData.GetProperty("requestId").GetString() == "first" {
                    let _ = firstTool.TrySetResult(true)
                    return finishTool.Task
                }
                let _ = secondTool.TrySetResult(true)
                return Task.CompletedTask
            })
            using let blocker = session.On[AssistantMessageEvent](_ -> {
                let _ = blocked.TrySetResult(true)
                let _ = release.Task.GetAwaiter().GetResult()
            })
            using let wildcard = session.On[SessionEvent](event -> {
                if event.Type == "permission.requested" { let _ = delivered.TrySetResult(true) }
            })

            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"first\"}")
            await blocked.Task.WaitAsync(timeout)
            await EventAsync(peer, "known", "permission.requested",
                "{\"requestId\":\"p\",\"permissionRequest\":{\"kind\":\"shell\"}}")

            await handled.Task.WaitAsync(timeout)
            await EventAsync(peer, "known", "external_tool.requested", "{\"requestId\":\"first\"}")
            await firstTool.Task.WaitAsync(timeout)
            await EventAsync(peer, "known", "external_tool.requested", "{\"requestId\":\"second\"}")
            await secondTool.Task.WaitAsync(timeout)
            Assert.False(finishTool.Task.IsCompleted)
            Assert.False(delivered.Task.IsCompleted)
            let _ = release.TrySetResult(true)
            await delivered.Task.WaitAsync(timeout)
        } finally {
            let _ = finishTool.TrySetResult(true)
            let _ = release.TrySetResult(true)
            await client.ForceStopAsync()
        }
    }

    @Fact
    public async func BlockedBroadcastStartLoggerDoesNotDelayDispatchOrRpcReplies() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let release = Signal()
        let logger = BlockingBroadcastErrorLogger(release.Task)
        let client = await ConnectAsync(data, peer, logger: logger)
        let broadcast = Signal()
        let delivered = Signal()
        let otherDelivered = Signal()
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            let other = client.RegisterSession("other")
            let failure = InvalidOperationException("broadcast state update")
            session.RegisterBroadcast("assistant.message", (_, _) -> {
                let _ = broadcast.TrySetResult(true)
                return Task.CompletedTask
            }, start: _ -> { throw failure })
            let _ = session.On[AssistantMessageEvent](_ -> { let _ = delivered.TrySetResult(true) })
            let _ = other.On[AssistantMessageEvent](_ -> { let _ = otherDelivered.TrySetResult(true) })

            let call = client.CallAsync("ping")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout)).Value
            let id = request.GetProperty("id").GetRawText()
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"first\"}")
            Assert.Same(failure, await logger.Entered.Task.WaitAsync(timeout))
            await EventAsync(peer, "other", "assistant.message", "{\"messageId\":\"m\",\"content\":\"next\"}")
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":true}")

            Assert.True((await call.WaitAsync(timeout)).GetBoolean())
            await Task.WhenAll(broadcast.Task, delivered.Task, otherDelivered.Task).WaitAsync(timeout)
        } finally {
            let _ = release.TrySetResult(true)
            await client.ForceStopAsync()
        }
    }

    @Fact
    public async func BroadcastStartErrorLogBoundsBacklogAndReportsDrops() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let release = Signal()
        let retained = SdkSessionEventLog.Capacity + 1
        let excess = 7
        let logger = BlockingBroadcastErrorLogger(release.Task, retained)
        let client = await ConnectAsync(data, peer, logger: logger)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            RegisterFailingBroadcast(client.RegisterSession("first"))
            RegisterFailingBroadcast(client.RegisterSession("second"))
            let call = client.CallAsync("ping")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout)).Value
            let id = request.GetProperty("id").GetRawText()

            await EventAsync(peer, "first", "assistant.message", "{\"messageId\":\"m\",\"content\":\"failure-0\"}")
            let _ = await logger.Entered.Task.WaitAsync(timeout)
            let expected = List[string]()
            expected.Add("failure-0")
            var index = 1
            while index < retained + excess {
                let message = "failure-$index"
                if index < retained { expected.Add(message) }
                let sessionId = if index % 2 == 0 { "first" } else { "second" }
                await EventAsync(peer, sessionId, "assistant.message", "{\"messageId\":\"m\",\"content\":\"$message\"}")
                index += 1
            }
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":true}")

            Assert.True((await call.WaitAsync(timeout)).GetBoolean())
            let _ = Assert.Single(logger.Messages)
            let _ = release.TrySetResult(true)
            await logger.Retained.Task.WaitAsync(timeout)
            Assert.Contains("dropped $excess broadcast state update errors", await logger.DroppedSummary.Task.WaitAsync(timeout),
                StringComparison.Ordinal)
            Assert.False(logger.Overlapped)
            Assert.Equal(expected.ToArray(), logger.Messages.ToArray())
        } finally {
            let _ = release.TrySetResult(true)
            await client.ForceStopAsync()
        }
    }

    private func RegisterFailingBroadcast(session GalaxySession) {
        session.RegisterBroadcast("assistant.message", (_, _) -> Task.CompletedTask, start: event -> {
            if let message = event as AssistantMessageEvent { throw InvalidOperationException(message.Data.Content) }
        })
    }

    @Fact
    public async func NativeExitStillRoutesFinalTurnErrorBeforeStdoutCloses() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, LifecycleClock(SdkTimeouts.StdoutExitDrainMilliseconds))
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            using let matched = session.RegisterWait("target")
            let delivered = Signal()
            using let errors = session.On[SessionErrorEvent](_ -> { let _ = delivered.TrySetResult(true) })

            peer.Exit(0, close: false)
            await WaitForLossAsync(client, timeout)
            let _ = Assert.Throws[InvalidOperationException](() -> { let _ = client.CallAsync("ping") })
            await EventAsync(peer, "known", "session.error",
                "{\"errorType\":\"query\",\"message\":\"error after exit signal\",\"originatingMessageId\":\"target\"}")
            peer.CloseOutput()

            let failure = await Assert.ThrowsAsync[GalaxySessionException](() -> matched.Completion.WaitAsync(timeout))
            Assert.True(delivered.Task.IsCompleted)
            Assert.Equal("error after exit signal", failure.Message)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func NativeExitClosesPendingRpcEvenWhileSubscriberIsWaitingForIt() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer(stderr: PumpStream(true))
        let clock = LifecycleClock(SdkTimeouts.StdoutExitDrainMilliseconds)
        let client = await ConnectAsync(data, peer, clock)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let call = client.CallAsync("ping")
            let _ = await peer.ReadAsync().AsTask().WaitAsync(timeout)
            let session = client.RegisterSession("known")
            let entered = Signal()
            let returned = Signal()
            using let subscriber = session.On[AssistantMessageEvent](_ -> {
                let _ = entered.TrySetResult(true)
                try { let _ = call.GetAwaiter().GetResult() }
                finally { let _ = returned.TrySetResult(true) }
            })
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"first\"}")
            await entered.Task.WaitAsync(timeout)
            peer.Exit(0, close: false)
            await clock.BothArmed.Task.WaitAsync(timeout)
            Assert.False(call.IsCompleted)
            clock.Advance(SdkTimeouts.StdoutExitDrainMilliseconds)

            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> call.WaitAsync(timeout))
            await returned.Task.WaitAsync(timeout)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SubscriberDrainDeadlineFailsWaitsEvenIfACallbackIsWaiting() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.SessionDispatchDrainMilliseconds)
        let client = await ConnectAsync(data, peer, clock)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            using let pending = session.RegisterWait("target", structured: true)
            let entered = Signal()
            let returned = Signal()
            using let subscriber = session.On[AssistantMessageEvent](_ -> {
                let _ = entered.TrySetResult(true)
                try { let _ = pending.Completion.GetAwaiter().GetResult() }
                finally { let _ = returned.TrySetResult(true) }
            })
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"first\"}")
            await entered.Task.WaitAsync(timeout)
            peer.CloseOutput()
            await clock.Armed.Task.WaitAsync(timeout)
            Assert.False(pending.Completion.IsCompleted)
            clock.Advance(SdkTimeouts.SessionDispatchDrainMilliseconds)

            let failure = await Assert.ThrowsAsync[GalaxyError](() -> pending.Completion.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_016), failure.Message)
            await returned.Task.WaitAsync(timeout)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ConnectionLossDrainsFinalTurnErrorUnlessForceStopped(force bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let blocked = Signal()
        let release = Signal()
        let delivered = Signal()
        let timeout = TimeSpan.FromSeconds(10)
        try {
            let session = client.RegisterSession("known")
            using let matched = session.RegisterWait("target")
            using let remaining = session.RegisterWait("other", structured: true)
            using let blocker = session.On[AssistantMessageEvent](_ -> {
                let _ = blocked.TrySetResult(true)
                let _ = release.Task.GetAwaiter().GetResult()
            })
            using let errors = session.On[SessionErrorEvent](_ -> { let _ = delivered.TrySetResult(true) })
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"target\",\"content\":\"first\"}")
            await blocked.Task.WaitAsync(timeout)
            let termination = client.ActiveConnection!!.Rpc.Termination
            await EventAsync(peer, "known", "session.error",
                "{\"errorType\":\"query\",\"message\":\"final turn error\",\"originatingMessageId\":\"target\"}")
            peer.CloseOutput()
            let _ = await termination.WaitAsync(timeout)
            await WaitForLossAsync(client, timeout)

            if force {
                await client.ForceStopAsync().WaitAsync(timeout)
                let stopped = await Assert.ThrowsAsync[GalaxyError](() -> matched.Completion)
                Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), stopped.Message)
                Assert.False(delivered.Task.IsCompleted)
            } else {
                Assert.False(matched.Completion.IsCompleted)
                Assert.False(remaining.Completion.IsCompleted)
                let _ = release.TrySetResult(true)
                let failure = await Assert.ThrowsAsync[GalaxySessionException](() -> matched.Completion.WaitAsync(timeout))
                Assert.True(delivered.Task.IsCompleted)
                Assert.Equal("final turn error", failure.Message)
            }
            let disconnected = await Assert.ThrowsAsync[GalaxyError](() -> remaining.Completion.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_016), disconnected.Message)
        } finally {
            let _ = release.TrySetResult(true)
            await client.ForceStopAsync()
        }
    }

    @Fact
    public async func RuntimeErrorsPreserveRemoteStacksAndOnlyFailMatchingRootWaits() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let call = client.CallAsync("test.error")
            let request = (await peer.ReadAsync())!!
            await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32001, "{\"stack\":\"rpc stack\",\"marker\":7}")
            let rpc = await Assert.ThrowsAsync[GalaxyRpcException](() -> call)
            Assert.Equal(-32001, rpc.Code)
            Assert.Equal("test error", rpc.Message)
            Assert.Equal("rpc stack", rpc.StackTrace)
            Assert.Equal(7, rpc.Data!!.GetProperty("marker").GetInt32())

            let session = client.RegisterSession("known")
            using let matched = session.RegisterWait("target")
            using let unmatched = session.RegisterWait("other")
            let warned = Signal()
            let child = Signal()
            using let warnings = session.On[SessionWarningEvent](_ -> { let _ = warned.TrySetResult(true) })
            using let errors = session.On[SessionErrorEvent](event -> {
                if event.Envelope.AgentId == "child" { let _ = child.TrySetResult(true) }
            })
            let errorData = "{\"errorType\":\"query\",\"message\":\"turn failed\",\"stack\":\"turn stack\",\"originatingMessageId\":\"target\"}"
            await EventAsync(peer, "known", "session.warning", "{\"warningType\":\"policy_blocked\",\"message\":\"warning\",\"originatingMessageId\":\"target\"}")
            await EventAsync(peer, "known", "session.error", errorData.Replace("turn stack", "child stack"), child: true)
            await EventAsync(peer, "known", "session.error", errorData)
            let failure = await Assert.ThrowsAsync[GalaxySessionException](() -> matched.Completion.WaitAsync(TimeSpan.FromSeconds(10)))
            Assert.True(warned.Task.IsCompletedSuccessfully)
            Assert.True(child.Task.IsCompletedSuccessfully)
            Assert.Equal("turn failed", failure.Message)
            Assert.Equal("turn stack", failure.StackTrace)
            Assert.Equal("target", failure.Data.GetProperty("originatingMessageId").GetString())
            Assert.False(unmatched.Completion.IsCompleted)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func ForceStopFailsBothKindsOfWaitAndAbortsInvocations() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            using let plain = session.RegisterWait("plain")
            using let structured = session.RegisterWait("structured", structured: true)
            let started = Signal()
            let invoked = Signal()
            session.RegisterBroadcast("assistant.message", (_, token) -> RunInvocationAsync(token, started, invoked))
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"start\"}")
            await started.Task.WaitAsync(TimeSpan.FromSeconds(10))

            await client.ForceStopAsync()
            Assert.True(plain.Completion.IsFaulted)
            Assert.True(structured.Completion.IsFaulted)
            let disconnected = await Assert.ThrowsAsync[GalaxyError](() -> plain.Completion)
            let disconnectedStructured = await Assert.ThrowsAsync[GalaxyError](() -> structured.Completion)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), disconnected.Message)
            Assert.Equal("Session disconnected while waiting for a response", disconnected.Message)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_016), disconnectedStructured.Message)
            Assert.Equal("Session disconnected while waiting for a structured response", disconnectedStructured.Message)
            await invoked.Task.WaitAsync(TimeSpan.FromSeconds(10))
            let _ = Assert.Throws[SessionDisconnectedException](() -> { let _ = session.On[SessionEvent](_ -> {}) })
        } finally { await client.ForceStopAsync() }
    }

    private async func RunInvocationAsync(token CancellationToken, started TaskCompletionSource[bool],
                                          aborted TaskCompletionSource[bool]) Task {
        let _ = started.TrySetResult(true)
        try { await Task.Delay(Timeout.Infinite, token) }
        finally {
            if token.IsCancellationRequested { let _ = aborted.TrySetResult(true) }
        }
    }

    private async func ConnectAsync(data SdkPrivateDirectory, peer LifecyclePeer,
                                   clock TimeProvider? = nil, logger ILogger? = nil, wrappedResponseSchema bool = false) Task[GalaxyClient] {
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock ?? TimeProvider.System,
            logger: logger, spawn: () -> peer)
        let startup = client.StartAsync()
        let connect = await peer.ReadAsync()
        if wrappedResponseSchema {
            let args = connect!!.GetProperty("params")
            Assert.False(args.TryGetProperty("experimental", out let experimental) && experimental.GetBoolean())
        }
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1" +
            (if wrappedResponseSchema { ",\"features\":[\"sendResponseSchemaEnvelope\"]}" } else { "}" }))
        await startup
        return client
    }

    private func EventAsync(peer LifecyclePeer, sessionId string, tag string, data string, child bool = false) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"$sessionId\",\"event\":{" +
            "\"id\":\"e\",\"type\":\"$tag\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":" + data +
            (child ? ",\"agentId\":\"child\"" : "") + "}}}")

    private async func WaitForLossAsync(client GalaxyClient, timeout TimeSpan) Task {
        using let deadline = CancellationTokenSource(timeout)
        while true {
            let start = client.StartAsync(deadline.Token)
            if start.IsFaulted {
                let _ = start.Exception
                return
            }
            await start
            await Task.Delay(1, deadline.Token)
        }
    }

    private func Signal() TaskCompletionSource[bool] -> TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

    private class BlockingBroadcastErrorLogger(release Task, retainedCount int32 = 1) : ILogger {
        private var active int32
        private var overlap int32
        private var logged int32
        internal prop Overlapped bool -> Volatile.Read(in overlap) != 0
        internal let Messages ConcurrentQueue[string] = ConcurrentQueue[string]()
        internal let Entered TaskCompletionSource[Exception?] =
            TaskCompletionSource[Exception?](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Retained TaskCompletionSource[bool] =
            TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let DroppedSummary TaskCompletionSource[string] =
            TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)

        public func BeginScope[TState](state TState) IDisposable? -> nil
        public func IsEnabled(level LogLevel) bool -> level == LogLevel.Error
        public func Log[TState](level LogLevel, id EventId, state TState, error Exception?, formatter Func[TState, Exception?, string]) {
            if id.Name != "SdkSessionEventHandlerFailed" && id.Name != "SdkBroadcastStartErrorsDropped" { return }
            if Interlocked.Increment(ref active) != 1 { let _ = Interlocked.Exchange(ref overlap, 1) }
            try {
                if id.Name == "SdkBroadcastStartErrorsDropped" {
                    let _ = DroppedSummary.TrySetResult(formatter.Invoke(state, error))
                } else {
                    Messages.Enqueue(error?.Message ?? "")
                    if Entered.TrySetResult(error) { release.GetAwaiter().GetResult() }
                    if Interlocked.Increment(ref logged) == retainedCount { let _ = Retained.TrySetResult(true) }
                }
            } finally { let _ = Interlocked.Decrement(ref active) }
        }
    }

    private class ReenterSessionContext(session GalaxySession) : SynchronizationContext {
        internal let Reentered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        public override func Post(callback SendOrPostCallback, state object?) {
            let reentry = Task.Run(() -> {
                try { using let subscription = session.On[SessionEvent](_ -> {}) }
                catch (SessionDisconnectedException) { }
            })
            let _ = Reentered.TrySetResult(reentry.Wait(TimeSpan.FromSeconds(5)))
            callback.Invoke(state)
        }
    }
}
