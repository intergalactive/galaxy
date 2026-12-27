package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Sdk
import Microsoft.Extensions.Logging
import System
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkRpcRequestsTests {
    @Fact
    public async func UnreadableErrorDataMemberDoesNotHideTheLastRemoteStack() Task {
        let peer = RequestPeer(FramingKind.ContentLength)
        try {
            let call = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            let data = "{\"stack\":\"first\",\"stack\":\"remote\",\"\\uD800extension\":0}"
            await peer.SendRawAsync(FramingKind.ContentLength, "{\"jsonrpc\":\"2.0\",\"id\":" + id +
                ",\"error\":{\"code\":-32001,\"message\":\"remote error\",\"data\":" + data + "}}")

            let failure = await Assert.ThrowsAsync[GalaxyRpcException](() -> call.WaitAsync(peer.Deadline))
            Assert.Equal(-32001, failure.Code)
            Assert.Equal("remote error", failure.Message)
            Assert.Equal("remote", failure.StackTrace)
            Assert.Equal(data, failure.Data!!.GetRawText())
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func ExitAtWriteAdmissionStopsWritesWithoutClosingReader() Task {
        var exited = false
        let flush = SdkFlushGate()
        let _ = flush.Release.TrySetResult(nil)
        let peer = RequestPeer(FramingKind.ContentLength, flushGate: flush, serializer: request -> {
            if request.Method == "after-exit" { exited = true }
            return JsonSerializer.SerializeToUtf8Bytes(request, SdkJsonContext.Outgoing.SdkOutboundRequest)
        }, childExited: () -> exited)
        try {
            let pending = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let sent = await peer.ReadAsync()
            let suppressed = peer.Requests.CallAsync("after-exit", nil, CancellationToken.None)
            await peer.Requests.WriterCompletion!!.WaitAsync(peer.Deadline)
            Assert.Equal(1, flush.Writes)
            await peer.ReplyAsync(sent.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await pending).GetBoolean())
            peer.CloseReplies()
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> suppressed)
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func UnrelatedMemberComparisonFailureDoesNotHideRecognizedReplyFields() Task {
        var faults = 0
        let beforeCompare Action[JsonProperty] = property -> {
            if property.NameEquals("fixture") {
                faults += 1
                throw JsonException("Injected member-name comparison failure")
            }
        }
        let peer = RequestPeer(FramingKind.Ndjson, beforeMemberCompare: beforeCompare)
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.SendAsync("{\"id\":\"unused\",\"jsonrpc\":\"1.0\",\"result\":false,\"fixture\":true," +
                "\"id\":" + id + ",\"jsonrpc\":\"2.0\",\"result\":null}")
            Assert.Equal(JsonValueKind.Null, (await first.WaitAsync(peer.Deadline)).ValueKind)

            let second = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let next = await peer.ReadAsync()
            Assert.Equal("status.get", next.GetProperty("method").GetString())
            await peer.ReplyAsync(next.GetProperty("id").GetRawText(),
                "\"error\":{\"code\":-32603,\"fixture\":true,\"code\":-32602,\"message\":\"Invalid params\",\"data\":null}")
            let error = await Assert.ThrowsAsync[GalaxyRpcException](() -> second.WaitAsync(peer.Deadline))
            Assert.Equal(-32602, error.Code)
            Assert.Equal(JsonValueKind.Null, error.Data!!.ValueKind)
            Assert.Equal(2, faults)
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func MatchingIdWithoutAResponseMarkerDoesNotClaimTheCall() Task {
        let peer = RequestPeer(FramingKind.ContentLength)
        try {
            let call = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + id + "}")
            await peer.ReplyAsync(id, "\"error\":null")
            await peer.ReplyAsync(id, "\"error\":false")
            await peer.ReplyAsync(id, "\"error\":0")
            await peer.ReplyAsync(id, "\"error\":\"\"")
            await peer.ReplyAsync(id, "\"result\":null")
            Assert.Equal(JsonValueKind.Null, (await call.WaitAsync(peer.Deadline)).ValueKind)

            let next = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            Assert.Equal("ping", request.GetProperty("method").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"error\":true")
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> next.WaitAsync(peer.Deadline))
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData("method", "\"result\":true", true)
    @InlineData("error", "\"result\":true", true)
    @InlineData("result", "\"error\":{\"code\":-32602,\"message\":\"Invalid params\"}", true)
    @InlineData("result", "\"result\":true", false)
    @InlineData("id", "\"result\":true", false)
    public async func LookupFailureUsesOnlyIndependentResponseEvidence(property string, body string, identifiable bool) Task {
        let lookup Action[JsonElement, string] = (message, name) -> {
            if name == property && message.TryGetProperty("fixture", out _) {
                throw JsonException("Injected SDK envelope lookup failure")
            }
        }
        let peer = RequestPeer(FramingKind.Ndjson, beforeEnvelopeLookup: lookup)
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.ReplyAsync(id, "\"fixture\":true," + body)
            await peer.ReplyAsync(id, "\"result\":\"actual\"")
            if identifiable {
                let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> first.WaitAsync(peer.Deadline))
            } else {
                Assert.Equal("actual", (await first.WaitAsync(peer.Deadline)).GetString())
            }

            let second = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            Assert.Equal("status.get", request.GetProperty("method").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await second.WaitAsync(peer.Deadline)).GetBoolean())
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(FramingKind.ContentLength, false)
    @InlineData(FramingKind.ContentLength, true)
    @InlineData(FramingKind.Ndjson, false)
    @InlineData(FramingKind.Ndjson, true)
    public async func CancellationSendsMatchingIdButLetsTheReplyDecide(framing FramingKind, committed bool) Task {
        let peer = RequestPeer(framing)
        using let cancel = CancellationTokenSource()
        try {
            using let parameters = JsonDocument.Parse("{\"since\":1152921504606846976}")
            let call = peer.Requests.CallAsync("localModels.list", parameters.RootElement, cancel.Token)
            let request = await peer.ReadAsync()
            let id = request.GetProperty("id").GetRawText()
            Assert.Equal(JsonValueKind.Number, request.GetProperty("id").ValueKind)
            Assert.Equal("2.0", request.GetProperty("jsonrpc").GetString())
            Assert.Equal("localModels.list", request.GetProperty("method").GetString())
            Assert.Equal("1152921504606846976", request.GetProperty("params").GetProperty("since").GetRawText())

            cancel.Cancel()
            let notice = await peer.ReadAsync()
            Assert.Equal("$/cancelRequest", notice.GetProperty("method").GetString())
            Assert.False(notice.TryGetProperty("id", out _))
            Assert.Equal(id, notice.GetProperty("params").GetProperty("id").GetRawText())
            Assert.False(call.IsCompleted)
            if committed {
                await peer.ReplyAsync(id, "\"result\":{\"size\":1152921504606846977}")
                let result = await call.WaitAsync(peer.Deadline)
                Assert.Equal("1152921504606846977", result.GetProperty("size").GetRawText())
            } else {
                await peer.ReplyAsync(id, "\"error\":{\"code\":-32800,\"message\":\"Request cancelled.\"}")
                let error = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> call.WaitAsync(peer.Deadline))
                Assert.Equal(cancel.Token, error.CancellationToken)
            }
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func ASettledResultIsNotCancelledAndInboundMethodsDoNotSettleCalls(framing FramingKind) Task {
        let peer = RequestPeer(framing)
        using let cancel = CancellationTokenSource()
        try {
            let first = peer.Requests.CallAsync("ping", nil, cancel.Token)
            let firstRequest = await peer.ReadAsync()
            let firstId = firstRequest.GetProperty("id").GetRawText()
            Assert.False(firstRequest.TryGetProperty("params", out _))
            await peer.ReplyAsync(firstId, "\"method\":\"model.resolve\",\"params\":{}")
            let unhandled = await peer.ReadAsync()
            Assert.Equal(firstId, unhandled.GetProperty("id").GetRawText())
            Assert.Equal(-32601, unhandled.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Equal("Unhandled method model.resolve", unhandled.GetProperty("error").GetProperty("message").GetString())
            await peer.ReplyAsync(firstId, "\"result\":null")
            let result = await first.WaitAsync(peer.Deadline)
            Assert.Equal(JsonValueKind.Null, result.ValueKind)
            cancel.Cancel()

            let second = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let secondRequest = await peer.ReadAsync()
            Assert.Equal("status.get", secondRequest.GetProperty("method").GetString())
            let secondId = secondRequest.GetProperty("id").GetRawText()
            Assert.NotEqual(firstId, secondId)
            await peer.ReplyAsync(secondId, "\"error\":{\"code\":-32602,\"message\":\"Invalid params\",\"data\":null}")
            let error = await Assert.ThrowsAsync[GalaxyRpcException](() -> second.WaitAsync(peer.Deadline))
            Assert.Equal(-32602, error.Code)
            Assert.Equal(JsonValueKind.Null, error.Data!!.ValueKind)
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func PendingRequestsFinishOnEof(framing FramingKind) Task {
        let peer = RequestPeer(framing)
        using let cancel = CancellationTokenSource()
        try {
            let first = peer.Requests.CallAsync("ping", nil, cancel.Token)
            let second = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let firstWire = await peer.ReadAsync()
            let secondWire = await peer.ReadAsync()
            Assert.Equal("ping", firstWire.GetProperty("method").GetString())
            Assert.Equal("status.get", secondWire.GetProperty("method").GetString())
            let firstId = firstWire.GetProperty("id").GetRawText()
            let secondId = secondWire.GetProperty("id").GetRawText()
            await peer.ReplyAsync(secondId, "\"result\":\"ready\"")
            Assert.Equal("ready", (await second.WaitAsync(peer.Deadline)).GetString())
            Assert.False(first.IsCompleted)

            let third = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let thirdWire = await peer.ReadAsync()
            Assert.NotEqual(firstId, thirdWire.GetProperty("id").GetRawText())
            cancel.Cancel()
            let _ = await peer.ReadAsync()
            peer.CloseReplies()
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> first.WaitAsync(peer.Deadline))
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> third.WaitAsync(peer.Deadline))
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() ->
                peer.Requests.CallAsync("ping", nil, CancellationToken.None).WaitAsync(peer.Deadline))
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(FramingKind.ContentLength, false)
    @InlineData(FramingKind.Ndjson, false)
    @InlineData(FramingKind.ContentLength, true)
    public async func ALocalMessageFailureDoesNotWriteOrFailOtherRequests(framing FramingKind, overCap bool) Task {
        let peer = RequestPeer(framing, maxOutboundBodyBytes: overCap ? 128 : Limits.MaxContentLengthBodyBytes)
        try {
            using let parameters = JsonDocument.Parse(overCap ? "{\"blob\":\"" + String('x', 128) + "\"}" :
                String('[', 64) + "0" + String(']', 64))
            let invalid = peer.Requests.CallAsync("invalid", parameters.RootElement, CancellationToken.None)
            let valid = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let _ = await Assert.ThrowsAsync[JsonException](() -> invalid.WaitAsync(peer.Deadline))
            let request = await peer.ReadAsync()
            Assert.Equal("ping", request.GetProperty("method").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await valid.WaitAsync(peer.Deadline)).GetBoolean())
        } finally { await peer.FinishAsync() }
    }
}

internal class RequestPeer {
    private let requests Pipe = Pipe(PipeOptions(pauseWriterThreshold: 1L, resumeWriterThreshold: 1L))
    private let replies Pipe = Pipe()
    private let wire SdkJsonTransport
    private let run Task
    private let timeout CancellationTokenSource = CancellationTokenSource(TimeSpan.FromSeconds(15))
    private var repliesClosed bool
    internal prop Deadline CancellationToken -> timeout.Token
    internal prop Requests SdkRpcRequests { get; }
    internal prop Completion Task -> run

    internal init(framing FramingKind, resolveCallback Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?]? = nil,
                  decoder Func[ReadOnlyMemory[uint8], JsonElement]? = nil,
                  serializer Func[SdkOutboundRequest, []uint8]? = nil,
                  callbackSerializer Func[SdkCancellationId.SdkCallbackReply, []uint8]? = nil,
                  scheduleCallback Action[Func[Task]]? = nil,
                  logger ILogger? = nil,
                  beforeEnvelopeLookup Action[JsonElement, string]? = nil,
                  beforeMemberCompare Action[JsonProperty]? = nil,
                  flushGate SdkFlushGate? = nil,
                  connectionStop CancellationToken = default(CancellationToken),
                  maxOutboundBodyBytes int32 = Limits.MaxContentLengthBodyBytes, childExited Func[bool]? = nil) {
        wire = SdkJsonTransport(requests.Reader, replies.Writer, framing)
        let output PipeWriter = flushGate == nil ? requests.Writer : GatedSdkPipeWriter(requests.Writer, flushGate)
        Requests = SdkRpcRequests(SdkJsonTransport(replies.Reader, output, framing, decoder, maxOutboundBodyBytes), resolveCallback, serializer,
            callbackSerializer, scheduleCallback, logger, beforeEnvelopeLookup, beforeMemberCompare, childExited: childExited)
        run = Requests.RunAsync(connectionStop)
    }

    internal class SdkFlushGate {
        internal let Entered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource[Exception?] = TaskCompletionSource[Exception?](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let FirstResult FlushResult?
        internal var Writes int32

        internal init(firstResult FlushResult? = nil) { FirstResult = firstResult }
    }

    internal class GatedSdkPipeWriter : PipeWriter {
        private let inner PipeWriter
        private let gate SdkFlushGate

        internal init(inner PipeWriter, gate SdkFlushGate) {
            this.inner = inner
            this.gate = gate
        }

        public override func Advance(bytes int32) { inner.Advance(bytes) }
        public override func GetMemory(sizeHint int32) Memory[uint8] -> inner.GetMemory(sizeHint)
        public override func GetSpan(sizeHint int32) Span[uint8] -> inner.GetSpan(sizeHint)
        public override func CancelPendingFlush() { inner.CancelPendingFlush() }
        public override func Complete(exception Exception?) { inner.Complete(exception) }

        public override func WriteAsync(source ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[FlushResult] {
            let _ = Interlocked.Increment(ref gate.Writes)
            return base.WriteAsync(source, cancellationToken)
        }

        public override async func FlushAsync(cancellationToken CancellationToken) ValueTask[FlushResult] {
            if gate.Entered.TrySetResult(true) {
                // Deliberately let the test choose whether the in-flight flush observes cancellation.
                if let error = await gate.Release.Task.WaitAsync(TimeSpan.FromSeconds(15)) { throw error }
                if let result = gate.FirstResult { return result }
            }
            return await inner.FlushAsync(cancellationToken)
        }
    }

    internal async func ReadAsync() Task[JsonElement] ->
        await wire.ReadAsync(Deadline) ?? throw InvalidOperationException("Unexpected end of peer input.")

    internal func ReplyAsync(id string, body string) Task ->
        SendAsync("{\"jsonrpc\":\"2.0\",\"id\":" + id + "," + body + "}")

    internal async func SendAsync(json string) Task {
        using let document = JsonDocument.Parse(json)
        let _ = await wire.WriteAsync(document.RootElement, Deadline)
    }

    internal async func SendRawAsync(framing FramingKind, json string) Task {
        let frame = framing == FramingKind.Ndjson ? json + "\n" :
            "Content-Length: ${Encoding.UTF8.GetByteCount(json)}\r\n\r\n" + json
        let _ = await replies.Writer.WriteAsync(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(frame)), Deadline)
    }

    internal async func EndWithUnterminatedLineAsync() Task {
        let _ = await replies.Writer.WriteAsync(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes("{}")), Deadline)
        CloseReplies()
    }

    internal func FailOutput(error Exception) { requests.Reader.Complete(error) }

    internal func CloseReplies() {
        if repliesClosed { return }
        repliesClosed = true
        replies.Writer.Complete()
    }

    internal async func FinishAsync() Task {
        CloseReplies()
        try { await run.WaitAsync(Deadline) }
        finally {
            replies.Reader.Complete()
            requests.Writer.Complete()
            requests.Reader.Complete()
            timeout.Dispose()
        }
    }
}
