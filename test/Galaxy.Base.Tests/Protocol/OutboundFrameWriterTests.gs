package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Text
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class OutboundFrameWriterTests {
    private const WaitLimitSeconds int32 = 5
    private let waitLimit TimeSpan = TimeSpan.FromSeconds(WaitLimitSeconds)

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AnEncodingFailureDoesNotDiscardTheNextAdmittedFrame(encoderCancellation bool) Task {
        using let tasks = OwnedTaskScope()
        let received = List[uint8]()
        let writer = OutboundFrameWriter(tasks, RejectFrameEncoder(1, encoderCancellation), InProcessFrameSink(frame -> {
            received.Add(frame.Span[0])
        }), UnexpectedFatal)
        Assert.True(writer.TryEnqueueBestEffort(Bytes([]uint8{1})))
        Assert.True(writer.TryEnqueue(Bytes([]uint8{2})))
        Assert.True(writer.Complete())
        await writer.Completion.WaitAsync(waitLimit)
        Assert.Equal([]uint8{2}, received.ToArray())
    }

    @Fact
    public async func OversizedNdjsonEventIsSkippedAndAnExactLimitLineStillReachesTheSink() Task {
        using let tasks = OwnedTaskScope()
        let pipe = Pipe()
        let received = List[string]()
        let prefix = "{\"jsonrpc\":\"2.0\",\"method\":\"host.event\",\"params\":{\"payload\":\""
        let suffix = "\"}}"
        let expected = prefix + "12345" + suffix + "\n"
        let codec = NdjsonCodec(pipe.Reader, nil, Limits.MaxNdjsonLineBytes,
            maxEncodedLineBytes: Encoding.UTF8.GetByteCount(expected) - 1)
        try {
            let writer = OutboundFrameWriter(tasks, codec, InProcessFrameSink(frame -> {
                received.Add(Encoding.UTF8.GetString(frame.Span))
            }), UnexpectedFatal)
            // Three input bytes expand to six on the wire, exceeding the limit by one byte.
            Assert.True(writer.TryEnqueueBestEffort(Bytes(Encoding.UTF8.GetBytes(prefix + char(0x2028).ToString() + suffix))))
            Assert.True(writer.TryEnqueueBestEffort(Bytes(Encoding.UTF8.GetBytes(" " + prefix + "12345" + suffix))))
            Assert.True(writer.Complete())
            await writer.Completion.WaitAsync(waitLimit)
            Assert.Equal([]string{expected}, received.ToArray())
        } finally {
            pipe.Reader.Complete()
            pipe.Writer.Complete()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ContextFactoryFailureSealsAdmissionAndOnlyReportsFatalErrors(cancelWriter bool) Task {
        using let tasks = OwnedTaskScope()
        using let cancellation = CancellationTokenSource()
        let contextStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let fatal = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let error = InvalidOperationException("Context setup failed.")
        let enter Func[IDisposable] = () -> {
            contextStarted.SetResult()
            release.Task.WaitAsync(waitLimit).GetAwaiter().GetResult()
            cancellation.Token.ThrowIfCancellationRequested()
            throw error
        }
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), InProcessFrameSink(_ -> {
            throw InvalidOperationException("A frame reached the sink without a context.")
        }), fatal.SetResult, cancellation.Token, enterContext: enter)
        try {
            await contextStarted.Task.WaitAsync(waitLimit)
            Assert.True(writer.TryEnqueue(Bytes([]uint8{1})))
            if cancelWriter { cancellation.Cancel() }
        } finally {
            release.SetResult()
        }
        if cancelWriter {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer.Completion.WaitAsync(waitLimit))
            Assert.True(writer.Completion.IsCanceled)
            Assert.False(fatal.Task.IsCompleted)
        } else {
            let thrown = await Assert.ThrowsAsync[InvalidOperationException](() -> writer.Completion.WaitAsync(waitLimit))
            Assert.Same(error, thrown)
            Assert.Same(error, await fatal.Task.WaitAsync(waitLimit))
        }
        Assert.False(writer.IsAccepting)
        Assert.False(writer.TryEnqueue(Bytes([]uint8{2})))
    }

    @Fact
    public async func RejectedReliableFrameFaultsTheWriter() Task {
        using let tasks = OwnedTaskScope()
        let fatal = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let writer = OutboundFrameWriter(tasks, RejectFrameEncoder(1, false), InProcessFrameSink(_ -> {
            throw InvalidOperationException("The rejected frame reached the sink.")
        }), fatal.SetResult)
        Assert.True(writer.TryEnqueue(Bytes([]uint8{1})))
        let failure = await Assert.ThrowsAsync[IOException](() -> writer.Completion.WaitAsync(waitLimit))
        Assert.Same(failure, await fatal.Task.WaitAsync(waitLimit))
        Assert.IsType[InvalidDataException](failure.InnerException)
        Assert.False(writer.TryEnqueue(Bytes([]uint8{2})))
    }

    @Theory
    @InlineData(false, true)
    @InlineData(true, true)
    @InlineData(false, false)
    public async func RejectedReliableOrFinalFrameSealsAdmissionBeforeFlushing(encoderCancellation bool, finalFrame bool) Task {
        using let tasks = OwnedTaskScope()
        using let stream = MemoryStream()
        let releaseFlush = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let sink = GatedStreamSink(stream, TimeProvider.System, releaseFlush.Task)
        let fault = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let writer = OutboundFrameWriter(tasks, RejectFrameEncoder(2, encoderCancellation), sink, fault.SetResult)
        Assert.True(writer.TryEnqueue(Bytes([]uint8{1})))
        try {
            try {
                await sink.FirstWriteStarted.Task.WaitAsync(waitLimit)
                Assert.True(finalFrame ? writer.CompleteWithFinalFrame(Bytes([]uint8{2})) : writer.TryEnqueue(Bytes([]uint8{2})))
            } finally {
                sink.ReleaseFirstWrite.SetResult()
            }
            await sink.FirstFlushStarted.Task.WaitAsync(waitLimit)
            Assert.False(writer.IsAccepting)
            Assert.False(writer.TryEnqueue(Bytes([]uint8{3})))
            Assert.False(writer.Completion.IsCompleted)
            Assert.False(fault.Task.IsCompleted)
        } finally {
            releaseFlush.SetResult()
        }
        let failure = await Assert.ThrowsAsync[IOException](() -> writer.Completion.WaitAsync(waitLimit))
        Assert.Same(failure, await fault.Task.WaitAsync(waitLimit))
        Assert.Equal(encoderCancellation ? typeof(OperationCanceledException) : typeof(InvalidDataException),
                     failure.InnerException!!.GetType())
        Assert.Equal([]int32{1}, sink.Batches.ToArray())
        Assert.Equal([]uint8{1}, stream.ToArray())
    }

    @Fact
    public async func CancellationDuringFinalFrameEncodingCancelsTheWriter() Task {
        using let tasks = OwnedTaskScope()
        using let cancellation = CancellationTokenSource()
        let writer = OutboundFrameWriter(tasks, CancellingEncoder(cancellation), InProcessFrameSink(_ -> {
            throw InvalidOperationException("The cancelled final frame reached the sink.")
        }), UnexpectedFatal, cancellation.Token)
        Assert.True(writer.CompleteWithFinalFrame(Bytes([]uint8{1})))
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer.Completion.WaitAsync(waitLimit))
        Assert.True(writer.Completion.IsCanceled)
    }

    @Fact
    public async func WriterCancellationClosesAdmissionBeforeAStalledSinkReturns() Task {
        using let tasks = OwnedTaskScope()
        using let cancellation = CancellationTokenSource()
        using let stream = MemoryStream()
        let sink = GatedStreamSink(stream, TimeProvider.System)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), sink, UnexpectedFatal, cancellation.Token)
        let body = Bytes([]uint8{1})
        Assert.True(writer.TryEnqueue(body))
        try {
            await sink.FirstWriteStarted.Task.WaitAsync(waitLimit)
            cancellation.Cancel()
            Assert.False(writer.Completion.IsCompleted)
            Assert.Equal(OutboundEnqueueResult.Closed, writer.TryEnqueueForDelivery(
                body, ManualTimeProvider(), 0L, TimeSpan.Zero, CancellationToken.None, CancellationToken.None))
            Assert.Equal(OutboundEnqueueResult.Cancelled, writer.TryEnqueueForDelivery(
                body, ManualTimeProvider(), 0L, TimeSpan.Zero, CancellationToken.None, CancellationToken(true)))
            Assert.False(writer.TryEnqueue(body))
        } finally {
            sink.ReleaseFirstWrite.SetResult()
        }
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer.Completion.WaitAsync(waitLimit))
    }

    @Fact
    public async func CancellationObservedDuringAdmissionTakesPrecedenceOverExpiration() Task {
        using let tasks = OwnedTaskScope()
        using let caller = CancellationTokenSource()
        using let stream = MemoryStream()
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), StreamFrameSink(stream, TimeProvider.System), UnexpectedFatal)
        let clock = CancellingClock(caller)
        let result = writer.TryEnqueueForDelivery(Bytes([]uint8{42}), clock, 0L, TimeSpan.Zero,
                                                  caller.Token, tasks.Token)
        Assert.Equal(OutboundEnqueueResult.Cancelled, result)
        Assert.True(writer.Complete())
        await writer.Completion.WaitAsync(waitLimit)
        Assert.Equal(0L, stream.Length)
    }

    @Fact
    public async func EightProducersNeverInterleaveAndFlushInBoundedBatches() Task {
        let producerCount = 8
        let framesPerProducer = 2_048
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
                await start.Task.WaitAsync(waitLimit)
                for ordinal in 0 ... framesPerProducer {
                    let body = BitConverter.GetBytes(int64(producer * framesPerProducer + ordinal))
                    Assert.True(writer.TryEnqueue(ReadOnlyMemory[uint8](body)))
                }
            })
        }

        start.SetResult()
        try {
            await sink.FirstWriteStarted.Task.WaitAsync(waitLimit)
            await Task.WhenAll(producers).WaitAsync(waitLimit)
            Assert.False(writer.Completion.IsCompleted)
            Assert.True(writer.Complete())
            Assert.False(writer.TryEnqueue(ReadOnlyMemory[uint8]([]uint8{0})))
        } finally {
            sink.ReleaseFirstWrite.SetResult()
        }
        await writer.Completion.WaitAsync(waitLimit)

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
        let clock = WriterClock(false)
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

        try {
            Assert.True(connectionA.TryEnqueue(Bytes([]uint8{1})))
            await stalled.Started.Task.WaitAsync(waitLimit)
            await clock.StallArmed.Reader.ReadAsync().AsTask().WaitAsync(waitLimit)
            clock.Advance(TimeSpan.FromMilliseconds(14_999))
            Assert.False(fatal.Task.IsCompleted)
            Assert.False(connectionA.Completion.IsCompleted)
            Assert.True(connectionB.TryEnqueue(Bytes([]uint8{2})))
            Assert.Equal([]uint8{0xaa, 2, 0xbb}, await delivered.Reader.ReadAsync().AsTask().WaitAsync(waitLimit))

            clock.Advance(TimeSpan.FromMilliseconds(1))
            Assert.False(fatal.Task.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            let (failure, elapsed) = await fatal.Task.WaitAsync(waitLimit)
            Assert.IsType[TimeoutException](failure)
            Assert.Equal(TimeSpan.FromSeconds(15) + TimeSpan.FromTicks(1), elapsed)
            let fault = await WaitForStallFaultAsync(connectionA.Completion)
            Assert.Same(failure, fault)
            Assert.False(connectionA.TryEnqueue(Bytes([]uint8{3})))
            let ioToken = await stalled.Token.Task.WaitAsync(waitLimit)
            Assert.True(ioToken.IsCancellationRequested)
            stalled.Release.SetException(IOException("late write failure"))
        } finally {
            let _ = stalled.Release.TrySetCanceled()
        }

        Assert.False(tasks.Token.IsCancellationRequested)
        Assert.True(connectionB.TryEnqueue(Bytes([]uint8{4})))
        Assert.True(connectionB.Complete())
        Assert.Equal([]uint8{0xaa, 4, 0xbb}, await delivered.Reader.ReadAsync().AsTask().WaitAsync(waitLimit))
        await connectionB.Completion.WaitAsync(waitLimit)
        Assert.Equal(1L, tasks.TotalFaultCount)
    }

    @Fact
    public async func StopDiscardsBufferedFramesWhileTheSinkIsStillBlocked() Task {
        let clock = ManualTimeProvider()
        using let tasks = OwnedTaskScope(clock)
        using let stream = MemoryStream()
        let sink = GatedStreamSink(stream, clock)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), sink, UnexpectedFatal)
        Assert.True(writer.TryEnqueue(Bytes([]uint8{1})))
        try {
            await sink.FirstWriteStarted.Task.WaitAsync(waitLimit)
            Assert.True(writer.TryEnqueue(Bytes([]uint8{2})))
            Assert.True(writer.TryEnqueue(Bytes([]uint8{3})))
            Assert.Equal(2, writer.BufferedFrameCount)

            writer.Stop()
            Assert.Equal(0, writer.BufferedFrameCount)
            Assert.False(writer.Completion.IsCompleted)
            Assert.False(writer.TryEnqueue(Bytes([]uint8{4})))
        } finally {
            sink.ReleaseFirstWrite.SetResult()
        }
        await writer.Completion.WaitAsync(waitLimit)
        Assert.Equal([]uint8{0xaa, 1, 0xbb}, stream.ToArray())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CompletedStreamChunksRefreshTheStallDeadline(stallSecondChunk bool) Task {
        let clock = WriterClock(false)
        let start = clock.GetTimestamp()
        using let tasks = OwnedTaskScope(clock)
        using let stream = SlowProgressStream(clock, stallSecondChunk)
        let fatal = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), StreamFrameSink(stream, clock), fatal.SetResult)
        let body = [64 * 1024 + 17]uint8
        body.AsSpan().Fill(0x51)
        Assert.True(writer.TryEnqueue(Bytes(body)))
        Assert.True(writer.Complete())

        Assert.Equal(64 * 1024, await stream.Started.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog))
        // A stream write can announce itself before StreamFrameSink installs its relative timer.
        await clock.StallArmed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        clock.Advance(TimeSpan.FromSeconds(10))
        Assert.Equal(19, await stream.Started.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog))
        await clock.StallArmed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        if stallSecondChunk {
            clock.Advance(TimeSpan.FromMilliseconds(14_999))
            Assert.False(fatal.Task.IsCompleted)
            Assert.False(writer.Completion.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            Assert.False(fatal.Task.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            let fault = await WaitForStallFaultAsync(writer.Completion)
            Assert.False(stream.TransferWatchdogFired.Task.IsCompleted,
                "The fixture watchdog fired and may have masked a broken stall timer.")
            Assert.Same(fault, await fatal.Task.WaitAsync(TestLiveness.Watchdog))
            Assert.Equal(TimeSpan.FromSeconds(25) + TimeSpan.FromTicks(1), clock.GetElapsedTime(start))
            Assert.Equal(64L * 1024L, stream.Length)
            return
        }
        clock.Advance(TimeSpan.FromSeconds(5))
        Assert.False(writer.Completion.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(5))
        await writer.Completion.WaitAsync(TestLiveness.Watchdog)

        Assert.Equal(TimeSpan.FromSeconds(20), clock.GetElapsedTime(start))
        Assert.Equal(TaggedEncoder().Encode(Bytes(body)).ToArray(), stream.ToArray())
        Assert.Equal(0L, tasks.TotalFaultCount)
        Assert.False(fatal.Task.IsCompleted)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OnlyBackpressureWaitsFiveMillisecondsBeforeResumingAtTheExactOffset(deliverEarly bool) Task {
        let clock = WriterClock(deliverEarly)
        using let tasks = OwnedTaskScope(clock)
        let retry = deliverEarly ? ByteWriteStatus.WouldBlock : ByteWriteStatus.TimedOut
        using let sink = SingleByteSink(clock, retry)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), StreamFrameSink(sink, clock), UnexpectedFatal)
        Assert.True(writer.TryEnqueue(Bytes([]uint8{10, 11})))
        Assert.True(writer.TryEnqueue(Bytes([]uint8{20, 21})))
        Assert.True(writer.Complete())

        Assert.Equal(Limits.PartialWriteRetryDelay, await clock.RetryScheduled.Reader.ReadAsync().AsTask().WaitAsync(waitLimit))
        clock.Advance(TimeSpan.FromMilliseconds(4))
        Assert.False(writer.Completion.IsCompleted)
        if deliverEarly {
            Assert.Equal(TimeSpan.FromMilliseconds(1), await clock.RetryScheduled.Reader.ReadAsync().AsTask().WaitAsync(waitLimit))
        }
        clock.Advance(TimeSpan.FromMilliseconds(1))
        await writer.Completion.WaitAsync(waitLimit)
        Assert.False(clock.RetryScheduled.Reader.TryRead(out _))
        Assert.Equal([]uint8{0xaa, 10, 11, 0xbb, 0xaa, 20, 21, 0xbb}, sink.Output.ToArray())
        Assert.Equal([]int32{4, 3, 3, 2, 1, 4, 3, 2, 1}, sink.RemainingBytes.ToArray())
        Assert.Equal([]int64{0L, 0L, 5L, 5L, 5L, 5L, 5L, 5L, 5L}, sink.WriteTimesMs.ToArray())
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
            let _ = await WaitForStallFaultAsync(operation)
        } else {
            await operation.WaitAsync(waitLimit)
        }
    }

    @Fact
    public async func BackpressureDoesNotExtendTheStallWindow() Task {
        let clock = WriterClock(false, TimeSpan.FromMilliseconds(1))
        let stalled = StatusSink(clock, ByteWriteStatus.WouldBlock, Limits.StreamWriteStallDeadline - TimeSpan.FromMilliseconds(1))
        let operation = StreamFrameSink(stalled, clock).WriteFrameAsync(Bytes([]uint8{1}), CancellationToken.None).AsTask()
        await clock.RetryScheduled.Reader.ReadAsync().AsTask().WaitAsync(waitLimit)
        await clock.StallArmed.Reader.ReadAsync().AsTask().WaitAsync(waitLimit)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        Assert.False(operation.IsCompleted)
        clock.Advance(TimeSpan.FromTicks(1))
        let _ = await WaitForStallFaultAsync(operation)
        Assert.Equal(1, stalled.Calls)
    }

    @Fact
    public async func ACompletedZeroByteWriteFaultsWithoutRetrying() Task {
        let clock = WriterClock(false)
        let zero = StatusSink(clock, ByteWriteStatus.Written, TimeSpan.Zero)
        using let tasks = OwnedTaskScope(clock)
        let fatal = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let writer = OutboundFrameWriter(tasks, TaggedEncoder(), StreamFrameSink(zero, clock), fatal.SetResult)
        Assert.True(writer.TryEnqueue(Bytes([]uint8{1})))
        let failure = await Assert.ThrowsAsync[IOException](() -> writer.Completion.WaitAsync(waitLimit))
        Assert.Same(failure, await fatal.Task.WaitAsync(waitLimit))
        Assert.Same(failure, writer.EndWithin(TimeProvider.System.GetTimestamp(), TimeSpan.Zero)?.Failure)
        Assert.False(writer.TryEnqueue(Bytes([]uint8{2})))
        Assert.False(clock.RetryScheduled.Reader.TryRead(out _))
        Assert.Equal(1, zero.Calls)
    }

    private async func WaitForStallFaultAsync(operation Task) Task[TimeoutException] {
        // A watchdog TimeoutException could pass the assertion without a product timeout.
        using let watchdog = CancellationTokenSource(TestLiveness.Watchdog)
        let error = await Record.ExceptionAsync(() -> operation.WaitAsync(watchdog.Token))
        Assert.False(error is OperationCanceledException && watchdog.IsCancellationRequested,
            "The operation did not report a stall after the manual clock advanced.")
        return Assert.IsType[TimeoutException](error)
    }

    private func UnexpectedFatal(ex Exception) {
        throw InvalidOperationException("Unexpected transport fault.", ex)
    }

    private func Bytes(bytes []uint8) ReadOnlyMemory[uint8] -> ReadOnlyMemory[uint8](bytes)

    private class RejectFrameEncoder(rejected uint8, encoderCancellation bool) : IFrameEncoder {
        public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
            if body.Span[0] == rejected {
                if encoderCancellation { throw OperationCanceledException() }
                throw InvalidDataException("Rejected frame.")
            }
            return body
        }
    }

    private class CancellingEncoder(cancellation CancellationTokenSource) : IFrameEncoder {
        public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
            cancellation.Cancel()
            cancellation.Token.ThrowIfCancellationRequested()
            return body
        }
    }

    private class CancellingClock : TimeProvider {
        private let caller CancellationTokenSource

        internal init(caller CancellationTokenSource) { this.caller = caller }

        public override func GetTimestamp() int64 {
            caller.Cancel()
            return 0L
        }
    }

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
        private let flushGate Task?
        private var pendingCount int32 = 0
        private var first bool = true
        internal let Batches List[int32] = List[int32]()
        internal let FirstWriteStarted TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let ReleaseFirstWrite TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let FirstFlushStarted TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal init(stream Stream, clock TimeProvider, flushGate Task? = nil) {
            inner = StreamFrameSink(stream, clock)
            this.flushGate = flushGate
        }

        public async func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            if first {
                first = false
                FirstWriteStarted.SetResult()
                await ReleaseFirstWrite.Task.WaitAsync(TimeSpan.FromSeconds(WaitLimitSeconds))
            }
            await inner.WriteFrameAsync(frame, cancellationToken).AsTask().WaitAsync(TimeSpan.FromSeconds(WaitLimitSeconds))
            pendingCount += 1
        }

        public async func FlushAsync(cancellationToken CancellationToken) ValueTask {
            Batches.Add(pendingCount)
            pendingCount = 0
            let _ = FirstFlushStarted.TrySetResult()
            if let gate = flushGate { await gate.WaitAsync(TimeSpan.FromSeconds(WaitLimitSeconds)) }
            await inner.FlushAsync(cancellationToken).AsTask().WaitAsync(TimeSpan.FromSeconds(WaitLimitSeconds))
        }
    }

    private class StalledSink : IByteWriteSink {
        private let stallDuringFlush bool
        internal let Started TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource[ByteWriteResult] =
            TaskCompletionSource[ByteWriteResult](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Token TaskCompletionSource[CancellationToken] =
            TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)

        internal init(stallDuringFlush bool) {
            this.stallDuringFlush = stallDuringFlush
        }

        private func Stall(cancellationToken CancellationToken) Task[ByteWriteResult] {
            let _ = cancellationToken.Register(() -> Token.SetResult(cancellationToken))
            Started.SetResult()
            return Release.Task
        }

        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[ByteWriteResult] ->
            stallDuringFlush ? ValueTask[ByteWriteResult](ByteWriteResult(ByteWriteStatus.Written, bytes.Length))
                : ValueTask[ByteWriteResult](Stall(cancellationToken))

        public func FlushAsync(cancellationToken CancellationToken) ValueTask ->
            stallDuringFlush ? ValueTask(Stall(cancellationToken)) : ValueTask.CompletedTask
    }

    private class SlowProgressStream : MemoryStream {
        private let clock TimeProvider
        private let stallSecondChunk bool
        internal let Started Channel[int32] = Channel.CreateUnbounded[int32]()
        internal let TransferWatchdogFired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal init(clock TimeProvider, stallSecondChunk bool) {
            this.clock = clock
            this.stallSecondChunk = stallSecondChunk
        }

        public override async func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            using let transferCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
            using let watchdog = CancellationTokenSource()
            using let registration = watchdog.Token.Register(() -> {
                // Publish before cancellation can wake the writer at an already-expired deadline.
                let _ = TransferWatchdogFired.TrySetResult()
                transferCancellation.Cancel()
            })
            watchdog.CancelAfter(TestLiveness.Watchdog)
            let duration = stallSecondChunk && Length > 0L ? Timeout.InfiniteTimeSpan : TimeSpan.FromSeconds(10)
            let transfer = Task.Delay(duration, clock, transferCancellation.Token)
            Assert.True(Started.Writer.TryWrite(bytes.Length))
            await transfer
            await base.WriteAsync(bytes, cancellationToken).AsTask().WaitAsync(TestLiveness.Watchdog)
        }
    }

    private class AdvancingSink(clock ManualTimeProvider, duration TimeSpan, flush bool) : IByteWriteSink {
        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[ByteWriteResult] {
            if !flush { clock.Advance(duration) }
            return ValueTask[ByteWriteResult](ByteWriteResult(ByteWriteStatus.Written, bytes.Length))
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            if flush { clock.Advance(duration) }
            return ValueTask.CompletedTask
        }
    }

    private class StatusSink(clock WriterClock, status ByteWriteStatus, duration TimeSpan) : IByteWriteSink {
        internal var Calls int32 = 0

        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[ByteWriteResult] {
            Calls += 1
            clock.Advance(duration)
            return ValueTask[ByteWriteResult](ByteWriteResult(status))
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask
    }

    private class WriterClock : TimeProvider {
        private class ObservedTimer(timer ITimer, clock WriterClock) : ITimer {
            private var retry bool = false

            public func Change(dueTime TimeSpan, period TimeSpan) bool {
                if dueTime == Limits.PartialWriteRetryDelay { retry = true }
                let actual = if retry && clock.UseEarlyDelivery() { TimeSpan.FromMilliseconds(4) } else { dueTime }
                let changed = timer.Change(actual, period)
                if changed && retry {
                    let _ = clock.RetryScheduled.Writer.TryWrite(dueTime)
                } else if changed && dueTime == clock.stallDue {
                    let _ = clock.StallArmed.Writer.TryWrite(true)
                }
                return changed
            }

            public func Dispose() { timer.Dispose() }
            public func DisposeAsync() ValueTask -> timer.DisposeAsync()
        }

        private let inner ManualTimeProvider = ManualTimeProvider()
        private let stallDue TimeSpan
        private var earlyDelivery int32
        internal init(deliverEarly bool, stallRemaining TimeSpan? = nil) {
            earlyDelivery = deliverEarly ? 1 : 0
            stallDue = (stallRemaining ?? Limits.StreamWriteStallDeadline) + TimeSpan.FromTicks(1)
        }
        internal let RetryScheduled Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()
        internal let StallArmed Channel[bool] = Channel.CreateUnbounded[bool]()
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 { get -> inner.TimestampFrequency }

        internal func Advance(delta TimeSpan) { inner.Advance(delta) }

        internal func UseEarlyDelivery() bool -> Interlocked.Exchange(ref earlyDelivery, 0) == 1

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            ObservedTimer(inner.CreateTimer(callback, state, dueTime, period), this)
    }

    private class SingleByteSink : IByteWriteSink, IDisposable {
        private let clock TimeProvider
        private let retry ByteWriteStatus
        private let start int64
        internal let Output MemoryStream = MemoryStream()
        internal let RemainingBytes List[int32] = List[int32]()
        internal let WriteTimesMs List[int64] = List[int64]()
        internal var Flushes int32 = 0

        internal init(clock TimeProvider, retry ByteWriteStatus) {
            this.clock = clock
            this.retry = retry
            start = clock.GetTimestamp()
        }

        public func WriteAsync(bytes ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[ByteWriteResult] {
            RemainingBytes.Add(bytes.Length)
            WriteTimesMs.Add(int64(clock.GetElapsedTime(start).TotalMilliseconds))
            if RemainingBytes.Count == 2 { return ValueTask[ByteWriteResult](ByteWriteResult(retry)) }
            Output.WriteByte(bytes.Span[0])
            return ValueTask[ByteWriteResult](ByteWriteResult(ByteWriteStatus.Written, 1))
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            Flushes += 1
            return ValueTask.CompletedTask
        }

        public func Dispose() { Output.Dispose() }
    }
}
