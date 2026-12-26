package Galaxy.Sdk.Tests

import Galaxy.Contracts
import Galaxy.Sdk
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
    @InlineData("{\"sessionId\":\"different\"}", "different")
    @InlineData("{}", "missing")
    public async func InvalidReplyRestoresPriorSessionObject(result string, reason string) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer)
        try {
            let first = client.CreateSessionAsync(Config("known"))
            await HandshakeAsync(peer)
            await ReplyAsync(peer, await ReadAsync(peer, "session.create"), "{\"sessionId\":\"known\",\"sessionConfiguration\":{}}")
            let prior = await first.WaitAsync(timeout)
            let seen = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            using let subscription = prior.On[SessionEvent](_ -> { let _ = seen.TrySetResult(true) })

            let replacement = client.CreateSessionAsync(Config("known"))
            let request = await ReadAsync(peer, "session.create")
            await ReplyAsync(peer, request, result)
            let error = await Assert.ThrowsAsync[GalaxyProtocolException](() -> replacement.WaitAsync(timeout))
            Assert.Contains(reason, error.Message, StringComparison.Ordinal)
            await StartEventAsync(peer, "known")
            Assert.True(await seen.Task.WaitAsync(timeout))
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func CancelledMiddleOperationDoesNotBreakPrefixChain() Task {
        let queue = SdkSessionInitialization()
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let cancellation = CancellationTokenSource()
        let first = queue.RunAsync("abcdef01-1111-4111-8111-111111111111", CancellationToken.None, () -> release.Task)
        try {
            let middle = queue.RunAsync[bool]("abcdef0", cancellation.Token, () -> throw InvalidOperationException("cancelled link ran"))
            let last = queue.RunAsync("abcdef02-2222-4222-8222-222222222222", CancellationToken.None, () -> Task.FromResult(true))
            cancellation.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> middle.WaitAsync(timeout))
            Assert.False(last.IsCompleted)
            Assert.True(await queue.RunAsync("unrelated", CancellationToken.None, () -> Task.FromResult(true)).WaitAsync(timeout))
            release.SetResult(true)
            Assert.True(await first.WaitAsync(timeout))
            Assert.True(await last.WaitAsync(timeout))
        } finally { let _ = release.TrySetResult(true) }
    }

    @Fact
    public async func CallbackCannotReenterCreateForItsInitializingSession() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        var client GalaxyClient? = nil
        let seen = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackGate = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let sdk = GalaxyClient(Options(data), TimeProvider.System, spawn: () -> peer,
            dispatch: async (_, _, _) -> {
                entered.SetResult(true)
                let _ = await callbackGate.Task
                let error = await Assert.ThrowsAsync[GalaxyError](() -> client!!.CreateSessionAsync(Config("known")))
                let _ = seen.TrySetResult(error.Message)
                return JsonElement.Parse("true")
            })
        client = sdk
        try {
            let create = sdk.CreateSessionAsync(Config("known"))
            await HandshakeAsync(peer)
            let request = await ReadAsync(peer, "session.create")
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":\"callback\",\"method\":\"fixture.callback\",\"params\":{\"sessionId\":\"known\"}}")
            let _ = await entered.Task.WaitAsync(timeout)
            callbackGate.SetResult(true)
            let response = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
            Assert.True(response.GetProperty("result").GetBoolean())
            Assert.Equal("Cannot re-enter session initialization for known from its callback", await seen.Task.WaitAsync(timeout))
            await ReplyAsync(peer, request, "{\"sessionId\":\"known\",\"sessionConfiguration\":{}}")
            Assert.Equal("known", (await create.WaitAsync(timeout)).Id)
        } finally {
            let _ = callbackGate.TrySetResult(true)
            await sdk.ForceStopAsync()
        }
    }

    private func Options(data SdkPrivateDirectory) GalaxyClientOptions ->
        GalaxyClientOptions{DataDirectory: data.Path, Connection: RuntimeConnection.ForStdio()}

    private func Config(id string) SessionConfig -> SessionConfig{SessionId: id, AvailableTools: []string{}}

    private async func HandshakeAsync(peer LifecyclePeer) Task {
        let request = await ReadAsync(peer, "connect")
        await ReplyAsync(peer, request, "{\"ok\":true,\"protocolVersion\":1,\"version\":\"test\"}")
    }

    private async func ReadAsync(peer LifecyclePeer, method string) Task[JsonElement] {
        let request = (await peer.ReadAsync().AsTask().WaitAsync(timeout))!!
        Assert.Equal(method, request.GetProperty("method").GetString())
        return request
    }

    private func ReplyAsync(peer LifecyclePeer, request JsonElement, result string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + request.GetProperty("id").GetRawText() + ",\"result\":" + result + "}")

    private func StartEventAsync(peer LifecyclePeer, id string) Task ->
        peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"$id\"," +
            "\"event\":{\"id\":\"e\",\"type\":\"session.start\",\"timestamp\":\"2026-01-01T00:00:00Z\"," +
            "\"data\":{\"sessionId\":\"$id\",\"version\":1,\"producer\":\"fixture\",\"galaxyVersion\":\"1\"}}}}")
}
