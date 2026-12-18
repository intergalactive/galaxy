package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class OutboundFrameWriterTests {
    @Fact
    public async func EightProducersNeverInterleaveAndFlushInBoundedBatches() Task {
        let producerCount = 8
        let framesPerProducer = 10_000
        let total = producerCount * framesPerProducer
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        using let stream = MemoryStream()
        let sink = GatedStreamSink(stream, clock)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), sink, UnexpectedFatal)
        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let producers = [producerCount]Task
        for i in 0 ... producerCount {
            let producer = i
            producers[i] = Task.Run(async () -> {
                await start.Task
                for ordinal in 0 ... framesPerProducer {
                    let body = BitConverter.GetBytes(int64(producer * framesPerProducer + ordinal))
                    Assert.True(writer.TryEnqueue(ReadOnlyMemory[uint8](body)))
                }
            })
        }

        start.SetResult()
        await sink.FirstWriteStarted.Task
        await Task.WhenAll(producers)
        Assert.False(writer.Completion.IsCompleted)
        Assert.True(writer.Complete())
        Assert.False(writer.TryEnqueue(ReadOnlyMemory[uint8]([]uint8{0})))
        sink.ReleaseFirstWrite.SetResult()
        await writer.Completion

        Assert.Equal(total / Limits.MaxFramesPerWriteWake, sink.Batches.Count)
        for batch in sink.Batches {
            Assert.Equal(64, batch)
        }

        let bytes = stream.ToArray()
        let frameSize = sizeof(int64) + 2
        Assert.Equal(total * frameSize, bytes.Length)
        let nextSequence = [producerCount]int32
        for frame in 0 ... total {
            let offset = frame * frameSize
            Assert.Equal(uint8(0xaa), bytes[offset])
            Assert.Equal(uint8(0xbb), bytes[offset + frameSize - 1])
            let value = int32(BitConverter.ToInt64(bytes, offset + 1))
            let producer = value / framesPerProducer
            Assert.InRange(producer, 0, producerCount - 1)
            Assert.Equal(nextSequence[producer], value % framesPerProducer)
            nextSequence[producer] += 1
        }
        for ordinal in nextSequence {
            Assert.Equal(framesPerProducer, ordinal)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AWriteOrFlushThatIgnoresCancellationFaultsOnlyItsConnectionAtExpiry(stallDuringFlush bool) Task {
        let clock = ManualTimeProvider()
        let start = clock.GetTimestamp()
        using let tasks = OwnedTaskScope(clock)
        let stalled = StalledSink(stallDuringFlush)
        let fatal = TaskCompletionSource[(Exception, TimeSpan)](TaskCreationOptions.RunContinuationsAsynchronously)
        let connectionA = OutboundFrameWriter(tasks, TaggedEncoder(), StreamFrameSink(stalled, clock), ex -> {
            fatal.SetResult((ex, clock.GetElapsedTime(start)))
        })
        let delivered = Channel.CreateUnbounded[[]uint8]()
        let connectionB = OutboundFrameWriter(tasks, TaggedEncoder(), InProcessFrameSink(frame -> {
            Assert.True(delivered.Writer.TryWrite(frame.ToArray()))
        }), UnexpectedFatal)

        Assert.True(connectionA.TryEnqueue(Bytes([]uint8{1})))
        await stalled.Started.Task
        clock.Advance(TimeSpan.FromMilliseconds(14_999))
        Assert.False(fatal.Task.IsCompleted)
        Assert.False(connectionA.Completion.IsCompleted)
        Assert.True(connectionB.TryEnqueue(Bytes([]uint8{2})))
        Assert.Equal([]uint8{0xaa, 2, 0xbb}, await delivered.Reader.ReadAsync())

        clock.Advance(TimeSpan.FromMilliseconds(1))
        Assert.False(fatal.Task.IsCompleted)
        clock.Advance(TimeSpan.FromTicks(1))
        let (failure, elapsed) = await fatal.Task
        Assert.IsType[TimeoutException](failure)
        Assert.Equal(TimeSpan.FromSeconds(15) + TimeSpan.FromTicks(1), elapsed)
        let fault = await Assert.ThrowsAsync[TimeoutException](() -> connectionA.Completion)
        Assert.Same(failure, fault)
        Assert.False(connectionA.TryEnqueue(Bytes([]uint8{3})))
        let ioToken = await stalled.Token.Task
        Assert.True(ioToken.IsCancellationRequested)
        stalled.Release.SetException(IOException("late write failure"))

        Assert.False(tasks.Token.IsCancellationRequested)
        Assert.True(connectionB.TryEnqueue(Bytes([]uint8{4})))
        Assert.True(connectionB.Complete())
        Assert.Equal([]uint8{0xaa, 4, 0xbb}, await delivered.Reader.ReadAsync())
        await connectionB.Completion
        Assert.Equal(1L, tasks.TotalFaultCount)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CompletedStreamChunksRefreshTheStallDeadline(stallSecondChunk bool) Task {
        let clock = ManualTimeProvider()
        let start = clock.GetTimestamp()
        using let tasks = OwnedTaskScope(clock)
        using let stream = SlowProgressStream(clock, stallSecondChunk)
        let fatal = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), StreamFrameSink(stream, clock), fatal.SetResult)
        let body = [64 * 1024 + 17]uint8
        body.AsSpan().Fill(0x51)
        Assert.True(writer.TryEnqueue(Bytes(body)))
        Assert.True(writer.Complete())

        Assert.Equal(64 * 1024, await stream.Started.Reader.ReadAsync())
        clock.Advance(TimeSpan.FromSeconds(10))
        Assert.Equal(19, await stream.Started.Reader.ReadAsync())
        if stallSecondChunk {
            clock.Advance(TimeSpan.FromMilliseconds(14_999))
            Assert.False(fatal.Task.IsCompleted)
            Assert.False(writer.Completion.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            Assert.False(fatal.Task.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            let fault = await Assert.ThrowsAsync[TimeoutException](() -> writer.Completion)
            Assert.Same(fault, await fatal.Task)
            Assert.Equal(TimeSpan.FromSeconds(25) + TimeSpan.FromTicks(1), clock.GetElapsedTime(start))
            Assert.Equal(64L * 1024L, stream.Length)
            return
        }
        clock.Advance(TimeSpan.FromSeconds(5))
        Assert.False(writer.Completion.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(5))
        await writer.Completion

        Assert.Equal(TimeSpan.FromSeconds(20), clock.GetElapsedTime(start))
        Assert.Equal(TaggedEncoder().Encode(Bytes(body)).ToArray(), stream.ToArray())
        Assert.Equal(0L, tasks.TotalFaultCount)
        Assert.False(fatal.Task.IsCompleted)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PartialWritesRetryAtFiveMillisecondsFromTheExactByteOffset(deliverEarly bool) Task {
        let clock = RetryClock(deliverEarly)
        using let tasks = OwnedTaskScope(clock)
        using let sink = SingleByteSink(clock)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), StreamFrameSink(sink, clock), UnexpectedFatal)
        Assert.True(writer.TryEnqueue(Bytes([]uint8{10, 11})))
        Assert.True(writer.TryEnqueue(Bytes([]uint8{20, 21})))
        Assert.True(writer.Complete())

        for i in 0 ... 6 {
            await clock.RetryScheduled.Reader.ReadAsync()
            clock.Advance(TimeSpan.FromMilliseconds(4))
            Assert.False(writer.Completion.IsCompleted)
            if deliverEarly && i == 0 {
                Assert.Equal(TimeSpan.FromMilliseconds(1), await clock.RetryScheduled.Reader.ReadAsync())
            }
            clock.Advance(TimeSpan.FromMilliseconds(1))
        }
        await writer.Completion
        Assert.Equal([]uint8{0xaa, 10, 11, 0xbb, 0xaa, 20, 21, 0xbb}, sink.Output.ToArray())
        Assert.Equal([]int32{4, 3, 2, 1, 4, 3, 2, 1}, sink.RemainingBytes.ToArray())
        Assert.Equal([]int64{0L, 5L, 10L, 15L, 15L, 20L, 25L, 30L}, sink.WriteTimesMs.ToArray())
        Assert.InRange(sink.Flushes, 1, 2)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func CompletionIsJudgedByObservationEvenWithoutADeliveredTimer(flush bool, late bool) Task {
        let clock = ManualTimeProvider()
        let duration = Limits.StreamWriteStallDeadline + TimeSpan.FromTicks(late ? 1L : 0L)
        let sink = StreamFrameSink(AdvancingSink(clock, duration, flush), clock)
        let operation = flush
            ? sink.FlushAsync(CancellationToken.None).AsTask()
            : sink.WriteFrameAsync(Bytes([]uint8{1}), CancellationToken.None).AsTask()
        if late {
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> operation)
        } else {
            await operation
        }
    }

    @Fact
    public async func AZeroByteWriteDoesNotExtendTheStallWindow() Task {
        let clock = RetryClock(false)
        let stalled = ZeroByteSink(clock)
        let operation = StreamFrameSink(stalled, clock).WriteFrameAsync(Bytes([]uint8{1}), CancellationToken.None).AsTask()
        await clock.RetryScheduled.Reader.ReadAsync()
        clock.Advance(TimeSpan.FromMilliseconds(1))
        Assert.False(operation.IsCompleted)
        clock.Advance(TimeSpan.FromTicks(1))
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> operation)
        Assert.Equal(1, stalled.Calls)
    }

    private func UnexpectedFatal(ex Exception) {
        throw InvalidOperationException("Unexpected transport fault.", ex)
    }

    private func Bytes(bytes []uint8) ReadOnlyMemory[uint8] -> ReadOnlyMemory[uint8](bytes)

    private class TaggedEncoder : IFrameEncoder {
        public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
            let bytes = [body.Length + 2]uint8
            bytes[0] = 0xaa
            body.CopyTo(Memory[uint8](bytes, 1, body.Length))
            bytes[bytes.Length - 1] = 0xbb
            return ReadOnlyMemory[uint8](bytes)
        }
    }

    private class GatedStreamSink : IOutboundFrameSink {
        private let inner StreamFrameSink
        private var pendingCount int32 = 0
        private var first bool = true
        internal let Batches List[int32] = List[int32]()
        internal let FirstWriteStarted TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let ReleaseFirstWrite TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal init(stream Stream, clock TimeProvider) {
            inner = StreamFrameSink(stream, clock)
        }

        public async func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            if first {
                first = false
                FirstWriteStarted.SetResult()
                await ReleaseFirstWrite.Task
            }
            await inner.WriteFrameAsync(frame, cancellationToken)
            pendingCount += 1
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            Batches.Add(pendingCount)
            pendingCount = 0
            return inner.FlushAsync(cancellationToken)
        }
    }

    private class StalledSink : IByteWriteSink {
        private let stallDuringFlush bool
        internal let Started TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Token TaskCompletionSource[CancellationToken] =
            TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)

        internal init(stallDuringFlush bool) {
            this.stallDuringFlush = stallDuringFlush
        }

        private func Stall(cancellationToken CancellationToken) Task[int32] {
            let _ = cancellationToken.Register(() -> Token.SetResult(cancellationToken))
            Started.SetResult()
            return Release.Task
        }

        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[int32] ->
            stallDuringFlush ? ValueTask[int32](bytes.Length) : ValueTask[int32](Stall(cancellationToken))

        public func FlushAsync(cancellationToken CancellationToken) ValueTask ->
            stallDuringFlush ? ValueTask(Stall(cancellationToken)) : ValueTask.CompletedTask
    }

    private class SlowProgressStream : MemoryStream {
        private let clock TimeProvider
        private let stallSecondChunk bool
        internal let Started Channel[int32] = Channel.CreateUnbounded[int32]()

        internal init(clock TimeProvider, stallSecondChunk bool) {
            this.clock = clock
            this.stallSecondChunk = stallSecondChunk
        }

        public override async func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            let duration = stallSecondChunk && Length > 0L ? Timeout.InfiniteTimeSpan : TimeSpan.FromSeconds(10)
            let transfer = Task.Delay(duration, clock, cancellationToken)
            Assert.True(Started.Writer.TryWrite(bytes.Length))
            await transfer
            await base.WriteAsync(bytes, cancellationToken)
        }
    }

    private class AdvancingSink(clock ManualTimeProvider, duration TimeSpan, flush bool) : IByteWriteSink {
        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[int32] {
            if !flush { clock.Advance(duration) }
            return ValueTask[int32](bytes.Length)
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            if flush { clock.Advance(duration) }
            return ValueTask.CompletedTask
        }
    }

    private class ZeroByteSink(clock RetryClock) : IByteWriteSink {
        internal var Calls int32 = 0

        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[int32] {
            Calls += 1
            clock.Advance(Limits.StreamWriteStallDeadline - TimeSpan.FromMilliseconds(1))
            return ValueTask[int32](0)
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask
    }

    private class RetryClock : TimeProvider {
        private class RetryTimer(timer ITimer, clock RetryClock) : ITimer {
            private var retry bool = false

            public func Change(dueTime TimeSpan, period TimeSpan) bool {
                if dueTime == Limits.PartialWriteRetryDelay { retry = true }
                let actual = if retry && clock.UseEarlyDelivery() { TimeSpan.FromMilliseconds(4) } else { dueTime }
                let changed = timer.Change(actual, period)
                if changed && retry {
                    let _ = clock.RetryScheduled.Writer.TryWrite(dueTime)
                }
                return changed
            }

            public func Dispose() { timer.Dispose() }
            public func DisposeAsync() ValueTask -> timer.DisposeAsync()
        }

        private let inner ManualTimeProvider = ManualTimeProvider()
        private var earlyDelivery int32
        internal init(deliverEarly bool) {
            earlyDelivery = deliverEarly ? 1 : 0
        }
        internal let RetryScheduled Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 { get -> inner.TimestampFrequency }

        internal func Advance(delta TimeSpan) { inner.Advance(delta) }

        internal func UseEarlyDelivery() bool -> Interlocked.Exchange(ref earlyDelivery, 0) == 1

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            RetryTimer(inner.CreateTimer(callback, state, dueTime, period), this)
    }

    private class SingleByteSink : IByteWriteSink, IDisposable {
        private let clock TimeProvider
        private let start int64
        internal let Output MemoryStream = MemoryStream()
        internal let RemainingBytes List[int32] = List[int32]()
        internal let WriteTimesMs List[int64] = List[int64]()
        internal var Flushes int32 = 0

        internal init(clock TimeProvider) {
            this.clock = clock
            start = clock.GetTimestamp()
        }

        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[int32] {
            RemainingBytes.Add(bytes.Length)
            WriteTimesMs.Add(int64(clock.GetElapsedTime(start).TotalMilliseconds))
            Output.WriteByte(bytes.Span[0])
            return ValueTask[int32](1)
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            Flushes += 1
            return ValueTask.CompletedTask
        }

        public func Dispose() { Output.Dispose() }
    }
}
