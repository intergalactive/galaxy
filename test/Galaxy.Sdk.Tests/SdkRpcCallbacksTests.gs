package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Sdk
import System
import System.IO
import System.Threading
import System.Threading.Tasks
import System.Text.Json
import Xunit

public class SdkRpcCallbacksTests {
    @Theory
    @InlineData("1", "1.0", true)
    @InlineData("1", "1e0", true)
    @InlineData("-0.00", "0e99", true)
    @InlineData("0.001", "1e-3", true)
    @InlineData("10e2147483648", "1E+2147483649", true)
    @InlineData("9007199254740993", "9007199254740992.0", false)
    @InlineData("1.0000000000000000000000000001", "1", false)
    @InlineData("0.1000000000000000000000000001", "0.1", false)
    @InlineData("\"1\"", "1", false)
    @InlineData("\"a\\uD800\\n\"", "\"\\u0061\\ud800\\u000a\"", true)
    @InlineData("\"\\uD800\"", "\"\\uD801\"", false)
    @InlineData("\"\\uD800\"", "\"\\uFFFD\"", false)
    @InlineData("\"\\uD83D\\uDE00\"", "\"😀\"", true)
    public func CallbackComparisonPreservesExactIdentity(left string, right string, same bool) {
        let a = SdkCallbackId.ComparisonKey(JsonElement.Parse(left))
        let b = SdkCallbackId.ComparisonKey(JsonElement.Parse(right))
        Assert.NotNull(a)
        Assert.NotNull(b)
        Assert.Equal(same, String.Equals(a, b, StringComparison.Ordinal))
    }

    @Fact
    public async func SharedRpcEchoVectorsKeepWireIds() Task {
        using let vectors = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "framing-vectors.json")))
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] =
            (_, _) -> _ -> Task.FromResult(JsonElement.Parse("true"))
        for vector in vectors.RootElement.GetProperty("rpcEcho").EnumerateArray() {
            let _ = FramingSelector.TryParse(vector.GetProperty("framing").GetString(), out let framing)
            let peer = RequestPeer(framing, resolveCallback: resolve)
            try {
                await peer.SendRawAsync(framing, vector.GetProperty("body").GetString()!!)
                let reply = await peer.ReadAsync()
                Assert.Equal(vector.GetProperty("replyId").GetString(), reply.GetProperty("id").GetRawText())
                Assert.True(reply.GetProperty("result").GetBoolean())
            } finally { await peer.FinishAsync() }
        }
    }

    @Fact
    public async func OversizedCallbackIdIsNotDispatchedOrEchoed() Task {
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] =
            (_, _) -> _ -> Task.FromResult(JsonElement.Parse("true"))
        let peer = RequestPeer(FramingKind.ContentLength, resolveCallback: resolve)
        try {
            await peer.ReplyAsync("\"" + String('x', Limits.MaxRawRequestIdBytes) + "\"", "\"method\":\"model.resolve\"")
            let error = await peer.ReadAsync()
            Assert.Equal(JsonValueKind.Null, error.GetProperty("id").ValueKind)
            Assert.Equal(-32600, error.GetProperty("error").GetProperty("code").GetInt32())
            await peer.ReplyAsync("7", "\"method\":\"model.resolve\"")
            Assert.True((await peer.ReadAsync()).GetProperty("result").GetBoolean())
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func LastDuplicateMethodAndParamsAreUsedForCallbacks() Task {
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (method, parameters) -> {
            if method == "model.resolve" { return _ -> Task.FromResult(parameters!!.GetProperty("value")) }
            return nil
        }
        let peer = RequestPeer(FramingKind.ContentLength, resolve)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.ReplyAsync(id, "\"method\":\"model.unhandled\",\"params\":{\"value\":1}," +
                "\"method\":\"model.resolve\",\"params\":{\"value\":2}")
            let reply = await peer.ReadAsync()
            Assert.Equal(id, reply.GetProperty("id").GetRawText())
            Assert.Equal(2, reply.GetProperty("result").GetInt32())
            Assert.False(outbound.IsCompleted)
            await peer.ReplyAsync(id, "\"result\":true")
            Assert.True((await outbound.WaitAsync(peer.Deadline)).GetBoolean())
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func SharedRpcClassificationVectorsLeavePendingResponseAlone(framing FramingKind) Task {
        using let vectors = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "framing-vectors.json")))
        var dispatched = 0
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (_, _) -> _ -> {
            let _ = Interlocked.Increment(ref dispatched)
            return Task.FromResult(JsonElement.Parse("true"))
        }
        let peer = RequestPeer(framing, resolve)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            Assert.Equal("1", id)
            var expectedDispatches = 0
            for vector in vectors.RootElement.GetProperty("rpcClassification").EnumerateArray() {
                await peer.SendRawAsync(framing, vector.GetProperty("body").GetString()!!)
                let reply = await peer.ReadAsync()
                let replyId = reply.GetProperty("id")
                if vector.TryGetProperty("rpcError", out let code) {
                    Assert.Equal(JsonValueKind.Null, replyId.ValueKind)
                    Assert.Equal(code.GetInt32(), reply.GetProperty("error").GetProperty("code").GetInt32())
                } else {
                    Assert.Equal(vector.GetProperty("replyId").GetString(), replyId.GetRawText())
                    Assert.True(reply.GetProperty("result").GetBoolean())
                    expectedDispatches += 1
                }
                Assert.Equal(expectedDispatches, Volatile.Read(in dispatched))
                Assert.False(outbound.IsCompleted)
            }
            await peer.ReplyAsync(id, "\"result\":true")
            Assert.True((await outbound.WaitAsync(peer.Deadline)).GetBoolean())
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func EnvelopeLookupFailuresDoNotCloseOrMisroutePendingCalls() Task {
        let scheduled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let schedule Action[Func[Task]] = _ -> { let _ = scheduled.TrySetResult(true) }
        let validationFailure = JsonException("Injected response lookup failure")
        let lookup Action[JsonElement, string] = (message, name) -> {
            if name == "method" && message.TryGetProperty("method", out let notice) && notice.ValueEquals("workflow.changed") {
                throw InvalidOperationException("Injected envelope lookup failure")
            }
            if name == "params" && message.TryGetProperty("method", out let method) && method.ValueEquals("model.resolve") {
                throw JsonException("Injected params lookup failure")
            }
            if name == "jsonrpc" && message.TryGetProperty("result", out let value) &&
                value.ValueKind == JsonValueKind.String && value.ValueEquals("validation") {
                throw validationFailure
            }
        }
        let peer = RequestPeer(FramingKind.Ndjson, scheduleCallback: schedule, beforeEnvelopeLookup: lookup)
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"workflow.changed\"}")
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"model.resolve\",\"params\":{}}")
            await peer.ReplyAsync(id, "\"method\":\"model.resolve\",\"params\":{}")
            let invalid = await peer.ReadAsync()
            Assert.Equal(JsonValueKind.Null, invalid.GetProperty("id").ValueKind)
            Assert.Equal(-32600, invalid.GetProperty("error").GetProperty("code").GetInt32())
            Assert.False(scheduled.Task.IsCompleted)
            Assert.False(first.IsCompleted)
            await peer.ReplyAsync(id, "\"result\":true")
            Assert.True((await first.WaitAsync(peer.Deadline)).GetBoolean())

            let second = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let secondId = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.ReplyAsync(secondId, "\"result\":\"validation\"")
            let error = await Assert.ThrowsAsync[JsonException](() -> second.WaitAsync(peer.Deadline))
            Assert.Same(validationFailure, error)

            let next = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            Assert.Equal("status.get", request.GetProperty("method").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await next.WaitAsync(peer.Deadline)).GetBoolean())
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(FramingKind.ContentLength, "\"1.0\"")
    @InlineData(FramingKind.Ndjson, "2")
    public async func WrongVersionCallbackIsRejectedWithoutClosingOrDispatching(framing FramingKind, version string) Task {
        let scheduled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let schedule Action[Func[Task]] = _ -> { let _ = scheduled.TrySetResult(true) }
        let peer = RequestPeer(framing, scheduleCallback: schedule)
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let firstId = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            let prefix = "{\"jsonrpc\":" + version
            await peer.SendAsync(prefix + ",\"method\":\"model.resolve\"}")
            await peer.SendAsync(prefix + ",\"method\":\"model.resolve\",\"id\":" + firstId + "}")
            let error = await peer.ReadAsync()
            Assert.Equal(JsonValueKind.Null, error.GetProperty("id").ValueKind)
            Assert.Equal(-32600, error.GetProperty("error").GetProperty("code").GetInt32())
            Assert.False(scheduled.Task.IsCompleted)
            Assert.False(first.IsCompleted)
            await peer.SendAsync(prefix + ",\"id\":null,\"error\":{\"code\":-32600,\"message\":\"Invalid Request\"}}")
            await peer.ReplyAsync(firstId, "\"result\":true")
            Assert.True((await first.WaitAsync(peer.Deadline)).GetBoolean())

            let invalidReply = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let replyId = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.SendAsync(prefix + ",\"id\":" + replyId + ",\"result\":true}")
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> invalidReply.WaitAsync(peer.Deadline))

            let next = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            Assert.Equal("status.get", request.GetProperty("method").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await next.WaitAsync(peer.Deadline)).GetBoolean())
            Assert.False(scheduled.Task.IsCompleted)
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func RemovalBeforeTheWorkerClaimsStartSkipsDispatch(closeConnection bool) Task {
        let scheduled = TaskCompletionSource[Func[Task]](TaskCreationOptions.RunContinuationsAsynchronously)
        let invoked = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (_, _) -> _ -> {
            let _ = invoked.TrySetResult(true)
            return Task.FromResult(JsonElement.Parse("true"))
        }
        let schedule Action[Func[Task]] = worker -> { let _ = scheduled.TrySetResult(worker) }
        let peer = RequestPeer(FramingKind.Ndjson, resolveCallback: resolve, scheduleCallback: schedule)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.ReplyAsync(id, "\"method\":\"model.resolve\"")
            let worker = await scheduled.Task.WaitAsync(peer.Deadline)
            if closeConnection {
                peer.CloseReplies()
                await peer.Completion.WaitAsync(peer.Deadline)
                let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> outbound.WaitAsync(peer.Deadline))
            } else {
                await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":" + id + "}}")
                let cancelled = await peer.ReadAsync()
                Assert.Equal(id, cancelled.GetProperty("id").GetRawText())
                Assert.Equal(-32800, cancelled.GetProperty("error").GetProperty("code").GetInt32())
                Assert.False(outbound.IsCompleted)
            }
            await worker.Invoke().WaitAsync(peer.Deadline)
            Assert.False(invoked.Task.IsCompleted)
            if !closeConnection {
                await peer.ReplyAsync(id, "\"result\":true")
                Assert.True((await outbound.WaitAsync(peer.Deadline)).GetBoolean())
                let next = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
                let frame = await peer.ReadAsync()
                Assert.Equal("status.get", frame.GetProperty("method").GetString())
                await peer.ReplyAsync(frame.GetProperty("id").GetRawText(), "\"result\":true")
                Assert.True((await next.WaitAsync(peer.Deadline)).GetBoolean())
            }
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func CancellationDuringRoutingSkipsHandlerInvocation() Task {
        using let finishRouting = ManualResetEventSlim(false)
        let routing = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let scheduled = TaskCompletionSource[Func[Task]](TaskCreationOptions.RunContinuationsAsynchronously)
        var invoked = false
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (_, _) -> {
            routing.SetResult(true)
            if !finishRouting.Wait(TimeSpan.FromSeconds(15)) { throw TimeoutException() }
            return _ -> {
                invoked = true
                return Task.FromResult(JsonElement.Parse("true"))
            }
        }
        let peer = RequestPeer(FramingKind.Ndjson, resolveCallback: resolve,
            scheduleCallback: worker -> { scheduled.SetResult(worker) })
        try {
            await peer.ReplyAsync("7", "\"method\":\"model.resolve\"")
            let worker = await scheduled.Task.WaitAsync(peer.Deadline)
            let run = Task.Run(worker)
            try {
                await routing.Task.WaitAsync(peer.Deadline)
                await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":7}}")
                let reply = await peer.ReadAsync()
                Assert.Equal(7, reply.GetProperty("id").GetInt32())
                Assert.Equal(-32800, reply.GetProperty("error").GetProperty("code").GetInt32())
            } finally {
                finishRouting.Set()
                await run.WaitAsync(peer.Deadline)
            }
            Assert.False(invoked)
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CallbackResultFailureIsLocalButCallbackPipeFailureIsTerminal(overCap bool) Task {
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (method, _) ->
            _ -> Task.FromResult(JsonElement.Parse(method.Length > 256 ? "\"" + String('x', 256) + "\"" : "true"))
        let serializer Func[SdkCancellationId.SdkCallbackReply, []uint8] = reply -> {
            if !overCap && reply.Id.ValueKind == JsonValueKind.String {
                throw NotSupportedException("Injected callback serializer failure")
            }
            return JsonSerializer.SerializeToUtf8Bytes(reply, SdkJsonContext.Outgoing.SdkCallbackReply)
        }
        let peer = RequestPeer(FramingKind.ContentLength, resolveCallback: resolve, callbackSerializer: serializer,
            maxOutboundBodyBytes: overCap ? 256 : Limits.MaxContentLengthBodyBytes)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            let callbackId = "\"call\\u0062ack\""
            let method = overCap ? String('m', 257) : "model.resolve"
            await peer.SendRawAsync(FramingKind.ContentLength, "{\"jsonrpc\":\"2.0\",\"id\":" + callbackId +
                ",\"method\":\"" + method + "\"}")
            let rejected = await peer.ReadAsync()
            Assert.Equal(callbackId, rejected.GetProperty("id").GetRawText())
            let error = rejected.GetProperty("error")
            Assert.Equal(-32603, error.GetProperty("code").GetInt32())
            Assert.Equal(InterfaceStrings.Format("SX-009", []StringSlot{StringSlot("method", "callback")}),
                error.GetProperty("message").GetString())
            Assert.False(outbound.IsCompleted)
            await peer.ReplyAsync(id, "\"result\":true")
            Assert.True((await outbound.WaitAsync(peer.Deadline)).GetBoolean())

            let pending = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let _ = await peer.ReadAsync()
            let failure = NotSupportedException("Injected callback pipe failure")
            peer.FailOutput(failure)
            await peer.ReplyAsync("42", "\"method\":\"model.resolve\"")
            Assert.Same(failure, await Assert.ThrowsAsync[NotSupportedException](() -> pending.WaitAsync(peer.Deadline)))
            Assert.Same(failure, await Assert.ThrowsAsync[NotSupportedException](() -> peer.Completion.WaitAsync(peer.Deadline)))
        } finally {
            let _ = await Assert.ThrowsAsync[NotSupportedException](() -> peer.FinishAsync())
        }
    }

    @Fact
    public async func RecoveredNdjsonRowAndEqualIdCallbackCancellationUseTheSameWriter() Task {
        let application = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (_, _) -> token -> {
            let _ = token.Register(() -> { let _ = cancelled.TrySetResult(true) })
            let _ = started.TrySetResult(true)
            return application.Task
        }
        var row = 0
        let decoder Func[ReadOnlyMemory[uint8], JsonElement] = bytes -> {
            row += 1
            if row == 2 { throw JsonException("Injected decoder failure") }
            return JsonSerializer.Deserialize(bytes.Span, SdkJsonContext.Incoming.JsonElement)
        }
        let peer = RequestPeer(FramingKind.Ndjson, resolveCallback: resolve, decoder: decoder)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let id = (await peer.ReadAsync()).GetProperty("id").GetRawText()
            await peer.ReplyAsync(id, "\"method\":\"model.resolve\",\"params\":{}")
            await started.Task.WaitAsync(peer.Deadline)
            await peer.ReplyAsync(id, "\"result\":true")
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":" + id + "}}")

            let parseError = await peer.ReadAsync()
            Assert.Equal(JsonValueKind.Null, parseError.GetProperty("id").ValueKind)
            Assert.Equal(-32700, parseError.GetProperty("error").GetProperty("code").GetInt32())
            let callbackError = await peer.ReadAsync()
            Assert.Equal(id, callbackError.GetProperty("id").GetRawText())
            Assert.Equal(-32800, callbackError.GetProperty("error").GetProperty("code").GetInt32())
            await cancelled.Task.WaitAsync(peer.Deadline)
            Assert.False(outbound.IsCompleted)

            let _ = application.TrySetResult(JsonElement.Parse("true"))
            await peer.ReplyAsync(id, "\"result\":1152921504606846977")
            Assert.Equal(1152921504606846977L, (await outbound.WaitAsync(peer.Deadline)).GetInt64())
            let followUp = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            Assert.Equal("status.get", request.GetProperty("method").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"result\":null")
            Assert.Equal(JsonValueKind.Null, (await followUp.WaitAsync(peer.Deadline)).ValueKind)
        } finally {
            let _ = application.TrySetResult(JsonElement.Parse("true"))
            await peer.FinishAsync()
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func PeerCancellationDoesNotWaitForHandlerOrCancelTheEqualOutboundId(framing FramingKind) Task {
        let started = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim(false)
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (method, _) -> {
            if method != "model.resolve" { return nil }
            return token -> {
                using let registration = token.Register(() -> { let _ = cancelled.TrySetResult(true) })
                let _ = started.TrySetResult(true)
                if !release.Wait(TimeSpan.FromSeconds(15)) { throw TimeoutException() }
                return Task.FromResult(JsonElement.Parse("true"))
            }
        }
        let peer = RequestPeer(framing, resolve)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            let id = request.GetProperty("id").GetRawText()
            let callbackId = id + ".0"
            await peer.SendRawAsync(framing, "{\"jsonrpc\":\"2.0\",\"id\":" + callbackId +
                ",\"method\":\"model.resolve\",\"params\":{}}")
            await started.Task.WaitAsync(peer.Deadline)
            await peer.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":" + id + "}}")
            let reply = await peer.ReadAsync()
            Assert.Equal(callbackId, reply.GetProperty("id").GetRawText())
            Assert.Equal(-32800, reply.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Equal(InterfaceStrings.Format("SX-004", 2), reply.GetProperty("error").GetProperty("message").GetString())
            await cancelled.Task.WaitAsync(peer.Deadline)

            Assert.False(outbound.IsCompleted)
            await peer.ReplyAsync(id, "\"result\":1152921504606846977")
            Assert.Equal(1152921504606846977L, (await outbound.WaitAsync(peer.Deadline)).GetInt64())
            release.Set()
            await peer.ReplyAsync("2", "\"method\":\"model.unhandled\"")
            let next = await peer.ReadAsync()
            Assert.Equal(2, next.GetProperty("id").GetInt32())
            Assert.Equal(-32601, next.GetProperty("error").GetProperty("code").GetInt32())
        } finally {
            release.Set()
            await peer.FinishAsync()
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func HandlerSelfCancellationIsAnOrdinaryFailureAndSuccessPreservesRawResult(framing FramingKind) Task {
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (method, parameters) -> {
            if method == "model.resolve" { return _ -> Task.FromCanceled[JsonElement](CancellationToken(true)) }
            if method == "workflow.resolve" { return _ -> Task.FromResult(parameters!!.GetProperty("value")) }
            return nil
        }
        let peer = RequestPeer(framing, resolve)
        try {
            await peer.ReplyAsync("3", "\"method\":\"model.resolve\"")
            let failure = await peer.ReadAsync()
            Assert.Equal(-32603, failure.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Equal("Request model.resolve failed unexpectedly without providing any details.",
                failure.GetProperty("error").GetProperty("message").GetString())
            await peer.ReplyAsync("4", "\"method\":\"workflow.resolve\",\"params\":{\"value\":1152921504606846977}")
            let result = await peer.ReadAsync()
            Assert.Equal(4, result.GetProperty("id").GetInt32())
            Assert.Equal("1152921504606846977", result.GetProperty("result").GetRawText())
            Assert.False(result.TryGetProperty("error", out _))
        } finally { await peer.FinishAsync() }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func EofCancelsInboundAndSettlesOutboundWithoutAwaitingHandler(framing FramingKind) Task {
        let application = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] = (_, _) -> token -> {
            let _ = token.Register(() -> { let _ = cancelled.TrySetResult(true) })
            let _ = started.TrySetResult(true)
            return application.Task
        }
        let peer = RequestPeer(framing, resolve)
        try {
            let outbound = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let _ = await peer.ReadAsync()
            await peer.ReplyAsync("5", "\"method\":\"model.resolve\"")
            await started.Task.WaitAsync(peer.Deadline)
            peer.CloseReplies()
            await peer.Completion.WaitAsync(peer.Deadline)
            await cancelled.Task.WaitAsync(peer.Deadline)
            Assert.False(application.Task.IsCompleted)
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> outbound.WaitAsync(peer.Deadline))
        } finally {
            let _ = application.TrySetException(InvalidOperationException("Late callback failure"))
            await peer.FinishAsync()
        }
    }
}
