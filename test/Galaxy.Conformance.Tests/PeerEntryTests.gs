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
    private let entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal var RequestedStep string? = nil
    internal var RequestedToken CancellationToken
    internal prop Requested Task -> entered.Task

    public func WaitForStepAsync(step string, token CancellationToken) Task {
        RequestedStep = step
        RequestedToken = token
        let _ = entered.TrySetResult()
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
    public async func Expect_CapturesExplicitNullWithoutNormalizingIt() Task {
        using let harness = InMemoryPeerHarness()
        let run = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
            .RunAsync(PeerJson.Parse("[{\"expect\":{\"method\":\"ping\",\"params\":\"$$capture:p\"}},{\"expect\":{\"method\":\"ping\",\"params\":\"$$ref:p\"}}]"), CancellationToken.None)
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":null}")
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\",\"params\":{}}")
        let failure = await Assert.ThrowsAsync[InvalidDataException](() -> run.WaitAsync(TestWatchdog.Timeout))
        Assert.Contains("expected Null, got Object", failure.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("Content-Length: 2")
    @InlineData(" cOnTeNt-TyPe : application/json")
    @InlineData("\u000bContent-Length: 2")
    public async func Stdout_RejectsFramingHeadersBeforeSubsequentSend(text string) Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse("[{\"stdout\":{\"text\":${JsonSerializer.Serialize(text)}}}," +
            "{\"send\":{\"method\":\"session.lifecycle\",\"params\":{\"type\":\"ready\",\"sessionId\":\"s\"}}}]")
        let failure = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
                .RunAsync(script, CancellationToken.None))
        Assert.Contains("framing header", failure.Message, StringComparison.Ordinal)
        harness.FinishPeerOutput()
        Assert.Equal(JsonValueKind.Undefined, (await harness.ReadPeerFrameAsync()).ValueKind)
    }

    @Fact
    public func RequestIdRemainsInFlightWhileReplyWriteIsPending() {
        let ledger = StreamPeerTransport.RequestLedger()
        let first = PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}")
        let reused = PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1e0,\"method\":\"ping\"}")
        let write = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let key = ApiSchemaValidator.RequestIdKey(first.GetProperty("id"))
        ledger.Ingest(first)
        let _ = ledger.Reply(key, () -> write.Task)
        let failure = Assert.Throws[InvalidDataException](() -> ledger.Ingest(reused))
        Assert.Contains("duplicate in-flight request id", failure.Message, StringComparison.Ordinal)
        write.SetResult()
        ledger.Ingest(reused)
        ledger.Complete(key, write.Task)
        let _ = Assert.Throws[InvalidDataException](() -> ledger.Ingest(reused))
    }

    @Fact
    public async func DuplicateNumericId_IngestedBeforeReplyCannotBeHiddenByScriptOrder() Task {
        using let harness = InMemoryPeerHarness()
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}")
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1.0,\"method\":\"ping\"}")
        await harness.Transport.SealInboundAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        let script = PeerJson.Parse("[{\"expect\":{\"method\":\"ping\",\"as\":\"first\"}}," +
            "{\"reply\":{\"to\":\"first\",\"result\":{\"ok\":true,\"message\":\"pong\"}}}," +
            "{\"expect\":{\"method\":\"ping\"}}]")
        let failure = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
                .RunAsync(script, CancellationToken.None))
        Assert.Contains("duplicate in-flight request id", failure.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("Content-Length: 2\r\n\r\n{}")
    @InlineData("two\nlines")
    public async func Stdout_RejectsMultipleLines(text string) Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse("[{\"stdout\":{\"text\":${JsonSerializer.Serialize(text)}}}]")
        let failure = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
                .RunAsync(script, CancellationToken.None))
        Assert.Contains("one line", failure.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"exit\":{\"code\":0}}", false)
    @InlineData("{\"closeTransport\":{}}", true)
    public async func TerminalEntry_DrainsBytesNotYetDecoded(entry string, partial bool) Task {
        using let encoded = MemoryStream()
        if partial {
            let bytes = Encoding.ASCII.GetBytes("Content-Length: 30\r\n\r\n{")
            encoded.Write(bytes, 0, bytes.Length)
        } else {
            await ContentLengthWriter(encoded).WriteFrameAsync(
                PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}"), CancellationToken.None)
        }
        let input = encoded.ToArray()
        using let stdin = MemoryStream(input)
        using let output = MemoryStream()
        using let stderr = StringWriter()
        let probed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var readable = 0
        let transport = StreamPeerTransport(stdin, output, stderr, nil, () -> {
            let ready = Volatile.Read(in readable) - int32(stdin.Position)
            let _ = probed.TrySetResult()
            return ready
        }, ManualTimeProvider())
        try {
            await probed.Task.WaitAsync(TestWatchdog.Timeout)
            Volatile.Write(ref readable, input.Length)
            let run = PeerEngine(FixtureValidator(), transport, nil, TimeProvider.System, false)
                .RunAsync(PeerJson.Parse("[$entry]"), CancellationToken.None)
            let failure = await Assert.ThrowsAsync[InvalidDataException](() -> run.WaitAsync(TestWatchdog.Timeout))
            Assert.Contains(if partial { "EOF" } else { "unexpected" }, failure.Message, StringComparison.OrdinalIgnoreCase)
        } finally {
            await transport.DisposeAsync()
        }
    }

    @Theory
    @InlineData("{\"exit\":{\"code\":0}}", false)
    @InlineData("{\"closeTransport\":{}}", true)
    public async func TerminalEntry_DrainsBufferedNativeInputWithoutWaitingForEof(entry string, partial bool) Task {
        using let dir = TestTempDirectory("peer-native-cutoff")
        let script = dir.ChildPath("script.json")
        let state = dir.ChildPath("state.ndjson")
        File.WriteAllText(script, "[{\"stderr\":{\"text\":\"entering release wait\"}},{\"wait\":{\"step\":\"release\"}},$entry]")
        File.WriteAllText(state, "")
        let start = PeerStart(script)
        start.ArgumentList.Add("--state-file")
        start.ArgumentList.Add(state)
        using let proc = Process.Start(start)!!
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        var phase = "start the release wait"
        var diagnostic string? = nil
        try {
            Assert.Equal("entering release wait", await proc.StandardError.ReadLineAsync(token).AsTask().WaitAsync(token))
            phase = "send input and release the peer"
            if partial {
                let bytes = Encoding.ASCII.GetBytes("Content-Length: 30\r\n\r\n{")
                await proc.StandardInput.BaseStream.WriteAsync(bytes, 0, bytes.Length, token)
                await proc.StandardInput.BaseStream.FlushAsync(token)
            } else {
                await ContentLengthWriter(proc.StandardInput.BaseStream).WriteFrameAsync(
                    PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}"), token)
            }
            File.AppendAllText(state, "{\"step\":\"release\",\"outcome\":null}\n")
            // The diagnostic acknowledges the drain; the test never closes its stdin writer to unblock it.
            phase = "report the terminal drain"
            diagnostic = await proc.StandardError.ReadLineAsync(token).AsTask().WaitAsync(token)
            Assert.StartsWith(if partial { "galaxy-conformance-peer: framing error: unexpected EOF in Content-Length body (expected 30 bytes, got 1)" }
                              else { "galaxy-conformance-peer: unexpected queued inbound frame for method 'ping' received before exit" },
                              diagnostic ?? "(stderr closed)", StringComparison.Ordinal)
            phase = "exit after the terminal drain"
            await proc.WaitForExitAsync(token)
            Assert.Equal(1, proc.ExitCode)
        } catch (e OperationCanceledException) when (token.IsCancellationRequested) {
            let stateAtTimeout = if proc.HasExited { "exit code ${proc.ExitCode}" } else { "still running" }
            throw TimeoutException("Peer ${proc.Id} timed out waiting to $phase ($stateAtTimeout; stdin remains open). " +
                "Drain diagnostic: ${diagnostic ?? "(not observed)"}", e)
        } finally {
            if !proc.HasExited { proc.Kill(true) }
        }
    }

    @Fact
    public async func BlockedStdout_CannotOutlivePeerDeadline() Task {
        using let dir = TestTempDirectory("peer-blocked-output")
        let script = dir.ChildPath("script.json")
        File.WriteAllText(script, "[{\"stdout\":{\"text\":\"${String('a', 2 * 1024 * 1024)}\"}}]")
        let start = PeerStart(script)
        start.ArgumentList.Add("--timeout-ms")
        start.ArgumentList.Add("500")
        using let proc = Process.Start(start)!!
        try {
            // Deliberately leave stdout unread until the process exits.
            // This bound checks the peer's own deadline, so it isn't a watchdog.
            await proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            if proc.ExitCode != 124 {
                Assert.Equal(1, proc.ExitCode)
                let err = await proc.StandardError.ReadToEndAsync()
                Assert.Contains("timed out", err, StringComparison.Ordinal)
            }
        } finally {
            if !proc.HasExited { proc.Kill(true) }
        }
    }

    @Fact
    public async func BlockedFailureStderr_CannotOutlivePeerDeadline() Task {
        using let dir = TestTempDirectory("peer-blocked-failure")
        let script = dir.ChildPath("script.json")
        File.WriteAllText(script, "[{\"${String('a', 2 * 1024 * 1024)}\":{}}]")
        let start = PeerStart(script)
        start.ArgumentList.Add("--timeout-ms")
        start.ArgumentList.Add("1000")
        start.ArgumentList.Add("--results-dir")
        start.ArgumentList.Add(dir.Path)
        using let proc = Process.Start(start)!!
        try {
            // The failure diagnostic exceeds the pipe buffer; leave stderr undrained.
            // This bound checks the peer's own deadline, so it isn't a watchdog.
            await proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(8))
            Assert.Equal(124, proc.ExitCode)
            let verdict = PeerJson.Parse(File.ReadAllText(dir.ChildPath("incarnation-0.verdict.json")))
            Assert.Equal("failed", verdict.GetProperty("status").GetString())
        } finally {
            if !proc.HasExited { proc.Kill(true) }
        }
    }

    @Fact
    public async func ContentLength_RepairsTypedStringsAndEchoesTheOriginalIdToken() Task {
        using let harness = InMemoryPeerHarness()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
        let run = engine.RunAsync(PeerJson.Parse("[{\"anyOrder\":[{\"expect\":{\"method\":\"echo\",\"as\":\"e\",\"params\":{\"value\":\"�\",\"tag\":\"😀\"}}}]}," +
            "{\"reply\":{\"to\":\"e\",\"result\":{\"echoed\":\"�\"}}}]"), CancellationToken.None)
        let body = "{\"jsonrpc\":\"2.0\",\"method\":\"echo\",\"\\u0069d\":\"id\\uDfff\",\"params\":{\"value\":\"\\uD800\",\"tag\":\"\\uD83D\\uDE00\"}}"
        let framed = Encoding.UTF8.GetBytes("Content-Length: ${Encoding.UTF8.GetByteCount(body)}\r\n\r\n$body")
        await harness.SendRawClientBytesAsync(framed)
        let reader = ContentLengthReader(harness.PeerToClientReadStream)
        let (reply, rawId) = await reader.ReadWireFrameAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("\"id\\uDfff\"", rawId)
        Assert.Equal("id�", reply.GetProperty("id").GetString())
        let _ = await run.WaitAsync(TestWatchdog.Timeout)
    }

    @Fact
    public async func WaitStep_ReadsRepairedNdjsonStrings() Task {
        using let dir = TestTempDirectory("peer-wait-repaired")
        let state = dir.ChildPath("state.ndjson")
        File.WriteAllText(state, "{\"step\":\"s\\uD800\",\"outcome\":{\"message\":\"\\uDC00\"}}\n")
        await StepStateTailer(state).WaitForStepAsync("s�", CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
    }

    @Fact
    public async func CommandLine_RejectsDuplicateCoordinationAliases() Task {
        using let dir = TestTempDirectory("peer-duplicate-options")
        let script = dir.ChildPath("script.json")
        File.WriteAllText(script, "[{\"exit\":{\"code\":0}}]")
        let start = PeerStart(script)
        start.ArgumentList.Add("--results-dir")
        start.ArgumentList.Add(dir.ChildPath("first"))
        start.ArgumentList.Add("--results-file")
        start.ArgumentList.Add(dir.ChildPath("second"))
        using let proc = Process.Start(start)!!
        try {
            await proc.WaitForExitAsync().WaitAsync(TestWatchdog.Timeout)
            Assert.NotEqual(0, proc.ExitCode)
            let err = await proc.StandardError.ReadToEndAsync()
            Assert.Contains("duplicate", err, StringComparison.OrdinalIgnoreCase)
        } finally {
            if !proc.HasExited { proc.Kill(true) }
        }
    }

    private func PeerStart(script string) ProcessStartInfo {
        let exe = if OperatingSystem.IsWindows() { "galaxy-conformance-peer.exe" } else { "galaxy-conformance-peer" }
        let info = ProcessStartInfo{
            FileName: Path.Combine(AppContext.BaseDirectory, exe), UseShellExecute: false, CreateNoWindow: true,
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true
        }
        info.ArgumentList.Add("--script")
        info.ArgumentList.Add(script)
        info.ArgumentList.Add("--schema-bundle")
        info.ArgumentList.Add(Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json"))
        return info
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
        let reply1 = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("str-1", reply1.GetProperty("id").GetString())
        Assert.Equal("hi", reply1.GetProperty("result").GetProperty("message").GetString())
        Assert.True(reply1.GetProperty("result").GetProperty("ok").GetBoolean())

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":42,\"method\":\"status.get\"}")
        let reply2 = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(42, reply2.GetProperty("id").GetInt32())
        Assert.True(reply2.GetProperty("result").GetProperty("ready").GetBoolean())

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"method\":\"clientNote\",\"params\":{\"note\":\"hi\"}}")
        harness.CloseClientInput()

        let outcome = await run.WaitAsync(TestWatchdog.Timeout)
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
            "{\"reply\":{\"to\":\"p\",\"error\":{\"code\":0e-1000,\"message\":\"Unhandled method ping\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(script, CancellationToken.None)
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\",\"params\":{}}")
        let reply = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("0e-1000", reply.GetProperty("error").GetProperty("code").GetRawText())
        harness.CloseClientInput()
        let _ = await run.WaitAsync(TestWatchdog.Timeout)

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
    public func SchemaReferencesResolveAgainstTheWholeApi() {
        let validator = ApiSchemaValidator(PeerJson.Parse(
            "{\"server\":{\"alpha\":{\"rpcMethod\":\"alpha\",\"params\":{\"$$ref\":\"#/server/late~1beta/params\"}," +
            "\"result\":{\"$$ref\":\"#/server/late~1beta/result\"}},\"late/beta\":{\"rpcMethod\":\"beta\"," +
            "\"params\":{\"type\":\"object\",\"required\":[\"count\"],\"properties\":{\"count\":{\"type\":\"integer\"}}}," +
            "\"result\":{\"type\":\"string\"}}}}"))
        let request = PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"method\":\"alpha\",\"id\":1,\"params\":{\"count\":0e-1000}}")
        Assert.Equal(FrameKind.Request, validator.ValidateClientToPeer(request, Dictionary[string, string]()))
        let reply = PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"ok\"}")
        Assert.Equal(FrameKind.Response, validator.ValidatePeerToClient(reply, "alpha"))
        let invalid = PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":false}")
        let ex = Assert.Throws[InvalidDataException](() -> validator.ValidatePeerToClient(invalid, "alpha"))
        Assert.Contains("result failed schema validation", ex.Message, StringComparison.Ordinal)
        let fractionalCode = PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":1e-1000,\"message\":\"bad\"}}")
        let error = Assert.Throws[InvalidDataException](() -> validator.ValidatePeerToClient(fractionalCode, "alpha"))
        Assert.Contains("error code must be an integer", error.Message, StringComparison.Ordinal)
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

        let r1 = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        let r2 = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(10, r1.GetProperty("id").GetInt32())
        Assert.Equal(99, r1.GetProperty("result").GetProperty("echoed").GetInt32())
        Assert.Equal(11, r2.GetProperty("id").GetInt32())
        Assert.Equal("second", r2.GetProperty("result").GetProperty("message").GetString())

        harness.CloseClientInput()
        let _ = await run.WaitAsync(TestWatchdog.Timeout)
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

        let notif = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.False(notif.TryGetProperty("id", out _))
        Assert.Equal("session.event", notif.GetProperty("method").GetString())
        Assert.Equal("sess-1", notif.GetProperty("params").GetProperty("sessionId").GetString())

        let cbReq = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(1, cbReq.GetProperty("id").GetInt32())
        Assert.Equal("callback.ask", cbReq.GetProperty("method").GetString())
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"answer\":\"yes-42\"}}")

        let hostReq = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(2, hostReq.GetProperty("id").GetInt32())
        Assert.Equal("yes-42", hostReq.GetProperty("params").GetProperty("nonce").GetString())
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32601,\"message\":\"not implemented\"}}")

        let finalReply = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("yes-42", finalReply.GetProperty("result").GetProperty("messageId").GetString())

        harness.CloseClientInput()
        let _ = await run.WaitAsync(TestWatchdog.Timeout)
    }

    @Fact
    public async func Send_RejectsSchemaInvalidScriptedNotification() Task {
        using let harness = InMemoryPeerHarness()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
        let script = PeerJson.Parse("[{\"send\":{\"method\":\"session.lifecycle\",\"params\":{\"type\":42,\"sessionId\":\"s1\"}}}]")
        let failure = await Assert.ThrowsAsync[InvalidDataException](() -> engine.RunAsync(script, CancellationToken.None))
        Assert.Contains("peer->client: method 'session.lifecycle' params failed schema validation", failure.Message, StringComparison.Ordinal)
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
        let _ = await harness1.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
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
        let _ = await harness2.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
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
        let reply = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(-32800, reply.GetProperty("error").GetProperty("code").GetInt32())
        harness.CloseClientInput()
        let _ = await run.WaitAsync(TestWatchdog.Timeout)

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
        let outcome = await run.WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(0, outcome.ExitCode)

        using let cts = CancellationTokenSource()
        using let harness2 = InMemoryPeerHarness()
        let run2 = PeerEngine(FixtureValidator(), harness2.Transport, nil, clock, false)
            .RunAsync(PeerJson.Parse("[{\"wait\":{\"ms\":5000}}]"), cts.Token)
        cts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> run2)
    }

    private class TimerObservingClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal let Armed TaskCompletionSource[TimeSpan] =
            TaskCompletionSource[TimeSpan](TaskCreationOptions.RunContinuationsAsynchronously)

        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
        public override func GetTimestamp() int64 -> Inner.GetTimestamp()

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = Inner.CreateTimer(callback, state, dueTime, period)
            let _ = Armed.TrySetResult(dueTime)
            return timer
        }
    }

    @Fact
    public async func WaitStep_TailsStateFileAndReleasesOnlyAfterTargetRecorded() Task {
        using let dir = TestTempDirectory("peer-wait-step")
        let stateFile = dir.ChildPath("state.ndjson")
        File.WriteAllText(stateFile, "{\"step\":\"other\",\"outcome\":{\"kind\":\"result\",\"step\":\"other\",\"value\":1}}\n")

        let clock = TimerObservingClock()
        let pollInterval = TimeSpan.FromMilliseconds(50)
        let tailer = StepStateTailer(stateFile, clock, pollInterval)
        using let harness = InMemoryPeerHarness()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, tailer, clock, false)
        File.AppendAllText(stateFile, "{\"step\":\"target\",\"outcome\":{\"kind\":\"result\"")
        using let caller = CancellationTokenSource()
        let run = engine.RunAsync(PeerJson.Parse("[{\"wait\":{\"step\":\"target\"}}]"), caller.Token)
        try {
            let _ = await clock.Armed.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.False(run.IsCompleted)
            File.AppendAllText(stateFile, ",\"step\":\"target\",\"value\":2}}\n")
            clock.Inner.Advance(pollInterval)
            let outcome = await run.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(0, outcome.ExitCode)
        } finally {
            caller.Cancel()
        }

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
        await run.WaitAsync(TestWatchdog.Timeout)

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
    public async func Stderr_PropagatesCancellationWithoutWritingADiagnostic() Task {
        using let harness = InMemoryPeerHarness()
        using let cancellation = CancellationTokenSource()
        cancellation.Cancel()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
        let script = PeerJson.Parse("[{\"stderr\":{\"text\":\"must not be written\"}}]")
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> engine.RunAsync(script, cancellation.Token))
        Assert.Empty(harness.StderrText)
    }

    @Fact
    public async func CloseTransport_ClosesOutputWithoutExitingAndBlocksFurtherTransportOps() Task {
        let clock = ManualTimeProvider()
        using let harness = InMemoryPeerHarness()
        let waiter = ManualStepWaiter()
        let script = PeerJson.Parse(
            "[{\"closeTransport\":{}},{\"stderr\":{\"text\":\"still-alive\"}},{\"wait\":{\"step\":\"release\"}},{\"exit\":{\"code\":0}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, waiter, clock, false)
        let run = engine.RunAsync(script, CancellationToken.None)

        let hangGuard = TestWatchdog.Timeout
        try {
            // Client observes EOF on stdout before the peer finishes its wait/exit.
            let eof = await harness.ReadPeerFrameAsync().WaitAsync(hangGuard)
            Assert.Equal(JsonValueKind.Undefined, eof.ValueKind)
            await waiter.Requested.WaitAsync(hangGuard)
            Assert.False(run.IsCompleted)
            Assert.Contains("still-alive", harness.StderrText, StringComparison.Ordinal)
        } finally {
            waiter.Release()
        }
        let outcome = await run.WaitAsync(hangGuard)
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
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        try {
            let buf = [16]uint8
            let read = await proc.StandardOutput.BaseStream.ReadAsync(buf, 0, buf.Length, token).WaitAsync(token)
            Assert.Equal(0, read)
            Assert.False(proc.HasExited)
            let stdin = proc.StandardInput.BaseStream
            let bytes = Encoding.ASCII.GetBytes("must not reach closed transport")
            let _ = await Assert.ThrowsAnyAsync[IOException](() ->
                stdin.WriteAsync(bytes, 0, bytes.Length, token).WaitAsync(token))
            Assert.False(proc.HasExited)

            File.AppendAllText(stateFile, "{\"step\":\"release\",\"outcome\":{\"kind\":\"result\",\"step\":\"release\",\"value\":null}}\n")
            await proc.WaitForExitAsync(token)
            Assert.Equal(0, proc.ExitCode)
            let errText = await proc.StandardError.ReadToEndAsync(token).WaitAsync(token)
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
        let script = PeerJson.Parse("[{\"exit\":{\"code\":-4.2e1}},{\"expect\":{\"method\":\"ping\"}}]")
        let outcome = await PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
            .RunAsync(script, CancellationToken.None)
        Assert.Equal(-42, outcome.ExitCode)
        Assert.True(outcome.ExplicitExit)
    }

    @Fact
    public async func Quiet_PassesWithoutFramesAndPreservesNextFrameAndFailsOnEarlyFrame() Task {
        let clock = ManualTimeProvider()
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"quiet\":{\"ms\":3e2}},{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":true,\"message\":\"after-quiet\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, clock, true)
        let run = engine.RunAsync(script, CancellationToken.None)

        clock.Advance(TimeSpan.FromMilliseconds(299))
        Assert.False(run.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}")
        let reply = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("after-quiet", reply.GetProperty("result").GetProperty("message").GetString())
        harness.CloseClientInput()
        let _ = await run.WaitAsync(TestWatchdog.Timeout)

        // Negative: frame arriving during quiet window fails immediately.
        using let loud = InMemoryPeerHarness()
        let loudRun = PeerEngine(FixtureValidator(), loud.Transport, nil, clock, false)
            .RunAsync(PeerJson.Parse("[{\"quiet\":{\"ms\":5000}}]"), CancellationToken.None)
        await loud.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}")
        let ex = await Assert.ThrowsAsync[InvalidDataException](() -> loudRun.WaitAsync(TestWatchdog.Timeout))
        Assert.Contains("quiet window", ex.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func Quiet_ChecksReadableBytesAtTheDeadlineWithoutDiscardingPartialFrames(partial bool) Task {
        let clock = ManualTimeProvider()
        let body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}"
        let frame = Encoding.ASCII.GetBytes("Content-Length: ${body.Length}\r\n\r\n$body")
        using let stdin = MemoryStream(frame)
        using let output = MemoryStream()
        using let stderr = StringWriter()
        let probed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var readable = 0
        let transport = StreamPeerTransport(stdin, output, stderr, nil, () -> {
            let ready = Volatile.Read(in readable) - int32(stdin.Position)
            let _ = probed.TrySetResult()
            return ready
        }, clock)
        try {
            await probed.Task.WaitAsync(TestWatchdog.Timeout)
            let quiet = transport.CheckQuietAsync(TimeSpan.FromMilliseconds(1), clock, CancellationToken.None)
            clock.Advance(TimeSpan.FromTicks(3000))
            Volatile.Write(ref readable, if partial { frame.Length - 1 } else { frame.Length })
            clock.Advance(TimeSpan.FromTicks(7000))
            if !partial {
                let failure = await Assert.ThrowsAsync[InvalidDataException](() -> quiet.WaitAsync(TestWatchdog.Timeout))
                Assert.Contains("unexpected frame", failure.Message, StringComparison.Ordinal)
            } else {
                await quiet.WaitAsync(TestWatchdog.Timeout)
                Volatile.Write(ref readable, frame.Length)
                await transport.SealInboundAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
                Assert.True(transport.TryReadQueuedFrame(out let decoded))
                Assert.Equal("ping", decoded.GetProperty("method").GetString())
            }
        } finally {
            await transport.DisposeAsync()
        }
    }

    @Fact
    public async func Wait_AcceptsAnIntegralDecimalDuration() Task {
        let clock = ManualTimeProvider()
        using let harness = InMemoryPeerHarness()
        let run = PeerEngine(FixtureValidator(), harness.Transport, nil, clock, false)
            .RunAsync(PeerJson.Parse("[{\"wait\":{\"ms\":5.0}}]"), CancellationToken.None)
        clock.Advance(TimeSpan.FromMilliseconds(4))
        Assert.False(run.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let _ = await run.WaitAsync(TestWatchdog.Timeout)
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

    @Fact
    public async func ContentLengthCodec_RejectsHugeDeclaredLengthWithoutPreallocatingBody() Task {
        // Declared Int32.MaxValue must fail on the test-only body cap before allocating.
        using let huge = MemoryStream(Encoding.ASCII.GetBytes("Content-Length: 2147483647\r\n\r\n{}"))
        let ex1 = await Assert.ThrowsAsync[InvalidDataException](() -> ContentLengthReader(huge).ReadFrameAsync(CancellationToken.None))
        Assert.Contains("maximum body size", ex1.Message, StringComparison.Ordinal)

        // Large declared length under cap on a truncated stream reads incrementally and fails with EOF.
        using let truncated = MemoryStream(Encoding.ASCII.GetBytes("Content-Length: 10000000\r\n\r\n{}"))
        let ex2 = await Assert.ThrowsAsync[InvalidDataException](() -> ContentLengthReader(truncated).ReadFrameAsync(CancellationToken.None))
        Assert.Contains("unexpected EOF in Content-Length body", ex2.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func ExitAndCloseTransport_FailWhenInvalidOrUnexpectedInboundFrameWasAlreadyQueued() Task {
        // Join the input pump so these frames are queued before the terminal entry runs.
        using let h1 = InMemoryPeerHarness()
        await h1.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"unexpected\":1}}")
        await h1.Transport.SealInboundAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        let exitScript = PeerJson.Parse("[{\"exit\":{\"code\":0}}]")
        let ex1 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), h1.Transport, nil, TimeProvider.System, true)
                .RunAsync(exitScript, CancellationToken.None))
        Assert.Contains("failed schema validation", ex1.Message, StringComparison.Ordinal)

        // Regression for closeTransport discarding queued schema-invalid frame.
        using let h2 = InMemoryPeerHarness()
        await h2.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"unexpected\":1}}")
        await h2.Transport.SealInboundAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        let closeScript = PeerJson.Parse("[{\"closeTransport\":{}},{\"exit\":{\"code\":0}}]")
        let ex2 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), h2.Transport, nil, TimeProvider.System, true)
                .RunAsync(closeScript, CancellationToken.None))
        Assert.Contains("failed schema validation", ex2.Message, StringComparison.Ordinal)

        // Regression for closeTransport discarding a queued framing error.
        using let h3 = InMemoryPeerHarness()
        await h3.SendRawClientBytesAsync(Encoding.ASCII.GetBytes("Content-Length: -1\r\n\r\n{}"))
        await h3.Transport.SealInboundAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        let ex3 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), h3.Transport, nil, TimeProvider.System, true)
                .RunAsync(closeScript, CancellationToken.None))
        Assert.Contains("framing error", ex3.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func AnyOrder_BacktracksAcrossOverlappingPatternsForSameMethod() Task {
        using let harness = InMemoryPeerHarness()
        // Candidate 0 is unrestricted; Candidate 1 requires message: "special".
        // Arriving in order "special", "ordinary" fails under greedy matching but succeeds with backtracking.
        let script = PeerJson.Parse(
            "[{\"anyOrder\":[" +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"$$capture:other\"},\"as\":\"any\"}}," +
            "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"special\"},\"as\":\"spec\"}}" +
            "]}," +
            "{\"reply\":{\"to\":\"spec\",\"result\":{\"ok\":true,\"message\":\"matched-special\"}}}," +
            "{\"reply\":{\"to\":\"any\",\"result\":{\"ok\":true,\"message\":\"$$ref:other\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(script, CancellationToken.None)

        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"message\":\"special\"}}")
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\",\"params\":{\"message\":\"ordinary\"}}")

        let r1 = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        let r2 = await harness.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(1, r1.GetProperty("id").GetInt32())
        Assert.Equal("matched-special", r1.GetProperty("result").GetProperty("message").GetString())
        Assert.Equal(2, r2.GetProperty("id").GetInt32())
        Assert.Equal("ordinary", r2.GetProperty("result").GetProperty("message").GetString())

        harness.CloseClientInput()
        let _ = await run.WaitAsync(TestWatchdog.Timeout)
    }

    @Fact
    public async func AnyOrder_BindsCapturesInDeclarationOrderRegardlessOfArrival() Task {
        using let harness = InMemoryPeerHarness()
        let script = PeerJson.Parse(
            "[{\"anyOrder\":[" +
            "{\"expect\":{\"method\":\"echo\",\"params\":{\"tag\":\"first\",\"value\":\"$$capture:v\"}}}," +
            "{\"expect\":{\"method\":\"echo\",\"params\":{\"tag\":\"second\",\"value\":\"$$ref:v\"}}}]}]"
        )
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"echo\",\"params\":{\"tag\":\"second\",\"value\":17}}")
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"echo\",\"params\":{\"tag\":\"first\",\"value\":17}}")
        let _ = await PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
            .RunAsync(script, CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
    }

    @Theory
    @InlineData(false, "no candidate frame")
    @InlineData(true, "matching search budget exceeded")
    public async func AnyOrder_PrunesImpossibleLiteralsAndBoundsAmbiguousReferenceSearch(useReference bool, expected string) Task {
        using let harness = InMemoryPeerHarness()
        let expectations = List[string]()
        for i in 0 ... 11 {
            let expectation = if i == 0 { "{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"$$capture:v\"}}}" }
                              else { "{\"expect\":{\"method\":\"ping\"}}" }
            expectations.Add(expectation)
            await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":${i + 1},\"method\":\"ping\",\"params\":{\"message\":\"$i\"}}")
        }
        let lastPattern = if useReference { "$$ref:v" } else { "missing" }
        expectations.Add("{\"expect\":{\"method\":\"ping\",\"params\":{\"message\":\"$lastPattern\"}}}")
        await harness.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":12,\"method\":\"ping\",\"params\":{\"message\":\"12\"}}")
        let script = PeerJson.Parse("[{\"anyOrder\":[" + string.Join(",", expectations) + "]}]")
        let ex = await Assert.ThrowsAsync[InvalidDataException](() -> PeerEngine(FixtureValidator(), harness.Transport, nil, TimeProvider.System, false)
            .RunAsync(script, CancellationToken.None).WaitAsync(TestWatchdog.Timeout))
        Assert.Contains(expected, ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func DuplicateInFlightClientRequestId_FailsWhileSequentialReuseAfterReplySucceeds() Task {
        // Negative: 2 concurrent requests with wire ID 1 under different aliases MUST fail.
        using let dup = InMemoryPeerHarness()
        let dupScript = PeerJson.Parse(
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p1\"}}," +
            "{\"expect\":{\"method\":\"ping\",\"as\":\"p2\"}}]"
        )
        await dup.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"message\":\"a\"}}")
        await dup.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"message\":\"b\"}}")
        let ex = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), dup.Transport, nil, TimeProvider.System, false)
                .RunAsync(dupScript, CancellationToken.None))
        Assert.Contains("duplicate in-flight request id 1", ex.Message, StringComparison.Ordinal)

        // Positive: sequential reuse of wire ID 1 after reply MUST succeed.
        using let reuse = InMemoryPeerHarness()
        let reuseScript = PeerJson.Parse(
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p1\"}}," +
            "{\"reply\":{\"to\":\"p1\",\"result\":{\"ok\":true,\"message\":\"first\"}}}," +
            "{\"expect\":{\"method\":\"ping\",\"as\":\"p2\"}}," +
            "{\"reply\":{\"to\":\"p2\",\"result\":{\"ok\":true,\"message\":\"second\"}}}]"
        )
        let engine = PeerEngine(FixtureValidator(), reuse.Transport, nil, TimeProvider.System, true)
        let run = engine.RunAsync(reuseScript, CancellationToken.None)
        await reuse.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"message\":\"a\"}}")
        let r1 = await reuse.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("first", r1.GetProperty("result").GetProperty("message").GetString())
        await reuse.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1e0,\"method\":\"ping\",\"params\":{\"message\":\"b\"}}")
        let r2 = await reuse.ReadPeerFrameAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("second", r2.GetProperty("result").GetProperty("message").GetString())
        reuse.CloseClientInput()
        let _ = await run.WaitAsync(TestWatchdog.Timeout)
    }

    @Fact
    public async func WaitStep_PropagatesTruncatedInputWithoutWaitingForTheDeadline() Task {
        using let harness = InMemoryPeerHarness()
        let waiter = ManualStepWaiter()
        let run = PeerEngine(FixtureValidator(), harness.Transport, waiter, ManualTimeProvider(), false)
            .RunAsync(PeerJson.Parse("[{\"wait\":{\"step\":\"unreachable\"}}]"), CancellationToken.None)
        let hangGuard = TestWatchdog.Timeout
        try {
            await waiter.Requested.WaitAsync(hangGuard)
            await harness.SendRawClientBytesAsync(Encoding.ASCII.GetBytes("Content-Length: 20\r\n\r\n{")).WaitAsync(hangGuard)
            harness.CloseClientInput()
            let ex = await Assert.ThrowsAsync[InvalidDataException](() -> run).WaitAsync(hangGuard)
            Assert.Contains("framing error: unexpected EOF", ex.Message, StringComparison.Ordinal)
        } finally {
            waiter.Release()
        }
    }

    @Fact
    public async func WaitStep_AbortsCleanlyWhenPeerInputDisconnects() Task {
        using let dir = TestTempDirectory("peer-wait-orphan")
        let script = dir.ChildPath("disconnect.json")
        let state = dir.ChildPath("state.ndjson")
        File.WriteAllText(script, "[{\"wait\":{\"step\":\"never-arrives\"}}]")
        File.WriteAllText(state, "")

        // The driver must time out before the peer deadline can decide the outcome.
        let start = PeerStart(script)
        start.ArgumentList.Add("--state-file")
        start.ArgumentList.Add(state)
        start.ArgumentList.Add("--timeout-ms")
        start.ArgumentList.Add("120000")
        using let proc = Process.Start(start)!!
        try {
            proc.StandardInput.Close()
            await proc.WaitForExitAsync().WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(1, proc.ExitCode)
            let error = await proc.StandardError.ReadToEndAsync().WaitAsync(TestWatchdog.Timeout)
            Assert.Contains("disconnected", error, StringComparison.Ordinal)
        } finally {
            if !proc.HasExited { proc.Kill(true) }
        }
    }

    @Fact
    public async func WaitStep_ExpiresAtThePeerDeadlineAfterClosingTransport() Task {
        using let harness = InMemoryPeerHarness()
        let waiter = ManualStepWaiter()
        let clock = TimerObservingClock()
        let engine = PeerEngine(FixtureValidator(), harness.Transport, waiter, clock, true)
        let script = PeerJson.Parse("[{\"closeTransport\":{}},{\"wait\":{\"step\":\"stalled\"}}]")
        var watchdogFired = false
        using let watchdog = clock.Inner.CreateTimer(_ -> { watchdogFired = true }, nil,
            Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
        let hangGuard = TestWatchdog.Timeout
        let run = PeerLifetime.RunAsync(engine, script, 200, watchdog, clock)
        try {
            await waiter.Requested.WaitAsync(hangGuard)
            Assert.Equal("stalled", waiter.RequestedStep)
            Assert.Equal(TimeSpan.FromMilliseconds(200), await clock.Armed.Task.WaitAsync(hangGuard))
            Assert.True(waiter.RequestedToken.CanBeCanceled)
            clock.Inner.Advance(TimeSpan.FromMilliseconds(199))
            Assert.False(waiter.RequestedToken.IsCancellationRequested)
            Assert.False(run.IsCompleted)
            clock.Inner.Advance(TimeSpan.FromMilliseconds(1))
            Assert.True(waiter.RequestedToken.IsCancellationRequested)
            let error = await Assert.ThrowsAsync[TimeoutException](() -> run).WaitAsync(hangGuard)
            Assert.Contains("peer timed out after 200 ms", error.Message, StringComparison.Ordinal)
            Assert.False(watchdogFired)
        } finally {
            waiter.Release()
        }
    }
}
