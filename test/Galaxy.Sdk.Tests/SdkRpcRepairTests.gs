package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Sdk
import System
import System.IO
import System.IO.Pipelines
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkRpcRepairTests {
    @Theory
    @InlineData("open")
    @InlineData("EOF")
    @InlineData("local stop")
    @InlineData("fatal")
    @InlineData("unexpected after EOF")
    public async func InFlightWriteFailureRespectsTheFirstTerminalOwner(mode string) Task {
        using let stopping = CancellationTokenSource()
        let gate = SdkFlushGate()
        let peer = RequestPeer(FramingKind.Ndjson, flushGate: gate, connectionStop: stopping.Token)
        let failure Exception = mode == "unexpected after EOF" ?
            ArgumentException("Injected unexpected failure") : IOException("Injected flush failure")
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            await gate.Entered.Task.WaitAsync(peer.Deadline)
            let second = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            Assert.False(second.IsCompleted)
            if mode == "open" {
                let _ = gate.Release.TrySetResult(failure)
                Assert.Same(failure, await Assert.ThrowsAsync[IOException](() -> first.WaitAsync(peer.Deadline)))
                Assert.Same(failure, await Assert.ThrowsAsync[IOException](() -> second.WaitAsync(peer.Deadline)))
                Assert.Same(failure, await Assert.ThrowsAsync[IOException](() -> peer.Completion.WaitAsync(peer.Deadline)))
            } else {
                if mode == "local stop" { stopping.Cancel() }
                else if mode == "fatal" { await peer.EndWithUnterminatedLineAsync() }
                else { peer.CloseReplies() }
                let closed = await Assert.ThrowsAsync[GalaxyProtocolException](() -> first.WaitAsync(peer.Deadline))
                Assert.Same(closed, await Assert.ThrowsAsync[GalaxyProtocolException](() -> second.WaitAsync(peer.Deadline)))
                let _ = gate.Release.TrySetResult(failure)
                if mode == "fatal" {
                    Assert.Same(closed, await Assert.ThrowsAsync[GalaxyProtocolException](() -> peer.Completion.WaitAsync(peer.Deadline)))
                } else if mode == "unexpected after EOF" {
                    Assert.Same(failure, await Assert.ThrowsAsync[ArgumentException](() -> peer.Completion.WaitAsync(peer.Deadline)))
                } else { await peer.Completion.WaitAsync(peer.Deadline) }
            }
            Assert.Equal(1, gate.Writes)
        } finally {
            let _ = gate.Release.TrySetResult(failure)
            if mode == "open" { let _ = await Assert.ThrowsAsync[IOException](() -> peer.FinishAsync()) }
            else if mode == "fatal" { let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> peer.FinishAsync()) }
            else if mode == "unexpected after EOF" { let _ = await Assert.ThrowsAsync[ArgumentException](() -> peer.FinishAsync()) }
            else { await peer.FinishAsync() }
        }
    }

    @Theory
    @InlineData(false, "open")
    @InlineData(true, "open")
    @InlineData(false, "EOF")
    @InlineData(true, "EOF")
    @InlineData(false, "local stop")
    @InlineData(true, "local stop")
    public async func ReturnedFlushFailureRespectsTheFirstTerminalOwner(canceled bool, mode string) Task {
        using let stopping = CancellationTokenSource()
        let gate = SdkFlushGate(FlushResult(isCanceled: canceled, isCompleted: !canceled))
        let peer = RequestPeer(FramingKind.Ndjson, flushGate: gate, connectionStop: stopping.Token)
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            await gate.Entered.Task.WaitAsync(peer.Deadline)
            let second = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            if mode == "open" {
                let _ = gate.Release.TrySetResult(nil)
                let closed = await Assert.ThrowsAsync[GalaxyProtocolException](() -> first.WaitAsync(peer.Deadline))
                Assert.Equal("The SDK request output closed.", closed.Message)
                Assert.Same(closed, await Assert.ThrowsAsync[GalaxyProtocolException](() -> second.WaitAsync(peer.Deadline)))
                Assert.Same(closed, await Assert.ThrowsAsync[GalaxyProtocolException](() -> peer.Completion.WaitAsync(peer.Deadline)))
            } else {
                if mode == "local stop" { stopping.Cancel() }
                else { peer.CloseReplies() }
                let closed = await Assert.ThrowsAsync[GalaxyProtocolException](() -> first.WaitAsync(peer.Deadline))
                Assert.Same(closed, await Assert.ThrowsAsync[GalaxyProtocolException](() -> second.WaitAsync(peer.Deadline)))
                let _ = gate.Release.TrySetResult(nil)
                await peer.Completion.WaitAsync(peer.Deadline)
            }
            Assert.Equal(1, gate.Writes)
        } finally {
            let _ = gate.Release.TrySetResult(nil)
            try { await peer.FinishAsync() }
            catch (GalaxyProtocolException) { if mode != "open" { rethrow } }
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CallbackReplyFlushFailureFaultsTheEngineWithoutPendingCalls(canceled bool) Task {
        let gate = SdkFlushGate(FlushResult(isCanceled: canceled, isCompleted: !canceled))
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] =
            (_, _) -> _ -> Task.FromResult(JsonElement.Parse("true"))
        let peer = RequestPeer(FramingKind.ContentLength, resolveCallback: resolve, flushGate: gate)
        try {
            await peer.ReplyAsync("7", "\"method\":\"model.resolve\"")
            await gate.Entered.Task.WaitAsync(peer.Deadline)
            let _ = gate.Release.TrySetResult(nil)
            let closed = await Assert.ThrowsAsync[GalaxyProtocolException](() -> peer.Completion.WaitAsync(peer.Deadline))
            Assert.Equal("The SDK request output closed.", closed.Message)
            Assert.Equal(1, gate.Writes)
        } finally {
            let _ = gate.Release.TrySetResult(nil)
            try { await peer.FinishAsync() }
            catch (GalaxyProtocolException) {}
        }
    }

    @Fact
    public async func ReleasingAnOpenFlushLetsTheNextWriteProceedInFifoOrder() Task {
        let gate = SdkFlushGate()
        let peer = RequestPeer(FramingKind.ContentLength, flushGate: gate)
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            await gate.Entered.Task.WaitAsync(peer.Deadline)
            let second = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            Assert.Equal(1, gate.Writes)
            let _ = gate.Release.TrySetResult(nil)
            let firstFrame = await peer.ReadAsync()
            let secondFrame = await peer.ReadAsync()
            Assert.Equal("ping", firstFrame.GetProperty("method").GetString())
            Assert.Equal("status.get", secondFrame.GetProperty("method").GetString())
            await peer.ReplyAsync(firstFrame.GetProperty("id").GetRawText(), "\"result\":true")
            await peer.ReplyAsync(secondFrame.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await first.WaitAsync(peer.Deadline)).GetBoolean())
            Assert.True((await second.WaitAsync(peer.Deadline)).GetBoolean())
        } finally {
            let _ = gate.Release.TrySetResult(nil)
            await peer.FinishAsync()
        }
    }

    @Fact
    public async func CancelWhileQueuedSettlesBeforeAnEarlierFlushAndWritesNeitherFrame() Task {
        let gate = SdkFlushGate()
        let peer = RequestPeer(FramingKind.Ndjson, flushGate: gate)
        using let cancel = CancellationTokenSource()
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            await gate.Entered.Task.WaitAsync(peer.Deadline)
            let queued = peer.Requests.CallAsync("queued", nil, cancel.Token)
            cancel.Cancel()
            let error = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> queued.WaitAsync(peer.Deadline))
            Assert.Equal(cancel.Token, error.CancellationToken)
            Assert.False(gate.Release.Task.IsCompleted)
            let successor = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let _ = gate.Release.TrySetResult(nil)
            let firstFrame = await peer.ReadAsync()
            let secondFrame = await peer.ReadAsync()
            Assert.Equal("ping", firstFrame.GetProperty("method").GetString())
            Assert.Equal("status.get", secondFrame.GetProperty("method").GetString())
            await peer.ReplyAsync(firstFrame.GetProperty("id").GetRawText(), "\"result\":true")
            await peer.ReplyAsync(secondFrame.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await first.WaitAsync(peer.Deadline)).GetBoolean())
            Assert.True((await successor.WaitAsync(peer.Deadline)).GetBoolean())
        } finally {
            let _ = gate.Release.TrySetResult(nil)
            await peer.FinishAsync()
        }
        Assert.Equal(2, gate.Writes)
    }

    @Fact
    public async func EscalationDropsShutdownQueuedBehindAnEarlierFlush() Task {
        let gate = SdkFlushGate()
        let peer = RequestPeer(FramingKind.Ndjson, flushGate: gate)
        let escalation = SdkStopEscalation()
        try {
            let first = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            await gate.Entered.Task.WaitAsync(peer.Deadline)
            let shutdown = peer.Requests.CallAsync("runtime.shutdown", nil, CancellationToken.None, escalation: escalation)
            // Release the writer before signaling the waiter to test the admission check independently.
            Assert.True(escalation.Request())
            let successor = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let _ = gate.Release.TrySetResult(nil)
            let firstFrame = await peer.ReadAsync()
            let nextFrame = await peer.ReadAsync()
            Assert.Equal("ping", firstFrame.GetProperty("method").GetString())
            Assert.Equal("status.get", nextFrame.GetProperty("method").GetString())
            let cancelled = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> shutdown.WaitAsync(peer.Deadline))
            Assert.Equal(escalation.Token, cancelled.CancellationToken)
            await peer.ReplyAsync(firstFrame.GetProperty("id").GetRawText(), "\"result\":true")
            await peer.ReplyAsync(nextFrame.GetProperty("id").GetRawText(), "\"result\":true")
            let _ = await first.WaitAsync(peer.Deadline)
            let _ = await successor.WaitAsync(peer.Deadline)
        } finally {
            let _ = gate.Release.TrySetResult(nil)
            await peer.FinishAsync()
        }
        Assert.Equal(2, gate.Writes)
    }

    @Fact
    public async func CancelWhileSerializingWinsBeforeAdmissionEvenIfSerializationFails() Task {
        let preparing = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let resume = ManualResetEventSlim(false)
        using let cancel = CancellationTokenSource()
        let serializer Func[SdkOutboundRequest, []uint8] = request -> {
            if request.Method == "cancel" {
                let _ = preparing.TrySetResult(true)
                if !resume.Wait(TimeSpan.FromSeconds(15)) { throw TimeoutException() }
                throw JsonException("Injected late serializer failure")
            }
            return JsonSerializer.SerializeToUtf8Bytes(request, SdkJsonContext.Outgoing.SdkOutboundRequest)
        }
        let peer = RequestPeer(FramingKind.ContentLength, serializer: serializer)
        try {
            let call = peer.Requests.CallAsync("cancel", nil, cancel.Token)
            await preparing.Task.WaitAsync(peer.Deadline)
            cancel.Cancel()
            let error = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> call.WaitAsync(peer.Deadline))
            Assert.Equal(cancel.Token, error.CancellationToken)
            resume.Set()
            let successor = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let frame = await peer.ReadAsync()
            Assert.Equal("status.get", frame.GetProperty("method").GetString())
            await peer.ReplyAsync(frame.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await successor.WaitAsync(peer.Deadline)).GetBoolean())
        } finally {
            resume.Set()
            await peer.FinishAsync()
        }
    }

    @Fact
    public async func CallbackReplyStillPreparingWhenEofWinsNeverStartsWriting() Task {
        let preparing = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let resume = ManualResetEventSlim(false)
        let serializer Func[SdkCancellationId.SdkCallbackReply, []uint8] = reply -> {
            let _ = preparing.TrySetResult(true)
            if !resume.Wait(TimeSpan.FromSeconds(15)) { throw TimeoutException() }
            return JsonSerializer.SerializeToUtf8Bytes(reply, SdkJsonContext.Outgoing.SdkCallbackReply)
        }
        let resolve Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?] =
            (_, _) -> _ -> Task.FromResult(JsonElement.Parse("true"))
        let gate = SdkFlushGate()
        let _ = gate.Release.TrySetResult(nil)
        let peer = RequestPeer(FramingKind.ContentLength, resolveCallback: resolve, callbackSerializer: serializer, flushGate: gate)
        try {
            let pending = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let _ = await peer.ReadAsync()
            await peer.ReplyAsync("7", "\"method\":\"model.resolve\"")
            await preparing.Task.WaitAsync(peer.Deadline)
            peer.CloseReplies()
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> pending.WaitAsync(peer.Deadline))
            resume.Set()
            await peer.Completion.WaitAsync(peer.Deadline)
            Assert.Equal(1, gate.Writes)
        } finally {
            resume.Set()
            await peer.FinishAsync()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AConsumedNdjsonDecodeFailureDoesNotLoseTheFollowingReply(injectDecoderFailure bool) Task {
        var first bool = true
        let decoder Func[ReadOnlyMemory[uint8], JsonElement] = bytes -> {
            if first {
                first = false
                throw JsonException("Injected decoder failure")
            }
            return JsonSerializer.Deserialize(bytes.Span, SdkJsonContext.Incoming.JsonElement)
        }
        let output = RequestPeer.SdkFlushGate()
        output.Release.SetResult(nil)
        let peer = RequestPeer(FramingKind.Ndjson, decoder: injectDecoderFailure ? decoder : nil, flushGate: output)
        try {
            let call = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let request = await peer.ReadAsync()
            let id = request.GetProperty("id").GetRawText()
            let reply = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":true}"
            let badLine = if injectDecoderFailure { reply } else { "not json" }
            await peer.SendRawAsync(FramingKind.Ndjson, "$badLine\n$reply")
            let parseError = await peer.ReadAsync()
            Assert.Equal(JsonValueKind.Null, parseError.GetProperty("id").ValueKind)
            Assert.Equal(-32700, parseError.GetProperty("error").GetProperty("code").GetInt32())
            Assert.True((await call.WaitAsync(peer.Deadline)).GetBoolean())
            peer.CloseReplies()
            await peer.Completion.WaitAsync(peer.Deadline)
            Assert.Equal(2, output.Writes)
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func EofBeforeTheLineBoundaryIsTerminal() Task {
        let peer = RequestPeer(FramingKind.Ndjson)
        try {
            let call = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let _ = await peer.ReadAsync()
            await peer.EndWithUnterminatedLineAsync()
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> call.WaitAsync(peer.Deadline))
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> peer.Completion.WaitAsync(peer.Deadline))
        } finally {
            let _ = await Assert.ThrowsAsync[GalaxyProtocolException](() -> peer.FinishAsync())
        }
    }

    @Fact
    public async func AClaimedResponseWithFailingValidationCompletesExactlyOnce() Task {
        let pending = PendingSdkRequest(1L, CancellationToken.None)
        let failure = InvalidOperationException("Injected response validation failure")
        pending.Settle(() -> { throw failure })
        pending.Settle(() -> JsonElement.Parse("true"))
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> pending.Completion.Task)
        Assert.Same(failure, error)
    }

    @Fact
    public async func AFailedReplyDoesNotLeaveACancellationRegistrationAbleToWrite() Task {
        let peer = RequestPeer(FramingKind.ContentLength)
        using let cancel = CancellationTokenSource()
        try {
            let call = peer.Requests.CallAsync("ping", nil, cancel.Token)
            let request = await peer.ReadAsync()
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(),
                "\"error\":{\"code\":-32602,\"message\":\"Invalid params\"}")
            let _ = await Assert.ThrowsAsync[GalaxyRpcException](() -> call.WaitAsync(peer.Deadline))
            cancel.Cancel()
            let next = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let nextWire = await peer.ReadAsync()
            Assert.Equal("status.get", nextWire.GetProperty("method").GetString())
            await peer.ReplyAsync(nextWire.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await next.WaitAsync(peer.Deadline)).GetBoolean())
        } finally { await peer.FinishAsync() }
    }

    @Fact
    public async func ExpectedSerializerFailureIsLocalButTheSamePipeFailureIsTerminal() Task {
        let failure = ArgumentException("Injected serializer failure")
        let serializer Func[SdkOutboundRequest, []uint8] = request -> {
            if request.Method == "ping" { throw failure }
            return JsonSerializer.SerializeToUtf8Bytes(request, SdkJsonContext.Outgoing.SdkOutboundRequest)
        }
        let peer = RequestPeer(FramingKind.ContentLength, serializer: serializer)
        try {
            let rejected = peer.Requests.CallAsync("ping", nil, CancellationToken.None)
            let good = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let error = await Assert.ThrowsAsync[ArgumentException](() -> rejected.WaitAsync(peer.Deadline))
            Assert.Same(failure, error)
            let request = await peer.ReadAsync()
            Assert.Equal("status.get", request.GetProperty("method").GetString())
            await peer.ReplyAsync(request.GetProperty("id").GetRawText(), "\"result\":true")
            Assert.True((await good.WaitAsync(peer.Deadline)).GetBoolean())

            peer.FailOutput(ArgumentException("Injected pipe failure"))
            let last = peer.Requests.CallAsync("status.get", nil, CancellationToken.None)
            let pipeError = await Assert.ThrowsAsync[ArgumentException](() -> last.WaitAsync(peer.Deadline))
            Assert.Equal("Injected pipe failure", pipeError.Message)
            let _ = await Assert.ThrowsAsync[ArgumentException](() -> peer.Completion.WaitAsync(peer.Deadline))
        } finally {
            let _ = await Assert.ThrowsAsync[ArgumentException](() -> peer.FinishAsync())
        }
    }
}
