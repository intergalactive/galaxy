package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Sdk
import Galaxy.Testing.Common
import System
import System.IO
import System.IO.Pipelines
import System.Net
import System.Net.Sockets
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class SdkTcpTests {
    @Theory
    @InlineData("--host")
    @InlineData("--host=")
    public func OwnedTcpRejectsMissingBindHostValue(arg string) {
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{DataDirectory: AppContext.BaseDirectory,
                Connection: RuntimeConnection.ForTcp(args: []string{arg})})
        })
        Assert.Contains("missing a value for --host", Assert.Single(error.Problems))
    }

    @Fact
    public async func PeerResetDuringOwnedShutdownRpcIsNotAStopError() Task {
        using let data = SdkPrivateDirectory()
        using let listener = Listen()
        let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
        let peer = LifecyclePeer()
        let clock = TcpTestClock()
        let client = OwnedClient(data, peer, clock)
        try {
            let started = client.StartAsync()
            await peer.WriteStdoutAsync("Runtime listening on port $port\n")
            using let accepted = await listener.AcceptSocketAsync()
            using let wire = TcpTestWire(accepted)
            let _ = await wire.ReadAsync()
            await wire.ReplyAsync(1, "{\"ok\":true,\"protocolVersion\":1}")
            await started
            clock.ClearTimers()
            let stopped = client.StopAsync()
            let shutdown = (await wire.ReadAsync())!!
            Assert.Equal("runtime.shutdown", shutdown.GetProperty("method").GetString())
            await clock.ExpectTimer(SdkTimeouts.RuntimeShutdownMilliseconds)
            accepted.LingerState = LingerOption(true, 0)
            accepted.Dispose()
            peer.Exit(0)
            Assert.Empty(await stopped)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData("--host", "::1", "::1")
    @InlineData("--host=::", "--offline", "::1")
    @InlineData("--host=127.0.0.2", "--offline", "127.0.0.2")
    @InlineData("--host=127.0.0.2", "--host=0.0.0.0", "127.0.0.1")
    @InlineData("--host=::ffff:127.0.0.2", "--offline", "127.0.0.2")
    public async func OwnedTcpDialsEffectiveBindHost(first string, second string, expected string) Task {
        using let data = SdkPrivateDirectory()
        using let output = ObservedOutput("Runtime listening on port 1234\n")
        let peer = LifecyclePeer(stdout: output)
        var host string? = nil
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path,
            Connection: RuntimeConnection.ForTcp(args: []string{first, second})}, ManualTimeProvider(),
            spawnTcp: _ -> peer, connectTcp: (_, target, _) -> {
                host = target
                return Task.FromException(SocketException(int32(SocketError.ConnectionRefused)))
            })
        let _ = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        Assert.Equal(expected, host)
    }

    @Theory
    @InlineData("]a", "]aa", "*a")
    @InlineData("a[", "aa[", "a*")
    @InlineData("caller token", "panic", "panic")
    public async func StdoutDiagnosticsCannotRecreateTokenAndPreserveUnmatchedEof(token string, text string,
                                                                           expected string) Task {
        using let output = ObservedOutput(text, chunkSize: 1)
        let readiness = SdkTcpReadiness(output, token, _ -> throw InvalidOperationException())
        await readiness.Completion
        Assert.Equal(expected, readiness.ReadTail())
    }

    @Fact
    public async func BuiltRuntimeAuthenticatesWithGeneratedTokenAndExits() Task {
        using let data = SdkPrivateDirectory()
        let executable = OperatingSystem.IsWindows() ? "galaxy-runtime.exe" : "galaxy-runtime"
        let path = Path.Combine(AppContext.BaseDirectory, executable)
        Assert.True(File.Exists(path), "The built runtime apphost was not copied to the SDK tests: $path")
        let options = GalaxyClientOptions{DataDirectory: data.Path, Connection: RuntimeConnection.ForTcp(path: path,
            args: []string{"--host=::ffff:127.0.0.1"},
            framing: RuntimeFraming.Ndjson)}
        var child SdkStdioChild? = nil
        var port = 0
        let client = GalaxyClient(options, TimeProvider.System,
            spawnTcp: token -> {
                Assert.True(Guid.TryParse(token, out let _))
                child = SdkStdioLaunch.Spawn(ClientConfiguration.Validate(options), nil, tcpToken: token)
                return child
            },
            connectTcp: (socket, host, announcedPort) -> {
                port = announcedPort
                return SdkTcpSocket.Connect(socket, host, port)
            })
        try {
            await client.StartAsync()
            let bad = GalaxyClient(GalaxyClientOptions{Connection: RuntimeConnection.ForUri("http://127.0.0.1:$port",
                connectionToken: "wrong", framing: RuntimeFraming.Ndjson)}, ManualTimeProvider())
            try {
                let error = await Assert.ThrowsAsync[GalaxyRpcException](() -> bad.StartAsync())
                Assert.Equal(-32002, error.Code)
            } finally { await bad.ForceStopAsync() }
            await SdkLifecycleTests.AssertBuiltRuntimeRoundTripAsync(client, data.Path)
            await SdkLifecycleTests.AssertCleanRuntimeStopAsync(client)
            Assert.Equal(0, child!!.ProbeExit()!!.Code)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData("localhost", "Expected an IP address.")
    @InlineData("0.0.0.0", "refusing to bind the plain TCP server to non-loopback host 0.0.0.0:")
    public async func RejectedBindAddressReportsRuntimeStartupError(host string, diagnostic string) Task {
        using let data = SdkPrivateDirectory()
        let executable = OperatingSystem.IsWindows() ? "galaxy-runtime.exe" : "galaxy-runtime"
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data.Path,
            Connection: RuntimeConnection.ForTcp(path: Path.Combine(AppContext.BaseDirectory, executable),
                args: []string{"--host=" + host})})
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        let exit = InterfaceStrings.Format(StringKeys.S16_024, []StringSlot{StringSlot("n", "1")})
        Assert.StartsWith(exit + "\n", error.Message)
        Assert.Contains(diagnostic, error.Message)
    }

    @Fact
    public async func SplitReadinessAfterOneSecondStartsHandshake() Task {
        using let data = SdkPrivateDirectory()
        using let listener = Listen()
        let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
        let peer = LifecyclePeer(holdReply: true, holdRead: 1)
        let clock = TcpTestClock()
        let dialed = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let client = GalaxyClient(Options(data), clock, spawnTcp: _ -> peer,
            connectTcp: (socket, host, target) -> {
                let _ = dialed.TrySetResult(target)
                return SdkTcpSocket.Connect(socket, host, target)
            })
        try {
            let started = client.StartAsync()
            await clock.ExpectTimer(SdkTimeouts.ReadinessLineMilliseconds)
            let delayed = Task.Delay(TimeSpan.FromSeconds(1), clock)
            await clock.ExpectTimer(1000)
            clock.Advance(999)
            Assert.False(delayed.IsCompleted)
            Assert.False(started.IsCompleted)
            clock.Advance(1)
            await delayed
            await peer.WriteStdoutAsync("Not listening on port 1\nRuntime LiStE")
            await peer.ReplyGate!!.Held.Task
            await peer.WriteStdoutAsync("NING ON PORT $port\r\n")
            let _ = peer.ReplyGate!!.Release.TrySetResult(true)
            Assert.Equal(port, await dialed.Task)
            using let accepted = await listener.AcceptSocketAsync()
            using let wire = TcpTestWire(accepted)
            let parameters = (await wire.ReadAsync())!!.GetProperty("params")
            Assert.Equal("caller token", parameters.GetProperty("token").GetString())
            await wire.ReplyAsync(1, "{\"ok\":true,\"protocolVersion\":1}")
            await started
        } finally { await client.ForceStopAsync() }
    }

    @Fact
    public async func MissingReadinessReportsBothTails() Task {
        using let data = SdkPrivateDirectory()
        let stdoutTail = String('o', 8179) + "[redacted]out"
        let stderrTail = String('e', 8179) + "[redacted]err"
        using let output = ObservedOutput("discard" + String('o', 8181) + "caller tokenout")
        using let echo = MemoryStream()
        let peer = LifecyclePeer(diagnostics: "discard" + String('e', 8181) + "caller tokenerr", stdout: output)
        let clock = LifecycleClock(SdkTimeouts.ReadinessLineMilliseconds)
        let stderrCaptured = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let client = GalaxyClient(Options(data), clock, spawnTcp: _ -> peer, stderrEcho: (bytes, _) -> {
            echo.Write(bytes.Span)
            if echo.Length == 17 + 7 + 8181 + "[redacted]err".Length {
                let _ = stderrCaptured.TrySetResult(true)
            }
            return ValueTask.CompletedTask
        })
        let started = client.StartAsync()
        await clock.Armed.Task
        await output.Drained.Task
        await stderrCaptured.Task
        clock.Advance(SdkTimeouts.ReadinessLineMilliseconds - 1)
        Assert.False(started.IsCompleted)
        clock.Advance(1)
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> started)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_025) + "\nstdout:\n" + stdoutTail + "\nstderr:\n" + stderrTail, error.Message)
        Assert.Equal("[galaxy-runtime] discard" + String('e', 8181) + "[redacted]err", Encoding.UTF8.GetString(echo.ToArray()))
        Assert.Equal(1, peer.Kills)
    }

    @Fact
    public async func EarlyExitIncludesStderrAndEchoesEachLine() Task {
        using let data = SdkPrivateDirectory()
        using let echo = MemoryStream()
        using let stderr = ObservedOutput("first diagnostic caller token\npanic", chunkSize: 24)
        let peer = LifecyclePeer(stderr: stderr)
        let clock = LifecycleClock(SdkTimeouts.ReadinessLineMilliseconds, earlyBy: 1)
        let client = GalaxyClient(Options(data), clock, spawnTcp: _ -> peer,
            stderrEcho: (bytes, token) -> echo.WriteAsync(bytes, token))
        let started = client.StartAsync()
        await clock.Armed.Task
        clock.Advance(SdkTimeouts.ReadinessLineMilliseconds - 1)
        // Cross the deadline before the exit task and any of its continuations can run.
        peer.Exit(17, beforeExitTask: () -> clock.Advance(1))
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> started)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_024, []StringSlot{StringSlot("n", "17")}) +
            "\nfirst diagnostic [redacted]\npanic", error.Message)
        Assert.Equal("[galaxy-runtime] first diagnostic [redacted]\n[galaxy-runtime] panic",
            Encoding.UTF8.GetString(echo.ToArray()))
        Assert.Equal(0, peer.Kills)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PendingConnectTimesOut(exitAfterDeadline bool) Task {
        using let data = SdkPrivateDirectory()
        using let listener = Listen()
        let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
        let clock = LifecycleClock(SdkTimeouts.TransportConnectMilliseconds)
        let peer = LifecyclePeer()
        let entered = TaskCompletionSource[Socket](TaskCreationOptions.RunContinuationsAsynchronously)
        let pending = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let client = GalaxyClient(Options(data), clock, spawnTcp: _ -> peer, connectTcp: (socket, _, target) -> {
            Assert.Equal(port, target)
            let _ = entered.TrySetResult(socket)
            if exitAfterDeadline {
                // Both signals arrive before OpenSocketAsync can await the race.
                clock.Advance(SdkTimeouts.TransportConnectMilliseconds)
                peer.Exit(17)
            }
            return pending.Task
        })
        let started = client.StartAsync()
        await peer.WriteStdoutAsync("Runtime listening on port $port\n")
        let socket = await entered.Task
        await clock.Armed.Task
        if !exitAfterDeadline {
            clock.Advance(SdkTimeouts.TransportConnectMilliseconds - 1)
            Assert.False(started.IsCompleted)
            clock.Advance(1)
        }
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> started)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_026), error.Message)
        Assert.True(socket.SafeHandle.IsClosed)
        Assert.Equal(exitAfterDeadline ? 0 : 1, peer.Kills)
        let _ = pending.TrySetCanceled()
    }

    @Theory
    @InlineData(SocketError.ConnectionRefused, 9999)
    @InlineData(SocketError.ConnectionReset, 9999)
    @InlineData(SocketError.ConnectionRefused, 10000)
    public async func DialErrorIsImmediateOnlyBeforeTheCutoff(code SocketError, elapsed int32) Task {
        let clock = LifecycleClock(10000, earlyBy: -1)
        let cause = SocketException(int32(code))
        var dials = 0
        let client = GalaxyClient(GalaxyClientOptions{Connection: RuntimeConnection.ForUri("1234")}, clock,
            connectTcp: (_, _, _) -> {
                dials += 1
                clock.Advance(elapsed)
                return Task.FromException(cause)
            })
        let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
        if elapsed < 10000 {
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_033, []StringSlot{StringSlot("error", cause.Message)}), error.Message)
            Assert.Same(cause, error.InnerException)
        } else {
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_026), error.Message)
            Assert.Null(error.InnerException)
        }
        Assert.Equal(1, dials)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func TcpHandshakeDeadlineIncludesTailsOnlyForAnOwnedChild(owned bool) Task {
        using let data = SdkPrivateDirectory()
        using let listener = Listen()
        let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
        let stdout = String('o', 8192)
        using let output = ObservedOutput("Runtime listening on port $port\n" + stdout)
        let peer = LifecyclePeer(stdout: output, diagnostics: "child stderr")
        let captured = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let clock = TcpTestClock()
        let options = owned ? Options(data) : GalaxyClientOptions{Connection: RuntimeConnection.ForUri("$port")}
        var clientSocket Socket? = nil
        let client = GalaxyClient(options, clock, spawnTcp: _ -> peer,
            connectTcp: (socket, host, announcedPort) -> {
                clientSocket = socket
                return SdkTcpSocket.Connect(socket, host, announcedPort)
            },
            stderrEcho: (_, _) -> {
                let _ = captured.TrySetResult(true)
                return ValueTask.CompletedTask
            })
        try {
            let started = client.StartAsync()
            using let accepted = await listener.AcceptSocketAsync()
            using let wire = TcpTestWire(accepted)
            let _ = await wire.ReadAsync()
            if owned {
                await output.Drained.Task
                await captured.Task
            }
            clock.Advance(29999)
            Assert.False(started.IsCompleted)
            clock.Advance(1)
            let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> started)
            let message = InterfaceStrings.Format(StringKeys.S16_025)
            Assert.Equal(owned ? message + "\nstdout:\n" + stdout + "\nstderr:\nchild stderr" : message, error.Message)
            Assert.True(clientSocket!!.SafeHandle.IsClosed)
            Assert.Equal(owned ? 1 : 0, peer.Kills)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func UriStopHalfClosesAndTreatsResetOrTimeoutAsConnectionLoss(reset bool) Task {
        using let listener = Listen()
        let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
        let clock = TcpTestClock()
        let client = GalaxyClient(GalaxyClientOptions{Connection: RuntimeConnection.ForUri("$port")}, clock)
        try {
            let started = client.StartAsync()
            using let accepted = await listener.AcceptSocketAsync()
            using let wire = TcpTestWire(accepted)
            let request = (await wire.ReadAsync())!!
            Assert.Equal("connect", request.GetProperty("method").GetString())
            Assert.False(request.GetProperty("params").TryGetProperty("token", out let _))
            await wire.ReplyAsync(1, "{\"ok\":true,\"protocolVersion\":1}")
            await started
            clock.ClearTimers()
            let stopped = client.StopAsync()
            Assert.Null(await wire.ReadAsync())
            await clock.ExpectTimer(SdkTimeouts.SocketCloseMilliseconds)
            if reset {
                accepted.LingerState = LingerOption(true, 0)
                accepted.Dispose()
            } else {
                let _ = await accepted.SendAsync(ArraySegment[uint8]([]uint8{65}), SocketFlags.None)
                clock.Advance(SdkTimeouts.SocketCloseMilliseconds - 1)
                Assert.False(stopped.IsCompleted)
                clock.Advance(1)
            }
            Assert.Empty(await stopped)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OwnedChildOutlivingExitBudgetIsTerminated(survivesKill bool) Task {
        using let data = SdkPrivateDirectory()
        using let listener = Listen()
        let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
        let peer = LifecyclePeer(survivesKill: survivesKill)
        let clock = TcpTestClock()
        let client = OwnedClient(data, peer, clock)
        try {
            let started = client.StartAsync()
            await clock.ExpectTimer(SdkTimeouts.ReadinessLineMilliseconds)
            await peer.WriteStdoutAsync("Runtime listening on port $port\n")
            using let accepted = await listener.AcceptSocketAsync()
            using let wire = TcpTestWire(accepted)
            let _ = await wire.ReadAsync()
            await wire.ReplyAsync(1, "{\"ok\":true,\"protocolVersion\":1}")
            await started
            clock.ClearTimers()
            let stopped = client.StopAsync()
            let shutdown = (await wire.ReadAsync())!!
            Assert.Equal("runtime.shutdown", shutdown.GetProperty("method").GetString())
            await wire.ReplyAsync(2, "{\"ok\":true}")
            Assert.Null(await wire.ReadAsync())
            await clock.ExpectTimer(SdkTimeouts.RuntimeShutdownMilliseconds)
            await clock.ExpectTimer(SdkTimeouts.SocketCloseMilliseconds)
            accepted.Shutdown(SocketShutdown.Send)
            await clock.ExpectTimer(SdkTimeouts.ProcessExitMilliseconds)
            clock.Advance(SdkTimeouts.ProcessExitMilliseconds - 1)
            Assert.Equal(0, peer.Kills)
            clock.Advance(1)
            if survivesKill {
                await clock.ExpectTimer(SdkTimeouts.KilledProcessExitMilliseconds)
                Assert.Equal(1, peer.Kills)
                Assert.False(stopped.IsCompleted)
                clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
                Assert.IsType[TimeoutException](Assert.Single(await stopped))
                let error = await Assert.ThrowsAsync[GalaxyStartupException](() -> client.StartAsync())
                Assert.Equal(InterfaceStrings.Format(StringKeys.S16_034), error.Message)
                Assert.Empty(await client.StopAsync())
                Assert.Equal(143, (await peer.Exited.Task).Code)
                Assert.Equal(2, peer.Kills)
            } else {
                Assert.Empty(await stopped)
                Assert.Equal(143, (await peer.Exited.Task).Code)
                Assert.Equal(1, peer.Kills)
            }
            Assert.False(peer.Forced)
        } finally { await client.ForceStopAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ForceStopEscalatesDuringSocketCloseWait(owned bool) Task {
        using let data = SdkPrivateDirectory()
        using let listener = Listen()
        using let deadline = CancellationTokenSource(TestWatchdog.Timeout)
        let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
        let peer = LifecyclePeer(survivesKill: true)
        let clock = TcpTestClock()
        var spawns = 0
        var clientSocket Socket? = nil
        let options = owned ? Options(data) : GalaxyClientOptions{Connection: RuntimeConnection.ForUri("$port")}
        let client = GalaxyClient(options, clock,
            spawnTcp: _ -> {
                spawns += 1
                return peer
            },
            connectTcp: (socket, host, target) -> {
                clientSocket = socket
                return SdkTcpSocket.Connect(socket, host, target)
            })
        try {
            let started = client.StartAsync()
            if owned {
                await clock.ExpectTimer(SdkTimeouts.ReadinessLineMilliseconds).WaitAsync(deadline.Token)
                await peer.WriteStdoutAsync("Runtime listening on port $port\n")
            }
            using let accepted = await listener.AcceptSocketAsync(deadline.Token)
            using let wire = TcpTestWire(accepted)
            let _ = await wire.ReadAsync().AsTask().WaitAsync(deadline.Token)
            await wire.ReplyAsync(1, "{\"ok\":true,\"protocolVersion\":1}")
            await started.WaitAsync(deadline.Token)
            clock.ClearTimers()
            let stopped = client.StopAsync()
            if owned {
                let shutdown = (await wire.ReadAsync().AsTask().WaitAsync(deadline.Token))!!
                Assert.Equal("runtime.shutdown", shutdown.GetProperty("method").GetString())
                await wire.ReplyAsync(2, "{\"ok\":true}")
            }
            Assert.Null(await wire.ReadAsync().AsTask().WaitAsync(deadline.Token))
            if owned { await clock.ExpectTimer(SdkTimeouts.RuntimeShutdownMilliseconds).WaitAsync(deadline.Token) }
            await clock.ExpectTimer(SdkTimeouts.SocketCloseMilliseconds).WaitAsync(deadline.Token)
            let connected = clientSocket!!
            Assert.False(connected.SafeHandle.IsClosed)

            let joined = client.StopAsync()
            Assert.False(joined.IsCompleted)
            // The clock never advances before the escalated teardown reaches its hard-termination wait.
            let force = client.ForceStopAsync()
            if owned {
                await clock.ExpectTimer(SdkTimeouts.KilledProcessExitMilliseconds).WaitAsync(deadline.Token)
                let late = client.StopAsync()
                Assert.True(connected.SafeHandle.IsClosed)
                Assert.Equal(1, peer.Kills)
                Assert.True(peer.Forced)
                Assert.False(stopped.IsCompleted)
                Assert.False(joined.IsCompleted)
                Assert.False(late.IsCompleted)
                Assert.False(force.IsCompleted)
                clock.Advance(SdkTimeouts.KilledProcessExitMilliseconds)
                let errors = await stopped.WaitAsync(deadline.Token)
                let error = Assert.IsType[TimeoutException](Assert.Single(errors))
                Assert.Same(errors, await joined.WaitAsync(deadline.Token))
                Assert.Same(errors, await late.WaitAsync(deadline.Token))
                Assert.Same(error, await Assert.ThrowsAsync[TimeoutException](() -> force.WaitAsync(deadline.Token)))
                Assert.Equal(1, peer.Kills)
            } else {
                await force.WaitAsync(deadline.Token)
                let errors = await stopped.WaitAsync(deadline.Token)
                Assert.Empty(errors)
                Assert.Same(errors, await joined.WaitAsync(deadline.Token))
                Assert.True(connected.SafeHandle.IsClosed)
                Assert.Equal(0, spawns)
                Assert.Equal(0, peer.Kills)
            }
        } finally {
            // Bound cleanup so a regression that leaves the wait pending fails instead of hanging.
            using let cleanup = CancellationTokenSource(TestWatchdog.Timeout)
            await client.ForceStopAsync(cleanup.Token)
        }
    }

    private func OwnedClient(data SdkPrivateDirectory, peer LifecyclePeer, clock TimeProvider) GalaxyClient ->
        GalaxyClient(Options(data), clock, spawnTcp: token -> {
            Assert.Equal("caller token", token)
            return peer
        })

    private func Options(data SdkPrivateDirectory) GalaxyClientOptions ->
        GalaxyClientOptions{DataDirectory: data.Path, Connection: RuntimeConnection.ForTcp(connectionToken: "caller token")}

    private func Listen() TcpListener {
        let listener = TcpListener(IPAddress.Loopback, 0)
        listener.Start()
        return listener
    }
}

internal class TcpTestWire : IDisposable {
    private let stream NetworkStream
    private let wire SdkJsonTransport

    internal init(socket Socket) {
        stream = NetworkStream(socket, ownsSocket: false)
        wire = SdkJsonTransport(PipeReader.Create(stream), PipeWriter.Create(stream), FramingKind.ContentLength)
    }
    internal func ReadAsync() ValueTask[JsonElement?] -> wire.ReadAsync(CancellationToken.None)

    internal async func ReplyAsync(id int32, result string) Task {
        let _ = await wire.WriteJsonAsync(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":" + result + "}"), CancellationToken.None)
    }

    public func Dispose() { stream.Dispose() }
}

internal class TcpTestClock : TimeProvider {
    private let clock ManualTimeProvider = ManualTimeProvider()
    private let timers Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()
    public override prop TimestampFrequency int64 -> clock.TimestampFrequency
    public override func GetTimestamp() int64 -> clock.GetTimestamp()
    public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let timer = clock.CreateTimer(callback, state, dueTime, period)
        let _ = timers.Writer.TryWrite(dueTime)
        return timer
    }
    internal async func ExpectTimer(milliseconds int32) Task {
        Assert.Equal(TimeSpan.FromMilliseconds(milliseconds), await timers.Reader.ReadAsync())
    }
    internal func ClearTimers() { while timers.Reader.TryRead(out let _) { } }
    internal func Advance(milliseconds int32) { clock.Advance(TimeSpan.FromMilliseconds(milliseconds)) }
}

internal class ObservedOutput : MemoryStream {
    private let chunkSize int32
    internal let Drained TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal init(text string, chunkSize int32 = 8192) : base(Encoding.UTF8.GetBytes(text)) {
        this.chunkSize = chunkSize
    }

    public override func ReadAsync(buffer []uint8, offset int32, count int32, cancellationToken CancellationToken) Task[int32] {
        let read = Read(buffer, offset, Math.Min(count, chunkSize))
        if read == 0 { let _ = Drained.TrySetResult(true) }
        return Task.FromResult(read)
    }
}
