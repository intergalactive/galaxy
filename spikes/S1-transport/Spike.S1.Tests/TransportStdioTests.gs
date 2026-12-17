package Spike.S1.Tests

import Galaxy.Base.Time
import Spike.S1.Transport
import System
import System.Buffers
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

@Collection("Spike.S1.Transport")
public class TransportStdioTests {
    private let artifacts TransportArtifactsFixture

    public init(artifacts TransportArtifactsFixture) {
        this.artifacts = artifacts
    }

    @Theory
    @InlineData(TransportRuntimeMode.Jit)
    @InlineData(TransportRuntimeMode.NativeAot)
    public async func TenThousandPingFrames_RandomChunking_ExactOrderAndExactOutboundByteCount(
        mode TransportRuntimeMode
    ) Task {
        let totalFrames = 10000
        let invocation = artifacts.GetReleaseInvocation(mode)

        // Build all 10,000 ping frames up front using deterministic header-casing and extra-header variations.
        let headerVariants = []string{
            "Content-Length",
            "content-length",
            "CONTENT-LENGTH",
            "CoNtEnT-lEnGtH"
        }

        using let wireStream = MemoryStream(totalFrames * 80)
        for i in 1 ... totalFrames + 1 {
            let body = BuildPingRequestBody(i, i)
            let headerName = headerVariants[i % headerVariants.Length]
            let extraHeader = if (i % 7) == 0 {
                "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nX-Probe-Seq: $i\r\n"
            } else {
                ""
            }
            let headerBytes = Encoding.ASCII.GetBytes("$extraHeader$headerName: ${body.Length}\r\n\r\n")
            wireStream.Write(headerBytes, 0, headerBytes.Length)
            wireStream.Write(body, 0, body.Length)
        }
        let allInputBytes = wireStream.ToArray()

        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, nil)

        // Stream stdin in deterministic random chunks spanning [1 B .. 64 KiB] concurrently with reading replies.
        let writeTask = Task.Run(async () -> {
            let rng = Random(10003)
            var offset = 0
            while offset < allInputBytes.Length {
                let remaining = allInputBytes.Length - offset
                let bucket = rng.Next(4)
                var chunkSize = switch bucket {
                    case 0: rng.Next(1, 17)
                    case 1: rng.Next(17, 257)
                    case 2: rng.Next(257, 4097)
                    default: rng.Next(4097, 65537)
                }
                if chunkSize > remaining {
                    chunkSize = remaining
                }
                await session.Stdin.WriteAsync(ReadOnlyMemory[uint8](allInputBytes, offset, chunkSize))
                offset += chunkSize
            }
            await session.Stdin.FlushAsync()
            session.CloseStdin()
        })

        for expectedId in 1 ... totalFrames + 1 {
            let frame = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(60))
            Assert.NotNull(frame)

            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](frame!!))
            let root = doc.RootElement
            Assert.Equal("2.0", root.GetProperty("jsonrpc").GetString())
            Assert.Equal(expectedId, root.GetProperty("id").GetInt32())

            let result = root.GetProperty("result")
            Assert.True(result.GetProperty("pong").GetBoolean())
            Assert.Equal(expectedId, result.GetProperty("seq").GetInt32())
        }

        await writeTask.WaitAsync(TimeSpan.FromSeconds(120))
        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(30))

        Assert.True(
            summary.ExitCode == 0,
            "Expected clean exit 0 on $mode, got ${summary.ExitCode}. Stderr:\n${summary.StderrText}"
        )
        Assert.Equal(int64(totalFrames), summary.ReportedOutboundFrames)
        Assert.True(summary.ReportedOutboundBytes > 0L)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
        Assert.True(
            summary.ReportedOutboundFlushes > 0L && summary.ReportedOutboundFlushes <= int64(totalFrames),
            "Expected positive batched flush count <= $totalFrames, got ${summary.ReportedOutboundFlushes}."
        )
        Assert.True(
            summary.ReportedMaxBatchSize >= 1 && summary.ReportedMaxBatchSize <= TransportServer.MaxFramesPerWriterBatch,
            "Expected max writer batch size in [1..${TransportServer.MaxFramesPerWriterBatch}], got ${summary.ReportedMaxBatchSize}."
        )
    }

    @Theory
    @InlineData(TransportRuntimeMode.Jit)
    @InlineData(TransportRuntimeMode.NativeAot)
    public async func CancelRequest_Sleep60sOnInjectedClock_CancelsPromptlyWithoutAdvancingClock_AndCleanEofExitsZero(
        mode TransportRuntimeMode
    ) Task {
        let invocation = artifacts.GetClockHookInvocation(mode)
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 16, 0, 0, 0, TimeSpan.Zero))

        let wallWatch = Stopwatch.StartNew()
        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, clock)
        Assert.NotNull(session.ClockServer)
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        // 1. Send 60-second sleep (id=1) followed immediately by ping (id=2).
        // Receiving pong(id=2) deterministically proves sleep(id=1) registered its timer on ManualTimeProvider.
        let sleepFrame = ContentLengthFramer.EncodeFrame(BuildSleepRequestBody(1, 60000))
        let pingFrame = ContentLengthFramer.EncodeFrame(BuildPingRequestBody(2, 2))
        await session.WriteFrameAsync(sleepFrame, CancellationToken.None)
        await session.WriteFrameAsync(pingFrame, CancellationToken.None)

        let pongPayload = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(pongPayload)
        {
            using let pongDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](pongPayload!!))
            Assert.Equal(2, pongDoc.RootElement.GetProperty("id").GetInt32())
            Assert.True(pongDoc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        // 2. Send $/cancelRequest for id=1 WITHOUT advancing the injected clock.
        let cancelFrame = ContentLengthFramer.EncodeFrame(BuildCancelNotificationBody(1))
        await session.WriteFrameAsync(cancelFrame, CancellationToken.None)

        let cancelReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(cancelReply)
        {
            using let cancelDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](cancelReply!!))
            let root = cancelDoc.RootElement
            Assert.Equal(1, root.GetProperty("id").GetInt32())
            let err = root.GetProperty("error")
            Assert.Equal(JsonRpcProtocol.RequestCancelledCode, err.GetProperty("code").GetInt32())
        }

        // 3. Close stdin and verify clean exit 0 and exact outbound byte accounting.
        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(15))
        wallWatch.Stop()

        Assert.True(
            summary.ExitCode == 0,
            "Expected clean exit 0 on $mode, got ${summary.ExitCode}. Stderr:\n${summary.StderrText}"
        )
        Assert.Equal(2L, summary.ReportedOutboundFrames)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
        Assert.True(
            wallWatch.Elapsed < TimeSpan.FromSeconds(20),
            "60 s sleep cancellation on $mode took too long in wall time: ${wallWatch.Elapsed}."
        )
    }

    @Theory
    @InlineData(TransportRuntimeMode.Jit)
    @InlineData(TransportRuntimeMode.NativeAot)
    public async func Sleep60sOnInjectedClock_AdvancingClockCompletesPromptly(
        mode TransportRuntimeMode
    ) Task {
        let invocation = artifacts.GetClockHookInvocation(mode)
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 16, 0, 0, 0, TimeSpan.Zero))

        let wallWatch = Stopwatch.StartNew()
        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, clock)
        Assert.NotNull(session.ClockServer)
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildSleepRequestBody(10, 60000)), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(11, 11)), CancellationToken.None)

        let pongPayload = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(pongPayload)
        {
            using let pongDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](pongPayload!!))
            Assert.Equal(11, pongDoc.RootElement.GetProperty("id").GetInt32())
        }

        // Advance the controllable clock by 60 seconds; the child's sleep must complete immediately.
        clock.Advance(TimeSpan.FromSeconds(60))

        let sleepReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(sleepReply)
        {
            using let sleepDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](sleepReply!!))
            let root = sleepDoc.RootElement
            Assert.Equal(10, root.GetProperty("id").GetInt32())
            let result = root.GetProperty("result")
            Assert.Equal(60000.0, result.GetProperty("sleptMs").GetDouble())
            Assert.Equal(clock.GetUtcNow().UtcTicks, result.GetProperty("utcTicks").GetInt64())
        }

        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(15))
        wallWatch.Stop()

        Assert.Equal(0, summary.ExitCode)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
        Assert.True(wallWatch.Elapsed < TimeSpan.FromSeconds(20))
    }

    @Theory
    @InlineData(TransportRuntimeMode.Jit)
    @InlineData(TransportRuntimeMode.NativeAot)
    public async func StatsRequestAndCleanEofWithActiveSleep_WorkOnReleaseBuild(
        mode TransportRuntimeMode
    ) Task {
        let invocation = artifacts.GetReleaseInvocation(mode)
        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, nil)

        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(1, 1)), CancellationToken.None)
        let firstReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(firstReply)
        let bytesAfterFirstReply = session.TotalStdoutBytesRead

        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildStatsRequestBody(2)), CancellationToken.None)
        let statsReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(statsReply)
        {
            using let statsDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](statsReply!!))
            let root = statsDoc.RootElement
            Assert.Equal(2, root.GetProperty("id").GetInt32())
            let result = root.GetProperty("result")
            Assert.Equal(bytesAfterFirstReply, result.GetProperty("outboundBytes").GetInt64())
            Assert.Equal(1L, result.GetProperty("outboundFrames").GetInt64())
        }

        // Start a long sleep and close stdin without cancelling; clean EOF must cancel and exit 0 promptly.
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildSleepRequestBody(3, 60000)), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(4, 4)), CancellationToken.None)
        let ping4 = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(ping4)

        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(15))
        Assert.Equal(0, summary.ExitCode)
        Assert.Equal(3L, summary.ReportedOutboundFrames)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
    }

    @Fact
    public func ContentLengthFramer_HandlesMultiSegmentCaseInsensitiveExtraHeadersAnd64KiBCap() {
        let body = Encoding.UTF8.GetBytes("{\"ok\":true}")
        let raw = Encoding.ASCII.GetBytes(
            "X-First: alpha\r\n" +
            "cOnTeNt-LeNgTh: ${body.Length}\r\n" +
            "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n"
        )
        let combined = [raw.Length + body.Length]uint8
        Buffer.BlockCopy(raw, 0, combined, 0, raw.Length)
        Buffer.BlockCopy(body, 0, combined, raw.Length, body.Length)

        // Split into 1-byte multi-segment ReadOnlySequence to exercise SequenceReader across segment boundaries.
        let multiSeq = BuildSingleByteSegmentedSequence(combined)
        let outcome = ContentLengthFramer.TryReadFrame(multiSeq)
        Assert.Equal(FrameReadStatus.FrameReady, outcome.Status)
        Assert.Equal(0L, outcome.Remaining.Length)
        Assert.Equal(body, outcome.Payload!!)

        // Exact 64 KiB (65,536 bytes) header block including \r\n\r\n must succeed.
        let fixedPart = "Content-Length: 2\r\n\r\n"
        let prefix = "X-Pad: "
        let suffix = "\r\n"
        let padLen = ContentLengthFramer.MaxHeaderBytes - fixedPart.Length - prefix.Length - suffix.Length
        let exactCapHeader = prefix + String('a', padLen) + suffix + fixedPart
        Assert.Equal(ContentLengthFramer.MaxHeaderBytes, exactCapHeader.Length)
        let exactCapBytes = Encoding.ASCII.GetBytes(exactCapHeader + "{}")
        let exactOutcome = ContentLengthFramer.TryReadFrame(ReadOnlySequence[uint8](exactCapBytes))
        Assert.Equal(FrameReadStatus.FrameReady, exactOutcome.Status)
        Assert.Equal("{}", Encoding.UTF8.GetString(exactOutcome.Payload!!))

        // 65,537 bytes header block (1 byte over the 64 KiB cap) must fail with ProtocolError.
        let overCapHeader = prefix + String('a', padLen + 1) + suffix + fixedPart
        Assert.Equal(ContentLengthFramer.MaxHeaderBytes + 1, overCapHeader.Length)
        let overCapBytes = Encoding.ASCII.GetBytes(overCapHeader + "{}")
        let overOutcome = ContentLengthFramer.TryReadFrame(ReadOnlySequence[uint8](overCapBytes))
        Assert.Equal(FrameReadStatus.ProtocolError, overOutcome.Status)

        // Unterminated header reaching 64 KiB without \r\n\r\n must also fail with ProtocolError immediately.
        let unterminated = Encoding.ASCII.GetBytes(String('x', ContentLengthFramer.MaxHeaderBytes))
        let unterminatedOutcome = ContentLengthFramer.TryReadFrame(ReadOnlySequence[uint8](unterminated))
        Assert.Equal(FrameReadStatus.ProtocolError, unterminatedOutcome.Status)
    }

    @Fact
    public async func NotificationsProduceNoReplies_AndOutOfRangeSleepDurationsReturnInvalidRequest() Task {
        let invocation = artifacts.GetReleaseInvocation(TransportRuntimeMode.Jit)
        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, nil)

        // Valid JSON-RPC notifications (absent 'id') must receive zero replies.
        let pingNotify = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"ping\"}")
        let unknownNotify = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"$/unknownNotify\"}")
        // Out-of-range sleep durations must be rejected with -32600 InvalidRequest before dispatching Task.Delay.
        let overflowMsSleep = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":50,\"method\":\"sleep\",\"params\":{\"ms\":1e100}}")
        let overTimerMaxSleep = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":51,\"method\":\"sleep\",\"params\":{\"ms\":5000000000}}")
        let overflowSecSleep = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":52,\"method\":\"sleep\",\"params\":{\"seconds\":1e20}}")
        let sentinelPing = BuildPingRequestBody(53, 53)

        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(pingNotify), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(unknownNotify), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(overflowMsSleep), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(overTimerMaxSleep), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(overflowSecSleep), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(sentinelPing), CancellationToken.None)

        // Expect ONLY 4 replies (ids 50, 51, 52 errors + id 53 pong); zero replies for the 2 notifications.
        let expectedErrorIds = []int32{50, 51, 52}
        for expectedId in expectedErrorIds {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(expectedId, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        let pongReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(pongReply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pongReply!!))
            Assert.Equal(53, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(15))
        Assert.Equal(0, summary.ExitCode)
        Assert.Equal(4L, summary.ReportedOutboundFrames)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
    }

    @Fact
    public async func OutboundWriterFailure_UnblocksFullBoundedChannelAndShutsDownWithoutDeadlock() Task {
        // Queue more ping frames than OutboundChannelCapacity (256) so DispatchPayloadAsync
        // would deadlock if a faulting stdout writer failed to complete the channel and cancel the connection.
        using let inputStream = MemoryStream()
        for i in 1 ... 501 {
            let frame = ContentLengthFramer.EncodeFrame(BuildPingRequestBody(i, i))
            inputStream.Write(frame, 0, frame.Length)
        }
        inputStream.Position = 0L

        using let faultingOutput = FaultingWriteStream()
        let server = TransportServer(inputStream, faultingOutput, ManualTimeProvider())

        let exitCode = await server.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10))
        Assert.Equal(1, exitCode)
    }

    private func BuildSingleByteSegmentedSequence(bytes []uint8) ReadOnlySequence[uint8] {
        var first ByteSequenceSegment? = nil
        var current ByteSequenceSegment? = nil
        for i in 0 ... bytes.Length {
            let slice = ReadOnlyMemory[uint8](bytes, i, 1)
            if first == nil {
                let seg = ByteSequenceSegment(slice)
                first = seg
                current = seg
            } else {
                current = current!!.Append(slice)
            }
        }
        return ReadOnlySequence[uint8](first!!, 0, current!!, current!!.Memory.Length)
    }

    private func BuildPingRequestBody(id int32, seq int32) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteNumber("id", id)
        writer.WriteString("method", "ping")
        writer.WritePropertyName("params")
        writer.WriteStartObject()
        writer.WriteNumber("seq", seq)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private func BuildSleepRequestBody(id int32, msValue int32) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteNumber("id", id)
        writer.WriteString("method", "sleep")
        writer.WritePropertyName("params")
        writer.WriteStartObject()
        writer.WriteNumber("ms", msValue)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private func BuildStatsRequestBody(id int32) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteNumber("id", id)
        writer.WriteString("method", "stats")
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private func BuildCancelNotificationBody(targetId int32) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteString("method", "$/cancelRequest")
        writer.WritePropertyName("params")
        writer.WriteStartObject()
        writer.WriteNumber("id", targetId)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }
}

internal class ByteSequenceSegment : ReadOnlySequenceSegment[uint8] {
    public init(memory ReadOnlyMemory[uint8]) {
        Memory = memory
    }

    public func Append(memory ReadOnlyMemory[uint8]) ByteSequenceSegment {
        let next = ByteSequenceSegment(memory)
        next.RunningIndex = RunningIndex + int64(Memory.Length)
        Next = next
        return next
    }
}

internal class FaultingWriteStream : Stream {
    public override prop CanRead bool -> false
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> true
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 {
        get -> throw NotSupportedException()
        set -> throw NotSupportedException()
    }

    public override func Flush() {
        throw IOException("Simulated broken stdout pipe on flush.")
    }

    public override func Read(buffer []uint8, offset int32, count int32) int32 -> throw NotSupportedException()
    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func SetLength(value int64) -> throw NotSupportedException()

    public override func Write(buffer []uint8, offset int32, count int32) {
        throw IOException("Simulated broken stdout pipe on write.")
    }
}
