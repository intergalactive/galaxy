package Galaxy.Sdk.Tests

import Galaxy.Base.Time
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Sdk
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Serialization.Metadata
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkSendAndWaitTests {
    private let timeout TimeSpan = TestWatchdog.Timeout

    @Fact
    public async func PathAReturnsOnlyAfterSubscribersSawTheCompletionEvent() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"")
        try {
            let session = client.RegisterSession("known")
            let entered = Signal()
            let release = Signal()
            let finished = Signal()
            using let idle = session.On[SessionIdleEvent](_ -> {
                let _ = entered.TrySetResult(true)
                release.Task.Wait()
                let _ = finished.TrySetResult(true)
            })
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            Assert.Equal("hello", request.GetProperty("params").GetProperty("prompt").GetString())
            // The reply arrives before the completion event has been dispatched.
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"completionEventId\":\"idle-1\",\"response\":" +
                AssistantEvent("a-1", "m-1", "final") + "}")
            await RoundTripAsync(client, peer)
            Assert.False(send.IsCompleted)
            await EventAsync(peer, "a-1", "assistant.message", AssistantData("a-1", "m-1", "final"))
            await EventAsync(peer, "idle-1", "session.idle", "{}")
            await entered.Task.WaitAsync(timeout)
            Assert.False(send.IsCompleted)
            let _ = release.TrySetResult(true)
            let message = (await send.WaitAsync(timeout))!!
            Assert.True(finished.Task.IsCompleted)
            Assert.Equal("final", message.Data.Content)
            Assert.Equal("m-1", message.Data.OriginatingMessageId)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func PathAErrorIsSurfacedAfterItsCompletionEventIsDispatched() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"")
        try {
            let session = client.RegisterSession("known")
            let seen = Signal()
            using let errors = session.On[SessionErrorEvent](_ -> { let _ = seen.TrySetResult(true) })
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32603,
                "{\"completionEventId\":\"error-1\",\"stack\":\"turn stack\"}")
            await RoundTripAsync(client, peer)
            Assert.False(send.IsCompleted)
            await EventAsync(peer, "error-1", "session.error", "{\"errorType\":\"query\",\"message\":\"turn failed\"}")
            let failure = await Assert.ThrowsAsync[GalaxyRpcException](() -> send.WaitAsync(timeout))
            Assert.True(seen.Task.IsCompletedSuccessfully)
            Assert.Equal(-32603, failure.Code)
            Assert.Equal("turn stack", failure.StackTrace)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func PeerWithoutTheFeatureUsesPathBWithoutACompletionFrame() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", request.GetProperty("method").GetString())
            // Events that arrive before session.send returns are buffered and replayed.
            await EventAsync(peer, "u-1", "user.message", "{\"content\":\"hello\",\"messageId\":\"m-1\"}")
            await EventAsync(peer, "a-0", "assistant.message", AssistantData("a-0", nil, "first"))
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\"}")
            await EventAsync(peer, "a-1", "assistant.message", AssistantData("a-1", "m-1", "final"))
            await EventAsync(peer, "idle-1", "session.idle", "{}")
            let message = (await send.WaitAsync(timeout))!!
            Assert.Equal("final", message.Data.Content)
            await RoundTripAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SubagentAssistantMessageNeverCompletesTheWait() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "")
        try {
            let session = client.RegisterSession("known")
            let marker = Signal()
            using let warnings = session.On[SessionWarningEvent](_ -> { let _ = marker.TrySetResult(true) })
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\"}")
            await EventAsync(peer, "u-1", "user.message", "{\"content\":\"hello\",\"messageId\":\"m-1\"}")
            await EventAsync(peer, "c-1", "assistant.message", AssistantData("c-1", "m-1", "from a subagent"), child: true)
            await EventAsync(peer, "c-2", "session.idle", "{}", child: true)
            await EventAsync(peer, "w-1", "session.warning", "{\"warningType\":\"mcp\",\"message\":\"marker\"}")
            await marker.Task.WaitAsync(timeout)
            Assert.False(send.IsCompleted)
            await EventAsync(peer, "idle-1", "session.idle", "{}")
            Assert.Null(await send.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func MethodNotFoundFallsBackToPathBWithinTheRemainingTimeout() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = ManualTimeProvider()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"", clock)
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello", TimeSpan.FromMilliseconds(1000))
            let first = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", first.GetProperty("method").GetString())
            clock.Advance(TimeSpan.FromMilliseconds(600))
            await peer.ErrorAsync(first.GetProperty("id").GetInt32(), -32601, "null")
            let second = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", second.GetProperty("method").GetString())
            await ReplyAsync(peer, second, "{\"messageId\":\"m-1\"}")
            await RoundTripAsync(client, peer)
            clock.Advance(TimeSpan.FromMilliseconds(399))
            Assert.False(send.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            let expired = await Assert.ThrowsAsync[TimeoutException](() -> send.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_012, []StringSlot{StringSlot("n", "1000")}), expired.Message)

            // The connection stays marked: the next call does not probe the completion RPC again.
            let next = session.SendAndWaitAsync("again")
            let third = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", third.GetProperty("method").GetString())
            await ReplyAsync(peer, third, "{\"messageId\":\"m-2\"}")
            await EventAsync(peer, "u-2", "user.message", "{\"content\":\"again\",\"messageId\":\"m-2\"}")
            await EventAsync(peer, "idle-2", "session.idle", "{}")
            Assert.Null(await next.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func AbortedRunThrowsTheExactAbortText() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":true}")
            let aborted = await Assert.ThrowsAsync[GalaxyRunAbortedException](() -> send.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_013), aborted.Message)
            Assert.Equal("The requested run was aborted before completion.", aborted.Message)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func PathBAutopilotErrorThrowsTheExactText() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\"}")
            await EventAsync(peer, "u-1", "user.message", "{\"content\":\"hello\",\"messageId\":\"m-1\"}")
            await EventAsync(peer, "i-1", "session.idle", "{\"mode\":\"autopilot\"}")
            await EventAsync(peer, "s-1", "session.autopilot_stopped", "{\"requestId\":\"m-1\",\"reason\":\"error\"}")
            let failure = await Assert.ThrowsAsync[GalaxyError](() -> send.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_014), failure.Message)
            Assert.Equal("Autopilot request failed", failure.Message)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func InvalidStructuredOutputThrowsTheExactTextWithTheRawContent() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\",\"sendResponseSchemaEnvelope\"")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync[StructuredAnswer]("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            let format = request.GetProperty("params").GetProperty("responseFormat").GetProperty("jsonSchema")
            Assert.Equal("response", format.GetProperty("name").GetString())
            Assert.True(format.GetProperty("strict").GetBoolean())
            let schema = format.GetProperty("schema")
            Assert.False(schema.GetProperty("additionalProperties").GetBoolean())
            Assert.Equal(2, schema.GetProperty("required").GetArrayLength())
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"response\":" +
                AssistantEvent("a-1", "m-1", "not json") + "}")
            let failure = await Assert.ThrowsAsync[StructuredOutputException](() -> send.WaitAsync(timeout))
            Assert.Equal("not json", failure.RawContent)
            let problem = Assert.Single(failure.Problems)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_023, []StringSlot{StringSlot("first problem", problem)}), failure.Message)
            Assert.StartsWith("The response is not valid structured output: ", failure.Message)

            let valid = session.SendAndWaitAsync[StructuredAnswer]("again")
            let second = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, second, "{\"messageId\":\"m-2\",\"aborted\":false,\"response\":" +
                AssistantEvent("a-2", "m-2", "{\\\"answer\\\":\\\"yes\\\",\\\"count\\\":2}") + "}")
            let answer = await valid.WaitAsync(timeout)
            Assert.Equal("yes", answer.Answer)
            Assert.Equal(2, answer.Count)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func TypedSchemaConflictsAreRejectedBeforeSending() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\",\"sendResponseSchemaEnvelope\"")
        try {
            let session = client.RegisterSession("known")
            // Only the category and the parameter are contract; the prose is not cataloged.
            let both = MessageOptions("hello")
            both.ResponseSchema = JsonElement.Parse("{\"type\":\"object\"}")
            Assert.Equal("options",
                Assert.Throws[ArgumentException](() -> { let _ = session.SendAndWaitAsync[StructuredAnswer](both) }).ParamName)
            let immediate = MessageOptions("hello")
            immediate.Mode = "immediate"
            Assert.Equal("options",
                Assert.Throws[ArgumentException](() -> { let _ = session.SendAndWaitAsync[StructuredAnswer](immediate) }).ParamName)
            let explicitImmediate = MessageOptions("hello")
            explicitImmediate.Mode = "immediate"
            explicitImmediate.ResponseSchema = JsonElement.Parse("{\"type\":\"object\"}")
            Assert.Equal("options",
                Assert.Throws[ArgumentException](() -> { let _ = session.SendAndWaitAsync(explicitImmediate) }).ParamName)
            // Nothing was written: the next frame the runtime reads is the ping.
            await RoundTripAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func TimeoutThrowsTheExactTextAndNeverAborts() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = ManualTimeProvider()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"", clock)
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            clock.Advance(TimeSpan.FromMilliseconds(SdkTimeouts.SendAndWaitMilliseconds - 1))
            Assert.False(send.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            let expired = await Assert.ThrowsAsync[TimeoutException](() -> send.WaitAsync(timeout))
            Assert.Equal("Timeout after 60000ms waiting for a response", expired.Message)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_012, []StringSlot{StringSlot("n", "60000")}), expired.Message)
            // Only the wait ends: the pending call is cancelled on the wire, and session.abort is never sent.
            let cancel = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("$$/cancelRequest", cancel.GetProperty("method").GetString())
            Assert.Equal(request.GetProperty("id").GetInt32(), cancel.GetProperty("params").GetProperty("id").GetInt32())
            // A late result for the abandoned waiter is ignored, and the session keeps working.
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"response\":" +
                AssistantEvent("a-1", "m-1", "late") + "}")
            await RoundTripAsync(client, peer)
            let next = session.SendAndWaitAsync("again")
            let second = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", second.GetProperty("method").GetString())
            await ReplyAsync(peer, second, "{\"messageId\":\"m-2\",\"aborted\":false,\"response\":" +
                AssistantEvent("a-2", "m-2", "fresh") + "}")
            Assert.Equal("fresh", (await next.WaitAsync(timeout))!!.Data.Content)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func TimeoutWhileDrainingLocallyCancelsOnlyTheLocalWait() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = ManualTimeProvider()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"", clock)
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello", TimeSpan.FromMilliseconds(1000))
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"completionEventId\":\"idle-1\"}")
            await RoundTripAsync(client, peer)
            clock.Advance(TimeSpan.FromMilliseconds(1000))
            let expired = await Assert.ThrowsAsync[TimeoutException](() -> send.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_012, []StringSlot{StringSlot("n", "1000")}), expired.Message)
            // The call had already returned: no $$/cancelRequest and no session.abort precede the ping.
            await RoundTripAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func PathBTimeoutCancelsOnlyTheLocalWait() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = ManualTimeProvider()
        let client = await ConnectAsync(data, peer, "", clock)
        try {
            let session = client.RegisterSession("known")
            // Before the send is acknowledged.
            let pending = session.SendAndWaitAsync("hello", TimeSpan.FromMilliseconds(1000))
            let first = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", first.GetProperty("method").GetString())
            clock.Advance(TimeSpan.FromMilliseconds(1000))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> pending.WaitAsync(timeout))
            await RoundTripAsync(client, peer)
            await ReplyAsync(peer, first, "{\"messageId\":\"m-1\"}")
            // After the send is acknowledged, while waiting for the run's events.
            let waiting = session.SendAndWaitAsync("again", TimeSpan.FromMilliseconds(1000))
            let second = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, second, "{\"messageId\":\"m-2\"}")
            await RoundTripAsync(client, peer)
            clock.Advance(TimeSpan.FromMilliseconds(1000))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> waiting.WaitAsync(timeout))
            await RoundTripAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func StructuredRunWithoutAQualifyingMessageThrowsTheExactProblem() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\",\"sendResponseSchemaEnvelope\"")
        try {
            let session = client.RegisterSession("known")
            // Path A: no response at all, then a final message that only requests tools.
            let none = session.SendAndWaitAsync[StructuredAnswer]("hello")
            let first = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, first, "{\"messageId\":\"m-1\",\"aborted\":false}")
            AssertNoQualifyingMessage(await Assert.ThrowsAsync[StructuredOutputException](() -> none.WaitAsync(timeout)))
            let tools = session.SendAndWaitAsync[StructuredAnswer]("again")
            let second = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, second, "{\"messageId\":\"m-2\",\"aborted\":false,\"response\":{\"id\":\"a-2\"," +
                "\"type\":\"assistant.message\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":{\"messageId\":\"a-2\"," +
                "\"content\":\"\",\"originatingMessageId\":\"m-2\",\"toolRequests\":[{\"toolCallId\":\"t-1\",\"name\":\"x\"}]}}}")
            AssertNoQualifyingMessage(await Assert.ThrowsAsync[StructuredOutputException](() -> tools.WaitAsync(timeout)))
            let child = session.SendAndWaitAsync[StructuredAnswer]("child")
            let childRequest = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, childRequest, "{\"messageId\":\"m-child\",\"aborted\":false,\"response\":{\"id\":\"a-child\"," +
                "\"type\":\"assistant.message\",\"agentId\":\"child\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":" +
                AssistantData("a-child", "m-child", "{\\\"answer\\\":\\\"child\\\",\\\"count\\\":1}") + "}}")
            AssertNoQualifyingMessage(await Assert.ThrowsAsync[StructuredOutputException](() -> child.WaitAsync(timeout)))
            // An aborted structured run keeps the abort text.
            let aborted = session.SendAndWaitAsync[StructuredAnswer]("stop")
            let third = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, third, "{\"messageId\":\"m-3\",\"aborted\":true}")
            let abort = await Assert.ThrowsAsync[GalaxyRunAbortedException](() -> aborted.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_013), abort.Message)
            // An unstructured call may still complete with no response.
            let plain = session.SendAndWaitAsync("plain")
            let fourth = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await ReplyAsync(peer, fourth, "{\"messageId\":\"m-4\",\"aborted\":false}")
            Assert.Null(await plain.WaitAsync(timeout))
            await RoundTripAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func PathBStructuredRunWithoutAQualifyingMessageThrowsTheExactProblem() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendResponseSchemaEnvelope\"")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync[StructuredAnswer]("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", request.GetProperty("method").GetString())
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\"}")
            await EventAsync(peer, "u-1", "user.message", "{\"content\":\"hello\",\"messageId\":\"m-1\"}")
            await EventAsync(peer, "idle-1", "session.idle", "{}")
            AssertNoQualifyingMessage(await Assert.ThrowsAsync[StructuredOutputException](() -> send.WaitAsync(timeout)))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SchemaViolationIsStructuredOutputAndIsNotRetried() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\",\"sendResponseSchemaEnvelope\"")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync[StructuredAnswer]("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            // Deserialization alone would accept this: count is missing and extra is not allowed.
            let content = "{\\\"answer\\\":\\\"yes\\\",\\\"extra\\\":1}"
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"response\":" +
                AssistantEvent("a-1", "m-1", content) + "}")
            let failure = await Assert.ThrowsAsync[StructuredOutputException](() -> send.WaitAsync(timeout))
            Assert.Equal("{\"answer\":\"yes\",\"extra\":1}", failure.RawContent)
            Assert.Contains(failure.Problems, problem -> problem.Contains("\"count\"", StringComparison.Ordinal))
            Assert.Contains(failure.Problems, problem -> problem.StartsWith("#/extra:", StringComparison.Ordinal))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_023, []StringSlot{StringSlot("first problem", failure.Problems[0])}),
                failure.Message)
            // No automatic retry: the runtime's next frame is the ping.
            await RoundTripAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func MethodNotFoundMarksTheConnectionForEverySession() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"")
        try {
            let first = client.RegisterSession("known")
            let second = client.RegisterSession("other")
            let probe = first.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32601, "null")
            let fallback = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", fallback.GetProperty("method").GetString())
            let next = second.SendAndWaitAsync("other")
            let other = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", other.GetProperty("method").GetString())
            Assert.Equal("other", other.GetProperty("params").GetProperty("sessionId").GetString())
            await client.ForceStopAsync()
            let _ = await Assert.ThrowsAsync[GalaxyError](() -> probe.WaitAsync(timeout))
            let _ = await Assert.ThrowsAsync[GalaxyError](() -> next.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func OtherCompletionErrorsDoNotFallBack() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32602, "null")
            let failure = await Assert.ThrowsAsync[GalaxyRpcException](() -> send.WaitAsync(timeout))
            Assert.Equal(-32602, failure.Code)
            await RoundTripAsync(client, peer)
            let next = session.SendAndWaitAsync("again")
            let again = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", again.GetProperty("method").GetString())
            await ReplyAsync(peer, again, "{\"messageId\":\"m-2\",\"aborted\":false}")
            Assert.Null(await next.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func ReconnectingRenegotiatesTheCompletionRpc() Task {
        using let data = SdkPrivateDirectory()
        let peers = Queue[LifecyclePeer]([]LifecyclePeer{LifecyclePeer(), LifecyclePeer()})
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, TimeProvider.System, spawn: () -> peers.Dequeue())
        try {
            for attempt in 0 ... 2 {
                let peer = peers.Peek()
                let startup = client.StartAsync()
                let _ = await peer.ReadAsync()
                await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1,\"features\":[\"sendAndWait\"]}")
                await startup
                let session = client.RegisterSession("known")
                let send = session.SendAndWaitAsync("hello")
                let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
                Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
                if attempt == 0 {
                    await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32601, "null")
                    let fallback = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
                    Assert.Equal("session.send", fallback.GetProperty("method").GetString())
                    await client.ForceStopAsync()
                    let _ = await Assert.ThrowsAsync[GalaxyError](() -> send.WaitAsync(timeout))
                } else {
                    await ReplyAsync(peer, request, "{\"messageId\":\"m-2\",\"aborted\":false}")
                    Assert.Null(await send.WaitAsync(timeout))
                }
            }
        } finally { await client.ForceStopAsync() }
    }

    private func AssertNoQualifyingMessage(failure StructuredOutputException) {
        Assert.Null(failure.RawContent)
        Assert.Equal("the run completed without a qualifying assistant message", Assert.Single(failure.Problems))
        Assert.Equal("The response is not valid structured output: the run completed without a qualifying assistant message",
            failure.Message)
    }

    @Fact
    public async func ForceStopDuringAPendingPathAWaitThrowsTheDisconnectedText() Task {
        let failure = await ForceStopWhilePendingAsync("\"sendAndWait\"", "session.sendAndWait",
            session -> session.SendAndWaitAsync("hello"))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), failure.Message)
        Assert.Equal("Session disconnected while waiting for a response", failure.Message)
    }

    @Fact
    public async func ForceStopDuringAPendingStructuredWaitThrowsTheStructuredDisconnectedText() Task {
        let failure = await ForceStopWhilePendingAsync("\"sendAndWait\",\"sendResponseSchemaEnvelope\"", "session.sendAndWait",
            session -> session.SendAndWaitAsync[StructuredAnswer]("hello"))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_016), failure.Message)
    }

    @Fact
    public async func ForceStopBeforeThePathBSendIsAcknowledgedThrowsTheDisconnectedText() Task {
        let failure = await ForceStopWhilePendingAsync("", "session.send", session -> session.SendAndWaitAsync("hello"))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), failure.Message)
    }

    @Fact
    public async func ForceStopWhileDrainingThePathACompletionEventThrowsTheDisconnectedText() Task {
        let failure = await DisconnectWhileDrainingAsync("\"sendAndWait\"", session -> session.SendAndWaitAsync("hello"),
            (client, _) -> client.ForceStopAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), failure.Message)
    }

    @Fact
    public async func ConnectionLossWhileDrainingThePathACompletionEventThrowsTheDisconnectedText() Task {
        let failure = await DisconnectWhileDrainingAsync("\"sendAndWait\"", session -> session.SendAndWaitAsync("hello"),
            (_, peer) -> {
                peer.CloseOutput()
                return Task.FromResult(true)
            })
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), failure.Message)
    }

    @Theory
    @InlineData("eof", false)
    @InlineData("eof", true)
    @InlineData("exit", false)
    @InlineData("write", false)
    @InlineData("stop", false)
    public async func TerminalConnectionWinsOverQueuedCompletion(ending string, structured bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let recordingWriteLoss = Signal()
        let resumeWriteLoss = Signal()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\",\"sendResponseSchemaEnvelope\"",
            ManualTimeProvider(), beforeRecordWriteLoss: () -> {
                let _ = recordingWriteLoss.TrySetResult(true)
                resumeWriteLoss.Task.GetAwaiter().GetResult()
            })
        let idleEntered = Signal()
        let resumeIdle = Signal()
        let queuedEntered = Signal()
        let resumeQueued = Signal()
        let detaching = Signal()
        let detached = Signal()
        try {
            let session = client.RegisterSession("known", detach: _ -> {
                let _ = detaching.TrySetResult(true)
                return detached.Task
            })
            let connection = client.ActiveConnection!!
            let draining = Signal()
            session.SendAndWaitDrainStarted = () -> { let _ = draining.TrySetResult(true) }
            using let idle = session.On[SessionIdleEvent](_ -> {
                let _ = idleEntered.TrySetResult(true)
                resumeIdle.Task.GetAwaiter().GetResult()
            })
            // Hold the next callback so the SDK cannot mark the session disconnected after delivering idle.
            using let queued = session.On[SessionWarningEvent](_ -> {
                let _ = queuedEntered.TrySetResult(true)
                resumeQueued.Task.GetAwaiter().GetResult()
            })
            let send Task = if structured { session.SendAndWaitAsync[StructuredAnswer]("hello") } else { session.SendAndWaitAsync("hello") }
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"completionEventId\":\"idle-1\",\"response\":" +
                AssistantEvent("a-1", "m-1", "{\\\"answer\\\":\\\"final\\\",\\\"count\\\":1}") + "}")
            let _ = await draining.Task.WaitAsync(timeout)
            await EventAsync(peer, "idle-1", "session.idle", "{}")
            let _ = await idleEntered.Task.WaitAsync(timeout)
            await EventAsync(peer, "w-1", "session.warning", "{\"warningType\":\"mcp\",\"message\":\"marker\"}")
            await RoundTripAsync(client, peer)

            if ending == "eof" {
                peer.CloseOutput()
                let _ = await connection.Rpc.Termination.WaitAsync(timeout)
            } else if ending == "exit" {
                peer.Exit(0, close: false)
                let _ = await connection.Exit.WaitAsync(timeout)
            } else if ending == "write" {
                peer.Stdin.BreakPipe()
                SdkClientConnection.Observe(client.CallAsync("ping"))
                let _ = await recordingWriteLoss.Task.WaitAsync(timeout)
                Assert.IsType[SdkTransportWriteException](connection.Rpc.ClosedError)
            } else {
                SdkClientConnection.Observe(client.StopAsync())
                let _ = await detaching.Task.WaitAsync(timeout)
            }
            Assert.Equal(ending == "eof", connection.Rpc.Termination.IsCompleted)
            Assert.False(send.IsCompleted)
            let _ = resumeIdle.TrySetResult(true)
            let _ = await queuedEntered.Task.WaitAsync(timeout)
            let failure = await Assert.ThrowsAsync[GalaxyError](() -> send.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(if structured { StringKeys.S16_016 } else { StringKeys.S16_015 }), failure.Message)
            Assert.False(session.DispatchStopped.IsCompleted)
        } finally {
            let _ = resumeIdle.TrySetResult(true)
            let _ = resumeQueued.TrySetResult(true)
            let _ = resumeWriteLoss.TrySetResult(true)
            let _ = detached.TrySetResult(true)
            try { await client.ForceStopAsync().WaitAsync(timeout) }
            catch (SdkTransportWriteException) { if ending != "write" { rethrow } }
        }
    }

    @Fact
    public async func ForceStopWhileDrainingAStructuredCompletionEventThrowsTheStructuredDisconnectedText() Task {
        let failure = await DisconnectWhileDrainingAsync("\"sendAndWait\",\"sendResponseSchemaEnvelope\"",
            session -> session.SendAndWaitAsync[StructuredAnswer]("hello"), (client, _) -> client.ForceStopAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_016), failure.Message)
    }

    @Fact
    public async func ConnectionLossWhileDrainingAStructuredErrorEventThrowsTheStructuredDisconnectedText() Task {
        let failure = await DisconnectWhileDrainingAsync("\"sendAndWait\",\"sendResponseSchemaEnvelope\"",
            session -> session.SendAndWaitAsync[StructuredAnswer]("hello"), (_, peer) -> {
                peer.CloseOutput()
                return Task.FromResult(true)
            }, errorReply: true)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_016), failure.Message)
    }

    @Fact
    public async func ADrainRequestedAfterTheDisconnectFailsInsteadOfHanging() Task {
        let tracker = SdkSessionWait(nil, false, _ -> {}, correlate: false, recordDispatched: true)
        tracker.FailDisconnected()
        let drain = tracker.DispatchedAsync("idle-1")
        Assert.True(drain.IsFaulted)
        let failure = await Assert.ThrowsAsync[GalaxyError](() -> drain)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), failure.Message)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PublishedDisconnectWinsOverReplyWithoutCompletionEventIdBeforeTrackerFaults(structured bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\",\"sendResponseSchemaEnvelope\"")
        try {
            let session = client.RegisterSession("known")
            let send Task = if structured { session.SendAndWaitAsync[StructuredAnswer]("hello") } else { session.SendAndWaitAsync("hello") }
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            await WhileDisconnectPublishedAsync(client, session, async () -> {
                Assert.False(send.IsCompleted)
                await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"response\":" +
                    AssistantEvent("a-1", "m-1", "{\\\"answer\\\":\\\"final\\\",\\\"count\\\":1}") + "}")
                let failure = await Assert.ThrowsAsync[GalaxyError](() -> send.WaitAsync(timeout))
                Assert.Equal(InterfaceStrings.Format(if structured { StringKeys.S16_016 } else { StringKeys.S16_015 }), failure.Message)
            })
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, true)
    public async func PublishedDisconnectWinsOverBufferedPathBCompletion(fallback bool, structured bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, if fallback { "\"sendAndWait\",\"sendResponseSchemaEnvelope\"" } else { "" })
        try {
            let session = client.RegisterSession("known")
            let buffered = Signal()
            // A later subscriber runs only after the tracker has observed the preceding idle.
            using let marker = session.On[SessionWarningEvent](_ -> { let _ = buffered.TrySetResult(true) })
            let send Task = if structured { session.SendAndWaitAsync[StructuredAnswer]("hello") } else { session.SendAndWaitAsync("hello") }
            if fallback {
                let first = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
                Assert.Equal("session.sendAndWait", first.GetProperty("method").GetString())
                await peer.ErrorAsync(first.GetProperty("id").GetInt32(), -32601, "null")
            }
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", request.GetProperty("method").GetString())
            await EventAsync(peer, "u-1", "user.message", "{\"content\":\"hello\",\"messageId\":\"m-1\"}")
            await EventAsync(peer, "a-1", "assistant.message", AssistantData("a-1", "m-1", "{\\\"answer\\\":\\\"final\\\",\\\"count\\\":1}"))
            await EventAsync(peer, "idle-1", "session.idle", "{}")
            await EventAsync(peer, "w-1", "session.warning", "{\"warningType\":\"mcp\",\"message\":\"marker\"}")
            let _ = await buffered.Task.WaitAsync(timeout)
            await WhileDisconnectPublishedAsync(client, session, async () -> {
                Assert.False(send.IsCompleted)
                await ReplyAsync(peer, request, "{\"messageId\":\"m-1\"}")
                let failure = await Assert.ThrowsAsync[GalaxyError](() -> send.WaitAsync(timeout))
                Assert.Equal(InterfaceStrings.Format(if structured { StringKeys.S16_016 } else { StringKeys.S16_015 }), failure.Message)
            })
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func PublishedDisconnectPreventsStartingTheRpcFallback() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\"")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAndWaitAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            let writes = peer.Stdin.Writes
            await WhileDisconnectPublishedAsync(client, session, async () -> {
                await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32601, "null")
                let failure = await Assert.ThrowsAsync[GalaxyError](() -> send.WaitAsync(timeout))
                Assert.Equal(InterfaceStrings.Format(StringKeys.S16_015), failure.Message)
                Assert.Equal(writes, peer.Stdin.Writes)
            })
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func PublishedDisconnectWinsOverPlainSendAcknowledgement() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "")
        try {
            let session = client.RegisterSession("known")
            let send = session.SendAsync("hello")
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.send", request.GetProperty("method").GetString())
            await WhileDisconnectPublishedAsync(client, session, async () -> {
                await ReplyAsync(peer, request, "{\"messageId\":\"m-1\"}")
                let failure = await Assert.ThrowsAsync[SessionDisconnectedException](() -> send.WaitAsync(timeout))
                Assert.Equal(InterfaceStrings.Format(StringKeys.S16_027), failure.Message)
            })
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func DisconnectDuringStructuredConversionPreventsReturningTheResult() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, "\"sendAndWait\",\"sendResponseSchemaEnvelope\"")
        try {
            let session = client.RegisterSession("known")
            let resolver = DefaultJsonTypeInfoResolver()
            resolver.Modifiers.Add(info -> {
                if info.Type == typeof(StructuredAnswer) { info.OnDeserialized = _ -> session.MarkDisconnected() }
            })
            let options = JsonSerializerOptions{PropertyNamingPolicy: JsonNamingPolicy.CamelCase, TypeInfoResolver: resolver}
            let send = session.SendAndWaitAsync[StructuredAnswer]("hello", serializerOptions: options)
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"response\":" +
                AssistantEvent("a-1", "m-1", "{\\\"answer\\\":\\\"final\\\",\\\"count\\\":1}") + "}")
            let failure = await Assert.ThrowsAsync[GalaxyError](() -> send.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_016), failure.Message)
        } finally { await client.ForceStopAsync() }
    }

    private async func WhileDisconnectPublishedAsync(client GalaxyClient, session GalaxySession, work Func[Task]) Task {
        using let resume = ManualResetEventSlim(false)
        let published = Signal()
        session.BeforeFaultingDisconnectedWaits = () -> {
            let _ = published.TrySetResult(true)
            resume.Wait()
        }
        let stop = Task.Run(() -> client.ForceStopAsync())
        try {
            let _ = await published.Task.WaitAsync(timeout)
            await work.Invoke()
        } finally {
            resume.Set()
            await stop.WaitAsync(timeout)
        }
    }

    // The runtime has replied with a completion event id whose event never arrives, so path A is draining.
    private async func DisconnectWhileDrainingAsync(features string, start Func[GalaxySession, Task],
                                                    disconnect Func[GalaxyClient, LifecyclePeer, Task],
                                                    errorReply bool = false) Task[GalaxyError] {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, features)
        var send Task? = nil
        try {
            let session = client.RegisterSession("known")
            let draining = Signal()
            session.SendAndWaitDrainStarted = () -> { let _ = draining.TrySetResult(true) }
            send = start.Invoke(session)
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("session.sendAndWait", request.GetProperty("method").GetString())
            if errorReply {
                await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32603, "{\"completionEventId\":\"error-1\"}")
            } else {
                await ReplyAsync(peer, request, "{\"messageId\":\"m-1\",\"aborted\":false,\"completionEventId\":\"idle-1\",\"response\":" +
                    AssistantEvent("a-1", "m-1", "{\\\"answer\\\":\\\"final\\\",\\\"count\\\":1}") + "}")
            }
            let _ = await draining.Task.WaitAsync(timeout)
            Assert.False(send.IsCompleted)
            await disconnect.Invoke(client, peer)
            let failure = await Assert.ThrowsAnyAsync[Exception](() -> send!!.WaitAsync(timeout))
            return Assert.IsType[GalaxyError](failure)
        } finally { await client.ForceStopAsync() }
    }

    private async func ForceStopWhilePendingAsync(features string, method string, start Func[GalaxySession, Task]) Task[GalaxyError] {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, features)
        var send Task? = nil
        try {
            let session = client.RegisterSession("known")
            send = start.Invoke(session)
            let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal(method, request.GetProperty("method").GetString())
            Assert.False(send.IsCompleted)
        } finally { await client.ForceStopAsync() }
        let failure = await Assert.ThrowsAnyAsync[Exception](() -> send!!.WaitAsync(timeout))
        return Assert.IsType[GalaxyError](failure)
    }

    // Every frame written before the ping has been read, and every reply sent before the pong has been routed.
    private async func RoundTripAsync(client GalaxyClient, peer LifecyclePeer) Task {
        let ping = client.CallAsync("ping")
        let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
        Assert.Equal("ping", request.GetProperty("method").GetString())
        await ReplyAsync(peer, request, "true")
        let _ = await ping.WaitAsync(timeout)
    }

    private async func ConnectAsync(data SdkPrivateDirectory, peer LifecyclePeer, features string,
                                   clock TimeProvider? = nil, beforeRecordWriteLoss Action? = nil) Task[GalaxyClient] {
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock ?? TimeProvider.System,
            spawn: () -> peer, beforeRecordWriteLoss: beforeRecordWriteLoss)
        let startup = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1,\"features\":[" + features + "]}")
        await startup
        return client
    }

    private func ReplyAsync(peer LifecyclePeer, request JsonElement, result string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + request.GetProperty("id").GetRawText() + ",\"result\":" + result + "}")

    private func AssistantData(id string, origin string?, content string) string ->
        "{\"messageId\":\"$id\",\"content\":\"$content\"" + (origin == nil ? "" : ",\"originatingMessageId\":\"$origin\"") + "}"

    private func AssistantEvent(id string, origin string, content string) string ->
        "{\"id\":\"$id\",\"type\":\"assistant.message\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":" +
            AssistantData(id, origin, content) + "}"

    private func EventAsync(peer LifecyclePeer, id string, tag string, data string, child bool = false) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"known\",\"event\":{" +
            "\"id\":\"$id\",\"type\":\"$tag\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":" + data +
            (child ? ",\"agentId\":\"child\"" : "") + "}}}")

    private func Signal() TaskCompletionSource[bool] -> TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
}

public class StructuredAnswer {
    public prop Answer string?
    public prop Count int32
}
