package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Sdk
import Galaxy.Testing.Common
import System
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkCreateSessionTests {
    private let timeout TimeSpan = TimeSpan.FromSeconds(10)

    @Fact
    public async func InvalidConfigurationDoesNotStartOrSend() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        var launches = 0
        let client = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> {
            launches++
            return peer
        })
        try {
            let noPolicy = await Assert.ThrowsAsync[ArgumentException](() -> client.CreateSessionAsync(SessionConfig()))
            Assert.Equal("AvailableTools", noPolicy.ParamName)
            let experimental = await Assert.ThrowsAsync[ExperimentalNotEnabledException](() -> client.CreateSessionAsync(
                SessionConfig{AvailableTools: []string{}, EnableEnvironmentContext: true, EnableConfigDiscovery: false}))
            Assert.Equal("Experimental surfaces need the client option experimental: enableConfigDiscovery, enableEnvironmentContext",
                experimental.Message)
            Assert.Equal(0, launches)
        } finally {
            await client.ForceStopAsync()
            peer.Dispose()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func NestedExperimentalProviderFieldsDoNotStartOrSend(inherit bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let options = Options(data)
        let providers = []NamedProvider{
            NamedProvider{Name: "first", ModelId: "first-model", WireModel: "stable"},
            NamedProvider{Name: "second", ModelId: "second-model", SlotAffinity: false}
        }
        let config = Config("known")
        if inherit { options.Providers = providers }
        else { config.Providers = providers }
        var launches = 0
        let client = GalaxyClient(options, TimeProvider.System, spawn: () -> {
            launches++
            return peer
        })
        try {
            let error = await Assert.ThrowsAsync[ExperimentalNotEnabledException](() -> client.CreateSessionAsync(config).WaitAsync(timeout))
            Assert.Equal("Experimental surfaces need the client option experimental: providers.modelId, providers.slotAffinity",
                error.Message)
            Assert.Equal(0, launches)
        } finally {
            await client.ForceStopAsync()
            peer.Dispose()
        }
    }

    @Fact
    public async func ReceivesStartAfterTheReplyAndExposesCreationResult() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let options = Options(data)
        options.DefaultAvailableTools = ToolSet().AddBuiltIn("*").AddMcp("lookup")
        let client = GalaxyClient(options, TimeProvider.System, spawn: () -> peer)
        let seen = TaskCompletionSource[SessionEvent](TaskCreationOptions.RunContinuationsAsynchronously)
        try {
            let create = client.CreateSessionAsync(SessionConfig{
                OnEvent: event -> { let _ = seen.TrySetResult(event) }
            })
            await HandshakeAsync(peer)
            let request = await ReadAsync(peer, "session.create")
            let parameters = request.GetProperty("params")
            let id = parameters.GetProperty("sessionId").GetString()!!
            Assert.Equal('4', id[14])
            Assert.True(Guid.TryParseExact(id, "D", out _))
            Assert.Equal("builtin:*", parameters.GetProperty("availableTools")[0].GetString())
            Assert.Equal("mcp:lookup", parameters.GetProperty("availableTools")[1].GetString())
            Assert.Equal("direct", parameters.GetProperty("envValueMode").GetString())
            Assert.True(parameters.GetProperty("includeSubAgentStreamingEvents").GetBoolean())
            Assert.False(parameters.TryGetProperty("onEvent", out _))
            Assert.False(parameters.TryGetProperty("requestPermission", out _))
            Assert.False(seen.Task.IsCompleted)
            await ReplyAsync(peer, request, "{\"sessionId\":\"$id\",\"sessionDirectory\":\"state/session\"," +
                "\"permissionModeResult\":{\"applied\":true},\"capabilities\":{\"ui\":{}},\"sessionConfiguration\":{\"tools\":[]}," +
                "\"modelState\":{\"modelId\":\"fixture\"}}")
            await StartEventAsync(peer, id)
            let session = await create.WaitAsync(timeout)
            Assert.Equal("session.start", (await seen.Task.WaitAsync(timeout)).Type)
            Assert.Equal(id, session.Id)
            Assert.Equal("state/session", session.SessionDirectory)
            Assert.True(session.PermissionModeResult!!.GetProperty("applied").GetBoolean())
            Assert.Equal(JsonValueKind.Object, session.Capabilities!!.GetProperty("ui").ValueKind)
            Assert.Equal(0, session.SessionConfiguration!!.GetProperty("tools").GetArrayLength())
            Assert.Equal("fixture", session.ModelState?.ModelId)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData("{\"sessionId\":\"different\"}", "different", false)
    @InlineData("{}", "missing", false)
    @InlineData(nil, "test error", false)
    @InlineData(nil, nil, true)
    public async func FailedCreateRestoresPriorSessionBeforeFollowingEvent(result string?, reason string?, expire bool) Task {
        using let data = SdkPrivateDirectory()
        using let clock = ReplyDisposalClock(timeout)
        let peer = LifecyclePeer()
        let fence = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let client = GalaxyClient(Options(data), clock, spawn: () -> peer, notify: (method, _) -> {
            if method == "fixture.fence" { let _ = fence.TrySetResult(true) }
        })
        try {
            let first = client.CreateSessionAsync(Config("known"))
            await HandshakeAsync(peer)
            await ReplyAsync(peer, await ReadAsync(peer, "session.create"), "{\"sessionId\":\"known\",\"sessionConfiguration\":{}}")
            let prior = await first.WaitAsync(timeout)
            var seen = false
            prior.RegisterBroadcast("session.start", (_, _) -> Task.FromResult(true), _ -> { seen = true })

            // Stall the call continuation after settlement, but let the reader reach the fence.
            clock.HoldNextDisposal()
            let replacement = client.CreateSessionAsync(Config("known"))
            let request = await ReadAsync(peer, "session.create")
            if expire {
                clock.ExpireRequest()
                Assert.True(await clock.Disposing.Task.WaitAsync(timeout))
            }
            if result != nil { await ReplyAsync(peer, request, result) }
            else { await peer.ErrorAsync(request.GetProperty("id").GetInt32(), -32602, "{}") }
            await StartEventAsync(peer, "known")
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.fence\"}")
            Assert.True(await clock.Disposing.Task.WaitAsync(timeout))
            Assert.True(await fence.Task.WaitAsync(timeout))
            Assert.False(replacement.IsCompleted)
            Assert.True(seen)
            clock.Release.Set()
            if expire {
                let error = await Assert.ThrowsAsync[TimeoutException](() -> replacement.WaitAsync(timeout))
                Assert.Equal(RpcErrors.SendAndWaitTimeout().Message, error.Message)
            } else {
                let error = await Assert.ThrowsAnyAsync[GalaxyError](() -> replacement.WaitAsync(timeout))
                Assert.Contains(reason!!, error.Message, StringComparison.Ordinal)
            }
        } finally {
            clock.Release.Set()
            await client.ForceStopAsync()
        }
    }

    @Fact
    public async func CancelledMiddleOperationDoesNotBreakPrefixChain() Task {
        let queue = SdkSessionInitialization()
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let cancellation = CancellationTokenSource()
        let first = queue.RunAsync("abcdef01-1111-4111-8111-111111111111", CancellationToken.None, _ -> release.Task)
        try {
            let middle = queue.RunAsync[bool]("abcdef0", cancellation.Token, _ -> throw InvalidOperationException("cancelled link ran"))
            let last = queue.RunAsync("abcdef02-2222-4222-8222-222222222222", CancellationToken.None, _ -> Task.FromResult(true))
            cancellation.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> middle.WaitAsync(timeout))
            Assert.False(last.IsCompleted)
            Assert.True(await queue.RunAsync("unrelated", CancellationToken.None, _ -> Task.FromResult(true)).WaitAsync(timeout))
            release.SetResult(true)
            Assert.True(await first.WaitAsync(timeout))
            Assert.True(await last.WaitAsync(timeout))
        } finally { let _ = release.TrySetResult(true) }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CallbackCannotReenterCreateThatDependsOnItsInitialization(indirect bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let firstId = "abcdef01-1111-4111-8111-111111111111"
        let target = indirect ? "abcdef02-2222-4222-8222-222222222222" : firstId
        let prefix = "abcdef0"
        var client GalaxyClient? = nil
        let seen = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackGate = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let sdk = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer)
        let first = Config(firstId)
        first.OnUserInputRequest = async (_, _) -> {
            entered.SetResult(true)
            let _ = await callbackGate.Task
            let error = await Assert.ThrowsAsync[GalaxyError](() -> client!!.CreateSessionAsync(Config(target)))
            let _ = seen.TrySetResult(error.Message)
            return JsonElement.Parse("true")
        }
        client = sdk
        try {
            let create = sdk.CreateSessionAsync(first)
            await HandshakeAsync(peer)
            let request = await ReadAsync(peer, "session.create")
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":\"callback\",\"method\":\"userInput.request\",\"params\":{\"sessionId\":\"$firstId\",\"question\":\"Continue?\"}}")
            let _ = await entered.Task.WaitAsync(timeout)
            let middle = indirect ? sdk.CreateSessionAsync(Config(prefix)) : nil
            callbackGate.SetResult(true)
            let response = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.True(response.GetProperty("result").GetBoolean())
            let message = await seen.Task.WaitAsync(timeout)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_011, []StringSlot{StringSlot("id", target)}), message)
            Assert.Equal("Cannot re-enter session initialization for $target from its callback", message)
            await ReplyAsync(peer, request, "{\"sessionId\":\"$firstId\",\"sessionConfiguration\":{}}")
            Assert.Equal(firstId, (await create.WaitAsync(timeout)).Id)
            if middle != nil {
                await ReplyAsync(peer, await ReadAsync(peer, "session.create"), "{\"sessionId\":\"$prefix\",\"sessionConfiguration\":{}}")
                Assert.Equal(prefix, (await middle.WaitAsync(timeout)).Id)
            }
        } finally {
            let _ = callbackGate.TrySetResult(true)
            await sdk.ForceStopAsync()
        }
    }

    @Fact
    public async func InvalidCallbackTargetsReturnExactCatalogErrors() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let sdk = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer)
        try {
            let create = sdk.CreateSessionAsync(Config("known"))
            await HandshakeAsync(peer)
            await ReplyAsync(peer, await ReadAsync(peer, "session.create"), "{\"sessionId\":\"known\"}")
            let _ = await create.WaitAsync(timeout)

            await InputCallbackAsync(peer, "one", "not-registered")
            let unknown = await CallbackErrorAsync(peer, "one", -32603)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_017, []StringSlot{StringSlot("id", "not-registered")}), unknown)
            Assert.Equal("Session not found: not-registered", unknown)

            await InputCallbackAsync(peer, "two", "known")
            let missing = await CallbackErrorAsync(peer, "two", -32603)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_018), missing)
        } finally { await sdk.ForceStopAsync() }
    }

    @Fact
    public async func HungCallbackCancelsWithoutWaitingForHandlerOrSubscriber() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let sdk = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer)
        let entered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let subscribed = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseSubscriber = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let late = TaskCompletionSource[JsonElement]()
        let config = Config("known")
        config.OnEvent = _ -> {
            subscribed.SetResult(true)
            let _ = releaseSubscriber.Task.GetAwaiter().GetResult()
        }
        config.OnUserInputRequest = (args, token) -> {
            if args?.GetProperty("requestId").GetString() == "parallel" {
                return Task.FromResult(JsonElement.Parse("{\"answer\":\"second\",\"wasFreeform\":true}"))
            }
            let _ = token.Register(() -> { let _ = cancelled.TrySetResult(true) })
            entered.SetResult(true)
            return late.Task
        }
        try {
            let create = sdk.CreateSessionAsync(config)
            await HandshakeAsync(peer)
            await ReplyAsync(peer, await ReadAsync(peer, "session.create"), "{\"sessionId\":\"known\"}")
            let _ = await create.WaitAsync(timeout)
            await StartEventAsync(peer, "known")
            let _ = await subscribed.Task.WaitAsync(timeout)

            await InputCallbackAsync(peer, "hung", "known")
            let _ = await entered.Task.WaitAsync(timeout)
            await InputCallbackAsync(peer, "parallel", "known")
            let parallel = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.Equal("parallel", parallel.GetProperty("id").GetString())
            Assert.Equal("second", parallel.GetProperty("result").GetProperty("answer").GetString())

            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":\"hung\"}}")
            Assert.Equal("Request cancelled", await CallbackErrorAsync(peer, "hung", -32800))
            let _ = await cancelled.Task.WaitAsync(timeout)
            Assert.False(late.Task.IsCompleted)
            late.SetResult(JsonElement.Parse("{\"answer\":\"late\",\"wasFreeform\":true}"))
            let ping = sdk.CallAsync("ping")
            await ReplyAsync(peer, await ReadAsync(peer, "ping"), "true")
            Assert.True((await ping.WaitAsync(timeout)).GetBoolean())
        } finally {
            let _ = releaseSubscriber.TrySetResult(true)
            let _ = late.TrySetResult(JsonElement.Parse("null"))
            await sdk.ForceStopAsync()
        }
    }

    @Fact
    public async func ShellOptionsDistinguishAbsentAndExplicitEmptyOnCreateAndResume() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let sdk = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path, Connection: RuntimeConnection.ForStdio(),
            Experimental: true}, TimeProvider.System, spawn: () -> peer)
        let watchdog = TestWatchdog.Timeout
        try {
            let create = sdk.CreateSessionAsync(SessionConfig{SessionId: "shell-options", AvailableTools: []string{},
                ShellInitProfile: ShellInitProfile.None, ShellProcessFlags: []string{}})
            await HandshakeAsync(peer, watchdog)
            let creation = await ReadAsync(peer, "session.create", watchdog)
            let createParams = creation.GetProperty("params")
            Assert.Equal("none", createParams.GetProperty("shellInitProfile").GetString())
            Assert.Empty(createParams.GetProperty("shellProcessFlags").EnumerateArray())
            Assert.False(createParams.TryGetProperty("shellToolProcessFlags", out _))
            await ReplyAsync(peer, creation, "{\"sessionId\":\"shell-options\"}")
            let _ = await create.WaitAsync(watchdog)

            let resume = sdk.ResumeSessionAsync("shell-options", SessionResumeOptions{
                ShellInitProfile: ShellInitProfile.NonInteractive, ShellToolProcessFlags: []string{}})
            let resuming = await ReadAsync(peer, "session.resume", watchdog)
            let resumeParams = resuming.GetProperty("params")
            Assert.Equal("non-interactive", resumeParams.GetProperty("shellInitProfile").GetString())
            Assert.False(resumeParams.TryGetProperty("shellProcessFlags", out _))
            Assert.Empty(resumeParams.GetProperty("shellToolProcessFlags").EnumerateArray())
            await ReplyAsync(peer, resuming, "{\"sessionId\":\"shell-options\"}")
            Assert.Equal("shell-options", (await resume.WaitAsync(watchdog)).SessionId)
        } finally { await sdk.ForceStopAsync() }
    }

    @Fact
    public async func RawResumeAndDeleteShareManagedCreationOrdering() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let sdk = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer)
        try {
            let create = sdk.CreateSessionAsync(Config("one"))
            await HandshakeAsync(peer)
            let creation = await ReadAsync(peer, "session.create")
            let parameters = JsonElement.Parse("{\"sessionId\":\"one\"}")
            let resume = sdk.CallAsync("session.resume", parameters)
            let delete = sdk.CallAsync("session.delete", parameters)
            let independent = sdk.CallAsync("session.delete", JsonElement.Parse("{\"sessionId\":\"two\"}"))
            let other = await ReadAsync(peer, "session.delete")
            Assert.Equal("two", other.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, other, "{\"success\":true}")
            let _ = await independent.WaitAsync(timeout)

            await ReplyAsync(peer, creation, "{\"sessionId\":\"one\"}")
            let resuming = await ReadAsync(peer, "session.resume")
            await ReplyAsync(peer, resuming, "{\"sessionId\":\"one\"}")
            let deleting = await ReadAsync(peer, "session.delete")
            Assert.Equal("one", deleting.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, deleting, "{\"success\":true}")
            await Task.WhenAll(create, resume, delete).WaitAsync(timeout)
        } finally { await sdk.ForceStopAsync() }
    }

    @Fact
    public async func GracefulStopInterruptsQueuedLifecycleCallWithoutSendingIt() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let sdk = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer)
        try {
            let start = sdk.StartAsync()
            await HandshakeAsync(peer)
            await start.WaitAsync(timeout)

            let parameters = JsonElement.Parse("{\"sessionId\":\"one\"}")
            let resume = sdk.CallAsync("session.resume", parameters)
            let admitted = await ReadAsync(peer, "session.resume")
            let delete = sdk.CallAsync("session.delete", parameters)
            let stop = sdk.StopAsync()
            let shutdown = await ReadAsync(peer, "runtime.shutdown")

            await ReplyAsync(peer, admitted, "{\"sessionId\":\"one\"}")
            let _ = await resume.WaitAsync(timeout)
            let interrupted = await Assert.ThrowsAsync[GalaxyStartupException](() -> delete.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_009), interrupted.Message)
            await ReplyAsync(peer, shutdown, "{}")
            Assert.Null(await peer.ReadAsync().AsTask().WaitAsync(timeout))
            peer.Exit(0)
            Assert.Empty(await stop.WaitAsync(timeout))
        } finally { await sdk.ForceStopAsync() }
    }

    @Fact
    public async func GracefulStopRejectsLifecycleRequestQueuedBehindBlockedWriter() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let sdk = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer)
        try {
            let start = sdk.StartAsync()
            await HandshakeAsync(peer)
            await start.WaitAsync(timeout)

            // Leave the ping unread so its frame exceeds the pipe's backpressure limit.
            let message = String('x', 256 * 1024)
            let ping = sdk.CallAsync("ping", JsonElement.Parse("{\"message\":\"$message\"}"))
            let delete = sdk.CallAsync("session.delete", JsonElement.Parse("{\"sessionId\":\"one\"}"))
            let stop = sdk.StopAsync()

            await ReplyAsync(peer, await ReadAsync(peer, "ping"), "true")
            let shutdown = await ReadAsync(peer, "runtime.shutdown")
            Assert.True((await ping.WaitAsync(timeout)).GetBoolean())
            let interrupted = await Assert.ThrowsAsync[GalaxyStartupException](() -> delete.WaitAsync(timeout))
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_009), interrupted.Message)
            await ReplyAsync(peer, shutdown, "{}")
            Assert.Null(await peer.ReadAsync().AsTask().WaitAsync(timeout))
            peer.Exit(0)
            Assert.Empty(await stop.WaitAsync(timeout))
        } finally { await sdk.ForceStopAsync() }
    }

    @Fact
    public async func TimedOutLifecycleCallCancelsButKeepsSessionSlotUntilReply() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = ManualTimeProvider()
        let sdk = GalaxyClient(Options(data), clock, spawn: () -> peer)
        try {
            let start = sdk.StartAsync()
            await HandshakeAsync(peer)
            await start.WaitAsync(timeout)

            let parameters = JsonElement.Parse("{\"sessionId\":\"one\"}")
            let resume = sdk.CallAsync("session.resume", parameters)
            let admitted = await ReadAsync(peer, "session.resume")
            clock.Advance(TimeSpan.FromMilliseconds(SdkTimeouts.SendAndWaitMilliseconds))

            let expired = await Assert.ThrowsAsync[TimeoutException](() -> resume.WaitAsync(timeout))
            Assert.Equal(RpcErrors.SendAndWaitTimeout().Message, expired.Message)
            let delete = sdk.CallAsync("session.delete", parameters)
            let cancel = await ReadAsync(peer, "$/cancelRequest")
            Assert.Equal(admitted.GetProperty("id").GetInt64(), cancel.GetProperty("params").GetProperty("id").GetInt64())

            let independent = sdk.CallAsync("session.delete", JsonElement.Parse("{\"sessionId\":\"two\"}"))
            let other = await ReadAsync(peer, "session.delete")
            Assert.Equal("two", other.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, other, "{}")
            let _ = await independent.WaitAsync(timeout)

            await peer.ErrorAsync(admitted.GetProperty("id").GetInt32(), -32800, "{}")
            let next = await ReadAsync(peer, "session.delete")
            Assert.Equal("one", next.GetProperty("params").GetProperty("sessionId").GetString())
            await ReplyAsync(peer, next, "{\"success\":true}")
            Assert.True((await delete.WaitAsync(timeout)).GetProperty("success").GetBoolean())
        } finally { await sdk.ForceStopAsync() }
    }

    private func InputCallbackAsync(peer LifecyclePeer, id string, session string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":\"$id\",\"method\":\"userInput.request\"," +
            "\"params\":{\"sessionId\":\"$session\",\"question\":\"Continue?\",\"requestId\":\"$id\"}}")

    private async func CallbackErrorAsync(peer LifecyclePeer, id string, code int32) Task[string] {
        let reply = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
        Assert.Equal(id, reply.GetProperty("id").GetString())
        let error = reply.GetProperty("error")
        Assert.Equal(code, error.GetProperty("code").GetInt32())
        return error.GetProperty("message").GetString()!!
    }

    private func Options(data SdkPrivateDirectory) GalaxyClientOptions ->
        GalaxyClientOptions{DataDirectory: data.Path, Connection: RuntimeConnection.ForStdio()}

    private func Config(id string) SessionConfig -> SessionConfig{SessionId: id, AvailableTools: []string{}}

    private async func HandshakeAsync(peer LifecyclePeer, wait TimeSpan? = nil) Task {
        let request = await ReadAsync(peer, "connect", wait)
        await ReplyAsync(peer, request, "{\"ok\":true,\"protocolVersion\":1,\"version\":\"test\"}")
    }

    private async func ReadAsync(peer LifecyclePeer, method string, wait TimeSpan? = nil) Task[JsonElement] {
        let request = (await peer.ReadAsync().AsTask().WaitAsync(wait ?? timeout))!!
        Assert.Equal(method, request.GetProperty("method").GetString())
        return request
    }

    private func ReplyAsync(peer LifecyclePeer, request JsonElement, result string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + request.GetProperty("id").GetRawText() + ",\"result\":" + result + "}")

    private func StartEventAsync(peer LifecyclePeer, id string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"$id\"," +
            "\"event\":{\"id\":\"e\",\"type\":\"session.start\",\"timestamp\":\"2026-01-01T00:00:00Z\"," +
            "\"data\":{\"sessionId\":\"$id\",\"version\":1,\"producer\":\"fixture\",\"galaxyVersion\":\"1\"}}}}")

    private sealed class ReplyDisposalClock(timeout TimeSpan) : TimeProvider, IDisposable {
        private let requestClock ManualTimeProvider = ManualTimeProvider()
        private let requestTimeout TimeSpan = TimeSpan.FromMilliseconds(SdkTimeouts.SendAndWaitMilliseconds)
        private var holdNext int32
        private let disposalTimeout TimeSpan = timeout
        internal let Disposing TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release ManualResetEventSlim = ManualResetEventSlim()

        internal func HoldNextDisposal() { Volatile.Write(ref holdNext, 1) }

        internal func ExpireRequest() { requestClock.Advance(requestTimeout) }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            if dueTime == requestTimeout && Interlocked.Exchange(ref holdNext, 0) != 0 {
                return HeldTimer(requestClock.CreateTimer(callback, state, dueTime, period), this)
            }
            return TimeProvider.System.CreateTimer(callback, state, dueTime, period)
        }

        public func Dispose() { Release.Dispose() }

        private sealed class HeldTimer(timer ITimer, clock ReplyDisposalClock) : ITimer {
            public func Change(dueTime TimeSpan, period TimeSpan) bool -> timer.Change(dueTime, period)
            public func Dispose() {
                timer.Dispose()
                let _ = clock.Disposing.TrySetResult(true)
                Assert.True(clock.Release.Wait(clock.disposalTimeout))
            }
            public func DisposeAsync() ValueTask {
                Dispose()
                return default(ValueTask)
            }
        }
    }
}
