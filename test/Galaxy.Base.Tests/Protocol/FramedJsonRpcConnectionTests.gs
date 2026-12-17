package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import System
import System.Buffers
import System.IO
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

@CollectionDefinition("Framing allocation", DisableParallelization = true)
public class FramingAllocationCollection {}

@Collection("Framing allocation")
public class FramedJsonRpcConnectionTests {
    @Theory
    @InlineData(FramingKind.ContentLength, "-1")
    @InlineData(FramingKind.ContentLength, "")
    @InlineData(FramingKind.ContentLength, "abc")
    @InlineData(FramingKind.Ndjson, "xxxxxxxxxxxxxxxxx")
    public async func FatalFaultAttemptsOneFlushAndClosesAtFiveVirtualSeconds(framing FramingKind, invalid string) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(true)
        var closed = 0
        let start = clock.GetTimestamp()
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {
            closed += 1
            Assert.Equal(TimeSpan.FromSeconds(5), clock.GetElapsedTime(start))
        }, maxNdjsonLineBytes: 16)
        let running = connection.RunAsync(_ -> throw InvalidOperationException("Nothing should be dispatched."), CancellationToken.None)

        let wire = framing == FramingKind.ContentLength ? "Content-Length: " + invalid + "\r\n\r\n" : invalid
        await WriteText(pipe, wire)
        await sink.FlushStarted.Task
        Assert.False(connection.TrySend(Bytes("{}")))
        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(running.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        await running
        pipe.Writer.Complete()

        Assert.Equal(1, closed)
        using let error = await ReadReply(sink, framing)
        AssertError(error, -32700)
        Assert.False(sink.Frames.Reader.TryRead(out _))
        Assert.False(connection.TrySend(Bytes("{}")))
    }

    @Fact
    public async func EarlierFramesAreAnsweredBeforeTheExactContentTypeError() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        var closed = 0
        let start = clock.GetTimestamp()
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.ContentLength, sink, tasks, clock,
            () -> { closed += 1 })
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        await WriteText(pipe, Request(FramingKind.ContentLength, 1) +
            "Content-Length: 0\r\nContent-Type: text/plain\r\n\r\n" + Request(FramingKind.ContentLength, 2))
        await running
        pipe.Writer.Complete()

        using let earlier = await ReadReply(sink, FramingKind.ContentLength)
        AssertResult(earlier, 1)
        using let error = await ReadReply(sink, FramingKind.ContentLength)
        AssertError(error, -32700)
        Assert.Equal("Unsupported Content-Type 'text/plain'; expected application/json, application/vscode-jsonrpc; charset=utf-8 or application/msgpack",
            error.RootElement.GetProperty("error").GetProperty("message").GetString())
        Assert.False(sink.Frames.Reader.TryRead(out _))
        Assert.True(sink.FlushStarted.Task.IsCompleted)
        Assert.Equal(1, closed)
        Assert.Equal(TimeSpan.Zero, clock.GetElapsedTime(start))
    }

    @Fact
    public async func InvalidNdjsonRowsAreRecoverableOnTheSameConnection() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let closed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, sink, tasks, clock, () -> closed.SetResult())
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        await WriteText(pipe, "\ufeff\r\n \t\nnot-json\r\n")
        let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8]([]uint8{0xc3, 0x28, 10}))
        await WriteText(pipe, Request(FramingKind.Ndjson, 1))

        using let invalidJson = await ReadReply(sink, FramingKind.Ndjson)
        AssertError(invalidJson, -32700)
        using let invalidUtf8 = await ReadReply(sink, FramingKind.Ndjson)
        AssertError(invalidUtf8, -32700)
        using let next = await ReadReply(sink, FramingKind.Ndjson)
        AssertResult(next, 1)
        Assert.False(closed.Task.IsCompleted)
        Assert.False(running.IsCompleted)
        pipe.Writer.Complete()
        await running
        Assert.True(closed.Task.IsCompleted)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Fact
    public async func PartialAndMisplacedNdjsonBomsAreRecoverable() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, sink, tasks, clock, () -> {})
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)

        let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8]([]uint8{0xef, 0xbb}))
        await WriteText(pipe, Request(FramingKind.Ndjson, 1) + "\ufeff" + Request(FramingKind.Ndjson, 2) + Request(FramingKind.Ndjson, 3))
        using let partial = await ReadReply(sink, FramingKind.Ndjson)
        AssertError(partial, -32700)
        using let misplaced = await ReadReply(sink, FramingKind.Ndjson)
        AssertError(misplaced, -32700)
        using let next = await ReadReply(sink, FramingKind.Ndjson)
        AssertResult(next, 3)
        pipe.Writer.Complete()
        await running
    }

    @Theory
    @InlineData(8192, 16384, "\"late\\u002did\"")
    @InlineData(Limits.MaxRetainedRequestBytesPerConnection, Limits.MaxRetainedRequestBytesPerConnection, "1.152921504606846976e18")
    public async func OverBudgetContentLengthIsDrainedWithoutAllocatingTheBody(capacity int32, blobBytes int32, id string) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let sink = RecordingSink(false)
        let pipe = Pipe(PipeOptions(pauseWriterThreshold: 64L * 1024L, resumeWriterThreshold: 32L * 1024L, minimumSegmentSize: 16384))
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.ContentLength, sink, tasks, clock,
            () -> {}, RetainedBytesBudget(capacity))
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        let prefix = "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"params\":{\"blob\":\""
        let suffix = "\"},\"id\":" + id + "}"
        let length = prefix.Length + blobBytes + suffix.Length
        let block = [16384]uint8
        block.AsSpan().Fill(uint8('x'))
        let before = GC.GetTotalAllocatedBytes(true)
        await WriteText(pipe, "Content-Length: $length\r\n\r\n" + prefix)
        var remaining = blobBytes
        while remaining != 0 {
            let size = Math.Min(remaining, block.Length)
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](block, 0, size))
            remaining -= size
        }
        await WriteText(pipe, suffix)
        using let refused = await ReadReply(sink, FramingKind.ContentLength)
        let actualId = refused.RootElement.GetProperty("id")
        using let expected = JsonDocument.Parse(id)
        if expected.RootElement.ValueKind == JsonValueKind.String {
            Assert.Equal(expected.RootElement.GetString(), actualId.GetString())
        } else {
            Assert.Equal(id, actualId.GetRawText())
        }
        let error = refused.RootElement.GetProperty("error")
        Assert.Equal(-32603, error.GetProperty("code").GetInt32())
        Assert.Equal(RetainedBytesBudget.RejectionMessage, error.GetProperty("message").GetString())
        Assert.InRange(GC.GetTotalAllocatedBytes(true) - before, 0L, 32L * 1024L * 1024L)
        Assert.False(running.IsCompleted)
        await WriteText(pipe, Request(FramingKind.ContentLength, 3))
        using let next = await ReadReply(sink, FramingKind.ContentLength)
        AssertResult(next, 3)
        pipe.Writer.Complete()
        await running
    }

    @Fact
    public async func RefusedBodiesStillValidateSyntaxAndEnvelopeShape() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.ContentLength, sink, tasks, clock,
            () -> {}, RetainedBytesBudget(8192L))
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        let giant = String('x', 65536)
        let spaces = String(' ', 65536)
        let number = String('9', 65536)

        await WriteContent(pipe, "{\"jsonrpc\":\"2.0\",\"method\":\"notify\",\"params\":[\"" + giant + "\"]}")
        await WriteContent(pipe, "{\"jsonrpc\":\"2.0\",\"id\":29,\"result\":" + number + "}")
        await WriteContent(pipe, "{\"jsonrpc\":\"2.0\",\"id\":29,\"error\":{\"code\":1,\"message\":\"" + giant + "\"}}")
        await WriteContent(pipe, "{\"jsonrpc\":\"2.0\",\"method\":\"call\",\"params\":[\"" + giant + "\\z\"],\"id\":2}")
        await WriteContent(pipe, "[\"" + giant + "\"]")
        await WriteContent(pipe, "{\"jsonrpc\":\"1.0\",\"method\":\"call\",\"params\":[\"" + giant + "\"],\"id\":2}")
        await WriteContent(pipe, "{\"jsonrpc\":\"2.0\",\"id\":29,\"error\":{\"code\":0." + number + ",\"message\":\"oops\"}}")
        await WriteContent(pipe, "{\"jsonrpc\":\"2.0\",\"method\":\"call\",\"params\":[\"" + giant + "\"],\"id\"" + spaces + ":7}")
        await WriteText(pipe, Request(FramingKind.ContentLength, 3))
        using let parse = await ReadReply(sink, FramingKind.ContentLength)
        AssertError(parse, -32700)
        for i in 0 ... 3 {
            using let invalid = await ReadReply(sink, FramingKind.ContentLength)
            AssertError(invalid, -32600)
        }
        using let refused = await ReadReply(sink, FramingKind.ContentLength)
        Assert.Equal(7, refused.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(-32603, refused.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        using let next = await ReadReply(sink, FramingKind.ContentLength)
        AssertResult(next, 3)
        pipe.Writer.Complete()
        await running
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func NotificationCompletionAndCancellationRestoreAdmission(framing FramingKind) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let first = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let second = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancel = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let fault = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let third = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let budget = RetainedBytesBudget(int64(Limits.RetainedRequestOverheadBytes + 100))
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {}, budget)
        let handler Func[InboundJsonRpcMessage, CancellationToken, Task] = (message, _) -> {
            switch message.Classification {
                case notice is Notification {
                    switch notice.Method {
                        case "one" {
                            first.SetResult()
                            return finish.Task
                        }
                        case "two" {
                            second.SetResult()
                            return cancel.Task
                        }
                        case "fault" {
                            third.SetResult()
                            return fault.Task
                        }
                        default { throw InvalidOperationException("An excess notification was dispatched.") }
                    }
                }
                default {
                    Reply(connection, message)
                    return Task.CompletedTask
                }
            }
        }
        let running = connection.RunAsync(handler, CancellationToken.None)
        await WriteText(pipe, Notice(framing, "one"))
        await first.Task
        Assert.True(budget.RetainedBytes > 0L)
        await WriteText(pipe, Notice(framing, "excess") + Request(framing, 2))
        using let refused = await ReadReply(sink, framing)
        Assert.Equal(2, refused.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(-32603, refused.RootElement.GetProperty("error").GetProperty("code").GetInt32())

        finish.SetResult()
        await WaitForRelease(budget)
        await WriteText(pipe, Notice(framing, "two"))
        await second.Task
        cancel.SetCanceled()
        await WaitForRelease(budget)
        await WriteText(pipe, Notice(framing, "fault"))
        await third.Task
        fault.SetException(InvalidOperationException("handler fault"))
        await WaitForRelease(budget)
        await WriteText(pipe, Request(framing, 4))
        using let next = await ReadReply(sink, framing)
        AssertResult(next, 4)
        pipe.Writer.Complete()
        await running
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CleanEofDrainsAdmittedHandlersOrCancelsAtTheVirtualDeadline(stall bool) Task {
        let clock = EofClock()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let admitted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let budget = RetainedBytesBudget()
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.ContentLength, sink, tasks, clock, () -> {}, budget)
        let handler Func[InboundJsonRpcMessage, CancellationToken, Task] = async (message, token) -> {
            admitted.SetResult()
            try {
                await release.Task.WaitAsync(token)
                Reply(connection, message)
            } catch (OperationCanceledException) {
                cancelled.SetResult()
                rethrow
            }
        }
        let running = connection.RunAsync(handler, CancellationToken.None)
        await WriteText(pipe, Request(FramingKind.ContentLength, 6))
        await admitted.Task
        pipe.Writer.Complete()
        Assert.Same(clock.DrainStarted.Task, await Task.WhenAny(clock.DrainStarted.Task, running))
        Assert.False(running.IsCompleted)
        if stall {
            clock.Inner.Advance(Limits.RequestDrainTimeout)
            await running
            await cancelled.Task
            await WaitForRelease(budget)
            Assert.False(sink.Frames.Reader.TryRead(out _))
        } else {
            release.SetResult()
            await running
            using let reply = await ReadReply(sink, FramingKind.ContentLength)
            AssertResult(reply, 6)
            Assert.True(sink.FlushStarted.Task.IsCompleted)
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func BudgetRefusalDoesNotCloseAndDisposingTheHandlerLeaseRestoresAdmission(framing FramingKind) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let first = TaskCompletionSource[InboundJsonRpcMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        let wire = Request(framing, 1)
        let charge = int64(Limits.RetainedRequestOverheadBytes + wire.Length - (framing == FramingKind.Ndjson ? 1 : 0))
        let budget = RetainedBytesBudget(charge)
        let closed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> closed.SetResult(), budget)
        let running = connection.RunAsync(message -> {
            let request = Assert.IsType[Request](message.Classification)
            if request.Message.Id.GetInt32() == 1 { first.SetResult(message) }
            else { Reply(connection, message) }
        }, CancellationToken.None)

        await WriteText(pipe, wire)
        using let inFlight = await first.Task
        Assert.Equal(charge, budget.RetainedBytes)
        await WriteText(pipe, Request(framing, 2))
        using let rejected = await ReadReply(sink, framing)
        Assert.Equal(2, rejected.RootElement.GetProperty("id").GetInt32())
        let error = rejected.RootElement.GetProperty("error")
        Assert.Equal(-32603, error.GetProperty("code").GetInt32())
        Assert.Equal("over its retained-request byte budget", error.GetProperty("message").GetString())
        Assert.False(closed.Task.IsCompleted)

        inFlight.Dispose()
        Assert.Equal(0L, budget.RetainedBytes)
        await WriteText(pipe, Request(framing, 3))
        using let allowed = await ReadReply(sink, framing)
        AssertResult(allowed, 3)
        Assert.False(closed.Task.IsCompleted)
        pipe.Writer.Complete()
        await running
        Assert.Equal(0L, budget.RetainedBytes)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Fact
    public async func BufferedNdjsonWithoutLeaseValidatesRowsAndRefusesWithTheirIds() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let pending = RuntimeRequestIds()
        let replyId = pending.Allocate()
        let settled = TaskCompletionSource[int64](TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, sink, tasks, clock,
            () -> {}, RetainedBytesBudget(0L), _ -> throw InvalidOperationException("No reply can be admitted."),
            failUnbufferedResponse: id -> {
                if pending.TryAcceptResponse(id) { settled.SetResult(id.GetInt64()) }
            })

        let number = "1.152921504606846976e18"
        let textId = "\"call\\u0020雪\\\"\\\\\\r\\n\u2028\u2029\\uD800\\uD83D\\uDE00\\\\uDC00\""
        await WriteText(pipe,
            "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"params\":{\"id\":\"example\"},\"id\":$textId}\n" +
            "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":$number}\n" +
            "{\"jsonrpc\":\"1.0\",\"method\":\"ping\",\"id\":2}\n" +
            "{\"jsonrpc\":\"2.0\",\"method\":\n" +
            Notice(FramingKind.Ndjson, "ready") +
            "{\"jsonrpc\":\"2.0\",\"id\":$replyId,\"result\":true}\n")
        pipe.Writer.Complete()
        let before = GC.GetAllocatedBytesForCurrentThread()
        let running = connection.RunAsync(_ -> throw InvalidOperationException("No message can be dispatched."), CancellationToken.None)
        // Even these short, preloaded rows would allocate large scratch buffers if sent to the streamed scanner.
        Assert.InRange(GC.GetAllocatedBytesForCurrentThread() - before, 0L, 128L * 1024L)
        await running

        Assert.Equal(4, sink.Frames.Reader.Count)
        using let stringReply = await ReadReply(sink, FramingKind.Ndjson)
        let echoed = stringReply.RootElement.GetProperty("id")
        Assert.Equal("call 雪\"\\\r\n\u2028\u2029�😀\\uDC00", echoed.GetString())
        Assert.Equal("\"call\\u0020雪\\\"\\\\\\r\\n\\u2028\\u2029\\uFFFD\\uD83D\\uDE00\\\\uDC00\"", echoed.GetRawText())
        using let numericReply = await ReadReply(sink, FramingKind.Ndjson)
        Assert.Equal(number, numericReply.RootElement.GetProperty("id").GetRawText())
        for reply in []JsonDocument{stringReply, numericReply} {
            let error = reply.RootElement.GetProperty("error")
            Assert.Equal(-32603, error.GetProperty("code").GetInt32())
            Assert.Equal(RetainedBytesBudget.RejectionMessage, error.GetProperty("message").GetString())
        }
        using let invalid = await ReadReply(sink, FramingKind.Ndjson)
        AssertError(invalid, -32600)
        using let malformed = await ReadReply(sink, FramingKind.Ndjson)
        AssertError(malformed, -32700)
        Assert.True(settled.Task.IsCompletedSuccessfully)
        Assert.Equal(replyId, await settled.Task)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DelayedRefusalFlushPreservesMatchingAndWireOrder(fatal bool) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(true)
        let framing = FramingKind.ContentLength
        let heldCharge = int64(Limits.RetainedRequestOverheadBytes + 160)
        let budget = RetainedBytesBudget(2L * heldCharge)
        using let held = budget.TryReserve(160L, heldCharge)!!
        let pending = RuntimeRequestIds()
        let first = pending.Allocate()
        let second = pending.Allocate()
        let firstMatched = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let secondMatched = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let closed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> closed.SetResult(), budget,
            pending.TryAcceptResponse, failUnbufferedResponse: _ -> throw InvalidOperationException("The reply should be admitted."))

        let requestAfterFirst = Request(framing, 72)
        let fault = fatal ? "Content-Length: no-length\r\n\r\n" : ""
        await WriteText(pipe, Request(framing, 71) +
            FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$first,\"result\":true}") + requestAfterFirst +
            FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$second,\"result\":true}") + fault)
        pipe.Writer.Complete()
        let running = connection.RunAsync(message -> {
            using let owned = message
            let reply = Assert.IsType[Response](owned.Classification)
            if reply.Message.Id.GetInt64() == first {
                Assert.True(connection.TrySend(Bytes("{\"jsonrpc\":\"2.0\",\"method\":\"ready\"}")))
                firstMatched.SetResult()
            } else {
                Assert.Equal(second, reply.Message.Id.GetInt64())
                secondMatched.SetResult()
            }
        }, CancellationToken.None)

        await sink.FlushStarted.Task
        Assert.True(firstMatched.Task.IsCompletedSuccessfully)
        Assert.False(secondMatched.Task.IsCompleted)
        Assert.False(closed.Task.IsCompleted)
        // Only the second request's already-staged bytes remain leased while the first reply flushes.
        Assert.Equal(heldCharge + WireCharge(framing, requestAfterFirst), budget.RetainedBytes)

        sink.ReleaseFlush()
        await running
        Assert.True(secondMatched.Task.IsCompletedSuccessfully)
        Assert.True(closed.Task.IsCompletedSuccessfully)
        Assert.Equal(heldCharge, budget.RetainedBytes)
        Assert.Equal(fatal ? 4 : 3, sink.Frames.Reader.Count)
        using let firstRefusal = await ReadReply(sink, framing)
        using let regularSend = await ReadReply(sink, framing)
        using let secondRefusal = await ReadReply(sink, framing)
        Assert.Equal(71, firstRefusal.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(-32603, firstRefusal.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        Assert.Equal("ready", regularSend.RootElement.GetProperty("method").GetString())
        Assert.Equal(72, secondRefusal.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(-32603, secondRefusal.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        if fatal {
            using let last = await ReadReply(sink, framing)
            AssertError(last, -32700)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func RefusalWaitingForOutputReleasesItsLeaseOnCancellationOrWriteTimeout(timeout bool) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let blocked = DelayedByteSink()
        let framing = FramingKind.ContentLength
        let heldCharge = int64(Limits.RetainedRequestOverheadBytes + 160)
        let budget = RetainedBytesBudget(2L * heldCharge)
        using let held = budget.TryReserve(160L, heldCharge)!!
        let closed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, StreamFrameSink(blocked, clock), tasks, clock,
            () -> closed.SetResult(), budget, _ -> false, failUnbufferedResponse: _ -> {})

        let next = Request(framing, 2)
        await WriteText(pipe, Request(framing, 1) + next)
        pipe.Writer.Complete()
        using let cancel = CancellationTokenSource()
        let running = connection.RunAsync(_ -> throw InvalidOperationException("No request should be admitted."),
            cancel.Token)
        await blocked.Started.Task
        Assert.Equal(heldCharge + WireCharge(framing, next), budget.RetainedBytes)

        if timeout {
            clock.Advance(Limits.StreamWriteStallDeadline)
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> running)
        } else {
            cancel.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> running)
        }
        Assert.True(closed.Task.IsCompletedSuccessfully)
        Assert.Equal(heldCharge, budget.RetainedBytes)
        Assert.False(connection.TrySend(Bytes("{}")))
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func SaturatedHandlersDoNotOrphanMatchedResultsOrErrors(framing FramingKind) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let budget = RetainedBytesBudget(2L * int64(Limits.RetainedRequestOverheadBytes + 160))
        let pending = RuntimeRequestIds()
        let resultId = pending.Allocate()
        let unavailableId = pending.Allocate()
        let errorId = pending.Allocate()
        let handler = TaskCompletionSource[InboundJsonRpcMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        let result = TaskCompletionSource[InboundJsonRpcMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        let unavailable = TaskCompletionSource[int64](TaskCreationOptions.RunContinuationsAsynchronously)
        let error = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {}, budget,
            pending.TryAcceptResponse, failUnbufferedResponse: id -> {
                if pending.TryAcceptResponse(id) { unavailable.SetResult(id.GetInt64()) }
            })
        let running = connection.RunAsync(frame -> {
            switch frame.Classification {
                case _ is Request { handler.SetResult(frame) }
                case _ is Response { result.SetResult(frame) }
                case reply is ErrorResponse {
                    let text = reply.Message.Body.GetProperty("error").GetProperty("message").GetString()!!
                    frame.Dispose()
                    error.SetResult(text)
                }
                default { throw InvalidOperationException("Unexpected dispatch.") }
            }
        }, CancellationToken.None)

        let handlerWire = Request(framing, 99)
        await WriteText(pipe, handlerWire)
        using let held = await handler.Task
        let retained = budget.RetainedBytes
        Assert.Equal(WireCharge(framing, handlerWire), retained)
        await WriteText(pipe, Notice(framing, "busy"))
        for id in []string{"1152921504606846976", "\"client\\u002d雪\""} {
            await WriteText(pipe, FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"ping\"}"))
            using let refused = await ReadReply(sink, framing)
            using let expected = JsonDocument.Parse(id)
            let actual = refused.RootElement.GetProperty("id")
            if expected.RootElement.ValueKind == JsonValueKind.String {
                Assert.Equal(expected.RootElement.GetString(), actual.GetString())
            }
            Assert.Equal(id, actual.GetRawText())
            Assert.Equal(-32603, refused.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        let responseWire = FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$resultId,\"result\":1152921504606846976}")
        await WriteText(pipe, responseWire)
        using let received = await result.Task
        let response = Assert.IsType[Response](received.Classification)
        Assert.Equal(1152921504606846976L, response.Message.Body.GetProperty("result").GetInt64())
        Assert.Equal(retained + WireCharge(framing, responseWire), budget.RetainedBytes)
        Assert.InRange(budget.RetainedBytes, retained, budget.Capacity)

        // A duplicate and an unmatched reply do not claim a pending call. The
        // matching reply is explicitly settled when the aggregate cannot fit it.
        await WriteText(pipe, FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$resultId,\"result\":null}") +
            FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":80,\"result\":null}") +
            FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$unavailableId,\"result\":true}"))
        Assert.Equal(unavailableId, await unavailable.Task)
        received.Dispose()
        Assert.Equal(retained, budget.RetainedBytes)

        await WriteText(pipe, FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$errorId,\"error\":{\"code\":-1,\"message\":\"declined\"}}"))
        Assert.Equal("declined", await error.Task)
        Assert.Equal(retained, budget.RetainedBytes)
        held.Dispose()
        pipe.Writer.Complete()
        await running
        Assert.False(pending.TryRemove(resultId))
        Assert.False(pending.TryRemove(unavailableId))
        Assert.False(pending.TryRemove(errorId))
        Assert.Equal(0L, budget.RetainedBytes)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    private func WireCharge(framing FramingKind, wire string) int64 ->
        int64(Limits.RetainedRequestOverheadBytes + Encoding.UTF8.GetByteCount(wire) - (framing == FramingKind.Ndjson ? 1 : 0))

    private func Request(framing FramingKind, id int32) string {
        let body = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"ping\"}"
        return FrameText(framing, body)
    }

    private func Notice(framing FramingKind, method string) string ->
        FrameText(framing, "{\"jsonrpc\":\"2.0\",\"method\":\"$method\"}")

    private func FrameText(framing FramingKind, body string) string ->
        framing == FramingKind.Ndjson ? body + "\n" : "Content-Length: ${Encoding.UTF8.GetByteCount(body)}\r\n\r\n" + body

    private func WriteContent(pipe Pipe, text string) Task -> WriteText(pipe, FrameText(FramingKind.ContentLength, text))

    private async func WaitForRelease(budget RetainedBytesBudget) Task {
        for i in 0 ... 100_000 {
            if budget.RetainedBytes == 0L { return }
            await Task.Yield()
        }
        Assert.Equal(0L, budget.RetainedBytes)
    }

    private func Reply(connection FramedJsonRpcConnection, message InboundJsonRpcMessage) {
        using let owned = message
        let request = Assert.IsType[Request](owned.Classification)
        Assert.True(connection.TrySend(Bytes("{\"jsonrpc\":\"2.0\",\"id\":${request.Message.Id.GetRawText()},\"result\":true}")))
    }

    private func AssertError(reply JsonDocument, code int32) {
        Assert.Equal("2.0", reply.RootElement.GetProperty("jsonrpc").GetString())
        Assert.Equal(JsonValueKind.Null, reply.RootElement.GetProperty("id").ValueKind)
        Assert.Equal(code, reply.RootElement.GetProperty("error").GetProperty("code").GetInt32())
    }

    private func AssertResult(reply JsonDocument, id int32) {
        Assert.Equal(id, reply.RootElement.GetProperty("id").GetInt32())
        Assert.True(reply.RootElement.GetProperty("result").GetBoolean())
    }

    private async func WriteText(pipe Pipe, text string) Task {
        let _ = await pipe.Writer.WriteAsync(Bytes(text))
    }

    private func Bytes(text string) ReadOnlyMemory[uint8] -> ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(text))

    private async func ReadReply(sink RecordingSink, framing FramingKind) Task[JsonDocument] {
        let bytes = await sink.Frames.Reader.ReadAsync()
        using let stream = MemoryStream(bytes.ToArray())
        let reader = PipeReader.Create(stream)
        try {
            let codec = FramingSelector.Create(framing, reader)
            let frame = Assert.IsType[Frame](await codec.ReadNextAsync(CancellationToken.None))
            return JsonDocument.Parse(frame.Body)
        } finally { reader.Complete() }
    }

    private class RecordingSink : IOutboundFrameSink {
        internal let Frames Channel[ReadOnlyMemory[uint8]] = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        internal let FlushStarted TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let gate TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let stall bool

        internal init(stall bool) { this.stall = stall }

        internal func ReleaseFlush() { gate.SetResult() }

        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            cancellationToken.ThrowIfCancellationRequested()
            Assert.True(Frames.Writer.TryWrite(frame))
            return ValueTask.CompletedTask
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            let _ = FlushStarted.TrySetResult()
            return stall ? ValueTask(gate.Task.WaitAsync(cancellationToken)) : ValueTask.CompletedTask
        }
    }

    private class DelayedByteSink : IByteWriteSink {
        internal let Started TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let gate TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)

        internal init() {}

        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[int32] {
            let _ = Started.TrySetResult()
            return ValueTask[int32](gate.Task.WaitAsync(cancellationToken))
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask
    }

    private class EofClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal let DrainStarted TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal init() {}

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = Inner.CreateTimer(callback, state, dueTime, period)
            let _ = DrainStarted.TrySetResult()
            return timer
        }
    }
}
