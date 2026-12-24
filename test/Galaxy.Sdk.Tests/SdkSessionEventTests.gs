package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Sdk
import System
import System.Collections.Generic
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkSessionEventTests {
    @Fact
    public async func RoutesKnownSessionsInOrderWithoutWaitingForBroadcast() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        let broadcastEntered = Signal()
        let releaseBroadcast = Signal()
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
            session.RegisterBroadcast("assistant.message", (_, _) -> {
                let _ = broadcastEntered.TrySetResult(true)
                return releaseBroadcast.Task
            })
            await EventAsync(peer, "missing", "assistant.message", "{\"messageId\":\"m\",\"content\":\"wrong session\"}")
            await EventAsync(peer, "known", "assistant.message_delta", "{\"messageId\":\"m\",\"deltaContent\":\"hel\"}")
            await EventAsync(peer, "known", "assistant.message_delta", "{\"messageId\":\"m\",\"deltaContent\":\"lo\"}")
            await EventAsync(peer, "known", "assistant.message", "{\"messageId\":\"m\",\"content\":\"typed-second\"}")
            await broadcastEntered.Task.WaitAsync(TimeSpan.FromSeconds(10))
            await dispatched.Task.WaitAsync(TimeSpan.FromSeconds(10))
            Assert.False(releaseBroadcast.Task.IsCompleted)
            Assert.Equal([]string{"delta", "delta", "typed-first", "typed-second", "wildcard-first", "wildcard-last"}, order)
            Assert.Equal("hello", streamed.ToString())
        } finally {
            let _ = releaseBroadcast.TrySetResult(true)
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
            let _ = Assert.Throws[InvalidOperationException](() -> { let _ = session.On[SessionEvent](_ -> {}) })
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

    private async func ConnectAsync(data SdkPrivateDirectory, peer LifecyclePeer) Task[GalaxyClient] {
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, TimeProvider.System, spawn: () -> peer)
        let startup = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}")
        await startup
        return client
    }

    private func EventAsync(peer LifecyclePeer, sessionId string, tag string, data string, child bool = false) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"$sessionId\",\"event\":{" +
            "\"id\":\"e\",\"type\":\"$tag\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":" + data +
            (child ? ",\"agentId\":\"child\"" : "") + "}}}")

    private func Signal() TaskCompletionSource[bool] -> TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
}
