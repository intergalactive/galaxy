package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Sdk
import Galaxy.Testing.Common
import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.ComponentModel
import System.IO
import System.IO.Pipelines
import System.Security.AccessControl
import System.Security.Principal
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkLifecycleTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func BuiltRuntimeExitsCleanlyAfterGracefulStop(dispose bool) Task {
        using let data = SdkPrivateDirectory()
        let options = RuntimeOptions(data.Path)
        var child SdkStdioChild? = nil
        let client = GalaxyClient(options, TimeProvider.System, spawn: () -> {
            let spawned = SdkStdioLaunch.Spawn(ClientConfiguration.Validate(options), nil)
            child = spawned
            return spawned
        })
        try {
            await client.StartAsync()
            let exit = child!!.WatchExit()
            if dispose { await client.DisposeAsync() }
            else { Assert.Empty(await client.StopAsync()) }
            Assert.Equal(0, (await exit).Code)
            Assert.Equal(GalaxyClientState.Disconnected, client.State)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func BuiltRuntimeConnectsAndSurvivesUnknownRawCall() Task {
        using let data = SdkPrivateDirectory()
        let client = GalaxyClient(RuntimeOptions(data.Path))
        try {
            await client.StartAsync()
            Assert.Equal(SdkContractInfo.ContractDigest, client.ContractDigest)
            await AssertBuiltRuntimeRoundTripAsync(client, data.Path)
            await AssertCleanRuntimeStopAsync(client)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func ExplicitMemoryStoreReachesSpawnedRuntime() Task {
        using let data = SdkPrivateDirectory()
        let client = GalaxyClient(GalaxyClientOptions{
            DataDirectory: data.Path, SecretStore: SecretStore(SecretStoreKind.Memory),
            Connection: RuntimeConnection.ForStdio(path: BuiltRuntimePath(), args: []string{"--secret-store=os-keychain"})
        })
        Assert.Equal([]string{"--secret-store=os-keychain", "--stdio", "--framing", "content-length",
            "--data-dir", data.Path, "--secret-store", "memory"}, SdkLaunchArguments.Build(client.Configuration))
        try {
            await client.StartAsync()
            Assert.Equal("memory", client.RuntimeConfiguration!!.SecretStore)
            await AssertCleanRuntimeStopAsync(client)
        } finally { await client.ForceStopAsync() }
    }

    shared {
        internal async func AssertBuiltRuntimeRoundTripAsync(client GalaxyClient, data string) Task {
            Assert.Equal(GalaxyClientState.Connected, client.State)
            Assert.Equal(data, client.RuntimeConfiguration!!.DataDirectory)
            Assert.Equal(1L, (await client.PingAsync()).ProtocolVersion)
            let unknownMethod = "fixture.unknown"
            let error = await Assert.ThrowsAsync[GalaxyRpcException](() -> client.CallAsync(unknownMethod))
            Assert.Equal(-32601, error.Code)
            Assert.Equal(InterfaceStrings.Format("S02-003", []StringSlot{StringSlot("method", unknownMethod)}), error.Message)
            Assert.Equal("pong: after", (await client.PingAsync("after")).Message)
        }

        internal async func AssertCleanRuntimeStopAsync(client GalaxyClient) Task {
            let connection = client.ActiveConnection!!
            Assert.Empty(await client.StopAsync())
            Assert.Equal(0, (await connection.Exit).Code)
            Assert.Equal[int64?](0L, connection.StderrBytesAtEof)
        }
    }

    @OsFact(TestOs.Unix, "Uses Unix data-directory mode bits.")
    public async func BuiltRuntimeRefusalIncludesExitCodeAndStderr() Task {
        using let data = SdkPrivateDirectory()
        if OperatingSystem.IsWindows() { return }
        File.SetUnixFileMode(data.Path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
            UnixFileMode.GroupRead | UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherExecute)
        let client = GalaxyClient(RuntimeOptions(data.Path), ManualTimeProvider())
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        let expected = InterfaceStrings.Format(StringKeys.S16_024, []StringSlot{StringSlot("n", "1")}) + "\ngalaxy-runtime: " +
            InterfaceStrings.Format("S01-037", []StringSlot{StringSlot("dir", data.Path)})
        Assert.Equal(expected, error.Message)
        Assert.Equal(GalaxyClientState.Error, client.State)
        await client.ForceStopAsync()
    }

    @Fact
    public async func ServicesCallbackBeforeHandshakeAndRetainsNegotiatedMetadata() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path, Experimental: true,
            ApplicationName: "editor", ApplicationVersion: "", IntegrationVersion: "1.2",
            OnInstallationConfirmation: (_, _) -> Task.FromResult(JsonElement.Parse("{\"decision\":\"confirm\"}"))},
            ManualTimeProvider(), spawn: () -> peer)
        let start = client.StartAsync()
        let request = (await peer.ReadAsync())!!
        Assert.Equal("connect", request.GetProperty("method").GetString())
        let parameters = request.GetProperty("params")
        Assert.Equal("[\"agent\",\"client\",\"shell\"]", parameters.GetProperty("supportedTaskKinds").GetRawText())
        Assert.Equal("{\"editorName\":\"editor\",\"extensionVersion\":\"1.2\"}", parameters.GetProperty("clientInfo").GetRawText())
        Assert.True(parameters.GetProperty("experimental").GetBoolean())
        Assert.False(parameters.TryGetProperty("token", out let _))
        Assert.False(parameters.TryGetProperty("encodings", out let encoding))
        await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":\"callback\",\"method\":\"installations.confirm\",\"params\":{}}")
        let response = (await peer.ReadAsync())!!
        Assert.Equal("callback", response.GetProperty("id").GetString())
        Assert.Equal("confirm", response.GetProperty("result").GetProperty("decision").GetString())
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1,\"features\":[\"test\"],\"contractDigest\":\"other\",\"runtimeConfiguration\":{\"dataDirectory\":\"reported\"}}")
        await start
        Assert.Equal("reported", client.RuntimeConfiguration!!.DataDirectory)
        Assert.Equal("test", Assert.Single(client.Features))
        Assert.Equal("other", client.ContractDigest)
        await client.ForceStopAsync()
    }

    @Fact
    public async func UnansweredPingKeepsTheDefaultDeadline() Task {
        using let data = SdkPrivateDirectory()
        let clock = LifecycleClock(SdkTimeouts.SendAndWaitMilliseconds)
        let peer = LifecyclePeer()
        let client = Client(data, peer, clock)
        try {
            await ConnectAsync(client, peer)
            let waiting = client.PingAsync()
            let unanswered = (await peer.ReadAsync())!!
            let id = unanswered.GetProperty("id").GetInt64()
            await clock.Armed.Task
            clock.Advance(SdkTimeouts.SendAndWaitMilliseconds - 1)
            Assert.False(waiting.IsCompleted)
            clock.Advance(1)
            let error = await Assert.ThrowsAsync[TimeoutException](() -> waiting)
            Assert.Equal(RpcErrors.SendAndWaitTimeout().Message, error.Message)
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":1,\"message\":\"late\"}}")
            let next = client.PingAsync()
            let request = (await peer.ReadAsync())!!
            Assert.Equal("ping", request.GetProperty("method").GetString())
            let nextId = request.GetProperty("id").GetInt64()
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":$nextId,\"result\":{\"protocolVersion\":1,\"message\":\"next\"}}")
            Assert.Equal("next", (await next).Message)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ConnectUsesItsOwnDeadlineEvenWhenTheTimerIsLate(lateReply bool) Task {
        using let data = SdkPrivateDirectory()
        let clock = LifecycleClock(30000, earlyBy: lateReply ? -1 : 0)
        let peer = LifecyclePeer()
        let client = Client(data, peer, clock)
        try {
            let waiting = client.StartAsync()
            let _ = await peer.ReadAsync()
            await clock.Armed.Task
            clock.Advance(29999)
            Assert.False(waiting.IsCompleted)
            clock.Advance(1)
            if lateReply { await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}") }
            let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> waiting)
            let message = InterfaceStrings.Format(StringKeys.S16_025)
            if lateReply { Assert.StartsWith(message + "\nstdout:\n", error.Message) }
            else { Assert.Equal(message, error.Message) }
            Assert.Equal(1, peer.Kills)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ChildExitUsesItsObservationTimeAgainstTheHandshakeCutoff(atCutoff bool) Task {
        using let data = SdkPrivateDirectory()
        let clock = LifecycleClock(30000, earlyBy: -1)
        let peer = LifecyclePeer()
        let client = Client(data, peer, clock)
        try {
            let waiting = client.StartAsync()
            let _ = await peer.ReadAsync()
            await clock.Armed.Task
            clock.Advance(atCutoff ? 30000 : 29999)
            // Leave stdout open so only the exit can wake startup before the delayed timer.
            // For an early exit, let the timer fire before publishing the exit task.
            peer.Exit(17, close: false, beforeExitTask: atCutoff ? nil : () -> clock.Advance(2))
            let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> waiting)
            let message = atCutoff ? InterfaceStrings.Format(StringKeys.S16_025) :
                InterfaceStrings.Format(StringKeys.S16_024, []StringSlot{StringSlot("n", "17")})
            Assert.Equal(message, error.Message)
            Assert.Equal(0, peer.Kills)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData("{\"ok\":true,\"protocolVersion\":2}", 0)
    @InlineData("{\"ok\":true}", 1)
    public async func RejectsUnsupportedOrMissingProtocolVersion(payload string, variant int32) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = Client(data, peer)
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync(payload)
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        let slots = variant == 0 ? []StringSlot{StringSlot("min", "1"), StringSlot("max", "1"), StringSlot("n", "2")} :
            []StringSlot{StringSlot("min", "1"), StringSlot("max", "1")}
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_007, variant, slots), error.Message)
        Assert.True(peer.Exited.Task.IsCompletedSuccessfully)
    }

    @Fact
    public async func ConnectionClosedBeforeReadinessHasStartupError() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.StartupExitObservationMilliseconds)
        let client = Client(data, peer, clock)
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        peer.CloseOutput()
        await clock.Armed.Task
        clock.Advance(SdkTimeouts.StartupExitObservationMilliseconds)
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_008), error.Message)
        Assert.True(peer.Exited.Task.IsCompletedSuccessfully)
    }

    @Fact
    public async func NativeExitWinsWithoutWatcherNotificationAndIncludesFullStderr() Task {
        using let data = SdkPrivateDirectory()
        using let echo = MemoryStream()
        let line = "first: " + String('x', 9000)
        let peer = LifecyclePeer(diagnostics: "$line\nlast diagnostic\n")
        let clock = LifecycleClock(SdkTimeouts.StartupExitObservationMilliseconds)
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock, spawn: () -> peer,
            stderrEcho: (bytes, token) -> echo.WriteAsync(bytes, token))
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        peer.CloseOutput()
        await clock.Armed.Task
        peer.Exit(17, signal: false)
        Assert.False(peer.Exited.Task.IsCompleted)
        clock.Advance(SdkTimeouts.StartupExitObservationMilliseconds)
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        Assert.Equal(SdkErrorMessages.RuntimeExited(17) + "\n$line\nlast diagnostic", error.Message)
        Assert.Equal("[galaxy-runtime] $line\n[galaxy-runtime] last diagnostic\n", Encoding.UTF8.GetString(echo.ToArray()))
        Assert.Equal(0, peer.Kills)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SuccessfulReplyCannotHideNativeExitBeforeEitherNotification(exitAtFence bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer(diagnostics: "exited after replying\n")
        let exit Action = () -> peer.Exit(17, signal: false, close: false)
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(),
            spawn: () -> peer, beforeReadiness: exitAtFence ? exit : nil)
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        if !exitAtFence { exit.Invoke() }
        Assert.False(peer.Exited.Task.IsCompleted)
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}")
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        Assert.Equal(SdkErrorMessages.RuntimeExited(17) + "\nexited after replying", error.Message)
        Assert.Equal(GalaxyClientState.Error, client.State)
        Assert.Equal(0, peer.Kills)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func NativeProbeFailureReportsCannotStartAndPreservesCause(atFence bool) Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let cause = Win32Exception(10, "Child was already reaped.")
        let failProbe Action = () -> peer.FailNextExitProbe(cause)
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(),
            spawn: () -> peer, beforeReadiness: atFence ? failProbe : nil)
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        if !atFence { failProbe.Invoke() }
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}")
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_032, []StringSlot{StringSlot("error", cause.Message)}), error.Message)
        Assert.Same(cause, error.InnerException)
    }

    @Fact
    public async func ConfirmedExitWithoutACodeReportsUnknown() Task {
        using let data = SdkPrivateDirectory()
        let cause = Win32Exception(5, "Exit code is unavailable.")
        let peer = LifecyclePeer(diagnostics: "child diagnostic")
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(), spawn: () -> peer,
            beforeReadiness: () -> peer.Exit(nil, cause: cause), stderrEcho: (_, _) -> ValueTask.CompletedTask)
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}")
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_024, []StringSlot{StringSlot("n", "unknown")}) + "\nchild diagnostic",
            error.Message)
        Assert.Same(cause, error.InnerException)
        Assert.Equal(0, peer.Kills)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SpawnFailurePreservesTheOsError(tcp bool) Task {
        using let data = SdkPrivateDirectory()
        let path = Path.Combine(data.Path, "unavailable-runtime")
        let options = GalaxyClientOptions{DataDirectory: data.Path,
            Connection: tcp ? RuntimeConnection.ForTcp(path: path) : RuntimeConnection.ForStdio(path: path)}
        let client = GalaxyClient(options, ManualTimeProvider())
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        let cause = Assert.IsType[Win32Exception](error.InnerException)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_032, []StringSlot{StringSlot("error", cause.Message)}), error.Message)
    }

    @Fact
    public async func ExitDrainsAnAlreadyWrittenReplyBeforeClosingPendingCalls() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer(holdReply: true)
        let clock = LifecycleClock(SdkTimeouts.StdoutExitDrainMilliseconds)
        let client = Client(data, peer, clock)
        await ConnectAsync(client, peer)
        let close = client.CallAsync("runtime.shutdown")
        let _ = await peer.ReadAsync()
        await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"ok\":true}}")
        await peer.ReplyGate!!.Held.Task
        peer.Exit(0)
        await clock.Armed.Task
        Assert.False(close.IsCompleted)
        let _ = peer.ReplyGate!!.Release.TrySetResult(true)
        Assert.True((await close).GetProperty("ok").GetBoolean())
        await client.ForceStopAsync()
        Assert.Equal(0, peer.Kills)
    }

    @Fact
    public async func ExitFailsAnUnresolvedCallAtTheStdoutDrainDeadline() Task {
        using let data = SdkPrivateDirectory()
        let stderr = PumpStream(true)
        let peer = LifecyclePeer(stderr: stderr)
        let clock = LifecycleClock(SdkTimeouts.StdoutExitDrainMilliseconds)
        let client = Client(data, peer, clock)
        await ConnectAsync(client, peer)
        let call = client.PingAsync()
        let _ = await peer.ReadAsync()
        peer.Exit(0, close: false)
        await stderr.ReadEntered.Task
        await clock.BothArmed.Task
        Assert.False(call.IsCompleted)
        clock.Advance(SdkTimeouts.StdoutExitDrainMilliseconds)
        let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> call)
        await stderr.Disposed.Task
        await client.ForceStopAsync()
    }

    @Fact
    public async func InvalidContentLengthDispatchesEarlierReplyAndClosesWithoutWriting() Task {
        using let data = SdkPrivateDirectory()
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let peer = LifecyclePeer()
        await using let client = Client(data, peer)
        await ConnectAsync(client, peer).WaitAsync(deadline.Token)
        Assert.Equal(GalaxyClientState.Connected, client.State)
        let delivered = client.CallAsync("ping")
        let first = (await peer.ReadAsync().AsTask().WaitAsync(deadline.Token))!!
        let pending = client.CallAsync("status.get")
        let _ = await peer.ReadAsync().AsTask().WaitAsync(deadline.Token)
        let writesBeforeFault = peer.Stdin.Writes
        let id = first.GetProperty("id").GetRawText()
        let response = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":true}"
        await peer.SendWireAsync("Content-Length: ${response.Length}\r\n\r\n$response" +
            "Content-Length: abc\r\n\r\n", deadline.Token)

        Assert.True((await delivered.WaitAsync(deadline.Token)).GetBoolean())
        let error = await Assert.ThrowsAsync[GalaxyProtocolException](() -> pending.WaitAsync(deadline.Token))
        Assert.Equal("Invalid Content-Length header.", Assert.IsType[InvalidDataException](error.InnerException).Message)
        while client.State != GalaxyClientState.Error { await Task.Delay(1, deadline.Token) }
        Assert.Null(await peer.ReadAsync().AsTask().WaitAsync(deadline.Token))
        Assert.Equal(writesBeforeFault, peer.Stdin.Writes)
    }

    @Fact
    public async func ForceStopJoinsTheKillAlreadyInProgressAfterTransportLoss() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer(survivesKill: true)
        let clock = LifecycleClock(SdkTimeouts.KilledProcessExitMilliseconds)
        let client = Client(data, peer, clock)
        await ConnectAsync(client, peer)
        peer.CloseOutput()
        await clock.Armed.Task
        let stop = client.ForceStopAsync()
        clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> stop)
        Assert.Equal(1, peer.Kills)
        await client.ForceStopAsync()
        Assert.Equal(2, peer.Kills)
    }

    @Fact
    public async func SharedStartFailureRequiresResetAndAnEpochFencesOldNotifications() Task {
        using let data = SdkPrivateDirectory()
        let first = LifecyclePeer()
        let second = LifecyclePeer()
        let calls = List[string]()
        var spawns = 0
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(),
            spawn: () -> {
                spawns += 1
                return spawns == 1 ? first : second
            },
            notify: (method, _) -> calls.Add(method))
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        let start = client.StartAsync()
        let (generation, lifetime) = client.CaptureInitialization()
        Assert.Equal(GalaxyClientState.Connecting, client.State)
        let _ = await first.ReadAsync()
        let others = List[Task]()
        for i in 1 ... 9 {
            let concurrent = client.StartAsync()
            Assert.Same(start, concurrent)
            others.Add(concurrent)
        }
        await first.ReplyAsync("{\"ok\":true}")
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        for concurrent in others {
            Assert.Same(error, await Assert.ThrowsAsync[GalaxyStartupException](() -> concurrent))
        }
        Assert.Equal(1, spawns)
        Assert.True(lifetime.IsCancellationRequested)
        Assert.Equal(GalaxyClientState.Error, client.State)
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> client.StartAsync())
        await client.ForceStopAsync()
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        await ConnectAsync(client, second)
        let (nextGeneration, nextLifetime) = client.CaptureInitialization()
        Assert.Equal(generation + 1, nextGeneration)
        Assert.False(nextLifetime.IsCancellationRequested)
        client.Notify(generation, "stale", nil)
        client.Notify(nextGeneration, "current", nil)
        Assert.Equal("current", Assert.Single(calls))
        await client.StartAsync()
        Assert.Equal(2, spawns)
        await client.ForceStopAsync()
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        Assert.True(nextLifetime.IsCancellationRequested)
    }

    @Fact
    public async func DigestMismatchIsLoggedOnlyOnceAcrossStarts() Task {
        using let data = SdkPrivateDirectory()
        let peers = Queue[LifecyclePeer]([]LifecyclePeer{LifecyclePeer(), LifecyclePeer()})
        let log = LifecycleLog()
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(),
            logger: log, spawn: () -> peers.Dequeue())
        for i in 1 ... 2 {
            await ConnectAsync(client, peers.Peek(), ",\"contractDigest\":\"different\"")
            await log.Logged.Task.WaitAsync(TimeSpan.FromSeconds(15))
            await client.StartAsync()
            await client.ForceStopAsync()
        }
        Assert.Equal(1, log.Mismatches)
    }

    @Fact
    public async func BlockedDigestLoggerDoesNotDelayReadinessOrForceStop() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let log = LifecycleLog(() -> { let _ = release.Task.GetAwaiter().GetResult() })
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(),
            logger: log, spawn: () -> peer)
        try {
            let start = client.StartAsync()
            let _ = await peer.ReadAsync()
            await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1,\"contractDigest\":\"different\"}")
            await log.Logged.Task.WaitAsync(TimeSpan.FromSeconds(15))
            await start.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(GalaxyClientState.Connected, client.State)
            await client.ForceStopAsync().WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(1, peer.Kills)
        } finally {
            let _ = release.TrySetResult(true)
            await client.ForceStopAsync()
        }
    }

    @Fact
    public async func FeatureGateDoesNotSendAndMapsListedButMissingMethod() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = Client(data, peer)
        await ConnectAsync(client, peer, ",\"features\":[\"hooks\"]")
        let unavailable = await Assert.ThrowsAsync[FeatureUnavailableException](() -> client.CallFeatureAsync("canvas", "canvas.get"))
        Assert.Equal("canvas", unavailable.Feature)
        let listed = client.CallFeatureAsync("hooks", "hooks.list")
        let request = (await peer.ReadAsync())!!
        Assert.Equal("hooks.list", request.GetProperty("method").GetString())
        Assert.Equal(2, request.GetProperty("id").GetInt32())
        await peer.ErrorAsync(2, -32601, "{}")
        Assert.Equal("hooks", (await Assert.ThrowsAsync[FeatureUnavailableException](() -> listed)).Feature)
        let experimental = client.CallAsync("session.create")
        let _ = await peer.ReadAsync()
        await peer.ErrorAsync(3, -32020, "{\"method\":\"session.create\",\"field\":\"hooks\"}")
        let error = await Assert.ThrowsAsync[ExperimentalNotEnabledException](() -> experimental)
        Assert.Equal("session.create", error.Method)
        Assert.Equal("hooks", Assert.Single(error.Fields))
        await client.ForceStopAsync()
    }

    @Fact
    public async func FinishReplayFailsLocallyWithoutTheReplayFeature() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = Client(data, peer)
        await ConnectAsync(client, peer, ",\"features\":[\"hooks\"]")
        let unavailable = await Assert.ThrowsAsync[FeatureUnavailableException](() -> client.FinishReplayAsync())
        Assert.Equal("replay", unavailable.Feature)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_021, []StringSlot{StringSlot("feature", "replay")}), unavailable.Message)
        let next = client.CallFeatureAsync("hooks", "hooks.list")
        let request = (await peer.ReadAsync())!!
        Assert.Equal("hooks.list", request.GetProperty("method").GetString())
        Assert.Equal(2, request.GetProperty("id").GetInt32())
        await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}")
        let _ = await next
        await client.ForceStopAsync()
    }

    @Fact
    public async func FinishReplaySendsAnEmptyObjectAndReadsTheReport() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = Client(data, peer)
        await ConnectAsync(client, peer, ",\"features\":[\"replay\"]")
        let finishing = client.FinishReplayAsync()
        let request = (await peer.ReadAsync())!!
        Assert.Equal("replay.finish", request.GetProperty("method").GetString())
        Assert.Equal("{}", request.GetProperty("params").GetRawText())
        await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"mode\":\"replay\",\"file\":\"r.yaml\",\"matched\":2,\"scripted\":0,\"captured\":0," +
            "\"refused\":0,\"misses\":[{\"wire\":\"anthropic\",\"messages\":3}],\"stale\":[],\"unused\":2,\"written\":false}}")
        let report = await finishing
        Assert.Equal(2, report.Matched)
        Assert.Equal(2, report.Unused)
        Assert.Equal(3, Assert.Single(report.Misses!!).Messages)
        await client.ForceStopAsync()
    }

    @Fact
    public async func ExplicitRegistrationWithMissingFeatureFailsStartupWithoutCallingIt() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(),
            spawn: () -> peer, registrations: []SdkConnectionRegistration{SdkConnectionRegistration("hooks", "hooks.set", nil)})
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}")
        Assert.Equal("hooks", (await Assert.ThrowsAsync[FeatureUnavailableException](() -> start)).Feature)
        Assert.Null(await peer.ReadAsync())
    }

    @Fact
    public async func ForceStopSendsNoFrameAndReapsChild() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = Client(data, peer)
        await ConnectAsync(client, peer)
        await client.ForceStopAsync()
        Assert.Null(await peer.ReadAsync())
        Assert.Equal(137, (await peer.Exited.Task).Code)
        Assert.Equal(1, peer.Kills)
    }

    @Fact
    public async func GracefulStopWaitsForStdinEofAndRejectsRacingStart() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = Client(data, peer)
        await ConnectAsync(client, peer)
        let (_, stop) = client.CaptureInitialization()
        let stopping = client.StopAsync()
        let request = (await peer.ReadAsync())!!
        Assert.Equal("runtime.shutdown", request.GetProperty("method").GetString())
        Assert.True(stop.IsCancellationRequested)
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_009), error.Message)
        await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}")
        Assert.Null(await peer.ReadAsync())
        Assert.False(stopping.IsCompleted)
        peer.Exit(0)
        Assert.Empty(await stopping)
        Assert.Equal(0, peer.Kills)
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ForceStopEscalatesDuringGracefulWait(afterReply bool) Task {
        using let data = SdkPrivateDirectory()
        using let deadline = CancellationTokenSource(TestWatchdog.Timeout)
        let peer = LifecyclePeer(survivesKill: true)
        let clock = LifecycleClock(SdkTimeouts.RuntimeShutdownMilliseconds)
        let client = Client(data, peer, clock)
        await ConnectAsync(client, peer)
        let stop = client.StopAsync()
        let request = (await peer.ReadAsync().AsTask().WaitAsync(deadline.Token))!!
        Assert.Equal("runtime.shutdown", request.GetProperty("method").GetString())
        let writes = peer.Stdin.Writes
        await clock.Armed.Task.WaitAsync(deadline.Token)
        if afterReply {
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}")
            Assert.Null(await peer.ReadAsync().AsTask().WaitAsync(deadline.Token))
            await clock.BothArmed.Task.WaitAsync(deadline.Token)
        }

        let force = client.ForceStopAsync()
        await (afterReply ? clock.ThirdArmed.Task : clock.BothArmed.Task).WaitAsync(deadline.Token)
        Assert.Equal(1, peer.Kills)
        Assert.True(peer.Forced)
        Assert.False(stop.IsCompleted)
        Assert.False(force.IsCompleted)
        peer.Exit(137)
        Assert.Empty(await stop.WaitAsync(deadline.Token))
        await force.WaitAsync(deadline.Token)
        Assert.Equal(writes, peer.Stdin.Writes)
        Assert.Equal(1, peer.Kills)
    }

    @Fact
    public async func ForceStopBeforeGracefulCommitStillTerminatesSurvivingChild() Task {
        using let data = SdkPrivateDirectory()
        using let deadline = CancellationTokenSource(TestWatchdog.Timeout)
        let resume = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let committing = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let peer = LifecyclePeer(survivesKill: true)
        let clock = LifecycleClock(SdkTimeouts.ProcessExitMilliseconds)
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock, spawn: () -> peer,
            beforeStopCommit: () -> {
                let _ = committing.TrySetResult(true)
                return resume.Task
            })
        await ConnectAsync(client, peer)
        let stop = client.StopAsync()
        try {
            let request = (await peer.ReadAsync().AsTask().WaitAsync(deadline.Token))!!
            Assert.Equal("runtime.shutdown", request.GetProperty("method").GetString())
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}")
            await clock.BothArmed.Task.WaitAsync(deadline.Token)
            clock.Advance(SdkTimeouts.ProcessExitMilliseconds)
            await clock.ThirdArmed.Task.WaitAsync(deadline.Token)
            clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
            await committing.Task.WaitAsync(deadline.Token)
            Assert.Equal(1, peer.Kills)
            Assert.False(peer.Forced)

            let force = client.ForceStopAsync()
            Assert.False(force.IsCompleted)
            let _ = resume.TrySetResult(true)
            let error = await Assert.ThrowsAsync[TimeoutException](() -> force.WaitAsync(deadline.Token))
            Assert.Same(error, Assert.Single(await stop.WaitAsync(deadline.Token)))
            Assert.Equal(2, peer.Kills)
            Assert.True(peer.Forced)
            Assert.True(peer.Exited.Task.IsCompletedSuccessfully)
        } finally { let _ = resume.TrySetResult(true) }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ForceStopEscalatesWhileWaitingForSoftTerminationOrStderr(waitingForStderr bool) Task {
        using let data = SdkPrivateDirectory()
        using let deadline = CancellationTokenSource(TestWatchdog.Timeout)
        let eof = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let stderr = PumpStream(blockRead: false, eof: eof.Task)
        let peer = LifecyclePeer(survivesKill: true, stderr: stderr)
        let clock = LifecycleClock(SdkTimeouts.RuntimeShutdownMilliseconds, watchStderr: true)
        let client = Client(data, peer, clock)
        await ConnectAsync(client, peer)
        let stop = client.StopAsync()
        try {
            let request = (await peer.ReadAsync().AsTask().WaitAsync(deadline.Token))!!
            Assert.Equal("runtime.shutdown", request.GetProperty("method").GetString())
            await clock.Armed.Task.WaitAsync(deadline.Token)
            clock.Advance(SdkTimeouts.RuntimeShutdownMilliseconds)
            await clock.BothArmed.Task.WaitAsync(deadline.Token)
            clock.Advance(SdkTimeouts.ProcessExitMilliseconds)
            await clock.ThirdArmed.Task.WaitAsync(deadline.Token)
            if waitingForStderr {
                clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
                await clock.StderrArmed.Task.WaitAsync(deadline.Token)
                await stderr.ReadEntered.Task.WaitAsync(deadline.Token)
            }
            Assert.Equal(1, peer.Kills)
            Assert.False(peer.Forced)
            Assert.False(peer.Exited.Task.IsCompleted)

            let force = client.ForceStopAsync()
            let joined = client.StopAsync()
            let _ = await peer.Exited.Task.WaitAsync(deadline.Token)
            Assert.Equal(2, peer.Kills)
            Assert.True(peer.Forced)
            Assert.False(stop.IsCompleted)
            Assert.False(joined.IsCompleted)
            Assert.False(force.IsCompleted)

            let _ = eof.TrySetResult(true)
            let errors = await stop.WaitAsync(deadline.Token)
            Assert.Equal(waitingForStderr ? 2 : 1, errors.Count)
            Assert.Contains("runtime.shutdown", errors[0].Message)
            Assert.Same(errors, await joined.WaitAsync(deadline.Token))
            let first = await Assert.ThrowsAsync[TimeoutException](() -> force.WaitAsync(deadline.Token))
            Assert.Same(errors[0], first)
            Assert.Equal(2, peer.Kills)
        } finally { let _ = eof.TrySetResult(true) }
    }

    @Fact
    public async func GracefulStopJoinsForcedStopAndReturnsItsErrorsWithoutSendingRpc() Task {
        using let data = SdkPrivateDirectory()
        using let deadline = CancellationTokenSource(TestWatchdog.Timeout)
        let peer = LifecyclePeer(survivesKill: true)
        let clock = LifecycleClock(SdkTimeouts.KilledProcessExitMilliseconds)
        let client = Client(data, peer, clock)
        await ConnectAsync(client, peer)
        let writes = peer.Stdin.Writes
        let force = client.ForceStopAsync()
        await clock.Armed.Task.WaitAsync(deadline.Token)
        let stop = client.StopAsync()
        let another = client.StopAsync()
        Assert.False(stop.IsCompleted)
        Assert.False(another.IsCompleted)
        Assert.False(force.IsCompleted)
        clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
        let error = await Assert.ThrowsAsync[TimeoutException](() -> force.WaitAsync(deadline.Token))
        let errors = await stop.WaitAsync(deadline.Token)
        Assert.Same(error, Assert.Single(errors))
        Assert.Same(errors, await another.WaitAsync(deadline.Token))
        Assert.Equal(writes, peer.Stdin.Writes)
        Assert.Equal(1, peer.Kills)
        await client.ForceStopAsync().WaitAsync(deadline.Token)
    }

    @Fact
    public async func UnansweredShutdownUsesSeparateReplyEofAndKillBudgets() Task {
        using let data = SdkPrivateDirectory()
        let stderr = PumpStream(blockRead: true)
        let peer = LifecyclePeer(survivesKill: true, stderr: stderr)
        let clock = LifecycleClock(SdkTimeouts.RuntimeShutdownMilliseconds, watchStderr: true)
        let client = Client(data, peer, clock)
        await ConnectAsync(client, peer)
        let stop = client.StopAsync()
        let request = (await peer.ReadAsync())!!
        Assert.Equal("runtime.shutdown", request.GetProperty("method").GetString())
        await clock.Armed.Task
        clock.Advance(9999)
        Assert.False(stop.IsCompleted)
        clock.Advance(1)
        Assert.Null(await peer.ReadAsync())
        await clock.BothArmed.Task
        clock.Advance(9999)
        Assert.Equal(0, peer.Kills)
        clock.Advance(1)
        await clock.ThirdArmed.Task
        Assert.Equal(1, peer.Kills)
        Assert.False(peer.Forced)
        clock.Advance(9999)
        Assert.False(stop.IsCompleted)
        clock.Advance(1)
        await clock.StderrArmed.Task
        await stderr.ReadEntered.Task
        clock.Advance(4999)
        Assert.False(stop.IsCompleted)
        Assert.False(stderr.ReadEnded.Task.IsCompleted)
        clock.Advance(1)
        let errors = await stop
        Assert.Equal(2, errors.Count)
        Assert.IsType[TimeoutException](errors[0])
        Assert.Contains("runtime.shutdown", errors[0].Message)
        Assert.IsType[TimeoutException](errors[1])
        Assert.True(stderr.ReadEnded.Task.IsCompleted)
        Assert.Equal(1, stderr.Disposals)
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        let refused = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_034), refused.Message)
        await client.ForceStopAsync()
        Assert.Equal(2, peer.Kills)
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
    }

    @Fact
    public async func GracefulStopSettlesInFlightStartBeforeDisconnecting() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer()
        let client = Client(data, peer)
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        Assert.Empty(await client.StopAsync())
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_009), error.Message)
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        Assert.Null(await peer.ReadAsync())
    }

    @Fact
    public async func ConnectionClosingDuringLaterDetachDiscardsEarlierFailure() Task {
        var closed = false
        var attempts = 0
        let sessions = []ISdkStopSession{
            StopSession(() -> {
                attempts += 1
                throw InvalidOperationException("Scripted detach failed.")
            }),
            StopSession(() -> {
                closed = true
                return Task.CompletedTask
            })
        }
        Assert.Empty(await SdkSessionShutdown.DetachAsync(sessions, ImmediateDetachBackoffClock(), () -> closed))
        Assert.Equal(3, attempts)
        Assert.True(closed)
    }

    @Fact
    public async func ReadinessSeesWriteLossBeforeTheLifecycleRecorderReturns() Task {
        let peer = LifecyclePeer()
        let entered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = SdkClientConnection(peer, RuntimeConnectionKind.Stdio, ManualTimeProvider(), nil, nil)
        connection.AttachRpc(RuntimeFraming.ContentLength, nil, nil, nil,
            _ -> {
                let _ = entered.TrySetResult(true)
                let _ = release.Task.GetAwaiter().GetResult()
            })
        try {
            let startup = connection.StartupCallAsync("connect", nil, CancellationToken.None)
            let _ = await peer.ReadAsync()
            await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}")
            let _ = await startup
            peer.Stdin.BreakPipe()
            SdkClientConnection.Observe(connection.Rpc.CallAsync("ping", nil, CancellationToken.None))
            await entered.Task
            Assert.False(connection.Rpc.Termination.IsCompleted)
            Assert.True(connection.StartupInterrupted)
        } finally {
            let _ = release.TrySetResult(true)
            Assert.Empty(await connection.ClaimStop().Completion)
        }
    }

    @Fact
    public async func StdinFailureClaimedWhilePublishingFailsStartLikeAnEarlierClose() Task {
        using let data = SdkPrivateDirectory()
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(30))
        let claimed = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let peer = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.StartupExitObservationMilliseconds)
        // The readiness fence probes native exit first, while PublishConnection holds the lifecycle lock.
        // Fail stdin there and wait until the writer has claimed the loss and is blocked recording it.
        let failStdinWhilePublishing Action = () -> {
            peer.Stdin.BreakPipe()
            peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"test.unhandled\"}").GetAwaiter().GetResult()
            claimed.Task.Wait(deadline.Token)
        }
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock, spawn: () -> peer,
            beforeReadiness: () -> peer.BeforeNextExitProbe(failStdinWhilePublishing),
            beforeRecordWriteLoss: () -> { let _ = claimed.TrySetResult(true) })
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1}")
        let first = await Task.WhenAny(start, clock.Armed.Task).WaitAsync(deadline.Token)
        Assert.True(claimed.Task.IsCompleted)
        Assert.NotSame(start, first)
        clock.Advance(SdkTimeouts.StartupExitObservationMilliseconds)
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> start.WaitAsync(deadline.Token))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_008), error.Message)
        Assert.Equal(GalaxyClientState.Error, client.State)
        let loss = Assert.IsType[SdkTransportWriteException](client.TransportError)
        Assert.IsType[IOException](loss.InnerException)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func BrokenStdinRecordsStderrTailAndFencesLaterWrites(graceful bool) Task {
        using let data = SdkPrivateDirectory()
        let captured = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let peer = LifecyclePeer(diagnostics: "old diagnostic\n" + String('x', 8192) + "\nlast diagnostic\n")
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(), spawn: () -> peer,
            stderrEcho: (bytes, _) -> {
                if Encoding.UTF8.GetString(bytes.Span).Contains("last diagnostic") { let _ = captured.TrySetResult(true) }
                return ValueTask.CompletedTask
            })
        await ConnectAsync(client, peer)
        await captured.Task
        let writesBeforeLoss = peer.Stdin.Writes
        peer.Stdin.BreakPipe()
        var error Exception
        if graceful {
            let stopping = client.StopAsync()
            Assert.Null(await peer.ReadAsync())
            error = client.TransportError!!
            Assert.Equal(GalaxyClientState.Error, client.State)
            Assert.Equal(0, peer.Kills)
            peer.Exit(0)
            Assert.Same(error, Assert.Single(await stopping))
        } else {
            error = await Assert.ThrowsAnyAsync[GalaxyError](() -> client.CallAsync("ping"))
            await peer.Disposed.Task
            Assert.Equal(GalaxyClientState.Error, client.State)
            Assert.Same(error, client.TransportError)
        }
        Assert.IsType[IOException](error.InnerException)
        Assert.EndsWith("last diagnostic", error.Message)
        Assert.DoesNotContain("old diagnostic", error.Message)
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> client.CallAsync("ping"))
        Assert.Equal(writesBeforeLoss + 1, peer.Stdin.Writes)
        Assert.Empty(await client.StopAsync())
    }

    @Fact
    public async func EscalationPreservesWriteLossClaimedBeforeRecording() Task {
        using let data = SdkPrivateDirectory()
        using let deadline = CancellationTokenSource(TestWatchdog.Timeout)
        using let resume = ManualResetEventSlim(false)
        let claimed = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let peer = LifecyclePeer()
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, ManualTimeProvider(), spawn: () -> peer,
            beforeRecordWriteLoss: () -> {
                let _ = claimed.TrySetResult(true)
                resume.Wait(deadline.Token)
            })
        await ConnectAsync(client, peer)
        peer.Stdin.BreakPipe()
        let stop = client.StopAsync()
        try {
            await claimed.Task.WaitAsync(deadline.Token)
            let force = client.ForceStopAsync()
            Assert.False(force.IsCompleted)
            resume.Set()
            let error = await Assert.ThrowsAsync[SdkTransportWriteException](() -> force.WaitAsync(deadline.Token))
            Assert.IsType[IOException](error.InnerException)
            Assert.Same(error, Assert.Single(await stop.WaitAsync(deadline.Token)))
        } finally { resume.Set() }
    }

    @Fact
    public async func ForceStopTimesOutAtTenSecondsAndRejectsRacingStart() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer(survivesKill: true)
        let clock = LifecycleClock(SdkTimeouts.KilledProcessExitMilliseconds)
        let replacement = LifecyclePeer()
        var launches = 0
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock, spawn: () -> {
            launches += 1
            return launches == 1 ? peer : replacement
        })
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        let stop = client.ForceStopAsync()
        await clock.Armed.Task
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_009), error.Message)
        clock.Advance(9999)
        Assert.False(stop.IsCompleted)
        clock.Advance(1)
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> stop)
        let interrupted = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        Assert.Equal(error.Message, interrupted.Message)
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        let refused = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_034), refused.Message)
        Assert.Equal(1, launches)
        Assert.Null(await peer.ReadAsync())
        Assert.False(peer.Exited.Task.IsCompleted)
        await client.ForceStopAsync()
        Assert.Equal(2, peer.Kills)
        Assert.Equal(137, (await peer.Exited.Task).Code)
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        try {
            await ConnectAsync(client, replacement)
            Assert.Equal(2, launches)
            Assert.Equal(GalaxyClientState.Connected, client.State)
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func FailedStartupRetainsChildAfterItsCleanupTimesOut() Task {
        using let data = SdkPrivateDirectory()
        let peer = LifecyclePeer(survivesKill: true)
        let clock = LifecycleClock(SdkTimeouts.KilledProcessExitMilliseconds)
        let client = Client(data, peer, clock)
        let start = client.StartAsync()
        let _ = await peer.ReadAsync()
        await peer.ReplyAsync("{\"ok\":true}")
        await clock.Armed.Task
        clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
        let _ = await Assert.ThrowsAsync[GalaxyStartupException](() -> start)
        let refused = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_034), refused.Message)
        // A subsequent probe may also confirm an exit without another kill.
        peer.Exit(1, signal: false)
        await client.ForceStopAsync()
        Assert.Equal(1, peer.Kills)
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
    }

    @Fact
    public async func FailedLaunchRollbackRetainsChildUntilStopConfirmsExit() Task {
        using let data = SdkPrivateDirectory()
        using let peer = LifecyclePeer(survivesKill: true)
        let replacement = LifecyclePeer()
        let clock = LifecycleClock(SdkTimeouts.KilledProcessExitMilliseconds)
        let failure = SdkErrorMessages.CannotStart(SdkStdioRollbackException(
            IOException("Could not finish launching the runtime."), TimeoutException("Launch rollback timed out."), peer))
        var launches = 0
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock, spawn: () -> {
            launches += 1
            if launches == 1 { throw failure }
            return replacement
        })

        Assert.Same(failure, await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync()))
        let refused = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_034), refused.Message)
        let stopped = client.StopAsync()
        Assert.Same(clock.Armed.Task, await Task.WhenAny(clock.Armed.Task, stopped))
        clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
        Assert.IsType[TimeoutException](Assert.Single(await stopped))
        Assert.Equal(GalaxyClientState.Disconnected, client.State)
        let stillRefused = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(refused.Message, stillRefused.Message)
        Assert.Equal(1, launches)
        Assert.False(peer.Exited.Task.IsCompleted)

        await client.ForceStopAsync()
        Assert.Equal(2, peer.Kills)
        Assert.True(peer.Forced)
        try {
            await ConnectAsync(client, replacement)
            Assert.Equal(2, launches)
        } finally { await client.ForceStopAsync() }
    }

    private func Client(data SdkPrivateDirectory, peer LifecyclePeer, clock TimeProvider? = nil) GalaxyClient ->
        GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path}, clock ?? ManualTimeProvider(), spawn: () -> peer)

    private async func ConnectAsync(client GalaxyClient, peer LifecyclePeer, extra string = "") Task {
        let start = client.StartAsync()
        let request = (await peer.ReadAsync())!!
        let parameters = request.GetProperty("params")
        Assert.False(parameters.TryGetProperty("experimental", out let _))
        Assert.False(parameters.TryGetProperty("clientInfo", out let identity))
        await peer.ReplyAsync("{\"ok\":true,\"protocolVersion\":1" + extra + "}")
        await start
    }

    private func RuntimeOptions(data string) GalaxyClientOptions ->
        GalaxyClientOptions{DataDirectory: data, Connection: RuntimeConnection.ForStdio(path: BuiltRuntimePath())}

    private func BuiltRuntimePath() string {
        let executable = OperatingSystem.IsWindows() ? "galaxy-runtime.exe" : "galaxy-runtime"
        let path = Path.Combine(AppContext.BaseDirectory, executable)
        Assert.True(File.Exists(path), "The built runtime apphost was not copied to the SDK tests: $path")
        return path
    }
}

internal class LifecyclePeer : ISdkStdioChild {
    private let toSdk Pipe = Pipe()
    private let fromSdk Pipe = Pipe()
    private let wire SdkJsonTransport
    private let survivesKill bool
    private var error Stream?
    private var outputClosed int32
    private var nativeExit SdkObservedExit?
    private var exitProbeFailure Exception?
    private var beforeNextProbe Action?
    private var exitSignal SdkChildExitSignal?
    internal prop ReplyGate LifecycleReadGate? { get; }
    internal let Exited TaskCompletionSource[SdkObservedExit] = TaskCompletionSource[SdkObservedExit](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Disposed TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal prop Kills int32 { get; private set; }
    internal prop Forced bool { get; private set; }
    internal prop Stdin LifecycleWriteStream { get; }
    public prop Input Stream { get; }
    public prop Output Stream { get; }
    public func TakeError() Stream -> Interlocked.Exchange(ref error, nil) ??
        throw InvalidOperationException("The scripted stderr stream was already taken.")

    internal init(survivesKill bool = false, diagnostics string = "", holdReply bool = false, stderr Stream? = nil,
                  stdout Stream? = nil, holdRead int32 = 2) {
        this.survivesKill = survivesKill
        Stdin = LifecycleWriteStream(fromSdk.Writer.AsStream())
        Input = Stdin
        let stream = toSdk.Reader.AsStream()
        ReplyGate = holdReply ? LifecycleReadGate(stream, holdRead) : nil
        Output = stdout ?? ReplyGate ?? stream
        error = stderr ?? MemoryStream(Encoding.UTF8.GetBytes(diagnostics))
        wire = SdkJsonTransport(fromSdk.Reader, toSdk.Writer, FramingKind.ContentLength)
    }

    public func WatchExit(signal SdkChildExitSignal? = nil) Task[SdkObservedExit] {
        if signal != nil {
            exitSignal = signal
            if Exited.Task.IsCompleted { signal.Record() }
        }
        return Exited.Task
    }

    public func ProbeExit() SdkObservedExit? {
        Interlocked.Exchange(ref beforeNextProbe, nil)?.Invoke()
        if let failure = Interlocked.Exchange(ref exitProbeFailure, nil) { throw failure }
        let observed = Volatile.Read(in nativeExit)
        if observed != nil { PublishExit(observed) }
        return observed
    }

    internal func FailNextExitProbe(error Exception) { let _ = Interlocked.Exchange(ref exitProbeFailure, error) }

    internal func BeforeNextExitProbe(action Action) { let _ = Interlocked.Exchange(ref beforeNextProbe, action) }

    public func Kill(force bool) {
        Kills += 1
        Forced = force
        if !survivesKill || Kills > 1 { Exit(force ? 137 : 143) }
    }

    internal func Exit(code int32?, signal bool = true, close bool = true, beforeExitTask Action? = nil, cause Exception? = nil) {
        let observed = SdkObservedExit(code, cause)
        Volatile.Write(ref nativeExit, observed)
        if signal { PublishExit(observed, beforeExitTask) }
        if close { CloseOutput() }
    }

    private func PublishExit(observed SdkObservedExit, beforeExitTask Action? = nil) {
        exitSignal?.Record()
        beforeExitTask?.Invoke()
        let _ = Exited.TrySetResult(observed)
    }

    internal class LifecycleReadGate : Stream {
        private let input Stream
        private let holdRead int32
        private var reads int32
        internal let Held TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        internal init(input Stream, holdRead int32) {
            this.input = input
            this.holdRead = holdRead
        }
        public override prop CanRead bool -> true
        public override prop CanWrite bool -> false
        public override prop CanSeek bool -> false
        public override prop Length int64 -> throw NotSupportedException()
        public override prop Position int64 { get { throw NotSupportedException() } set { throw NotSupportedException() } }
        public override func Flush() { throw NotSupportedException() }
        public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
        public override func SetLength(value int64) { throw NotSupportedException() }
        public override func Read(buffer []uint8, offset int32, count int32) int32 -> throw NotSupportedException()
        public override func Write(buffer []uint8, offset int32, count int32) { throw NotSupportedException() }

        public override func ReadAsync(buffer []uint8, offset int32, count int32, cancellationToken CancellationToken) Task[int32] ->
            ReadAsync(Memory[uint8](buffer, offset, count), cancellationToken).AsTask()

        public override async func ReadAsync(buffer Memory[uint8], cancellationToken CancellationToken) ValueTask[int32] {
            let count = await input.ReadAsync(buffer, cancellationToken)
            reads += 1
            if reads == holdRead {
                let _ = Held.TrySetResult(true)
                let _ = await Release.Task.WaitAsync(cancellationToken)
            }
            return count
        }

        internal class LifecycleWriteStream : Stream {
            private let output Stream
            private var broken int32
            private var writes int32
            internal prop Writes int32 -> Volatile.Read(in writes)

            internal init(output Stream) { this.output = output }
            internal func BreakPipe() { Volatile.Write(ref broken, 1) }
            public override prop CanRead bool -> false
            public override prop CanWrite bool -> true
            public override prop CanSeek bool -> false
            public override prop Length int64 -> throw NotSupportedException()
            public override prop Position int64 { get { throw NotSupportedException() } set { throw NotSupportedException() } }
            public override func Flush() { output.Flush() }
            public override func FlushAsync(token CancellationToken) Task -> output.FlushAsync(token)
            public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
            public override func SetLength(value int64) { throw NotSupportedException() }
            public override func Read(buffer []uint8, offset int32, count int32) int32 -> throw NotSupportedException()
            public override func Write(buffer []uint8, offset int32, count int32) { throw NotSupportedException() }
            public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
                let _ = Interlocked.Increment(ref writes)
                if Volatile.Read(in broken) != 0 { throw IOException("The scripted stdin pipe is broken.") }
                return output.WriteAsync(buffer, token)
            }

            protected override func Dispose(disposing bool) {
                if disposing { output.Dispose() }
                base.Dispose(disposing)
            }
        }

        protected override func Dispose(disposing bool) {
            if disposing { input.Dispose() }
            base.Dispose(disposing)
        }
    }

    internal func CloseOutput() {
        if Interlocked.Exchange(ref outputClosed, 1) == 0 { toSdk.Writer.Complete() }
    }

    public func Dispose() {
        CloseOutput()
        Input.Dispose()
        Output.Dispose()
        Interlocked.Exchange(ref error, nil)?.Dispose()
        let _ = Disposed.TrySetResult(true)
    }

    internal func ReadAsync() ValueTask[JsonElement?] -> wire.ReadAsync(CancellationToken.None)

    internal func ReplyAsync(body string) Task -> SendAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":" + body + "}")

    internal func ErrorAsync(id int32, code int32, data string) Task ->
        SendAsync("{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":$code,\"message\":\"test error\",\"data\":$data}}")

    internal async func SendAsync(message string) Task {
        let _ = await wire.WriteJsonAsync(Encoding.UTF8.GetBytes(message), CancellationToken.None)
    }

    internal async func WriteStdoutAsync(text string) Task {
        let _ = await toSdk.Writer.WriteAsync(Encoding.UTF8.GetBytes(text))
    }

    internal async func SendWireAsync(bytes string, token CancellationToken) Task {
        let _ = await toSdk.Writer.WriteAsync(Encoding.ASCII.GetBytes(bytes), token)
    }
}

internal class LifecycleClock : TimeProvider {
    private let clock ManualTimeProvider = ManualTimeProvider()
    private let watched TimeSpan
    private let watchStderr bool
    private let earlyBy int32
    private var armedCount int32
    internal let Armed TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let BothArmed TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let ThirdArmed TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let StderrArmed TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

    internal init(milliseconds int32, watchStderr bool = false, earlyBy int32 = 0) {
        watched = TimeSpan.FromMilliseconds(milliseconds)
        this.watchStderr = watchStderr
        this.earlyBy = earlyBy
    }
    public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
    public override prop TimestampFrequency int64 -> clock.TimestampFrequency
    public override func GetTimestamp() int64 -> clock.GetTimestamp()
    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let scheduled = dueTime == watched ? dueTime - TimeSpan.FromMilliseconds(earlyBy) : dueTime
        let timer = clock.CreateTimer(callback, state, scheduled, period)
        if dueTime == watched {
            let count = Interlocked.Increment(ref armedCount)
            if count == 1 { let _ = Armed.TrySetResult(true) }
            if count == 2 { let _ = BothArmed.TrySetResult(true) }
            if count == 3 { let _ = ThirdArmed.TrySetResult(true) }
        }
        if watchStderr && dueTime == TimeSpan.FromMilliseconds(SdkTimeouts.StderrDrainMilliseconds) {
            let _ = StderrArmed.TrySetResult(true)
        }
        return timer
    }
    internal func Advance(milliseconds int32) { clock.Advance(TimeSpan.FromMilliseconds(milliseconds)) }
}

internal class StopSession : ISdkStopSession {
    private let disconnect Func[Task]
    internal init(disconnect Func[Task]) { this.disconnect = disconnect }
    public func DisconnectAsync(token CancellationToken) Task -> disconnect.Invoke()
    public func MarkDisconnected() {}
}

internal class ImmediateDetachBackoffClock : TimeProvider {
    private let clock ManualTimeProvider = ManualTimeProvider()

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let timer = clock.CreateTimer(callback, state, dueTime, period)
        if dueTime == TimeSpan.FromMilliseconds(SdkTimeouts.FirstDetachRetryMilliseconds) ||
            dueTime == TimeSpan.FromMilliseconds(SdkTimeouts.SecondDetachRetryMilliseconds) { clock.Advance(dueTime) }
        return timer
    }
}

internal class LifecycleLog : ILogger {
    private let mismatch Action?
    private var mismatches int32
    internal prop Mismatches int32 -> Volatile.Read(in mismatches)
    internal let Logged TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal init(mismatch Action? = nil) { this.mismatch = mismatch }
    public func BeginScope[TState](state TState) IDisposable? -> nil
    public func IsEnabled(level LogLevel) bool -> true
    public func Log[TState](level LogLevel, eventId EventId, state TState, error Exception?, format Func[TState, Exception?, string]) {
        if level == LogLevel.Information && eventId.Name == "SdkContractDigestMismatch" {
            let _ = Interlocked.Increment(ref mismatches)
            let _ = Logged.TrySetResult(true)
            mismatch?.Invoke()
        }
    }
}

internal class SdkPrivateDirectory : IDisposable {
    internal prop Path string { get; }
    internal init() {
        Path = System.IO.Path.Combine(AppContext.BaseDirectory, "sdk-lifecycle-" + Guid.NewGuid().ToString("N"))
        if OperatingSystem.IsWindows() {
            using let user = WindowsIdentity.GetCurrent()
            let security = DirectorySecurity()
            security.SetOwner(user.User!!)
            security.SetAccessRuleProtection(true, false)
            for principal in []SecurityIdentifier{user.User!!, SecurityIdentifier(WellKnownSidType.LocalSystemSid, nil),
                SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, nil)} {
                security.AddAccessRule(FileSystemAccessRule(principal, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow))
            }
            FileSystemAclExtensions.Create(DirectoryInfo(Path), security)
        } else {
            let _ = Directory.CreateDirectory(Path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
        }
    }
    public func Dispose() { Directory.Delete(Path, true) }
}
