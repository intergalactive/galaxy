package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import System
import System.IO
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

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

    private func Request(framing FramingKind, id int32) string {
        let body = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"ping\"}"
        return framing == FramingKind.Ndjson ? body + "\n" : "Content-Length: ${body.Length}\r\n\r\n" + body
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
}
