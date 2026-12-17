package Galaxy.Conformance.Tests

import Galaxy.Base.Time
import Galaxy.Conformance.Peer
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

internal class InMemoryPeerHarness : IDisposable {
    private let clientToPeer Pipe = Pipe()
    private let peerToClient Pipe = Pipe()
    private let clientWriter ContentLengthWriter
    private let clientReader ContentLengthReader
    private let stderrWriter StringWriter = StringWriter()
    private var transportClosed bool = false

    internal let Transport StreamPeerTransport
    internal prop StderrText string -> stderrWriter.ToString()
    internal prop PeerToClientReadStream Stream -> peerToClient.Reader.AsStream()

    internal init() {
        clientWriter = ContentLengthWriter(clientToPeer.Writer.AsStream())
        clientReader = ContentLengthReader(peerToClient.Reader.AsStream())
        Transport = StreamPeerTransport(
            clientToPeer.Reader.AsStream(),
            peerToClient.Writer.AsStream(),
            stderrWriter,
            () -> {
                transportClosed = true
                peerToClient.Writer.Complete()
            }
        )
    }

    internal func SendClientFrameAsync(json string) Task {
        return clientWriter.WriteFrameAsync(PeerJson.Parse(json), CancellationToken.None)
    }

    internal func SendRawClientBytesAsync(bytes []uint8) Task {
        let s = clientToPeer.Writer.AsStream()
        return s.WriteAsync(bytes, 0, bytes.Length).ContinueWith(_ -> s.Flush())
    }

    internal func ReadPeerFrameAsync() Task[JsonElement] {
        return clientReader.ReadFrameAsync(CancellationToken.None)
    }

    internal func CloseClientInput() {
        clientToPeer.Writer.Complete()
    }

    internal func FinishPeerOutput() {
        if !transportClosed {
            peerToClient.Writer.Complete()
        }
    }

    public func Dispose() {
        CloseClientInput()
        FinishPeerOutput()
        Transport.DisposeAsync().AsTask().GetAwaiter().GetResult()
        stderrWriter.Dispose()
    }
}

internal class ManualStepWaiter : IStepWaiter {
    private let tcs TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var RequestedStep string? = nil

    public func WaitForStepAsync(step string, token CancellationToken) Task {
        RequestedStep = step
        return tcs.Task.WaitAsync(token)
    }

    internal func Release() {
        let _ = tcs.TrySetResult(true)
    }
}

public class PeerEntryTests {
    private func FixtureValidator() ApiSchemaValidator {
        let bundle = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
        return ApiSchemaValidator.FromBundlePath(bundle)
    }

    @Fact
    public async func ExpectAndReply_SupportCaptureRefAndBothIdKinds() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[" +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"$$capture:m\"},\"as\":\"p1\"}}," +
            "{\"reply\":{\"to\":\"p1\",\"result\":{\"ok\":true,\"message\":\"$$ref:m\"}}}," +
            "{\"expect\":{\"method\":\"status.get\",\"as\":\"s1\"}}," +
            "{\"reply\":{\"to\":\"s1\",\"result\":{\"ready\":true}}}," +
            "{\"expect\":{\"method\":\"clientNote\",\"params\":{\"note\":\"$$ref:m\"}}}" +
            "]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(script, CancellationToken.None)

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":\"str-1\",\"method\":\"ping\",\"params\":{\"message\":\"hi\"}}")
        let reply1 = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal("str-1", reply1.GetProperty("id").GetString())
        Assert.Equal("hi", reply1.GetProperty("result").GetProperty("message").GetString())
        Assert.True(reply1.GetProperty("result").GetProperty("ok").GetBoolean())

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":42,\"method\":\"status.get\"}")
        let reply2 = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(42, reply2.GetProperty("id").GetInt32())
        Assert.True(reply2.GetProperty("result").GetProperty("ready").GetBoolean())

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"method\":\"clientNote\",\"params\":{\"note\":\"hi\"}}")
        harness.CloseClientInput()

        let outcome = await run.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, outcome.ExitCode)
        Assert.False(outcome.ExplicitExit)
    }

    @Theory
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"status.get\"}", "[{\"expect\":{\"method\":\"ping\"}}]", "expected method 'ping'")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"message\":\"wrong\"}}", "[{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"right\"}}}]", "strings differ")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"clientNote\",\"params\":{\"note\":\"x\"}}", "[{\"expect\":{\"method\":\"clientNote\",\"as\":\"n\"}}]", "notification without id")
    public async func Expect_NegativeCasesFailCleanly(clientFrame string, scriptJson string, expectedError string) Task {
        using let harness = InMemoryPeerHarness()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
        await harness.SendClientFrameAsync(clientFrame)
        let ex = await Assert.ThrowsAsync[InvalidDataException](() -> engine.RunAsync(PeerJson.Parse(scriptJson), CancellationToken.None))
        Assert.Contains(expectedError, ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func Expect_FailsOnUnexpectedEof() Task {
        using let harness = InMemoryPeerHarness()
        harness.CloseClientInput()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
        let _ = await Assert.ThrowsAsync[EndOfStreamException](() ->
            engine.RunAsync(PeerJson.Parse("[{\"expect\":{\"method\":\"ping\"}}]"), CancellationToken.None))
    }

    @Fact
    public async func Reply_PositiveErrorAndNegativeDuplicateOrUnknown() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\",\"error\":{\"code\":-32601,\"message\":\"Unhandled method ping\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(script, CancellationToken.None)
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\",\"params\":{}}")
        let reply = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(-32601, reply.GetProperty("error").GetProperty("code").GetInt32())
        harness.CloseClientInput()
        let _ = await run.WaitAsync(TimeSpan.FromSeconds(5))

        using let badUnknown = InMemoryPeerHarness()
        let ex1 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), badUnknown.Transport, nil, TimeProvider.System, false)
                .RunAsync(PeerJson.Parse("[{\"reply\":{\"to\":\"nope\",\"result\":{\"ok\":true}}}]"), CancellationToken.None))
        Assert.Contains("unknown stored request 'nope'", ex1.Message, StringComparison.Ordinal)

        using let badDup = InMemoryPeerHarness()
        await badDup.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}")
        let dupScript = PeerJson.Parse(
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":true,\"message\":\"1\"}}}," +
            "{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":true,\"message\":\"2\"}}}]"
        )
        let ex2 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), badDup.Transport, nil, TimeProvider.System, false)
                .RunAsync(dupScript, CancellationToken.None))
        Assert.Contains("already answered", ex2.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func AnyOrder_MatchesOutOfOrderAndDoesNotLeakFailedCandidateCaptures() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"anyOrder\":[" +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"second\"},\"as\":\"p2\"}}," +
            "{\"expect\":{\"method\":\"echo\",\"params\":{\"value\":\"$$capture:v\",\"tag\":\"first\"},\"as\":\"e1\"}}" +
            "]}," +
            "{\"reply\":{\"to\":\"e1\",\"result\":{\"echoed\":\"$$ref:v\",\"tag\":\"first\"}}}," +
            "{\"reply\":{\"to\":\"p2\",\"result\":{\"ok\":true,\"message\":\"second\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(script, CancellationToken.None)

        // Deliver echo first, ping second (reversed from declaration order).
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"echo\",\"params\":{\"value\":99,\"tag\":\"first\"}}")
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"ping\",\"params\":{\"message\":\"second\"}}")

        let r1 = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        let r2 = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(10, r1.GetProperty("id").GetInt32())
        Assert.Equal(99, r1.GetProperty("result").GetProperty("echoed").GetInt32())
        Assert.Equal(11, r2.GetProperty("id").GetInt32())
        Assert.Equal("second", r2.GetProperty("result").GetProperty("message").GetString())

        harness.CloseClientInput()
        let _ = await run.WaitAsync(TimeSpan.FromSeconds(5))
    }

    @Fact
    public async func AnyOrder_RejectsUnexpectedMethod() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"anyOrder\":[{\"expect\":{\"method\":\"ping\"}},{\"expect\":{\"method\":\"echo\"}}]}]"
        )
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"status.get\"}")
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
        let ex = await Assert.ThrowsAsync[InvalidDataException](() -> engine.RunAsync(script, CancellationToken.None))
        Assert.Contains("anyOrder: received unexpected 'status.get'", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func SendAndExpectResponse_SupportNotificationsRequestsResultsErrorsAndCaptures() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[" +
            "{\"expect\":{\"method\":\"session.send\",\"params\":{\"sessionId\":\"$$capture:sid\",\"prompt\":\"hi\"},\"as\":\"s\"}}," +
            "{\"send\":{\"method\":\"session.event\",\"params\":{\"sessionId\":\"$$ref:sid\",\"event\":{\"kind\":\"start\"}}}}," +
            "{\"send\":{\"method\":\"callback.ask\",\"params\":{\"sessionId\":\"$$ref:sid\",\"prompt\":\"confirm?\"},\"as\":\"cb1\"}}," +
            "{\"expectResponse\":{\"to\":\"cb1\",\"result\":{\"answer\":\"$$capture:ans\"}}}," +
            "{\"send\":{\"method\":\"host.ping\",\"params\":{\"nonce\":\"$$ref:ans\"},\"as\":\"hp1\"}}," +
            "{\"expectResponse\":{\"to\":\"hp1\",\"error\":{\"code\":-32601,\"message\":\"$$any\"}}}," +
            "{\"reply\":{\"to\":\"s\",\"result\":{\"messageId\":\"$$ref:ans\"}}}" +
            "]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(script, CancellationToken.None)

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.send\",\"params\":{\"sessionId\":\"sess-1\",\"prompt\":\"hi\"}}")

        let notif = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.False(notif.TryGetProperty("id", out _))
        Assert.Equal("session.event", notif.GetProperty("method").GetString())
        Assert.Equal("sess-1", notif.GetProperty("params").GetProperty("sessionId").GetString())

        let cbReq = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(1, cbReq.GetProperty("id").GetInt32())
        Assert.Equal("callback.ask", cbReq.GetProperty("method").GetString())
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"answer\":\"yes-42\"}}")

        let hostReq = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(2, hostReq.GetProperty("id").GetInt32())
        Assert.Equal("yes-42", hostReq.GetProperty("params").GetProperty("nonce").GetString())
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32601,\"message\":\"not implemented\"}}")

        let finalReply = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal("yes-42", finalReply.GetProperty("result").GetProperty("messageId").GetString())

        harness.CloseClientInput()
        let _ = await run.WaitAsync(TimeSpan.FromSeconds(5))
    }

    @Fact
    public async func ExpectResponse_RejectsWrongIdOrResultVsErrorMismatch() Task {
        using let harness1 = InMemoryPeerHarness()
        let script1 = PeerJson.Parse(
            "[{\"send\":{\"method\":\"host.ping\",\"params\":{\"nonce\":\"a\"},\"as\":\"q\"}}," +
            "{\"expectResponse\":{\"to\":\"q\",\"result\":{\"nonce\":\"a\"}}}]"
        )
        let engine1 = PeerEngine(FixtureValidator(), harness1.Transport, nil, TimeProvider.System, false)
        let run1 = engine1.RunAsync(script1, CancellationToken.None)
        let _ = await harness1.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        await harness1.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603,\"message\":\"boom\"}}")
        let ex1 = await Assert.ThrowsAsync[InvalidDataException](() -> run1)
        Assert.Contains("expected result, got error", ex1.Message, StringComparison.Ordinal)

        using let harness2 = InMemoryPeerHarness()
        let script2 = PeerJson.Parse(
            "[{\"send\":{\"method\":\"host.ping\",\"params\":{\"nonce\":\"a\"},\"as\":\"q\"}}," +
            "{\"expectResponse\":{\"to\":\"q\",\"result\":{\"nonce\":\"a\"}}}]"
        )
        let engine2 = PeerEngine(FixtureValidator(), harness2.Transport, nil, TimeProvider.System, false)
        let run2 = engine2.RunAsync(script2, CancellationToken.None)
        let _ = await harness2.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        await harness2.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":999,\"result\":{\"nonce\":\"a\"}}")
        let ex2 = await Assert.ThrowsAsync[InvalidDataException](() -> run2)
        Assert.Contains("does not match any pending peer request", ex2.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func ExpectCancel_PositiveAndNegativeIdMismatchAndFollowupReply() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}}," +
            "{\"expectCancel\":{\"to\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\",\"error\":{\"code\":-32800,\"message\":\"cancelled\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(script, CancellationToken.None)

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\",\"params\":{}}")
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"method\":\"$$/cancelRequest\",\"params\":{\"id\":7}}")
        let reply = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(-32800, reply.GetProperty("error").GetProperty("code").GetInt32())
        harness.CloseClientInput()
        let _ = await run.WaitAsync(TimeSpan.FromSeconds(5))

        // Negative: string id "7" must NOT match integer id 7!
        using let mismatch = InMemoryPeerHarness()
        let badScript = PeerJson.Parse(
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}},{\"expectCancel\":{\"to\":\"p\"}}]"
        )
        await mismatch.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\",\"params\":{}}")
        await mismatch.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"method\":\"$$/cancelRequest\",\"params\":{\"id\":\"7\"}}")
        let ex = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), mismatch.Transport, nil, TimeProvider.System, false)
                .RunAsync(badScript, CancellationToken.None))
        Assert.Contains("expected cancel for id 7", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func WaitMs_UsesInjectedClockAndRespectsCancellation() Task {
        let clock = ManualTimeProvider()
        using let harness = InMemoryPeerHarness()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, clock, false)
        let run = engine.RunAsync(PeerJson.Parse("[{\"wait\":{\"ms\":250}}]"), CancellationToken.None)

        clock.Advance(TimeSpan.FromMilliseconds(249))
        Assert.False(run.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let outcome = await run.WaitAsync(TimeSpan.FromSeconds(3))
        Assert.Equal(0, outcome.ExitCode)

        using let cts = CancellationTokenSource()
        using let harness2 = InMemoryPeerHarness()
        let run2 = PeerEngine(FixtureValidator(), harness2.Transport, nil, clock, false)
            .RunAsync(PeerJson.Parse("[{\"wait\":{\"ms\":5000}}]"), cts.Token)
        cts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> run2)
    }

    @Fact
    public async func WaitStep_TailsStateFileAndReleasesOnlyAfterTargetRecorded() Task {
        using let dir = TestTempDirectory("peer-wait-step")
        let stateFile = dir.ChildPath("state.ndjson")
        File.WriteAllText(stateFile, "{\"step\":\"other\",\"outcome\":{\"kind\":\"result\",\"step\":\"other\",\"value\":1}}\n")

        let tailer = StepStateTailer(stateFile, TimeProvider.System, TimeSpan.FromMilliseconds(50))
        using let harness = InMemoryPeerHarness()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, tailer, TimeProvider.System, false)
        let run = engine.RunAsync(PeerJson.Parse("[{\"wait\":{\"step\":\"target\"}}]"), CancellationToken.None)

        // Write a partial line without newline first — must NOT release yet.
        File.AppendAllText(stateFile, "{\"step\":\"target\",\"outcome\":{\"kind\":\"result\"")
        await Task.Delay(120)
        Assert.False(run.IsCompleted)

        // Finish the line with newline — must release cleanly.
        File.AppendAllText(stateFile, ",\"step\":\"target\",\"value\":2}}\n")
        let outcome = await run.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal(0, outcome.ExitCode)

        // Negative: EOF sentinel before step recorded fails cleanly.
        let eofFile = dir.ChildPath("eof.ndjson")
        File.WriteAllText(eofFile, "{\"eof\":true}\n")
        let eofTailer = StepStateTailer(eofFile)
        using let harness2 = InMemoryPeerHarness()
        let ex = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), harness2.Transport, eofTailer, TimeProvider.System, false)
                .RunAsync(PeerJson.Parse("[{\"wait\":{\"step\":\"never\"}}]"), CancellationToken.None))
        Assert.Contains("scenario ended before step 'never'", ex.Message, StringComparison.Ordinal)

        // Negative: missing waiter fails.
        using let harness3 = InMemoryPeerHarness()
        let ex2 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), harness3.Transport, nil, TimeProvider.System, false)
                .RunAsync(PeerJson.Parse("[{\"wait\":{\"step\":\"s1\"}}]"), CancellationToken.None))
        Assert.Contains("--state-file", ex2.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func StdoutAndStderr_WriteRawLinesBeforeFramingAndRejectStdoutAfterClose() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"stdout\":{\"text\":\"READY port=1234\"}}," +
            "{\"stderr\":{\"text\":\"diagnostic-line\"}}," +
            "{\"send\":{\"method\":\"session.lifecycle\",\"params\":{\"type\":\"created\",\"sessionId\":\"s1\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
        let run = engine.RunAsync(script, CancellationToken.None)
        await run.WaitAsync(TimeSpan.FromSeconds(5))

        // Verify raw stdout line precedes the Content-Length frame.
        let stream = harness.PeerToClientReadStream
        let lineBytes = List[uint8]()
        while true {
            let b = stream.ReadByte()
            Assert.True(b >= 0)
            if b == 10 {
                break
            }
            lineBytes.Add(uint8(b))
        }
        Assert.Equal("READY port=1234", Encoding.UTF8.GetString(lineBytes.ToArray()))
        let frame = await ContentLengthReader(stream).ReadFrameAsync(CancellationToken.None)
        Assert.Equal("session.lifecycle", frame.GetProperty("method").GetString())
        Assert.Contains("diagnostic-line", harness.StderrText, StringComparison.Ordinal)

        // Negative: stdout after closeTransport fails.
        using let closed = InMemoryPeerHarness()
        let bad = PeerJson.Parse("[{\"closeTransport\":{}},{\"stdout\":{\"text\":\"late\"}}]")
        let ex = await Assert.ThrowsAsync[InvalidOperationException](() ->
            PeerEngine(FixtureValidator(), closed.Transport, nil, TimeProvider.System, false)
                .RunAsync(bad, CancellationToken.None))
        Assert.Contains("closeTransport", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func CloseTransport_ClosesOutputWithoutExitingAndBlocksFurtherTransportOps() Task {
        let clock = ManualTimeProvider()
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"closeTransport\":{}},{\"stderr\":{\"text\":\"still-alive\"}},{\"wait\":{\"ms\":100}},{\"exit\":{\"code\":0}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, clock, false)
        let run = engine.RunAsync(script, CancellationToken.None)

        // Client observes EOF on stdout BEFORE the peer finishes its wait/exit!
        let eof = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(3))
        Assert.Equal(JsonValueKind.Undefined, eof.ValueKind)
        Assert.False(run.IsCompleted)
        Assert.Contains("still-alive", harness.StderrText, StringComparison.Ordinal)

        clock.Advance(TimeSpan.FromMilliseconds(100))
        let outcome = await run.WaitAsync(TimeSpan.FromSeconds(3))
        Assert.Equal(0, outcome.ExitCode)
        Assert.True(outcome.ExplicitExit)

        // Negative: reading after closeTransport fails.
        using let bad = InMemoryPeerHarness()
        let ex = await Assert.ThrowsAsync[InvalidOperationException](() ->
            PeerEngine(FixtureValidator(), bad.Transport, nil, clock, false)
                .RunAsync(PeerJson.Parse("[{\"closeTransport\":{}},{\"expect\":{\"method\":\"ping\"}}]"), CancellationToken.None))
        Assert.Contains("closed", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func CloseTransport_RealSubprocessClosesStdoutBeforeProcessExits() Task {
        using let dir = TestTempDirectory("peer-close-transport-proc")
        let scriptFile = dir.ChildPath("script.json")
        let stateFile = dir.ChildPath("state.ndjson")
        let bundle = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
        File.WriteAllText(scriptFile, "[{\"closeTransport\":{}},{\"stderr\":{\"text\":\"after-close\"}},{\"wait\":{\"step\":\"release\"}},{\"exit\":{\"code\":0}}]")
        File.WriteAllText(stateFile, "")

        let peerExe = Path.Combine(AppContext.BaseDirectory, if OperatingSystem.IsWindows() { "galaxy-conformance-peer.exe" } else { "galaxy-conformance-peer" })
        let start = ProcessStartInfo{
            FileName: peerExe, UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
        }
        start.ArgumentList.Add("--script")
        start.ArgumentList.Add(scriptFile)
        start.ArgumentList.Add("--state-file")
        start.ArgumentList.Add(stateFile)
        start.ArgumentList.Add("--schema-bundle")
        start.ArgumentList.Add(bundle)

        using let proc = Process.Start(start)!!
        try {
            let buf = [16]uint8
            let read = await proc.StandardOutput.BaseStream.ReadAsync(buf, 0, buf.Length).WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(0, read)
            Assert.False(proc.HasExited)

            File.AppendAllText(stateFile, "{\"step\":\"release\",\"outcome\":{\"kind\":\"result\",\"step\":\"release\",\"value\":null}}\n")
            await proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(0, proc.ExitCode)
            let errText = await proc.StandardError.ReadToEndAsync()
            Assert.Contains("after-close", errText, StringComparison.Ordinal)
        } finally {
            if !proc.HasExited {
                proc.Kill(true)
            }
        }
    }

    @Fact
    public async func Exit_ReturnsExactCodeAndSkipsTrailingEntries() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse("[{\"exit\":{\"code\":42}},{\"expect\":{\"method\":\"ping\"}}]")
        let outcome = await PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
            .RunAsync(script, CancellationToken.None)
        Assert.Equal(42, outcome.ExitCode)
        Assert.True(outcome.ExplicitExit)
    }

    @Fact
    public async func Quiet_PassesWithoutFramesAndPreservesNextFrameAndFailsOnEarlyFrame() Task {
        let clock = ManualTimeProvider()
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"quiet\":{\"ms\":300}},{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":true,\"message\":\"after-quiet\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, clock, true)
        let run = engine.RunAsync(script, CancellationToken.None)

        clock.Advance(TimeSpan.FromMilliseconds(299))
        Assert.False(run.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}")
        let reply = await harness.ReadPeerFrameAsync().WaitAsync(TimeSpan.FromSeconds(5))
        Assert.Equal("after-quiet", reply.GetProperty("result").GetProperty("message").GetString())
        harness.CloseClientInput()
        let _ = await run.WaitAsync(TimeSpan.FromSeconds(5))

        // Negative: frame arriving during quiet window fails immediately.
        using let loud = InMemoryPeerHarness()
        let loudRun = PeerEngine(FixtureValidator(), loud.Transport, nil, clock, false)
            .RunAsync(PeerJson.Parse("[{\"quiet\":{\"ms\":5000}}]"), CancellationToken.None)
        await loud.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}")
        let ex = await Assert.ThrowsAsync[InvalidDataException](() -> loudRun.WaitAsync(TimeSpan.FromSeconds(3)))
        Assert.Contains("quiet window", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func ContentLengthCodec_HandlesValidHeadersAndRejectsMalformedFraming() Task {
        // Positive: Content-Type, +length, extra headers, and deep nesting (1,000 levels).
        let openBrackets = String('[', 990)
        let closeBrackets = String(']', 990)
        let deepBody = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"echo\",\"params\":{\"value\":$openBrackets 1 $closeBrackets}}")
        let validRaw = Encoding.ASCII.GetBytes(
            "X-Extra: ignored\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: +${deepBody.Length}\r\n\r\n"
        )
        using let validStream = MemoryStream()
        validStream.Write(validRaw, 0, validRaw.Length)
        validStream.Write(deepBody, 0, deepBody.Length)
        validStream.Position = 0
        let parsed = await ContentLengthReader(validStream).ReadFrameAsync(CancellationToken.None)
        Assert.Equal("echo", parsed.GetProperty("method").GetString())

        // Negative framing cases.
        for bad in []string{
            "Content-Type: application/json\r\n\r\n{}",
            "Content-Length: -5\r\n\r\n{}",
            "Content-Length: abc\r\n\r\n{}",
            "Content-Length: 2\r\nContent-Type: text/plain\r\n\r\n{}",
            "NoColonHeader\r\nContent-Length: 2\r\n\r\n{}",
            "Content-Length: 10\r\n\r\n{}"
        } {
            using let s = MemoryStream(Encoding.ASCII.GetBytes(bad))
            let _ = await Assert.ThrowsAsync[InvalidDataException](() -> ContentLengthReader(s).ReadFrameAsync(CancellationToken.None))
        }
    }
}
