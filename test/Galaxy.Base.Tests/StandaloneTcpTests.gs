package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Host
import Galaxy.Testing.Common
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Net
import System.Net.Sockets
import System.Reflection
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class StandaloneTcpTests {
    @Fact
    public async func ReadinessTransportParityAndShutdownWithTwoClients() Task {
        using let dir = TestTempDirectory("tcp-parity")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let stdio = await StdioChild.StartAsync([]string{"--data-dir", data}, observe: true)
        let ping = await stdio.RequestAsync(1, "ping")
        let status = await stdio.RequestAsync(2, "status.get")
        stdio.CloseInput()
        await stdio.AssertExitAsync(0, "")

        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port", "0", "--host=::ffff:127.0.0.1",
            "--test-wrapper-fault=tcp-split"}, observe: true, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        using let first = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await tcp.ExpectStageAsync("tcp-opened")
        Assert.Equal[uint8](ping, await first.RequestAsync(1, "ping"))
        Assert.Equal[uint8](status, await first.RequestAsync(2, "status.get"))
        using let second = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await tcp.ExpectStageAsync("tcp-opened")
        await AssertShutdownAsync(first)
        await tcp.AssertExitAsync(0, "")
        Assert.Null(await tcp.ReadStdoutLineAsync())
    }

    @Fact
    public async func TokenAdmissionIsPerConnectionAndDisconnectDoesNotStopServer() Task {
        using let dir = TestTempDirectory("tcp-auth")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--framing=ndjson",
            "--test-wrapper-watch-signal"}, observe: true, connectionToken: "tcp-secret")
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("token-removed")
        await tcp.ExpectStageAsync("tcp-ready")
        using let first = await TcpPeer.ConnectAsync(port, tcp.Watchdog, FramingKind.Ndjson)
        await tcp.ExpectStageAsync("tcp-opened")
        let wrong = await first.ExchangeAsync(1, "connect", "{\"token\":\"wrong\",\"experimental\":true}")
        Assert.Equal(-32002, wrong.GetProperty("error").GetProperty("code").GetInt32())
        Assert.Equal(InterfaceStrings.Format("S02-006"), wrong.GetProperty("error").GetProperty("message").GetString())
        await VerifyAuthAsync(first)
        using let second = await TcpPeer.ConnectAsync(port, tcp.Watchdog, FramingKind.Ndjson)
        await tcp.ExpectStageAsync("tcp-opened")
        let blocked = await second.ExchangeAsync(1, "ping")
        Assert.Equal(-32001, blocked.GetProperty("error").GetProperty("code").GetInt32())
        first.CompleteInput()
        await first.AssertNoBytesAsync()
        await VerifyAuthAsync(second)
        tcp.RequestSignal()
        await tcp.AssertExitAsync(0, "")
        Assert.Null(await tcp.ReadStdoutLineAsync())
    }

    @Fact
    public async func StartupDiagnosticsAreExactWithoutStdout() Task {
        using let dir = TestTempDirectory("tcp-startup")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let refusal = "refusing to bind the plain TCP server to non-loopback host 0.0.0.0: plain TCP has no TLS; bind a loopback address such as 127.0.0.1, or use --ws-port with --tls-cert and --tls-key"
        let rows = []([]string, string, string){
            ([]string{"--port", "70000"}, "S01-004", "invalid port '70000'; expected an integer from 0 through 65535"),
            ([]string{"--stdio", "--port", "1"}, "S01-005", "--stdio cannot be combined with --port"),
            ([]string{"--host", "127.0.0.1"}, "S01-006", "--host requires --port or --ws-port"),
            ([]string{"--port=0", "--host=0.0.0.0"}, "S01-015", refusal),
            ([]string{"--port=0", "--test-wrapper-fault=tcp-inspect"}, "S01-014",
                "failed to inspect the bound TCP port: injected tcp-inspect failure"),
            ([]string{"--port=0", "--test-wrapper-fault=tcp-configure"}, "S01-016",
                "failed to configure the TCP listener: injected tcp-configure failure")
        }
        for batch in rows.Chunk(2) {
            await Task.WhenAll(batch.Select(row -> AssertIsolatedStartupFailureAsync(row.Item1, row.Item2, row.Item3)))
        }

        using let blocker = Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)
        if OperatingSystem.IsWindows() { blocker.ExclusiveAddressUse = true }
        blocker.Bind(IPEndPoint(IPAddress.Loopback, 0))
        blocker.Listen(1)
        let endpoint = (blocker.LocalEndPoint as IPEndPoint)!!
        using let duplicate = Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)
        if OperatingSystem.IsWindows() { duplicate.ExclusiveAddressUse = true }
        let reason = Assert.Throws[SocketException](() -> duplicate.Bind(endpoint)).Message
        let port = endpoint.Port.ToString(CultureInfo.InvariantCulture)
        await AssertStartupFailureAsync(data, []string{"--port=" + port}, "S01-013",
            "failed to bind TCP server at 127.0.0.1:$port: " + LaunchDiagnostic.Escape(reason))
        // The occupied port proves the policy is checked before binding.
        await AssertStartupFailureAsync(data, []string{"--port=" + port, "--host=0.0.0.0"}, "S01-015", refusal,
            token: "tcp-secret")
    }

    @Fact
    public async func OpenReadAndZeroWriteFailuresAreNonFatal() Task {
        using let dir = TestTempDirectory("tcp-peer-faults")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=tcp-peer-faults"},
            drainStderr: false, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        using let rejected = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await rejected.AssertNoBytesAsync()
        await tcp.AssertDiagnosticLineAsync("S01-023", "rejected TCP connection: injected open failure")
        using let broken = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await broken.AssertNoBytesAsync()
        await tcp.AssertDiagnosticLineAsync("S01-024", "TCP connection ended with an error: injected read failure")
        using let zero = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await zero.SendAsync(1, "ping")
        await zero.AssertNoBytesAsync()
        await tcp.AssertDiagnosticLineAsync("S01-024", "TCP connection ended with an error: The socket accepted zero bytes.")
        using let working = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await AssertShutdownAsync(working)
        await tcp.AssertExitAsync(0, "")
    }

    @Fact
    public async func ResetAfterRejectedAuthenticationEndsOnlyThatPeerWithoutDiagnostics() Task {
        using let dir = TestTempDirectory("tcp-peer-reset")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=tcp-peer-reset"},
            observe: true, drainStderr: false, connectionToken: "tcp-secret")
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        using let refused = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        let reply = await refused.ExchangeAsync(1, "connect", "{\"token\":\"wrong\"}")
        Assert.Equal(-32002, reply.GetProperty("error").GetProperty("code").GetInt32())
        refused.Reset()
        await tcp.ExpectStageAsync("tcp-disconnected")

        // A later diagnostic fences the reporter's queue before we shut down.
        using let marker = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await marker.AssertNoBytesAsync()
        await tcp.AssertDiagnosticLineAsync("S01-023", "rejected TCP connection: injected open failure")

        using let working = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await VerifyAuthAsync(working)
        await AssertShutdownAsync(working)
        await tcp.AssertExitAsync(0, "")
    }

    @OsFact(TestOs.Linux, "Uses Linux pipe readiness to fill stderr without reading it.")
    public async func FullStderrDoesNotHoldPeerOrSignalShutdown() Task {
        using let dir = TestTempDirectory("tcp-full-stderr")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=tcp-full-stderr"},
            observe: true, drainStderr: false, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        using let broken = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await tcp.ExpectStageAsync("tcp-stderr-full")
        await broken.AssertNoBytesAsync()
        using let working = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await AssertPongAsync(working, 1)
        tcp.RequestSignal()
        await tcp.AssertExitCodeAsync(0)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FatalFramingReportsOnlyDiscardedFinalFramesWithoutStoppingOtherPeers(blockedPastDeadline bool) Task {
        using let dir = TestTempDirectory("tcp-fatal-blocked")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=blocked-output"},
            observe: true, drainStderr: false, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        using let first = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await first.SendAsync(1, "ping")
        await tcp.ExpectStageAsync("output-blocked")
        using let other = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await AssertPongAsync(other, 1)

        await first.SendWireAsync("Content-Length: abc\r\n\r\n")
        // The send simulates backpressure; the fatal checkpoint confirms the flush deadline is armed.
        await tcp.ExpectStageAsync("input-ended")
        if blockedPastDeadline { await tcp.AdvanceAsync(Limits.ParseErrorAndPostShutdownFlushTimeout) }
        tcp.ReleaseObserverCheckpoint()
        tcp.ReleaseObserverCheckpoint()

        let pong = Assert.IsType[Frame](await first.ReadNextAsync())
        Assert.Equal(1, JsonElement.Parse(pong.Body.Span).GetProperty("id").GetInt32())
        if blockedPastDeadline {
            await tcp.AssertDiagnosticLineAsync("S01-024", "TCP connection ended with an error: The final framing error frame was not flushed.")
        } else {
            let frame = Assert.IsType[Frame](await first.ReadNextAsync())
            Assert.Equal(-32700, JsonElement.Parse(frame.Body.Span).GetProperty("error").GetProperty("code").GetInt32())
        }
        Assert.IsType[EndOfStream](await first.ReadNextAsync())
        await AssertPongAsync(other, 2)
        await ShutdownAndExitAsync(tcp, other)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ListenerFailureEndsServer(hungHost bool) Task {
        using let dir = TestTempDirectory("tcp-accept")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let fault = if hungHost { "hung-host-after-tcp-accept" } else { "tcp-accept" }
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=" + fault},
            observe: hungHost, connectionToken: nil)
        let _ = await ReadyAsync(tcp)
        if hungHost {
            await tcp.ExpectStageAsync("tcp-ready")
            await tcp.ExpectStageAsync("host-shutdown")
            await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(4999))
            Assert.False(tcp.HasExited)
            await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(1))
            await tcp.AssertDiagnosticAsync("S01-011",
                "runtime shutdown failed: server_shutdown_succeeded=true, host_shutdown_succeeded=false")
            let _ = Assert.Single(Directory.GetDirectories(data, "tmp-*"))
        } else {
            await tcp.AssertDiagnosticAsync("S01-020", "transport I/O failed: injected tcp-accept failure")
        }
        Assert.Null(await tcp.ReadStdoutLineAsync())
    }

    @OsTheory(TestOs.Linux, "Uses Linux pipe readiness to fill stderr without reading it.")
    @InlineData(false)
    @InlineData(true)
    public async func FatalDiagnosticHandoffIsBoundedWhenStderrIsFull(full bool) Task {
        using let dir = TestTempDirectory("tcp-fatal-full-stderr")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let fault = if full { "tcp-accept-full-stderr" } else { "tcp-accept" }
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=" + fault},
            observe: true, drainStderr: !full, connectionToken: nil)
        let _ = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        if !full {
            // Writable stderr receives the line without any time passing on the runtime clock.
            await tcp.AssertDiagnosticAsync("S01-020", "transport I/O failed: injected tcp-accept failure")
            return
        }
        await tcp.ExpectStageAsync("tcp-stderr-full")
        await tcp.ExpectStageAsync("shutdown-diagnostic")
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(4999))
        Assert.False(tcp.HasExited)
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await tcp.AssertExitCodeAsync(1)
    }

    @Fact
    public async func BrokenReadinessStdoutClosesListenerBeforeExit() Task {
        using let dir = TestTempDirectory("tcp-broken-stdout")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=tcp-broken-stdout"},
            observe: true, drainStderr: false, connectionToken: nil)
        let port = int32.Parse(await tcp.ReadStageValueAsync("tcp-before-readiness"), CultureInfo.InvariantCulture)
        tcp.CloseOutput()
        tcp.ReleaseObserverCheckpoint()

        await tcp.ExpectStageAsync("tcp-before-host-finalize")
        Assert.False(tcp.HasExited)
        using let refused = TcpClient()
        let error = await Assert.ThrowsAsync[SocketException](async () -> {
            await refused.ConnectAsync(IPAddress.Loopback, port, tcp.Watchdog)
        })
        Assert.Equal(SocketError.ConnectionRefused, error.SocketErrorCode)
        tcp.ReleaseObserverCheckpoint()

        let prefix = "galaxy-runtime: " + InterfaceStrings.Format("S01-020", []StringSlot{StringSlot("error", "")})
        let diagnostic = Assert.IsType[string](await tcp.ReadStderrLineAsync())
        Assert.StartsWith(prefix, diagnostic, StringComparison.Ordinal)
        Assert.True(diagnostic.Length > prefix.Length)
        await tcp.AssertExitAsync(1, "")
    }

    @Fact
    public async func Connection129IsClosedWithoutBytes() Task {
        using let dir = TestTempDirectory("tcp-cap")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0"}, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        let clients = List[TcpPeer]()
        let elapsed = Stopwatch.StartNew()
        try {
            // Each phase gets a fresh watchdog budget, so the bound scales with the work and a stall still fails.
            for var first = 0; first < CapacityConnections; first += CapacityBatch {
                let connects = Enumerable.Range(0, CapacityBatch).Select(_ -> TcpPeer.ConnectAsync(port, tcp.Watchdog)).ToArray()
                try {
                    await CapacityPhaseAsync(tcp, elapsed, "connect", first, clients.Count, connects.Cast[Task]().ToArray())
                } finally {
                    KeepConnected(connects, clients)
                }
                // Confirm admission on each socket, not on the shared test observer stream.
                let batch = clients.GetRange(first, CapacityBatch)
                await CapacityPhaseAsync(tcp, elapsed, "pong", first, first,
                    batch.Select(peer -> AssertPongAsync(peer, 1)).ToArray())
            }
            let extraConnect = TcpPeer.ConnectAsync(port, tcp.Watchdog)
            try {
                await CapacityPhaseAsync(tcp, elapsed, "connect", CapacityConnections, clients.Count, []Task{extraConnect})
            } finally {
                KeepConnected([]Task[TcpPeer]{extraConnect}, clients)
            }
            await CapacityPhaseAsync(tcp, elapsed, "close without bytes", CapacityConnections, CapacityConnections,
                []Task{clients[CapacityConnections].AssertNoBytesAsync()})
            await CapacityPhaseAsync(tcp, elapsed, "shutdown and exit", 0, CapacityConnections,
                []Task{ShutdownAndExitAsync(tcp, clients[0])})
        } finally {
            for peer in clients { peer.Dispose() }
        }
    }

    private const CapacityConnections int32 = 128
    private const CapacityBatch int32 = 16

    // Bounds one phase of the capacity test by a fresh watchdog budget and names its unfinished connections.
    private async func CapacityPhaseAsync(tcp StdioChild, elapsed Stopwatch, phase string, first int32, admitted int32,
                                          work []Task) Task {
        tcp.RenewWatchdog()
        let started = elapsed.Elapsed
        try {
            await Task.WhenAll(work)
        } catch (error Exception) {
            let pending = Enumerable.Range(0, work.Length).Where(i -> !work[i].IsCompletedSuccessfully)
                .Select(i -> (first + i).ToString(CultureInfo.InvariantCulture))
            let phaseMs = (elapsed.Elapsed - started).TotalMilliseconds.ToString("F0", CultureInfo.InvariantCulture)
            let totalMs = elapsed.Elapsed.TotalMilliseconds.ToString("F0", CultureInfo.InvariantCulture)
            let message = "Capacity phase '$phase' did not complete for connection indexes ${string.Join(", ", pending)} " +
                "after $phaseMs ms of its ${TestLiveness.Watchdog.TotalSeconds} s budget; $admitted of " +
                "$CapacityConnections connections were admitted before it; $totalMs ms since the fill began."
            if error is OperationCanceledException { throw TimeoutException(message, error) }
            throw InvalidOperationException(message, error)
        }
    }

    private func KeepConnected(connects []Task[TcpPeer], clients List[TcpPeer]) {
        for connect in connects {
            if connect.IsCompletedSuccessfully { clients.Add(connect.Result) }
            else {
                // A late connection after a failed phase must not outlive the test.
                let _ = connect.ContinueWith(_ -> { if connect.IsCompletedSuccessfully { connect.Result.Dispose() } }, TaskScheduler.Default)
            }
        }
    }

    private async func ShutdownAndExitAsync(tcp StdioChild, peer TcpPeer) Task {
        await AssertShutdownAsync(peer)
        await tcp.AssertExitAsync(0, "")
    }

    @Fact
    public async func StalledPeerIsDroppedAtWriteDeadlineWhileOtherPeerContinues() Task {
        using let dir = TestTempDirectory("tcp-write-deadline")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=tcp-write-stall"},
            observe: true, drainStderr: false, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        using let stalled = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await tcp.ExpectStageAsync("tcp-opened")
        await stalled.SendAsync(1, "ping")
        await tcp.ExpectStageAsync("tcp-send-pending")
        using let other = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        let diagnostic = tcp.AssertDiagnosticLineAsync("S01-024",
            "TCP connection ended with an error: The write exceeded its 15-second deadline.")
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(14999))
        await AssertPongAsync(other, 1)
        Assert.False(diagnostic.IsCompleted)
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await diagnostic
        await stalled.AssertNoBytesAsync()
        await AssertPongAsync(other, 2)
        await AssertShutdownAsync(other)
        await tcp.AssertExitAsync(0, "")
    }

    @Fact
    public async func FatalFramingDuringStalledWriteReportsOnlyTheWriteDeadline() Task {
        using let dir = TestTempDirectory("tcp-fatal-write-stall")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=tcp-write-stall"},
            observe: true, drainStderr: false, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        using let stalled = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await stalled.SendAsync(1, "ping")
        await tcp.ExpectStageAsync("tcp-send-pending")
        await stalled.SendWireAsync("Content-Length: abc\r\n\r\n")
        await tcp.ExpectStageAsync("input-ended")
        let flushBudget = Limits.ParseErrorAndPostShutdownFlushTimeout
        await tcp.AdvanceAsync(flushBudget)
        await tcp.AdvanceAsync(TimeSpan.FromSeconds(15) - flushBudget)

        await stalled.AssertNoBytesAsync()
        await tcp.AssertDiagnosticLineAsync("S01-024",
            "TCP connection ended with an error: The write exceeded its 15-second deadline.")
        using let other = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await AssertPongAsync(other, 1)
        await ShutdownAndExitAsync(tcp, other)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DrainTimeoutRetiresTcpPeerOnlyAfterWriterQuiesces(retireBeforeQuiescence bool) Task {
        let watchdog = TestWatchdog.Timeout
        let clock = TcpDrainClock()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        let runtime = StandaloneRuntime(process, clock, TextWriter.Null)
        using let signals = ProcessSignals(clock, boundedClose: false)
        let shutdown = StandaloneShutdown(runtime, clock, ShutdownReply(), signals)
        let sink = HeldTcpSink()
        let id = runtime.TcpConnectionOpenTracked(engine.ServerId, FramingKind.ContentLength, sink, () -> {})
        let writer = process.FindConnection(id)!!.RequestOutput
        let field = typeof(ProcessScope).GetField("managed", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let managed = (field.GetValue(process) as ConcurrentDictionary[uint32, ManagedConnection])!!
        let quiesced = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let observeQuiescence Action = quiesced.SetResult
        managed[id].OnTcpQuiesced(observeQuiescence)

        try {
            Assert.True(writer.TryEnqueue(Encoding.UTF8.GetBytes("{}")))
            await sink.Entered.Task.WaitAsync(watchdog)
            runtime.ConnectionCompleteInput(id)
            let draining = clock.TrackDrain(shutdown, id)
            await clock.AdvanceToDrainDeadlineAsync(draining, TimeSpan.FromSeconds(30), watchdog)
            Assert.False(await draining.WaitAsync(watchdog))
            Assert.False(writer.Completion.IsCompleted)
            Assert.True(managed.ContainsKey(id))

            if retireBeforeQuiescence {
                runtime.RetireTcpConnection(id)
                Assert.True(managed.ContainsKey(id))
            }
            Assert.False(quiesced.Task.IsCompleted, "The writer is still held in the sink.")
            sink.Release.SetResult()
            await quiesced.Task.WaitAsync(watchdog)
            // Quiescence can be reported before the owning scope publishes task completion.
            await writer.Completion.WaitAsync(watchdog)
            if !retireBeforeQuiescence {
                Assert.True(managed.ContainsKey(id))
                runtime.RetireTcpConnection(id)
                Assert.False(managed.ContainsKey(id))
            } else {
                // The pre-quiescence registration runs on a separate continuation.
                using let deadline = CancellationTokenSource(watchdog)
                for managed.ContainsKey(id) {
                    deadline.Token.ThrowIfCancellationRequested()
                    await Task.Yield()
                }
            }
        } finally {
            let _ = sink.Release.TrySetResult()
        }
    }

    @Fact
    public async func SignalBoundsHungHostFinalization() Task {
        using let dir = TestTempDirectory("tcp-signal-host-timeout")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-watch-signal",
            "--test-wrapper-fault=hung-host"}, observe: true, connectionToken: nil)
        let _ = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        tcp.RequestSignal()
        await tcp.ExpectStageAsync("host-shutdown")
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(4999))
        Assert.False(tcp.HasExited)
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await tcp.AssertDiagnosticAsync("S01-011",
            "runtime shutdown failed: server_shutdown_succeeded=true, host_shutdown_succeeded=false")
    }

    @Fact
    public async func FlushedShutdownClosesListenerAndBoundsHungHostFinalization() Task {
        using let dir = TestTempDirectory("tcp-hung-host")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let tcp = await StdioChild.StartAsync([]string{"--data-dir", data, "--port=0", "--test-wrapper-fault=hung-host"},
            observe: true, drainStderr: false, connectionToken: nil)
        let port = await ReadyAsync(tcp)
        await tcp.ExpectStageAsync("tcp-ready")
        using let first = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        using let second = await TcpPeer.ConnectAsync(port, tcp.Watchdog)
        await AssertPongAsync(second, 1)
        await AssertShutdownAsync(first)
        await tcp.ExpectStageAsync("tcp-listener-closed")
        using let refused = TcpClient()
        let error = await Assert.ThrowsAsync[SocketException](async () -> {
            await refused.ConnectAsync(IPAddress.Loopback, port, tcp.Watchdog)
        })
        Assert.Equal(SocketError.ConnectionRefused, error.SocketErrorCode)
        await tcp.ExpectStageAsync("host-shutdown")
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(4899))
        Assert.False(tcp.HasExited)
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await tcp.AssertDiagnosticLineAsync("S01-011",
            "runtime shutdown failed: server_shutdown_succeeded=true, host_shutdown_succeeded=false")
        Assert.False(tcp.HasExited)
        await tcp.AdvanceAsync(TimeSpan.FromMilliseconds(100))
        await tcp.AssertExitAsync(1, "")
    }

    private class HeldTcpSink : IOutboundFrameSink {
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            Entered.SetResult()
            // The test's finally releases the sink even if a watchdog expires.
            return ValueTask(Release.Task)
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask
    }

    private class TcpDrainClock : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider()
        private let inDrain AsyncLocal[bool] = AsyncLocal[bool]()
        private let armed Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()

        internal func TrackDrain(shutdown StandaloneShutdown, id uint32) Task[bool] {
            inDrain.Value = true
            try { return shutdown.DrainAsync(id) }
            finally { inDrain.Value = false }
        }

        internal async func AdvanceToDrainDeadlineAsync(draining Task[bool], budget TimeSpan, watchdog TimeSpan) Task {
            using let deadline = CancellationTokenSource(watchdog)
            var remaining = budget
            for {
                let next = armed.Reader.ReadAsync(deadline.Token).AsTask()
                let _ = await Task.WhenAny(next, draining).WaitAsync(deadline.Token)
                Assert.False(draining.IsCompleted, "Drain completed before its deadline.")
                let due = await next
                if due >= remaining {
                    let lastStep = TimeSpan.FromTicks(1)
                    clock.Advance(remaining - lastStep)
                    Assert.False(draining.IsCompleted, "Drain completed before its deadline.")
                    clock.Advance(lastStep)
                    return
                }
                clock.Advance(due)
                remaining -= due
            }
        }

        public override func GetTimestamp() int64 -> clock.GetTimestamp()
        public override prop TimestampFrequency int64 { get -> clock.TimestampFrequency }
        public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = clock.CreateTimer(callback, state, dueTime, period)
            // Ignore timers from the transport teardown and other engine work.
            if inDrain.Value && dueTime > TimeSpan.Zero { let _ = armed.Writer.TryWrite(dueTime) }
            return timer
        }
    }

    private async func ReadyAsync(tcp StdioChild) Task[int32] {
        let line = await tcp.ReadStdoutLineAsync()
        Assert.NotNull(line)
        let prefix = "Runtime listening on port "
        Assert.StartsWith(prefix, line)
        let port = int32.Parse(line!!.Substring(prefix.Length), CultureInfo.InvariantCulture)
        Assert.InRange(port, 1, 65535)
        Assert.Equal(prefix + port.ToString(CultureInfo.InvariantCulture), line)
        return port
    }

    private async func AssertIsolatedStartupFailureAsync(args []string, id string, text string) Task {
        using let dir = TestTempDirectory("tcp-startup-case")
        await AssertStartupFailureAsync(WrapperArgumentTests.PrivateDataDirectory(dir), args, id, text)
    }

    private async func AssertStartupFailureAsync(data string, args []string, id string, text string, token string? = nil) Task {
        let argv = List[string]([]string{"--data-dir", data})
        argv.AddRange(args)
        using let tcp = await StdioChild.StartAsync(argv.ToArray(), connectionToken: token)
        await tcp.AssertDiagnosticAsync(id, text)
        Assert.Empty(await tcp.ReadUnframedAsync())
    }

    private async func VerifyAuthAsync(peer TcpPeer) Task {
        let connect = await peer.ExchangeAsync(2, "connect", "{\"token\":\"tcp-secret\"}")
        Assert.True(connect.GetProperty("result").GetProperty("ok").GetBoolean())
        await AssertPongAsync(peer, 3)
    }

    private async func AssertPongAsync(peer TcpPeer, id int32) Task {
        let response = await peer.ExchangeAsync(id, "ping")
        Assert.Equal("pong", response.GetProperty("result").GetProperty("message").GetString())
    }

    private async func AssertShutdownAsync(peer TcpPeer) Task {
        let response = await peer.ExchangeAsync(9, "runtime.shutdown")
        Assert.True(response.TryGetProperty("result", out _))
    }
}

internal sealed class TcpPeer : IDisposable {
    private let client TcpClient
    private let token CancellationToken
    private let framing FramingKind
    private let stream NetworkStream
    private let pipe PipeReader
    private let codec IFrameCodec

    private init(client TcpClient, token CancellationToken, framing FramingKind) {
        this.client = client
        this.token = token
        this.framing = framing
        stream = client.GetStream()
        pipe = PipeReader.Create(stream, StreamPipeReaderOptions(leaveOpen: true))
        codec = FramingSelector.Create(framing, pipe)
    }

    shared {
        internal async func ConnectAsync(port int32, token CancellationToken, framing FramingKind = FramingKind.ContentLength) Task[TcpPeer] {
            let client = TcpClient()
            try {
                await client.ConnectAsync(IPAddress.Loopback, port, token)
                return TcpPeer(client, token, framing)
            } catch (Exception) {
                client.Dispose()
                rethrow
            }
        }
    }

    internal async func SendAsync(id int32, method string, args string = "{}") Task {
        let body = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$args}"
        let wire = if framing == FramingKind.Ndjson { body + "\n" } else { "Content-Length: ${body.Length}\r\n\r\n$body" }
        await SendWireAsync(wire)
    }

    internal func SendWireAsync(wire string) ValueTask -> stream.WriteAsync(Encoding.UTF8.GetBytes(wire), token)

    internal func ReadNextAsync() ValueTask[FrameReadResult] -> codec.ReadNextAsync(token)

    internal async func RequestAsync(id int32, method string, args string = "{}") Task[[]uint8] {
        await SendAsync(id, method, args)
        let frame = Assert.IsType[Frame](await ReadNextAsync())
        return frame.Body.ToArray()
    }

    internal async func ExchangeAsync(id int32, method string, args string = "{}") Task[JsonElement] {
        let result = JsonElement.Parse(await RequestAsync(id, method, args))
        Assert.Equal(id, result.GetProperty("id").GetInt32())
        return result
    }

    internal async func AssertNoBytesAsync() Task {
        let bytes = [1]uint8
        try { Assert.Equal(0, await stream.ReadAsync(bytes, token)) }
        catch (error IOException) when error.InnerException is SocketException socket && socket.SocketErrorCode == SocketError.ConnectionReset { }
    }

    internal func CompleteInput() { client.Client.Shutdown(SocketShutdown.Send) }

    internal func Reset() { client.Client.Close(0) }

    public func Dispose() {
        pipe.Complete()
        client.Dispose()
    }
}
