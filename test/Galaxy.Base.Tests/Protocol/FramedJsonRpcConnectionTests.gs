package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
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
    @Fact
    public async func WriterDeadlinesUseTerminalTimeBeforeOwnerPublishesCompletion() Task {
        let watchdog = TestLiveness.Watchdog
        let clock = EofClock()
        let beforePublication = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let publish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let tasks = OwnedTaskScope(TaskScheduler.Default, nil, () -> {
            beforePublication.SetResult()
            publish.Task.GetAwaiter().GetResult()
        })
        let pipe = Pipe()
        let sink = RecordingSink(true)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, sink, tasks, clock, () -> {})
        let running = connection.RunAsync(message -> message.Dispose(), CancellationToken.None)
        try {
            Assert.True(connection.TrySend(Bytes("{}")))
            await sink.FlushStarted.Task.WaitAsync(watchdog)
            pipe.Writer.Complete()
            await clock.DrainArmed.Task.WaitAsync(watchdog)
            clock.Advance(Limits.ConnectionFlushTimeout - TimeSpan.FromSeconds(1))
            sink.ReleaseFlush()
            await beforePublication.Task.WaitAsync(watchdog)
            clock.Advance(TimeSpan.FromSeconds(2))
            await running.WaitAsync(watchdog)
            Assert.Equal(1, tasks.ActiveTaskCount)
        } finally {
            publish.SetResult()
        }
    }

    @Fact
    public async func SharedRpcEchoVectorsKeepWireIds() Task {
        using let vectors = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "framing-vectors.json")))
        for vector in vectors.RootElement.GetProperty("rpcEcho").EnumerateArray() {
            let _ = FramingSelector.TryParse(vector.GetProperty("framing").GetString(), out let framing)
            let pipe = Pipe()
            let sink = RecordingSink(false)
            let clock = ManualTimeProvider()
            using let tasks = OwnedTaskScope(clock)
            let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {})
            let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
            await WriteText(pipe, FrameText(framing, vector.GetProperty("body").GetString()!!))
            pipe.Writer.Complete()
            using let reply = await ReadReply(sink, framing).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(vector.GetProperty("replyId").GetString(), reply.RootElement.GetProperty("id").GetRawText())
            await running.WaitAsync(TestLiveness.Watchdog)
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func SharedRpcClassificationVectorsLeavePendingResponseAlone(framing FramingKind) Task {
        using let vectors = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "framing-vectors.json")))
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let ids = RuntimeRequestIds()
        let callbackId = ids.Allocate()
        let settled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {},
            tryAcceptResponse: ids.TryAcceptResponse, mayAcceptResponse: ids.MayAcceptResponse)
        let running = connection.RunAsync(message -> {
            if let response = message.Classification as Response {
                using let owned = message
                settled.SetResult(response.Message.Body.GetProperty("result").GetBoolean())
            } else { Reply(connection, message) }
        }, CancellationToken.None)
        let timeout = TestLiveness.Watchdog
        try {
            for vector in vectors.RootElement.GetProperty("rpcClassification").EnumerateArray() {
                await WriteText(pipe, FrameText(framing, vector.GetProperty("body").GetString()!!))
                using let reply = await ReadReply(sink, framing).WaitAsync(timeout)
                if vector.TryGetProperty("rpcError", out let code) { AssertError(reply, code.GetInt32()) }
                else { Assert.Equal(vector.GetProperty("replyId").GetString(), reply.RootElement.GetProperty("id").GetRawText()) }
                Assert.False(settled.Task.IsCompleted)
            }
            await WriteText(pipe, FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$callbackId,\"result\":true}"))
            Assert.True(await settled.Task.WaitAsync(timeout))
        } finally { pipe.Writer.Complete() }
        await running.WaitAsync(timeout)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(FramingKind.ContentLength, false)
    @InlineData(FramingKind.ContentLength, true)
    @InlineData(FramingKind.Ndjson, false)
    @InlineData(FramingKind.Ndjson, true)
    public async func LargeCallbackReplyAndCancellationBypassRequestBudget(framing FramingKind, full bool) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(full)
        let first = TaskCompletionSource[InboundJsonRpcMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        let response = TaskCompletionSource[InboundJsonRpcMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let wire = Request(framing, 1)
        let charge = int64(Limits.RetainedRequestOverheadBytes + wire.Length - (framing == FramingKind.Ndjson ? 1 : 0))
        let budget = RetainedBytesBudget(charge)
        let ids = RuntimeRequestIds()
        let callbackId = ids.Allocate()
        var cancellations = 0
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {}, budget,
            tryAcceptResponse: ids.TryAcceptResponse, mayAcceptResponse: ids.MayAcceptResponse)
        let running = connection.RunAsync(message -> {
            if message.Classification is Request {
                first.SetResult(message)
                return
            }
            Assert.Equal(full ? charge : 0L, budget.RetainedBytes)
            switch message.Classification {
                case _ is Response {
                    response.SetResult(message)
                }
                case notification is Notification {
                    using let owned = message
                    Assert.Equal("$/cancelRequest", notification.Method)
                    cancellations += 1
                    if cancellations == (full ? 2 : 1) { cancelled.SetResult() }
                }
                default { Assert.Fail("Unexpected message.") }
            }
        }, CancellationToken.None)

        let cancel = FrameText(framing, "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":1}}")
        if full { await WriteText(pipe, wire + cancel) }
        let held = full ? await first.Task.WaitAsync(TestLiveness.Watchdog) : nil
        if full {
            await WriteText(pipe, Request(framing, 2))
            await sink.FlushStarted.Task.WaitAsync(TestLiveness.Watchdog)
            await WriteText(pipe, Request(framing, 3))
        }
        let payload = String('A', 1024 * 1024 + 128)
        let reply = FrameText(framing, full ?
            "{\"jsonrpc\":\"2.0\",\"result\":\"$payload\",\"id\":$callbackId}" :
            "{\"jsonrpc\":\"2.0\",\"id\":$callbackId,\"result\":\"$payload\"}")
        let duplicate = FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$callbackId,\"result\":true}")
        await WriteText(pipe, reply + cancel + duplicate).WaitAsync(TestLiveness.Watchdog)
        using let received = await response.Task.WaitAsync(TestLiveness.Watchdog)
        let accepted = Assert.IsType[Response](received.Classification)
        Assert.Equal(callbackId, accepted.Message.Id.GetInt64())
        Assert.Equal(payload.Length, accepted.Message.Body.GetProperty("result").GetString()!!.Length)
        await cancelled.Task.WaitAsync(TestLiveness.Watchdog)
        if full {
            Assert.False(sink.Flushed.Task.IsCompleted)
            sink.ReleaseFlush()
            for id in 2 ... 4 {
                using let refusal = await ReadReply(sink, framing).WaitAsync(TestLiveness.Watchdog)
                Assert.Equal(id, refusal.RootElement.GetProperty("id").GetInt32())
                Assert.Equal(-32603, refusal.RootElement.GetProperty("error").GetProperty("code").GetInt32())
            }
        }
        held?.Dispose()
        received.Dispose()
        pipe.Writer.Complete()
        await running
        Assert.Equal(full ? 2 : 1, cancellations)
        Assert.False(ids.TryRemove(callbackId))
        Assert.Equal(0L, budget.RetainedBytes)
    }

    @Fact
    public async func CancellationBypassesHeldSerialNotification() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let budget = RetainedBytesBudget(0)
        let first = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let second = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, sink, tasks, clock, () -> {}, budget)
        let running = connection.RunAsync(async (message, token) -> {
            let notification = Assert.IsType[Notification](message.Classification)
            switch notification.Method {
                case "first" {
                    first.SetResult()
                    await release.Task.WaitAsync(token)
                }
                case "second" { second.SetResult() }
                case "$/cancelRequest" { cancelled.SetResult() }
                default { Assert.Fail("Unexpected notification.") }
            }
        }, CancellationToken.None)

        await WriteText(pipe, "{\"jsonrpc\":\"2.0\",\"method\":\"first\"}\n")
        await first.Task.WaitAsync(TestLiveness.Watchdog)
        await WriteText(pipe, "{\"jsonrpc\":\"2.0\",\"method\":\"second\"}\n" +
            "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":1}}\n")
        await cancelled.Task.WaitAsync(TestLiveness.Watchdog)
        Assert.False(second.Task.IsCompleted)
        release.SetResult()
        pipe.Writer.Complete()
        await running.WaitAsync(TestLiveness.Watchdog)
        Assert.True(second.Task.IsCompletedSuccessfully)
        Assert.Equal(0L, budget.RetainedBytes)
    }

    @Fact
    public async func NotificationFaultReachesOwnerAndDoesNotStopSerialDispatch() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let failure = InvalidOperationException("notification fixture fault")
        let delivered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, RecordingSink(false), tasks, clock, () -> {})
        let handler Func[InboundJsonRpcMessage, CancellationToken, Task] = (message, _) -> {
            let notification = Assert.IsType[Notification](message.Classification)
            if notification.Method == "first" { return Task.FromException(failure) }
            Assert.Equal("second", notification.Method)
            delivered.SetResult()
            return Task.CompletedTask
        }
        let running = connection.RunAsync(handler, CancellationToken.None)

        await WriteText(pipe, "{\"jsonrpc\":\"2.0\",\"method\":\"first\"}\n" +
            "{\"jsonrpc\":\"2.0\",\"method\":\"second\"}\n")
        pipe.Writer.Complete()
        await running.WaitAsync(TestLiveness.Watchdog)

        Assert.True(delivered.Task.IsCompletedSuccessfully)
        Assert.Equal(1L, tasks.TotalFaultCount)
        Assert.Same(failure, Assert.Single(tasks.DrainFaults()))
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(false, true)
    public async func ActionDispatcherDrainsRetainedNotificationsBeforeRequests(clean bool, timeOut bool) Task {
        let clock = EofClock()
        using let tasks = OwnedTaskScope(clock)
        using let caller = CancellationTokenSource()
        let pipe = Pipe()
        let retained = TaskCompletionSource[InboundJsonRpcMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        let request = TaskCompletionSource[InboundJsonRpcMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        let closed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, RecordingSink(false),
            tasks, clock, closed.SetResult)
        let hangLimit = TestLiveness.Watchdog
        let running = connection.RunAsync(message -> {
            if message.Classification is Request { request.SetResult(message) }
            else { retained.SetResult(message) }
        }, caller.Token)
        await WriteText(pipe, "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n" +
            "{\"jsonrpc\":\"2.0\",\"method\":\"fixture.notice\"}\n")
        using let pending = await request.Task.WaitAsync(hangLimit)
        using let message = await retained.Task.WaitAsync(hangLimit)
        if clean { pipe.Writer.Complete() }
        else { caller.Cancel() }
        let first = await Task.WhenAny([]Task{clock.DrainArmed.Task, clock.GraceArmed.Task, running}).WaitAsync(hangLimit)
        Assert.Same(clock.DrainArmed.Task, first)
        clock.Advance(Limits.NotificationDrainTimeout - TimeSpan.FromTicks(1))
        Assert.False(clock.GraceArmed.Task.IsCompleted)
        Assert.False(closed.Task.IsCompleted)
        if timeOut { clock.Advance(TimeSpan.FromTicks(1)) }
        else { message.Dispose() }
        if clean {
            await clock.GraceArmed.Task.WaitAsync(hangLimit)
            pending.Dispose()
            await running.WaitAsync(hangLimit)
        } else {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> running.WaitAsync(hangLimit))
            pipe.Writer.Complete()
        }
        Assert.True(closed.Task.IsCompletedSuccessfully)
    }

    @Fact
    public async func EofDrainsBypassedCancellationBeforeClosingTransport() Task {
        let clock = EofClock()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let closed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let requestStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let requestCancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var received JsonRpcMessage? = nil
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.Ndjson, RecordingSink(false), tasks, clock,
            () -> {
                let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = received!!.Body.GetRawText() })
                closed.SetResult()
            })
        let hangLimit = TestLiveness.Watchdog
        let running = connection.RunAsync(async (message, token) -> {
            if message.Classification is Request {
                using let registration = token.Register(requestCancelled.SetResult)
                requestStarted.SetResult()
                await release.Task.WaitAsync(token)
                return
            }
            let notification = Assert.IsType[Notification](message.Classification)
            Assert.Equal("$/cancelRequest", notification.Method)
            received = notification.Message
            entered.SetResult()
            await release.Task.WaitAsync(token)
        }, CancellationToken.None)
        try {
            await WriteText(pipe, "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n" +
                "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":1}}\n")
            await requestStarted.Task.WaitAsync(hangLimit)
            await entered.Task.WaitAsync(hangLimit)
            pipe.Writer.Complete()
            let first = await Task.WhenAny([]Task{clock.DrainArmed.Task, requestCancelled.Task, running}).WaitAsync(hangLimit)
            Assert.Same(clock.DrainArmed.Task, first)
            clock.Advance(Limits.NotificationDrainTimeout - TimeSpan.FromTicks(1))
            Assert.False(requestCancelled.Task.IsCompleted)
            Assert.False(closed.Task.IsCompleted)
        } finally {
            release.SetResult()
        }
        await running.WaitAsync(hangLimit)
        Assert.True(closed.Task.IsCompletedSuccessfully)
    }

    @Theory
    @InlineData(FramingKind.ContentLength, false, false)
    @InlineData(FramingKind.ContentLength, false, true)
    @InlineData(FramingKind.ContentLength, true, false)
    @InlineData(FramingKind.ContentLength, true, true)
    @InlineData(FramingKind.Ndjson, false, false)
    @InlineData(FramingKind.Ndjson, false, true)
    @InlineData(FramingKind.Ndjson, true, false)
    @InlineData(FramingKind.Ndjson, true, true)
    public async func OversizeIdUsesRawWireLengthForEveryScalar(framing FramingKind, scan bool, split bool) Task {
        let length = Limits.MaxRawRequestIdBytes + 1
        let ids = []string{IdOfLength(length), String('9', length), String('9', length - 2) + ".1"}
        for id in ids {
            await AssertOversizeIdAsync(framing, scan, split, id)
        }
    }

    private async func AssertOversizeIdAsync(framing FramingKind, scan bool, split bool, id string) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = split ? Pipe(PipeOptions(pauseWriterThreshold: 1L, resumeWriterThreshold: 1L)) : Pipe()
        let sink = RecordingSink(false)
        let budget = RetainedBytesBudget(scan ? 4300L : Limits.MaxRetainedRequestBytesPerConnection)
        var closed = 0
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> { closed += 1 }, budget)
        let running = connection.RunAsync(_ -> Assert.Fail("Oversize ID dispatched."), CancellationToken.None)
        let prefix = "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":"
        let wire = FrameText(framing, prefix + id + "}")
        if split {
            let midpoint = wire.Length / 2
            await WriteText(pipe, wire.Substring(0, midpoint))
            await WriteText(pipe, wire.Substring(midpoint))
        } else {
            await WriteText(pipe, wire)
        }
        pipe.Writer.Complete()
        await running
        Assert.True(sink.Frames.Reader.TryPeek(out _))
        using let reply = await ReadReply(sink, framing)
        AssertError(reply, -32600)
        let error = reply.RootElement.GetProperty("error")
        Assert.Equal(InterfaceStrings.Format(StringKeys.S02_021, 1), error.GetProperty("message").GetString())
        let data = error.GetProperty("data")
        Assert.Equal("id", data.GetProperty("limit").GetString())
        Assert.Equal(Limits.MaxRawRequestIdBytes, data.GetProperty("max").GetInt32())
        Assert.Equal(1, closed)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(FramingKind.ContentLength, false, false)
    @InlineData(FramingKind.ContentLength, false, true)
    @InlineData(FramingKind.ContentLength, true, false)
    @InlineData(FramingKind.ContentLength, true, true)
    @InlineData(FramingKind.Ndjson, false, false)
    @InlineData(FramingKind.Ndjson, false, true)
    @InlineData(FramingKind.Ndjson, true, false)
    @InlineData(FramingKind.Ndjson, true, true)
    public async func OversizeIdWinsOverLaterInvalidEscape(framing FramingKind, scan bool, split bool) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = split ? Pipe(PipeOptions(pauseWriterThreshold: 1L, resumeWriterThreshold: 1L)) : Pipe()
        let sink = RecordingSink(false)
        let budget = RetainedBytesBudget(scan ? 4300L : Limits.MaxRetainedRequestBytesPerConnection)
        var closed = 0
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> { closed += 1 }, budget)
        let running = connection.RunAsync(_ -> Assert.Fail("Invalid message dispatched."), CancellationToken.None)
        let id = IdOfLength(Limits.MaxRawRequestIdBytes + 1)
        let tail = "q\"}"
        let wire = FrameText(framing, "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":$id,\"params\":\"\\" + tail)
        if split {
            let last = tail.Length + (framing == FramingKind.Ndjson ? 1 : 0)
            await WriteText(pipe, wire.Substring(0, wire.Length - last))
            await WriteText(pipe, wire.Substring(wire.Length - last))
        } else {
            await WriteText(pipe, wire)
        }
        pipe.Writer.Complete()
        await running
        Assert.True(sink.Frames.Reader.TryPeek(out _))
        using let reply = await ReadReply(sink, framing)
        AssertError(reply, -32600)
        let error = reply.RootElement.GetProperty("error")
        Assert.Equal(InterfaceStrings.Format(StringKeys.S02_021, 1), error.GetProperty("message").GetString())
        Assert.Equal("id", error.GetProperty("data").GetProperty("limit").GetString())
        Assert.Equal(1, closed)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func InvalidUtf8AfterStreamedLimitRemainsRecoverable(framing FramingKind) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe(PipeOptions(pauseWriterThreshold: 1L, resumeWriterThreshold: 1L))
        let sink = RecordingSink(false)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {},
            RetainedBytesBudget(4300))
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        let id = IdOfLength(Limits.MaxRawRequestIdBytes + 1)
        // Fill the scanner's token window to discover the ID limit before the next read.
        let fill = "\"" + String('x', 4000) + "\","
        let wire = FrameText(framing, "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":$id,\"params\":[" + fill + fill + fill + "0]}")
        let suffix = framing == FramingKind.ContentLength ? []uint8{255, 93, 125} : []uint8{255, 93, 125, 10}
        await WriteText(pipe, wire.Substring(0, wire.Length - suffix.Length))
        let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](suffix))
        await WriteText(pipe, Request(framing, 1))
        pipe.Writer.Complete()
        await running
        Assert.True(sink.Frames.Reader.TryPeek(out _))
        using let malformed = await ReadReply(sink, framing)
        AssertError(malformed, -32700)
        Assert.True(sink.Frames.Reader.TryPeek(out _))
        using let next = await ReadReply(sink, framing)
        AssertResult(next, 1)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Fact
    public async func CleanEofStopsAWriterThatCannotFlushWithinItsBudget() Task {
        let clock = EofClock()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(true)
        let hangLimit = TestLiveness.Watchdog
        var closed = 0
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.ContentLength, sink, tasks, clock, () -> {
            closed += 1
        })
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        await WriteText(pipe, Request(FramingKind.ContentLength, 1))
        using let reply = await ReadReply(sink, FramingKind.ContentLength).WaitAsync(hangLimit)
        AssertResult(reply, 1)
        await sink.FlushStarted.Task.WaitAsync(hangLimit)
        pipe.Writer.Complete()
        await clock.DrainArmed.Task.WaitAsync(hangLimit)
        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(running.IsCompleted)
        Assert.Equal(0, closed)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        await running.WaitAsync(hangLimit)
        Assert.Equal(1, closed)
        Assert.False(sink.Flushed.Task.IsCompleted)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(FramingKind.ContentLength, "-1")
    @InlineData(FramingKind.ContentLength, "")
    @InlineData(FramingKind.ContentLength, "abc")
    @InlineData(FramingKind.ContentLength, "oversize-header")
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

        let wire = invalid == "oversize-header" ? String('x', 65 * 1024) :
            framing == FramingKind.ContentLength ? "Content-Length: " + invalid + "\r\n\r\n" : invalid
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
    public async func FatalFaultFlushesAfterPublicReplyWithoutWaitingForHandler() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let replied = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseHandler = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let hangLimit = TestLiveness.Watchdog
        let start = clock.GetTimestamp()
        let connection = FramedJsonRpcConnection(pipe.Reader, FramingKind.ContentLength, sink, tasks, clock, () -> {})
        let running = connection.RunAsync(async (message, _) -> {
            Assert.IsType[Request](message.Classification)
            Assert.True(message.TryReply(Bytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":true}")))
            replied.SetResult()
            await releaseHandler.Task
        }, CancellationToken.None)

        try {
            await WriteText(pipe, Request(FramingKind.ContentLength, 1))
            await replied.Task.WaitAsync(hangLimit)
            await WriteText(pipe, "Content-Length: -1\r\n\r\n")
            await running.WaitAsync(hangLimit)
            using let reply = await ReadReply(sink, FramingKind.ContentLength).WaitAsync(hangLimit)
            Assert.Equal(1.0, reply.RootElement.GetProperty("id").GetDouble())
            Assert.True(reply.RootElement.GetProperty("result").GetBoolean())
            using let fatal = await ReadReply(sink, FramingKind.ContentLength).WaitAsync(hangLimit)
            AssertError(fatal, -32700)
            Assert.False(sink.Frames.Reader.TryRead(out _))
            Assert.Equal(TimeSpan.Zero, clock.GetElapsedTime(start))
        } finally {
            releaseHandler.SetResult()
            pipe.Writer.Complete()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DuplicateIdRefusalDoesNotSettleOriginalDuringFatalDrain(scopedReply bool) Task {
        let clock = EofClock()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let framing = FramingKind.ContentLength
        let hangLimit = TestLiveness.Watchdog
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {})
        var original InboundJsonRpcMessage? = nil
        let request = Request(framing, 1)
        await WriteText(pipe, request + request + "Content-Length: -1\r\n\r\n")

        try {
            let running = connection.RunAsync(message -> {
                if original == nil {
                    original = message
                } else {
                    using let duplicate = message
                    let refusal = Bytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32600,\"message\":\"duplicate\"}}")
                    Assert.True(scopedReply ? duplicate.TryReply(refusal) : connection.TrySend(refusal))
                }
            }, CancellationToken.None)

            // Buffered input reaches the fatal drain before RunAsync returns.
            Assert.True(clock.FatalTimerRegistered.Task.IsCompletedSuccessfully)
            clock.Advance(TimeSpan.FromMilliseconds(4999))
            Assert.False(running.IsCompleted)
            Assert.True(original!!.TryReply(Bytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":true}")))
            await running.WaitAsync(hangLimit)

            using let refusal = await ReadReply(sink, framing).WaitAsync(hangLimit)
            Assert.Equal(1, refusal.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(-32600, refusal.RootElement.GetProperty("error").GetProperty("code").GetInt32())
            using let reply = await ReadReply(sink, framing).WaitAsync(hangLimit)
            AssertResult(reply, 1)
            using let fatal = await ReadReply(sink, framing).WaitAsync(hangLimit)
            AssertError(fatal, -32700)
            Assert.False(sink.Frames.Reader.TryRead(out _))
        } finally {
            original?.Dispose()
            pipe.Writer.Complete()
        }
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
        Assert.Equal(InterfaceStrings.Format(StringKeys.S02_008, []StringSlot{StringSlot("value", "text/plain")}),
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
        let largeId = IdOfLength(Limits.MaxRawRequestIdBytes)
        await WriteText(pipe, FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$largeId,\"method\":\"ping\"}"))
        using let rejected = await ReadReply(sink, framing)
        Assert.Equal(largeId, rejected.RootElement.GetProperty("id").GetRawText())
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

    @Theory
    @InlineData(FramingKind.ContentLength, true, false)
    @InlineData(FramingKind.ContentLength, false, false)
    @InlineData(FramingKind.ContentLength, true, true)
    @InlineData(FramingKind.ContentLength, false, true)
    @InlineData(FramingKind.Ndjson, true, false)
    @InlineData(FramingKind.Ndjson, false, false)
    @InlineData(FramingKind.Ndjson, true, true)
    @InlineData(FramingKind.Ndjson, false, true)
    public async func ProtocolLimitWinsOverBudgetAndClosesAfterOneFinalFrame(
        framing FramingKind, depth bool, overBudget bool
    ) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(true, afterFrames: 2)
        let budget = RetainedBytesBudget(overBudget ? 4300L : Limits.MaxRetainedRequestBytesPerConnection)
        var closed = 0
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> { closed += 1 }, budget)
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)

        let id = depth ? "1" : IdOfLength(Limits.MaxRawRequestIdBytes + 1)
        let params = depth ? Nested(Limits.MaxJsonNestingDepth) : "{}"
        let bad = FrameText(framing, "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":$id,\"params\":$params}")
        await WriteText(pipe, Request(framing, 7) + bad + Request(framing, 8))
        using let earlier = await ReadReply(sink, framing)
        AssertResult(earlier, 7)
        using let reply = await ReadReply(sink, framing)
        AssertError(reply, -32600)
        let error = reply.RootElement.GetProperty("error")
        let message = depth ? "Message nesting exceeds 1000 levels" : "Message id exceeds 4096 bytes"
        Assert.Equal(message, error.GetProperty("message").GetString())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S02_021, depth ? 0 : 1), error.GetProperty("message").GetString())
        let data = error.GetProperty("data")
        Assert.Equal(depth ? "nesting" : "id", data.GetProperty("limit").GetString())
        Assert.Equal(depth ? Limits.MaxJsonNestingDepth : Limits.MaxRawRequestIdBytes, data.GetProperty("max").GetInt32())
        await sink.FlushStarted.Task
        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(running.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        await running
        pipe.Writer.Complete()
        Assert.Equal(1, closed)
        Assert.Equal(0L, budget.RetainedBytes)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func ExactIdAndNestingBoundariesAreAccepted(framing FramingKind) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe()
        let sink = RecordingSink(false)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {})
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        let id = IdOfLength(Limits.MaxRawRequestIdBytes)
        let params = Nested(Limits.MaxJsonNestingDepth - 1)
        await WriteText(pipe, FrameText(framing, "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":$id,\"params\":$params}"))
        pipe.Writer.Complete()
        using let reply = await ReadReply(sink, framing)
        Assert.Equal(id, reply.RootElement.GetProperty("id").GetRawText())
        Assert.True(reply.RootElement.GetProperty("result").GetBoolean())
        await running
    }

    @Theory
    @InlineData(FramingKind.ContentLength, 1024 * 1024)
    @InlineData(FramingKind.ContentLength, 4 * 1024 * 1024)
    @InlineData(FramingKind.Ndjson, 1024 * 1024)
    @InlineData(FramingKind.Ndjson, 4 * 1024 * 1024)
    public async func EarlyRefusalDoesNotAllocateTheBody(framing FramingKind, blobBytes int32) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let sink = RecordingSink(false)
        let budget = RetainedBytesBudget(8192)
        let id = IdOfLength(Limits.MaxRawRequestIdBytes)
        let blob = String('x', blobBytes)
        let body = "{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":$id,\"params\":{\"blob\":\"$blob\"}}"
        using let wire = MemoryStream(Encoding.UTF8.GetBytes(FrameText(framing, body) + Request(framing, 3)))
        let input = PipeReader.Create(wire, StreamPipeReaderOptions(bufferSize: 16 * 1024, leaveOpen: true))
        let connection = FramedJsonRpcConnection(input, framing, sink, tasks, clock, () -> {}, budget)
        let readerThread = System.Environment.CurrentManagedThreadId
        var allocated = -1L
        // The memory stream supplies chunks synchronously; stop measuring before encoding the next reply.
        let before = GC.GetAllocatedBytesForCurrentThread()
        let running = connection.RunAsync(message -> {
            Assert.Equal(readerThread, System.Environment.CurrentManagedThreadId)
            allocated = GC.GetAllocatedBytesForCurrentThread() - before
            Reply(connection, message)
        }, CancellationToken.None)
        Assert.InRange(allocated, 0L, int64(blobBytes / 2))
        using let refused = await ReadReply(sink, framing)
        Assert.Equal(id, refused.RootElement.GetProperty("id").GetRawText())
        Assert.Equal(-32603, refused.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        using let next = await ReadReply(sink, framing)
        AssertResult(next, 3)
        await running
        Assert.Equal(0L, budget.RetainedBytes)
    }

    @Fact
    public async func UnmatchedIdFirstReplyDoesNotAllocateTheBody() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe(PipeOptions(pauseWriterThreshold: 64 * 1024, resumeWriterThreshold: 32 * 1024))
        let sink = RecordingSink(false)
        let ids = RuntimeRequestIds()
        let oldId = ids.Allocate()
        Assert.True(ids.TryRemove(oldId))
        let framing = FramingKind.Ndjson
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {},
            tryAcceptResponse: ids.TryAcceptResponse, mayAcceptResponse: ids.MayAcceptResponse)
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)

        let blobBytes = 2 * 1024 * 1024
        let before = GC.GetTotalAllocatedBytes(true)
        await WriteBlob(pipe, framing, "{\"jsonrpc\":\"2.0\",\"id\":$oldId,\"result\":\"", blobBytes, "\"}")
        await WriteText(pipe, Request(framing, 3))
        using let next = await ReadReply(sink, framing)
        AssertResult(next, 3)
        Assert.InRange(GC.GetTotalAllocatedBytes(true) - before, 0L, int64(blobBytes / 2))
        pipe.Writer.Complete()
        await running
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func UnmatchedIdFirstErrorDoesNotAllocateTheBody(framing FramingKind) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let sink = RecordingSink(false)
        let ids = RuntimeRequestIds()
        let oldId = ids.Allocate()
        Assert.True(ids.TryRemove(oldId))
        let blobBytes = 1024 * 1024
        let blob = String('x', blobBytes)
        let error = FrameText(framing, "{\"jsonrpc\":\"2.0\",\"id\":$oldId,\"error\":\"$blob\"}")
        using let wire = MemoryStream(Encoding.UTF8.GetBytes(error + Request(framing, 3)))
        let input = PipeReader.Create(wire, StreamPipeReaderOptions(bufferSize: 16 * 1024, leaveOpen: true))
        let connection = FramedJsonRpcConnection(input, framing, sink, tasks, clock, () -> {},
            tryAcceptResponse: ids.TryAcceptResponse, mayAcceptResponse: ids.MayAcceptResponse)
        let readerThread = System.Environment.CurrentManagedThreadId
        var allocated = -1L
        // The memory stream supplies chunks synchronously; stop measuring before encoding the next reply.
        let before = GC.GetAllocatedBytesForCurrentThread()
        let running = connection.RunAsync(message -> {
            Assert.Equal(readerThread, System.Environment.CurrentManagedThreadId)
            allocated = GC.GetAllocatedBytesForCurrentThread() - before
            Reply(connection, message)
        }, CancellationToken.None)

        Assert.InRange(allocated, 0L, int64(blobBytes / 2))
        using let invalid = await ReadReply(sink, framing).WaitAsync(TestLiveness.Watchdog)
        AssertError(invalid, -32600)
        using let next = await ReadReply(sink, framing).WaitAsync(TestLiveness.Watchdog)
        AssertResult(next, 3)
        await running
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func LateMethodRefusalDoesNotChargeTentativeBytes(framing FramingKind) Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let pipe = Pipe(PipeOptions(pauseWriterThreshold: 1L, resumeWriterThreshold: 1L))
        let sink = RecordingSink(false)
        let budget = RetainedBytesBudget(8192)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {}, budget)
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        let payload = String('x', 64 * 1024)
        let prefix = "{\"jsonrpc\":\"2.0\",\"params\":{\"blob\":\"$payload\"},\"id\":2,"
        let tail = "\"method\":\"ping\"}"
        let wire = FrameText(framing, prefix + tail)
        let tailLength = tail.Length + (framing == FramingKind.Ndjson ? 1 : 0)
        await WriteText(pipe, wire.Substring(0, wire.Length - tailLength))
        Assert.Equal(0L, budget.RetainedBytes)
        await WriteText(pipe, wire.Substring(wire.Length - tailLength))
        using let refused = await ReadReply(sink, framing)
        Assert.Equal(2, refused.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(-32603, refused.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        Assert.Equal(0L, budget.RetainedBytes)
        await WriteText(pipe, Request(framing, 3))
        using let next = await ReadReply(sink, framing)
        AssertResult(next, 3)
        pipe.Writer.Complete()
        await running
    }

    @Fact
    public async func OverCapContentLengthIsFatalWithoutBodyOrEof() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let framing = FramingKind.ContentLength
        let pipe = Pipe(PipeOptions(pauseWriterThreshold: 1L, resumeWriterThreshold: 1L))
        let sink = RecordingSink(false)
        let connection = FramedJsonRpcConnection(pipe.Reader, framing, sink, tasks, clock, () -> {})
        let running = connection.RunAsync(message -> Reply(connection, message), CancellationToken.None)
        let timeout = TestLiveness.Watchdog
        try {
            await WriteText(pipe, Request(framing, 3) + "Content-Length: 268435457\r\n\r\n").WaitAsync(timeout)
            using let earlier = await ReadReply(sink, framing).WaitAsync(timeout)
            AssertResult(earlier, 3)
            using let fatal = await ReadReply(sink, framing).WaitAsync(timeout)
            AssertError(fatal, -32700)
            Assert.Contains("body limit", fatal.RootElement.GetProperty("error").GetProperty("message").GetString())
            await running.WaitAsync(timeout)
            Assert.False(sink.Frames.Reader.TryRead(out _))
        } finally { pipe.Writer.Complete() }
    }

    @Fact
    public async func OversizeUnterminatedNdjsonIsFatalAtTheProductionLimit() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        let input = RepeatedPipeReader(Limits.MaxNdjsonLineBytes + 1L)
        let sink = RecordingSink(true)
        var closed = 0
        let connection = FramedJsonRpcConnection(input, FramingKind.Ndjson, sink, tasks, clock,
            () -> { closed += 1 }, RetainedBytesBudget(8192))
        let running = connection.RunAsync(_ -> throw InvalidOperationException("Nothing should be dispatched."), CancellationToken.None)
        using let error = await ReadReply(sink, FramingKind.Ndjson)
        AssertError(error, -32700)
        Assert.Contains("byte limit", error.RootElement.GetProperty("error").GetProperty("message").GetString())
        await sink.FlushStarted.Task
        Assert.False(running.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(5))
        await running
        Assert.Equal(Limits.MaxNdjsonLineBytes + 1L, input.BytesDelivered)
        Assert.Equal(1, closed)
        Assert.False(sink.Frames.Reader.TryRead(out _))
    }

    private func IdOfLength(length int32) string -> "\"\\u0061" + String('x', length - 8) + "\""

    private func Nested(depth int32) string -> String('[', depth) + "0" + String(']', depth)

    private func Request(framing FramingKind, id int32) string {
        let body = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"ping\"}"
        return FrameText(framing, body)
    }

    private func FrameText(framing FramingKind, body string) string ->
        framing == FramingKind.Ndjson ? body + "\n" : "Content-Length: ${Encoding.UTF8.GetByteCount(body)}\r\n\r\n" + body

    private func Reply(connection FramedJsonRpcConnection, message InboundJsonRpcMessage) {
        using let owned = message
        let request = Assert.IsType[Request](owned.Classification)
        let output = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(output)
        json.WriteStartObject()
        json.WriteString("jsonrpc", "2.0")
        json.WritePropertyName("id")
        request.Message.WriteIdValue(json)
        json.WriteBoolean("result", true)
        json.WriteEndObject()
        json.Flush()
        Assert.True(connection.TrySend(output.WrittenMemory))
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

    private async func WriteBlob(pipe Pipe, framing FramingKind, prefix string, blobBytes int32, suffix string) Task {
        let block = [16384]uint8
        block.AsSpan().Fill(uint8('x'))
        let length = prefix.Length + blobBytes + suffix.Length
        await WriteText(pipe, framing == FramingKind.Ndjson ? prefix : "Content-Length: $length\r\n\r\n" + prefix)
        for i in 0 ... blobBytes / block.Length {
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](block))
        }
        await WriteText(pipe, framing == FramingKind.Ndjson ? suffix + "\n" : suffix)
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
        internal let Flushed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let gate TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let stall bool
        private let afterFrames int32
        private var written int32

        internal init(stall bool, afterFrames int32 = 1) {
            this.stall = stall
            this.afterFrames = afterFrames
        }

        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            cancellationToken.ThrowIfCancellationRequested()
            written += 1
            Assert.True(Frames.Writer.TryWrite(frame))
            return ValueTask.CompletedTask
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            if written < afterFrames { return ValueTask.CompletedTask }
            let _ = FlushStarted.TrySetResult()
            return stall ? ValueTask(WaitForFlushAsync(cancellationToken)) : ValueTask.CompletedTask
        }

        internal func ReleaseFlush() { gate.SetResult() }

        private async func WaitForFlushAsync(cancellationToken CancellationToken) Task {
            await gate.Task.WaitAsync(cancellationToken)
            let _ = Flushed.TrySetResult()
        }
    }

    private class EofClock : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider()
        internal let GraceArmed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let DrainArmed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let FatalTimerRegistered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func Advance(delta TimeSpan) { clock.Advance(delta) }
        public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
        public override func GetTimestamp() int64 -> clock.GetTimestamp()
        public override prop TimestampFrequency int64 { get -> clock.TimestampFrequency }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = clock.CreateTimer(callback, state, dueTime, period)
            if dueTime == Limits.RequestCloseGrace { let _ = GraceArmed.TrySetResult() }
            if dueTime == Limits.RequestDrainTimeout { let _ = DrainArmed.TrySetResult() }
            if dueTime == Timeout.InfiniteTimeSpan { let _ = FatalTimerRegistered.TrySetResult() }
            return timer
        }
    }

    private class RepeatedPipeReader : PipeReader {
        private let length int64
        private let block []uint8 = [64 * 1024]uint8
        internal prop BytesDelivered int64

        internal init(length int64) {
            this.length = length
            block.AsSpan().Fill(uint8(' '))
        }

        public override func ReadAsync(cancellationToken CancellationToken = default(CancellationToken)) ValueTask[ReadResult] {
            cancellationToken.ThrowIfCancellationRequested()
            let _ = TryRead(out let result)
            return ValueTask[ReadResult](result)
        }

        public override func TryRead(out result ReadResult) bool {
            let count = int32(Math.Min(length - BytesDelivered, block.Length))
            BytesDelivered += count
            result = ReadResult(ReadOnlySequence[uint8](ReadOnlyMemory[uint8](block, 0, count)), false, count == 0)
            return true
        }

        public override func AdvanceTo(consumed SequencePosition) {}
        public override func AdvanceTo(consumed SequencePosition, examined SequencePosition) {}
        public override func CancelPendingRead() {}
        public override func Complete(exception Exception? = nil) {}
    }
}
