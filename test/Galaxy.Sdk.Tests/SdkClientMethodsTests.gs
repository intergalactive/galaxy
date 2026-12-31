package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Sdk
import Galaxy.Testing.Common
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkClientMethodsTests {
    private let timeout TimeSpan = TestWatchdog.Timeout
    private const ShutdownEventData string = "{\"shutdownType\":\"routine\",\"totalApiDurationMs\":0,\"sessionStartTime\":0," +
        "\"codeChanges\":{\"linesAdded\":0,\"linesRemoved\":0,\"filesModified\":[]},\"modelMetrics\":{}}"

    @Fact
    public async func ListSessionsSendsCwdAndMapsDates() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let listing = client.ListSessionsAsync(SessionListOptions{WorkingDirectory: "/work", Branch: "main"})
            let request = await ReadAsync(peer, "session.list")
            let filter = request.GetProperty("params").GetProperty("filter")
            Assert.Equal("/work", filter.GetProperty("cwd").GetString())
            Assert.Equal("main", filter.GetProperty("branch").GetString())
            Assert.False(filter.TryGetProperty("workingDirectory", out let renamed))
            Assert.False(filter.TryGetProperty("gitRoot", out let gitRoot))
            await ReplyAsync(peer, request, "{\"sessions\":[{\"sessionId\":\"s\",\"startTime\":\"2026-01-02T03:04:05Z\"," +
                "\"modifiedTime\":\"2026-01-02T04:00:00+01:00\",\"summary\":\"sum\",\"context\":{\"cwd\":\"/work\",\"branch\":\"main\"}}]}")
            let sessions = await listing.WaitAsync(timeout)
            let session = Assert.Single(sessions)
            Assert.Equal("s", session.SessionId)
            Assert.Equal(DateTimeOffset(2026, 1, 2, 3, 4, 5, TimeSpan.Zero), session.StartTime)
            Assert.Equal(DateTimeOffset(2026, 1, 2, 3, 0, 0, TimeSpan.Zero), session.ModifiedTime?.ToUniversalTime())
            Assert.Equal("sum", session.Summary)
            Assert.Equal("/work", session.Context?.Cwd)

            let unfiltered = client.ListSessionsAsync()
            let plain = await ReadAsync(peer, "session.list")
            Assert.False(plain.GetProperty("params").TryGetProperty("filter", out let absent))
            await ReplyAsync(peer, plain, "{\"sessions\":[{\"sessionId\":\"s\",\"startTime\":\"yesterday\"}]}")
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> unfiltered.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func MetadataLastIdAndForegroundWrappersUseTheirMethods() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session\"]")
        try {
            let metadata = client.GetSessionMetadataAsync("s")
            let request = await ReadAsync(peer, "session.getMetadata")
            Assert.Equal("s", request.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, request, "{\"session\":{\"sessionId\":\"s\",\"startTime\":\"2026-01-02T03:04:05Z\"}}")
            let found = await metadata.WaitAsync(timeout)
            Assert.Equal("s", found?.SessionId)
            Assert.Null(found?.ModifiedTime)

            let missing = client.GetSessionMetadataAsync("gone")
            await ReplyAsync(peer, await ReadAsync(peer, "session.getMetadata"), "{}")
            Assert.Null(await missing.WaitAsync(timeout))

            let last = client.GetLastSessionIdAsync()
            await ReplyAsync(peer, await ReadAsync(peer, "session.getLastId"), "{\"sessionId\":\"s\"}")
            Assert.Equal("s", await last.WaitAsync(timeout))

            let foreground = client.SetForegroundSessionIdAsync("s")
            let set = await ReadAsync(peer, "session.setForeground")
            Assert.Equal("s", set.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, set, "{}")
            await foreground.WaitAsync(timeout)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData("03:04:05")
    @InlineData("2026-01-02T03:04:05")
    @InlineData("2026-01-02T03:04:05+1:00")
    public async func MetadataRejectsNonWireTimestamps(timestamp string) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let metadata = client.GetSessionMetadataAsync("s")
            await ReplyAsync(peer, await ReadAsync(peer, "session.getMetadata"),
                "{\"session\":{\"sessionId\":\"s\",\"startTime\":\"$timestamp\"}}")
            let error = await Assert.ThrowsAsync[GalaxyProtocolException](() -> metadata.WaitAsync(timeout))
            Assert.Contains("startTime", error.Message, StringComparison.Ordinal)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false, "42")
    @InlineData(true, "{}")
    public async func NonStringMetadataTimestampsAreProtocolErrors(list bool, timestamp string) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let item = "{\"sessionId\":\"known\",\"startTime\":$timestamp}"
            let method = list ? "session.list" : "session.getMetadata"
            let query Task = if list { client.ListSessionsAsync() } else { client.GetSessionMetadataAsync("known") }
            await ReplyAsync(peer, await ReadAsync(peer, method),
                list ? "{\"sessions\":[$item]}" : "{\"session\":$item}")
            let error = await Assert.ThrowsAsync[GalaxyProtocolException](() -> query.WaitAsync(timeout))
            Assert.Contains(method, error.Message, StringComparison.Ordinal)
            Assert.IsType[JsonException](error.InnerException)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func ConcurrentListModelsMakesOneRpcAndReturnsDistinctNormalizedCopies() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let first = client.ListModelsAsync()
            let second = client.ListModelsAsync()
            let request = await ReadAsync(peer, "models.list")
            await ReplyAsync(peer, request, "{\"models\":[{\"id\":\"m\",\"name\":\"M\",\"capabilities\":{\"limits\":{}}}]}")
            let one = await first.WaitAsync(timeout)
            let two = await second.WaitAsync(timeout)
            let three = await client.ListModelsAsync().WaitAsync(timeout)
            // Only the barrier's ping follows the single models.list.
            await BarrierAsync(client, peer)
            Assert.False(Object.ReferenceEquals(one, two))
            Assert.False(Object.ReferenceEquals(two, three))
            Assert.False(Object.ReferenceEquals(one.Models!![0], two.Models!![0]))
            for result in []ModelsListResult{one, two, three} {
                let capabilities = Assert.Single(result.Models!!).Capabilities
                Assert.Equal(JsonValueKind.Object, capabilities.GetProperty("supports").ValueKind)
                Assert.Equal(0, capabilities.GetProperty("limits").GetProperty("max_context_window_tokens").GetInt32())
            }
            one.Models!!.Clear()
            Assert.Single((await client.ListModelsAsync().WaitAsync(timeout)).Models!!)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func GracefulStopDetachesCreatedSessionBeforeRuntimeShutdown() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let create = client.CreateSessionAsync(SessionConfig{SessionId: "known", AvailableTools: []string{}})
            await ReplyAsync(peer, await ReadAsync(peer, "session.create"), "{\"sessionId\":\"known\"}")
            let _ = await create.WaitAsync(timeout)

            let stop = client.StopAsync()
            let detach = await ReadAsync(peer, "session.detach")
            Assert.Equal("known", detach.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, detach, "{\"success\":true}")
            await ReplyAsync(peer, await ReadAsync(peer, "runtime.shutdown"), "{}")
            Assert.Null(await peer.ReadAsync().AsTask().WaitAsync(timeout))
            peer.Exit(0)
            Assert.Empty(await stop.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func FailedReplacementCreateDoesNotRestoreTheDetachedSession() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let config = SessionConfig{SessionId: "known", AvailableTools: []string{}}
            let create = client.CreateSessionAsync(config)
            await ReplyAsync(peer, await ReadAsync(peer, "session.create"), "{\"sessionId\":\"known\"}")
            let session = await create.WaitAsync(timeout)

            let detach = session.DisconnectAsync()
            let detaching = await ReadAsync(peer, "session.detach")
            let replace = client.CreateSessionAsync(config)
            await BarrierAsync(client, peer)
            await ReplyAsync(peer, detaching, "{\"success\":true}")
            await detach.WaitAsync(timeout)

            let creating = await ReadAsync(peer, "session.create")
            await peer.ErrorAsync(creating.GetProperty("id").GetInt32(), -32602, "{}")
            let _ = await Assert.ThrowsAsync[GalaxyRpcException](() -> replace.WaitAsync(timeout))
            let _ = client.RegisterSession("known")
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func FailedReplacementCreateWillNotRestoreAClosedPriorRoute() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let prior = client.RegisterSession("known")
            let replace = client.CreateSessionAsync(SessionConfig{SessionId: "known", AvailableTools: []string{}})
            let creating = await ReadAsync(peer, "session.create")
            prior.MarkDisconnected()

            await peer.ErrorAsync(creating.GetProperty("id").GetInt32(), -32602, "{}")
            let _ = await Assert.ThrowsAsync[GalaxyRpcException](() -> replace.WaitAsync(timeout))
            let _ = client.RegisterSession("known")
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func GracefulStopRetriesFalseBeforeStartingTheBackoff() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.FirstDetachRetryMilliseconds)
        let client = await ConnectAsync(data, peer, clock: clock)
        try {
            let _ = client.RegisterSession("known")
            let stop = client.StopAsync()
            await ReplyAsync(peer, await ReadAsync(peer, "session.detach"), "{\"success\":false}")
            // No clock advance: the false reply must cause an immediate retry.
            await ReplyAsync(peer, await ReadAsync(peer, "session.detach"), "{\"success\":false}")
            await clock.Armed.Task.WaitAsync(timeout)
            clock.Advance(SdkTimeouts.FirstDetachRetryMilliseconds)
            await ReplyAsync(peer, await ReadAsync(peer, "session.detach"), "{\"success\":false}")
            await ReplyAsync(peer, await ReadAsync(peer, "session.detach"), "{\"success\":true}")
            await ReplyAsync(peer, await ReadAsync(peer, "runtime.shutdown"), "{}")
            Assert.Null(await peer.ReadAsync().AsTask().WaitAsync(timeout))
            peer.Exit(0)
            Assert.Empty(await stop.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func GracefulStopRoutesShutdownBeforeDetachSettles() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            let observed = ConcurrentQueue[string]()
            using let terminal = session.On[SessionShutdownEvent](event -> observed.Enqueue(event.Envelope.Id))
            let stop = client.StopAsync()
            let detach = await ReadAsync(peer, "session.detach")
            await SessionEventAsync(peer, "before-reply", "session.shutdown", ShutdownEventData)
            await ReplyAsync(peer, detach, "{\"success\":true}")
            await SessionEventAsync(peer, "after-reply", "session.shutdown", ShutdownEventData)
            await ReplyAsync(peer, await ReadAsync(peer, "runtime.shutdown"), "{}")
            Assert.Null(await peer.ReadAsync().AsTask().WaitAsync(timeout))
            peer.Exit(0)
            Assert.Empty(await stop.WaitAsync(timeout))
            await session.DispatchStopped.WaitAsync(timeout)
            Assert.Equal("before-reply", Assert.Single(observed))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func OverlappingDisconnectsShareOneDetach() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            let first = session.DisconnectAsync()
            let detach = await ReadAsync(peer, "session.detach")
            let second = session.DisconnectAsync()
            await BarrierAsync(client, peer)
            Assert.False(second.IsCompleted)

            await ReplyAsync(peer, detach, "{\"success\":true}")
            await Task.WhenAll(first, second).WaitAsync(timeout)
            await BarrierAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func CancelledFirstDisconnectCallerDoesNotCancelTheSharedDetach() Task {
        using let data = SdkPrivateDirectory()
        using let cancellation = CancellationTokenSource()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            let first = session.DisconnectAsync(cancellationToken: cancellation.Token)
            let detach = await ReadAsync(peer, "session.detach")
            let second = session.DisconnectAsync()
            cancellation.Cancel()
            await BarrierAsync(client, peer)
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> first.WaitAsync(timeout))
            Assert.False(second.IsCompleted)

            await ReplyAsync(peer, detach, "{\"success\":true}")
            await second.WaitAsync(timeout)
            await BarrierAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func UnansweredDetachRejectsQueuedAndLaterSessionOperations() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.SendAndWaitMilliseconds)
        let client = await ConnectAsync(data, peer, clock: clock)
        try {
            let session = client.RegisterSession("known")
            let disconnect = session.DisconnectAsync()
            let _ = await ReadAsync(peer, "session.detach")
            await clock.Armed.Task.WaitAsync(timeout)

            let parameters = SessionResumeParams{SessionId: "known"}
            let queued = client.Rpc.SessionResumeAsync(parameters, CancellationToken.None)
            await BarrierAsync(client, peer)
            Assert.False(queued.IsCompleted)
            clock.Advance(SdkTimeouts.SendAndWaitMilliseconds)
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> disconnect.WaitAsync(timeout))

            let rejected = await Assert.ThrowsAsync[GalaxyError](() -> queued.WaitAsync(timeout))
            Assert.Contains("Reconnect", rejected.Message, StringComparison.Ordinal)
            let second = await Assert.ThrowsAsync[GalaxyError](() -> session.DisconnectAsync().WaitAsync(timeout))
            Assert.Equal(rejected.Message, second.Message)
            let resume = await Assert.ThrowsAsync[GalaxyError](
                () -> client.Rpc.SessionResumeAsync(parameters, CancellationToken.None).WaitAsync(timeout))
            Assert.Equal(rejected.Message, resume.Message)
            let create = await Assert.ThrowsAsync[GalaxyError](
                () -> client.CreateSessionAsync(SessionConfig{SessionId: "known", AvailableTools: []string{}}).WaitAsync(timeout))
            Assert.Equal(rejected.Message, create.Message)

            let unrelated = client.Rpc.SessionResumeAsync(SessionResumeParams{SessionId: "other"}, CancellationToken.None)
            let request = await ReadAsync(peer, "session.resume")
            Assert.Equal("other", request.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, request, "{\"sessionId\":\"other\"}")
            let _ = await unrelated.WaitAsync(timeout)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func LateDetachSuccessSealsTheSessionAndReleasesTheInitializationSlot() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.SendAndWaitMilliseconds)
        let client = await ConnectAsync(data, peer, clock: clock)
        try {
            let session = client.RegisterSession("known")
            let disconnect = session.DisconnectAsync()
            let detach = await ReadAsync(peer, "session.detach")
            await clock.Armed.Task.WaitAsync(timeout)
            clock.Advance(SdkTimeouts.SendAndWaitMilliseconds)
            let error = await Assert.ThrowsAsync[TimeoutException](() -> disconnect.WaitAsync(timeout))
            Assert.Equal(RpcErrors.SendAndWaitTimeout().Message, error.Message)

            await ReplyAsync(peer, detach, "{\"success\":true}")
            await BarrierAsync(client, peer)
            let resume = client.Rpc.SessionResumeAsync(SessionResumeParams{SessionId: "known"}, CancellationToken.None)
            let resuming = await ReadAsync(peer, "session.resume")
            await ReplyAsync(peer, resuming, "{\"sessionId\":\"known\"}")
            let _ = await resume.WaitAsync(timeout)
            let _ = Assert.Throws[SessionDisconnectedException](() -> { let _ = session.On[SessionEvent](_ -> {}) })
            Assert.Same(error, await Assert.ThrowsAsync[TimeoutException](() -> disconnect))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func DisconnectFromSubscriberDrainsQueuedShutdownAndSealsRouting() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            let disconnected = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            let observed = ConcurrentQueue[string]()
            using let trigger = session.On[AssistantMessageEvent](_ -> {
                session.DisconnectAsync().WaitAsync(timeout).GetAwaiter().GetResult()
                let _ = disconnected.TrySetResult(true)
            })
            using let terminal = session.On[SessionShutdownEvent](event -> observed.Enqueue(event.Envelope.Id))

            await SessionEventAsync(peer, "trigger", "assistant.message", "{\"messageId\":\"m\",\"content\":\"start\"}")
            let detach = await ReadAsync(peer, "session.detach")
            await SessionEventAsync(peer, "queued", "session.shutdown", ShutdownEventData)
            await ReplyAsync(peer, detach, "{\"success\":true}")
            await SessionEventAsync(peer, "late", "session.shutdown", ShutdownEventData)
            await disconnected.Task.WaitAsync(timeout)
            await session.DispatchStopped.WaitAsync(timeout)
            await BarrierAsync(client, peer)
            Assert.Equal("queued", Assert.Single(observed))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func UnsuccessfulDetachIsRetriedExactlyOnce() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            let disconnect = session.DisconnectAsync(closeIfIdle: true)
            let first = await ReadAsync(peer, "session.detach")
            Assert.Equal("known", first.GetProperty("params").GetProperty("sessionId").GetString())
            Assert.True(first.GetProperty("params").GetProperty("closeIfIdle").GetBoolean())
            await ReplyAsync(peer, first, "{\"success\":false,\"error\":\"busy\"}")
            let retry = await ReadAsync(peer, "session.detach")
            Assert.True(retry.GetProperty("params").GetProperty("closeIfIdle").GetBoolean())
            await ReplyAsync(peer, retry, "{\"success\":true}")
            await disconnect.WaitAsync(timeout)
            await BarrierAsync(client, peer)
            let _ = Assert.Throws[SessionDisconnectedException](() -> { let _ = session.On[SessionEvent](_ -> {}) })
            // The detached object no longer owns the id, so a new object can register it.
            let _ = client.RegisterSession("known")
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func TwoUnsuccessfulDetachesFailAndKeepTheSessionUsable() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let session = client.RegisterSession("known")
            let disconnect = session.DisconnectAsync()
            let first = await ReadAsync(peer, "session.detach")
            Assert.False(first.GetProperty("params").TryGetProperty("closeIfIdle", out let _))
            await ReplyAsync(peer, first, "{\"success\":false,\"error\":\"busy\"}")
            await ReplyAsync(peer, await ReadAsync(peer, "session.detach"), "{\"success\":false,\"error\":\"still busy\"}")
            let error = await Assert.ThrowsAsync[GalaxyError](() -> disconnect.WaitAsync(timeout))
            Assert.Equal("still busy", error.Message)
            await BarrierAsync(client, peer)
            using let subscription = session.On[SessionEvent](_ -> {})
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func DisconnectedSessionRejectsSubscriptionsAndRpc() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session\"]")
        try {
            let session = client.RegisterSession("known")
            let disconnect = session.DisconnectAsync()
            await ReplyAsync(peer, await ReadAsync(peer, "session.detach"), "{\"success\":true}")
            await disconnect.WaitAsync(timeout)

            let subscribe = Assert.Throws[SessionDisconnectedException](() -> { let _ = session.On[SessionEvent](_ -> {}) })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_027), subscribe.Message)
            Assert.Equal("Session is disconnected", subscribe.Message)
            let proxy = await Assert.ThrowsAsync[SessionDisconnectedException](() ->
                session.Rpc.AbortAsync(SessionAbortParams(), CancellationToken.None))
            Assert.Equal("Session is disconnected", proxy.Message)
            let abort = await Assert.ThrowsAsync[SessionDisconnectedException](() -> session.AbortAsync())
            Assert.Equal("Session is disconnected", abort.Message)
            let _ = await Assert.ThrowsAsync[SessionDisconnectedException](() -> session.SendAsync("hi"))
            let _ = await Assert.ThrowsAsync[SessionDisconnectedException](() -> session.GetEventsAsync())
            let _ = await Assert.ThrowsAsync[SessionDisconnectedException](() -> session.LogAsync("hi"))
            let _ = await Assert.ThrowsAsync[SessionDisconnectedException](() -> session.DisconnectAsync())
            // Nothing reached the wire after the detach.
            await BarrierAsync(client, peer)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func SessionWrappersSendSessionBoundRequests() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer, ",\"features\":[\"session\"]")
        try {
            let session = client.RegisterSession("known")
            let abort = session.AbortAsync()
            let abortRequest = await ReadAsync(peer, "session.abort")
            Assert.Equal("known", abortRequest.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, abortRequest, "{\"success\":true}")
            Assert.True((await abort.WaitAsync(timeout)).Success)

            let events = session.GetEventsAsync()
            let history = await ReadAsync(peer, "session.getMessages")
            Assert.Equal("known", history.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, history, "{\"events\":[{\"id\":\"e\",\"type\":\"assistant.message\"," +
                "\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":{\"messageId\":\"m\",\"content\":\"hi\"}}]}")
            Assert.IsType[AssistantMessageEvent](Assert.Single(await events.WaitAsync(timeout)))

            let log = session.LogAsync("note", SessionLogOptions{Level: SessionLogLevel.Warning, Ephemeral: true})
            let logRequest = await ReadAsync(peer, "session.log")
            let parameters = logRequest.GetProperty("params")
            Assert.Equal("known", parameters.GetProperty("sessionId").GetString())
            Assert.Equal("note", parameters.GetProperty("message").GetString())
            Assert.Equal("warning", parameters.GetProperty("level").GetString())
            Assert.True(parameters.GetProperty("ephemeral").GetBoolean())
            await ReplyAsync(peer, logRequest, "{\"eventId\":\"ev\"}")
            Assert.Equal("ev", await log.WaitAsync(timeout))

            let bound = session.Rpc.AbortAsync(SessionAbortParams{SessionId: "other"}, CancellationToken.None)
            let boundRequest = await ReadAsync(peer, "session.abort")
            Assert.Equal("known", boundRequest.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, boundRequest, "{\"success\":true}")
            Assert.True((await bound.WaitAsync(timeout)).Success)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func ClientRpcForwardsRequestsAndCancellation() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let ping = client.Rpc.PingAsync(PingParams{Message: "hello"}, CancellationToken.None)
            let request = await ReadAsync(peer, "ping")
            Assert.Equal("hello", request.GetProperty("params").GetProperty("message").GetString())
            await ReplyAsync(peer, request, "{\"message\":\"hello\",\"timestamp\":\"2026-01-01T00:00:00Z\"}")
            Assert.Equal("hello", (await ping.WaitAsync(timeout)).Message)

            using let cancellation = CancellationTokenSource()
            let pending = client.Rpc.PingAsync(PingParams(), cancellation.Token)
            let hung = await ReadAsync(peer, "ping")
            cancellation.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending.WaitAsync(timeout))
            let cancel = await ReadAsync(peer, "$/cancelRequest")
            Assert.Equal(hung.GetProperty("id").GetRawText(), cancel.GetProperty("params").GetProperty("id").GetRawText())
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func GeneratedResumeWaitsForCreateWithTheSameId() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let create = client.CreateSessionAsync(SessionConfig{SessionId: "known", AvailableTools: []string{}})
            let creation = await ReadAsync(peer, "session.create")
            let resume = client.Rpc.SessionResumeAsync(SessionResumeParams{SessionId: "known"}, CancellationToken.None)
            await BarrierAsync(client, peer)

            await ReplyAsync(peer, creation, "{\"sessionId\":\"known\"}")
            let resuming = await ReadAsync(peer, "session.resume")
            Assert.Equal("known", resuming.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, resuming, "{\"sessionId\":\"known\"}")
            let _ = await create.WaitAsync(timeout)
            Assert.Equal("known", (await resume.WaitAsync(timeout)).SessionId)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func GeneratedLogUsesNegotiatedFeaturesAndTranslatesMethodNotFound(negotiated bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let extra = negotiated ? ",\"features\":[\"session\"]" : ""
        let client = await ConnectAsync(data, peer, extra)
        try {
            let session = client.RegisterSession("known")
            let log = session.Rpc.LogAsync(SessionLogParams{Message: "hello"}, CancellationToken.None)
            if negotiated {
                let request = await ReadAsync(peer, "session.log")
                await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + request.GetProperty("id").GetRawText() +
                    ",\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}")
            } else {
                await BarrierAsync(client, peer)
            }
            let error = await Assert.ThrowsAsync[FeatureUnavailableException](() -> log.WaitAsync(timeout))
            Assert.Equal("session", error.Feature)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func LifecycleIgnoresMalformedFieldsAndSwallowsHandlerErrors() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let deleted = ConcurrentQueue[SessionLifecycleChange]()
            let all = ConcurrentQueue[SessionLifecycleChange]()
            let done = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            using let failing = client.OnLifecycle(_ -> throw InvalidOperationException("handler failure"))
            using let typed = client.OnLifecycle(SessionLifecycleEventType.SessionDeleted, change -> deleted.Enqueue(change))
            using let every = client.OnLifecycle(change -> {
                all.Enqueue(change)
                if all.Count == 3 { let _ = done.TrySetResult(true) }
            })
            await LifecycleAsync(peer, "{\"type\":5,\"sessionId\":\"a\"}")
            await LifecycleAsync(peer, "{\"type\":\"session.created\",\"sessionId\":7}")
            await LifecycleAsync(peer, "{\"type\":\"session.created\",\"sessionId\":\"a\",\"metadata\":{\"startTime\":\"2026-01-01T00:00:00Z\"}}")
            await LifecycleAsync(peer, "{\"type\":\"session.updated\",\"sessionId\":\"a\",\"metadata\":{\"startTime\":\"2026-01-01T00:00:00Z\"," +
                "\"modifiedTime\":\"2026-01-01T00:01:00Z\",\"summary\":7}}")
            await LifecycleAsync(peer, "{\"type\":\"session.deleted\",\"sessionId\":\"a\"}")
            await done.Task.WaitAsync(timeout)

            let changes = all.ToArray()
            Assert.Equal([]string{"session.created", "session.updated", "session.deleted"}, Array.ConvertAll(changes, change -> change.Type))
            Assert.Null(changes[0].Metadata)
            Assert.Equal(DateTimeOffset(2026, 1, 1, 0, 1, 0, TimeSpan.Zero), changes[1].Metadata?.ModifiedTime)
            Assert.Null(changes[1].Metadata?.Summary)
            Assert.Null(changes[2].Metadata)
            Assert.Equal("a", Assert.Single(deleted).SessionId)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func LifecycleDropsMetadataWithATimeWithoutADate() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let received = TaskCompletionSource[SessionLifecycleChange](TaskCreationOptions.RunContinuationsAsynchronously)
            using let subscription = client.OnLifecycle(change -> { let _ = received.TrySetResult(change) })
            await LifecycleAsync(peer, "{\"type\":\"session.updated\",\"sessionId\":\"a\",\"metadata\":" +
                "{\"startTime\":\"2026-01-01T00:00:00Z\",\"modifiedTime\":\"03:04:05\"}}")
            Assert.Null((await received.Task.WaitAsync(timeout)).Metadata)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func UnknownLifecycleTypesReachOnlyAllTypeHandlers() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = await ConnectAsync(data, peer)
        try {
            let filtered = ConcurrentQueue[SessionLifecycleChange]()
            let received = TaskCompletionSource[SessionLifecycleChange](TaskCreationOptions.RunContinuationsAsynchronously)
            using let typed = client.OnLifecycle("session.future", change -> filtered.Enqueue(change))
            using let all = client.OnLifecycle(change -> { let _ = received.TrySetResult(change) })
            await LifecycleAsync(peer, "{\"type\":\"session.future\",\"sessionId\":\"a\"}")
            let change = await received.Task.WaitAsync(timeout)
            Assert.Equal("session.future", change.Type)
            Assert.Equal("a", change.SessionId)
            Assert.Empty(filtered)
        } finally { await client.ForceStopAsync() }
    }

    private func LifecycleAsync(peer LifecyclePeer, parameters string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.lifecycle\",\"params\":" + parameters + "}")

    private func SessionEventAsync(peer LifecyclePeer, id string, type string, data string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"known\",\"event\":" +
            "{\"id\":\"$id\",\"type\":\"$type\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"data\":" + data + "}}}")

    private async func ConnectAsync(data SdkPrivateDirectory, peer LifecyclePeer, extra string = "",
                                   clock TimeProvider? = nil) Task[GalaxyClient] {
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock ?? TimeProvider.System, spawn: () -> peer)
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
}
