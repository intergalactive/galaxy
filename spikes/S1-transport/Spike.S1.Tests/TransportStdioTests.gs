package Spike.S1.Tests

import Galaxy.Base.Time
import Spike.S1.Transport
import System
import System.Buffers
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipelines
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
            Assert.Equal(1L, result.GetProperty("outboundFlushes").GetInt64())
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
    public func ContentLengthFrameReader_OneByteHeaderReads_SearchLinearlyAcrossSplitDelimiter() {
        let reader = ContentLengthFrameReader()
        let header = Encoding.ASCII.GetBytes(
            "Content-Length: 0\r\nX-Pad: " + String('x', 60 * 1024) + "\r\n\r\n"
        )
        let buffer = ReadOnlySequence[uint8](header)
        for length in 1 ... header.Length {
            let result = reader.TryReadFrame(buffer.Slice(0L, int64(length)))
            Assert.Equal(FrameReadStatus.NeedMoreData, result.Status)
        }
        Assert.Equal(FrameReadStatus.FrameReady, reader.TryReadFrame(buffer).Status)
        // Each byte plus at most three bytes of delimiter overlap per read.
        Assert.InRange(reader.HeaderSearchBytes, int64(header.Length), 4L * int64(header.Length))
        let next = Encoding.ASCII.GetBytes("Content-Length: 2\r\n\r\n{}")
        let second = reader.TryReadFrame(ReadOnlySequence[uint8](next))
        Assert.Equal(FrameReadStatus.FrameReady, second.Status)
        Assert.Equal("{}", Encoding.ASCII.GetString(second.Payload!!))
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

    @Theory
    @InlineData(TransportRuntimeMode.Jit)
    @InlineData(TransportRuntimeMode.NativeAot)
    public async func BrokenStdout_ExitsWithWriterErrorWhileStdinRemainsOpen(mode TransportRuntimeMode) Task {
        let clock = ManualTimeProvider()
        let timeout = TimeSpan.FromSeconds(10)
        using let session = TransportProcessSession.Start(artifacts.GetClockHookInvocation(mode), artifacts.RepoRoot, clock)
        Assert.True(session.ClockServer!!.WaitForClientConnected(timeout))

        // The pong proves that the timer is armed. Its reply will fail without any further stdin traffic.
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildSleepRequestBody(1, 60000)), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(2, 2)), CancellationToken.None)
        Assert.NotNull(await session.ReadNextFrameAsync(timeout))
        session.CloseStdout()
        clock.Advance(TimeSpan.FromSeconds(60))

        let summary = await session.WaitForExitAsync(timeout)
        Assert.Equal(1, summary.ExitCode)
        Assert.Contains("WRITER_ERROR=", summary.StderrText)
        Assert.Equal(1L, summary.ReportedOutboundFrames)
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
        Assert.Equal(0L, server.Stats.OutboundBytes)
        Assert.Equal(0L, server.Stats.OutboundFrames)
        Assert.Equal(0L, server.Stats.OutboundFlushes)
        Assert.Equal(0, server.Stats.MaxBatchSize)
    }

    @Fact
    public async func OutboundFlushFailure_CountsSuccessfulWriteButNotFailedFlush() Task {
        using let input = MemoryStream(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(1, 1)))
        using let output = FaultingWriteStream(false)
        let server = TransportServer(input, output, ManualTimeProvider())
        let exitCode = await server.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10))
        Assert.Equal(1, exitCode)
        Assert.True(output.BytesWritten > 0L)
        Assert.Equal(output.BytesWritten, server.Stats.OutboundBytes)
        Assert.Equal(1L, server.Stats.OutboundFrames)
        Assert.Equal(0L, server.Stats.OutboundFlushes)
    }

    @Fact
    public async func BlockedStdout_BoundsSleepProducersAndStillProcessesCancellation() Task {
        let pipe = Pipe(PipeOptions(nil, nil, nil, 0L, 0L))
        using let input = pipe.Reader.AsStream()
        using let bytes = MemoryStream()
        using let output = GatedWriteStream(bytes)
        output.ArmPauseOnNextWrite()
        using let clock = RecordingTimeProvider(ManualTimeProvider())
        let server = TransportServer(input, output, clock)
        let run = server.RunAsync(CancellationToken.None)
        let timeout = TimeSpan.FromSeconds(10)
        let limit = TransportServer.OutboundChannelCapacity + TransportServer.MaxInFlightAsyncRequests
        let mixedRequests = [][]uint8{
            BuildSleepRequestBody(1, 0),
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":9001,\"method\":\"sleep\",\"params\":{\"ms\":-1}}"),
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"1.0\",\"id\":9002,\"method\":\"ping\"}"),
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":9003,\"method\":\"unknownMethod\"}"),
            Encoding.UTF8.GetBytes("{not-json"),
            BuildPingRequestBody(9004, 9004),
            BuildStatsRequestBody(9005)
        }
        try {
            await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(0, 0))
            Assert.True(output.WaitUntilWritePaused(timeout))
            await WritePipeFrameAsync(pipe.Writer, BuildSleepRequestBody(1, 60000))
            Assert.True(await clock.WaitForTimerAsync(timeout))
            for id in 2 ... 2 * limit + 1 {
                await WritePipeFrameAsync(pipe.Writer, BuildSleepRequestBody(id, 0))
            }
            // Mixed reply-producing requests (duplicate sleep ID, invalid params/request,
            // unknown method, parse error, ping, stats) must shed without blocking $/cancelRequest.
            for mixed in mixedRequests {
                await WritePipeFrameAsync(pipe.Writer, mixed)
            }
            await WritePipeFrameAsync(pipe.Writer, BuildCancelNotificationBody(1))
            Assert.True(await clock.WaitForTimerDisposedAsync(timeout))
            // Rejection of this last frame proves the reader passed the cancellation
            // while stdout was still paused, including after the mixed and excess bursts.
            await WritePipeFrameAsync(pipe.Writer, BuildSleepRequestBody(2 * limit + 1, 0))
            Assert.True(
                SpinWait.SpinUntil(
                    () -> server.Stats.DroppedOverloadReplies == int64(limit + mixedRequests.Length + 1),
                    timeout
                )
            )
            Assert.Equal(0L, server.Stats.OutboundFrames)
        } finally {
            output.Resume()
            await pipe.Writer.CompleteAsync()
            Assert.Equal(0, await run.WaitAsync(timeout))
        }

        Assert.True(output.SyncWriteCount > 0)
        Assert.True(output.SyncFlushCount > 0)
        Assert.False(output.UsedAsyncIo)
        Assert.False(output.UsedThreadPool)

        Assert.Equal(int64(limit + 1), server.Stats.OutboundFrames)
        var remaining = ReadOnlySequence[uint8](bytes.ToArray())
        for _ in 0 ... limit {
            remaining = ContentLengthFramer.TryReadFrame(remaining).Remaining
        }
        let reply = ContentLengthFramer.TryReadFrame(remaining)
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply.Payload!!))
        Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcProtocol.RequestCancelledCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
    }

    @Fact
    public async func BlockedStdout_MixedRequestsOnFullChannel_DoNotDelayCancellationAndDeliverAdmittedReplies() Task {
        let pipe = Pipe(PipeOptions(nil, nil, nil, 0L, 0L))
        using let input = pipe.Reader.AsStream()
        using let bytes = MemoryStream()
        using let output = GatedWriteStream(bytes)
        output.ArmPauseOnNextWrite()
        using let clock = RecordingTimeProvider(ManualTimeProvider())
        let server = TransportServer(input, output, clock)
        let run = server.RunAsync(CancellationToken.None)
        let timeout = TimeSpan.FromSeconds(10)
        try {
            await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(0, 0))
            Assert.True(output.WaitUntilWritePaused(timeout))

            await WritePipeFrameAsync(pipe.Writer, BuildSleepRequestBody(1, 60000))
            Assert.True(await clock.WaitForTimerAsync(timeout))

            // Fill all 256 outbound channel slots with pings while inFlightTasks still has room.
            for id in 100 ... 100 + TransportServer.OutboundChannelCapacity {
                await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(id, id))
            }

            // Send every reply-producing dispatch kind behind the full channel, followed by $/cancelRequest.
            await WritePipeFrameAsync(pipe.Writer, BuildSleepRequestBody(1, 0))
            await WritePipeFrameAsync(
                pipe.Writer,
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":9001,\"method\":\"sleep\",\"params\":{\"ms\":-1}}")
            )
            await WritePipeFrameAsync(
                pipe.Writer,
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"1.0\",\"id\":9002,\"method\":\"ping\"}")
            )
            await WritePipeFrameAsync(
                pipe.Writer,
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":9003,\"method\":\"unknownMethod\"}")
            )
            await WritePipeFrameAsync(pipe.Writer, Encoding.UTF8.GetBytes("{not-json"))
            await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(9004, 9004))
            await WritePipeFrameAsync(pipe.Writer, BuildStatsRequestBody(9005))
            await WritePipeFrameAsync(pipe.Writer, BuildCancelNotificationBody(1))

            // Cancellation must dispose sleep(1)'s timer immediately while stdout remains paused.
            Assert.True(await clock.WaitForTimerDisposedAsync(timeout))
            Assert.Equal(0L, server.Stats.OutboundFrames)
            Assert.Equal(0L, server.Stats.DroppedOverloadReplies)
        } finally {
            output.Resume()
            await pipe.Writer.CompleteAsync()
            Assert.Equal(0, await run.WaitAsync(timeout))
        }

        Assert.True(output.SyncWriteCount > 0)
        Assert.True(output.SyncFlushCount > 0)
        Assert.False(output.UsedAsyncIo)
        Assert.False(output.UsedThreadPool)

        let expectedFrames = int64(1 + TransportServer.OutboundChannelCapacity + 7 + 1)
        Assert.Equal(expectedFrames, server.Stats.OutboundFrames)

        var remaining = ReadOnlySequence[uint8](bytes.ToArray())
        // Skip ping(0) and the 256 channel-filling pings.
        for _ in 0 ... 1 + TransportServer.OutboundChannelCapacity {
            remaining = ContentLengthFramer.TryReadFrame(remaining).Remaining
        }

        // 1. Duplicate sleep(1) -> -32600 InvalidRequest.
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 2. Invalid sleep params -> -32600 InvalidRequest.
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(9001, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 3. Invalid jsonrpc version -> -32600 InvalidRequest.
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(9002, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 4. Unknown method -> -32601 MethodNotFound.
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(9003, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.MethodNotFoundCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 5. Parse error -> -32700 ParseError with id=null.
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("id").ValueKind)
            Assert.Equal(JsonRpcProtocol.ParseErrorCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 6. Ping -> pong(9004).
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(9004, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }
        // 7. Stats -> snapshot includes all 1 + 256 + 6 earlier replies.
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(9005, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(
                int64(1 + TransportServer.OutboundChannelCapacity + 6),
                doc.RootElement.GetProperty("result").GetProperty("outboundFrames").GetInt64()
            )
        }
        // 8. Cancelled sleep(1) -> -32800 RequestCancelled.
        {
            let f = ContentLengthFramer.TryReadFrame(remaining)
            remaining = f.Remaining
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](f.Payload!!))
            Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.RequestCancelledCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        Assert.Equal(0L, remaining.Length)
    }

    @Fact
    public async func BlockedStdout_LargeRepliesShareByteBudgetAndDoNotDelayCancellation() Task {
        let pipe = Pipe(PipeOptions(nil, nil, nil, 0L, 0L))
        using let input = pipe.Reader.AsStream()
        using let bytes = MemoryStream()
        using let output = GatedWriteStream(bytes)
        output.ArmPauseOnNextWrite()
        using let clock = RecordingTimeProvider(ManualTimeProvider())
        let server = TransportServer(input, output, clock, 256 * 1024)
        let run = server.RunAsync(CancellationToken.None)
        let timeout = TimeSpan.FromSeconds(10)
        let largeId = String('x', 48 * 1024)
        let ping = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"$largeId\",\"method\":\"ping\"}")
        let stats = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"$largeId\",\"method\":\"stats\"}")
        let sleep = Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":\"$largeId\",\"method\":\"sleep\",\"params\":{\"ms\":0}}"
        )
        let excessPings = 8
        let pausedFrames = TransportServer.OutboundChannelCapacity + 3L
        try {
            await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(0, 0))
            Assert.True(output.WaitUntilWritePaused(timeout))
            await WritePipeFrameAsync(pipe.Writer, BuildSleepRequestBody(1, 60000))
            Assert.True(await clock.WaitForTimerAsync(timeout))

            for id in 1 ... TransportServer.OutboundChannelCapacity {
                await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(id, id))
            }
            // Ping takes the final channel slot. Stats consumes the remaining large
            // reservation as a pending producer; subsequent large replies cannot fit.
            await WritePipeFrameAsync(pipe.Writer, ping)
            await WritePipeFrameAsync(pipe.Writer, stats)
            for _ in 0 ... excessPings {
                await WritePipeFrameAsync(pipe.Writer, ping)
            }
            await WritePipeFrameAsync(pipe.Writer, sleep)
            await WritePipeFrameAsync(pipe.Writer, BuildCancelNotificationBody(1))

            Assert.True(await clock.WaitForTimerDisposedAsync(timeout))
            Assert.Equal(int64(excessPings + 1), server.Stats.DroppedOverloadReplies)
            Assert.Equal(0L, server.Stats.OutboundFrames)

            output.Resume()
            Assert.True(SpinWait.SpinUntil(() -> server.Stats.OutboundFrames == pausedFrames, timeout))
            await WritePipeFrameAsync(pipe.Writer, ping)
        } finally {
            output.Resume()
            await pipe.Writer.CompleteAsync()
            Assert.Equal(0, await run.WaitAsync(timeout))
        }

        Assert.Equal(pausedFrames + 1L, server.Stats.OutboundFrames)
        Assert.Equal(int64(excessPings + 1), server.Stats.DroppedOverloadReplies)
        var remaining = ReadOnlySequence[uint8](bytes.ToArray())
        for _ in 0 ... TransportServer.OutboundChannelCapacity + 2 {
            remaining = ContentLengthFramer.TryReadFrame(remaining).Remaining
        }
        let cancelled = ContentLengthFramer.TryReadFrame(remaining)
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](cancelled.Payload!!))
        Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcProtocol.RequestCancelledCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
    }

    @Fact
    public async func LongSleeps_LargeDistinctIdsShareBudgetAndReleaseItAfterCancellation() Task {
        let pipe = Pipe(PipeOptions(nil, nil, nil, 0L, 0L))
        using let input = pipe.Reader.AsStream()
        using let output = MemoryStream()
        let manualClock = ManualTimeProvider()
        using let clock = RecordingTimeProvider(manualClock)
        // Two raw IDs fit, but two pairs of raw and canonical IDs do not.
        let server = TransportServer(input, output, clock, 160 * 1024)
        let run = server.RunAsync(CancellationToken.None)
        let timeout = TimeSpan.FromSeconds(10)
        let firstId = String('a', 24 * 1024)
        let secondId = String('b', 24 * 1024)
        let firstSleep = Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":\"$firstId\",\"method\":\"sleep\",\"params\":{\"ms\":60000}}"
        )
        let secondSleep = Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"id\":\"$secondId\",\"method\":\"sleep\",\"params\":{\"ms\":60000}}"
        )
        let cancel = Encoding.UTF8.GetBytes(
            "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":\"$firstId\"}}"
        )
        try {
            await WritePipeFrameAsync(pipe.Writer, firstSleep)
            Assert.True(await clock.WaitForTimerAsync(timeout))
            await WritePipeFrameAsync(pipe.Writer, secondSleep)
            await WritePipeFrameAsync(pipe.Writer, cancel)
            Assert.True(await clock.WaitForTimerDisposedAsync(timeout))
            Assert.True(SpinWait.SpinUntil(() -> server.Stats.OutboundFrames == 2L, timeout))

            await WritePipeFrameAsync(pipe.Writer, secondSleep)
            Assert.True(await clock.WaitForTimerAsync(timeout))
            manualClock.Advance(TimeSpan.FromSeconds(60))
            Assert.True(SpinWait.SpinUntil(() -> server.Stats.OutboundFrames == 3L, timeout))
        } finally {
            await pipe.Writer.CompleteAsync()
            Assert.Equal(0, await run.WaitAsync(timeout))
        }

        let busy = ContentLengthFramer.TryReadFrame(ReadOnlySequence[uint8](output.ToArray()))
        using let busyDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](busy.Payload!!))
        Assert.Equal(secondId, busyDoc.RootElement.GetProperty("id").GetString())
        Assert.Equal(JsonRpcProtocol.ServerBusyCode, busyDoc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        let cancelled = ContentLengthFramer.TryReadFrame(busy.Remaining)
        using let cancelledDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](cancelled.Payload!!))
        Assert.Equal(firstId, cancelledDoc.RootElement.GetProperty("id").GetString())
        Assert.Equal(JsonRpcProtocol.RequestCancelledCode, cancelledDoc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        let completed = ContentLengthFramer.TryReadFrame(cancelled.Remaining)
        using let completedDoc = JsonDocument.Parse(ReadOnlyMemory[uint8](completed.Payload!!))
        Assert.Equal(secondId, completedDoc.RootElement.GetProperty("id").GetString())
        Assert.Equal(60000.0, completedDoc.RootElement.GetProperty("result").GetProperty("sleptMs").GetDouble())
    }

    @Fact
    public async func OversizedFrame_WritesDirectlyAndLeavesBatchBufferCapped() Task {
        let pipe = Pipe(PipeOptions(nil, nil, nil, 0L, 0L))
        using let input = pipe.Reader.AsStream()
        using let bytes = MemoryStream()
        let bufferSizes = List[int32]()
        let writeSizes = List[int32]()
        using let output = GatedWriteStream(bytes, (capacity, count) -> {
            bufferSizes.Add(capacity)
            writeSizes.Add(count)
        })
        output.ArmPauseOnNextWrite()
        using let clock = RecordingTimeProvider(ManualTimeProvider())
        let server = TransportServer(input, output, clock)
        let run = server.RunAsync(CancellationToken.None)
        let timeout = TimeSpan.FromSeconds(10)
        let batchLimit = TransportServer.MaxWriteBatchBytes
        let mediumId = String('m', 3 * batchLimit / 4)
        let oversizedId = String('x', batchLimit + 1024)
        let medium = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"$mediumId\",\"method\":\"ping\"}")
        let oversized = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"$oversizedId\",\"method\":\"ping\"}")
        try {
            await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(1, 1))
            Assert.True(output.WaitUntilWritePaused(timeout))
            await WritePipeFrameAsync(pipe.Writer, medium)
            await WritePipeFrameAsync(pipe.Writer, medium)
            await WritePipeFrameAsync(pipe.Writer, oversized)
            await WritePipeFrameAsync(pipe.Writer, BuildPingRequestBody(2, 2))
            await WritePipeFrameAsync(pipe.Writer, BuildSleepRequestBody(3, 60000))
            Assert.True(await clock.WaitForTimerAsync(timeout))
        } finally {
            output.Resume()
            await pipe.Writer.CompleteAsync()
            Assert.Equal(0, await run.WaitAsync(timeout))
        }

        let mediumLength = ContentLengthFramer.EncodeFrame(JsonRpcProtocol.BuildPongPayload("\"$mediumId\"", nil)).Length
        let oversizedLength = ContentLengthFramer.EncodeFrame(JsonRpcProtocol.BuildPongPayload("\"$oversizedId\"", nil)).Length
        let smallLength = ContentLengthFramer.EncodeFrame(JsonRpcProtocol.BuildPongPayload("1", 1L)).Length
        Assert.Equal[int32]([]int32{smallLength, mediumLength, mediumLength, oversizedLength, smallLength}, writeSizes)
        Assert.Equal[int32]([]int32{batchLimit, batchLimit, batchLimit, oversizedLength, batchLimit}, bufferSizes)
    }

    @Fact
    public async func SleepAtCapacity_ReportsOverloadWhenChannelHasRoom() Task {
        using let input = MemoryStream()
        for id in 0 ... TransportServer.MaxInFlightAsyncRequests + 1 {
            let frame = ContentLengthFramer.EncodeFrame(BuildSleepRequestBody(id, 60000))
            input.Write(frame, 0, frame.Length)
        }
        input.Position = 0L
        using let output = MemoryStream()
        let server = TransportServer(input, output, ManualTimeProvider())
        Assert.Equal(0, await server.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10)))
        Assert.Equal(1L, server.Stats.OutboundFrames)
        let reply = ContentLengthFramer.TryReadFrame(ReadOnlySequence[uint8](output.ToArray()))
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply.Payload!!))
        Assert.Equal(TransportServer.MaxInFlightAsyncRequests, doc.RootElement.GetProperty("id").GetInt32())
        Assert.Equal(JsonRpcProtocol.ServerBusyCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
    }

    @Fact
    public async func SleepRequestIdReuse_ReleasesIdBeforePublishingAndLateCleanupPreservesNewerRequest() Task {
        let pipeOptions = PipeOptions(nil, nil, nil, 0L, 0L)
        let inputPipe = Pipe(pipeOptions)
        let outputPipe = Pipe(pipeOptions)
        let manualClock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        using let recordingClock = RecordingTimeProvider(manualClock)
        using let inputStream = inputPipe.Reader.AsStream()
        using let rawOutputStream = outputPipe.Writer.AsStream()
        using let gatedOutput = GatedWriteStream(rawOutputStream)

        let server = TransportServer(inputStream, gatedOutput, recordingClock)
        let serverTask = server.RunAsync(CancellationToken.None)
        let outputFrameReader = ContentLengthFrameReader()

        try {
            // Phase 1: Force channel-capacity backpressure so old sleep(id=1) releases id=1 before
            // parking on outboundWriter.WriteAsync, then reuse id=1 BEFORE old sleep(id=1)'s finally runs.
            await WritePipeFrameAsync(inputPipe.Writer, BuildSleepRequestBody(1, 100))
            await WritePipeFrameAsync(inputPipe.Writer, BuildPingRequestBody(999, 999))
            Assert.True(await recordingClock.WaitForTimerAsync(TimeSpan.FromSeconds(10)))

            let pong999 = await ReadPipeFrameAsync(outputPipe.Reader, outputFrameReader, TimeSpan.FromSeconds(10))
            Assert.NotNull(pong999)
            {
                using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong999!!))
                Assert.Equal(999, doc.RootElement.GetProperty("id").GetInt32())
            }

            // Pause the dedicated writer thread on ping(1000) and fill all 256 slots of the bounded channel.
            gatedOutput.ArmPauseOnNextWrite()
            await WritePipeFrameAsync(inputPipe.Writer, BuildPingRequestBody(1000, 1000))
            Assert.True(gatedOutput.WaitUntilWritePaused(TimeSpan.FromSeconds(10)))

            for i in 1 ... TransportServer.OutboundChannelCapacity + 1 {
                await WritePipeFrameAsync(inputPipe.Writer, BuildPingRequestBody(1000 + i, 1000 + i))
            }
            // Sentinel sleep(id=3) registers its timer only after all 256 pings are queued in the channel.
            await WritePipeFrameAsync(inputPipe.Writer, BuildSleepRequestBody(3, 60000))
            Assert.True(await recordingClock.WaitForTimerAsync(TimeSpan.FromSeconds(10)))

            // Complete old sleep(id=1); it calls GetUtcNow() after releasing id=1 and then parks on WriteAsync.
            manualClock.Advance(TimeSpan.FromMilliseconds(100))
            Assert.True(await recordingClock.WaitForUtcNowAsync(TimeSpan.FromSeconds(10)))

            // Immediately reuse id=1 while old sleep(id=1) is still blocked on WriteAsync (finally pending).
            await WritePipeFrameAsync(inputPipe.Writer, BuildSleepRequestBody(1, 60000))
            Assert.True(await recordingClock.WaitForTimerAsync(TimeSpan.FromSeconds(10)))

            // Unblock the writer so all queued pings and old sleep(id=1)'s reply flush and old finally runs.
            gatedOutput.Resume()

            for expectedPingId in 1000 ... 1000 + TransportServer.OutboundChannelCapacity + 1 {
                let pong = await ReadPipeFrameAsync(outputPipe.Reader, outputFrameReader, TimeSpan.FromSeconds(10))
                Assert.NotNull(pong)
                using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong!!))
                Assert.Equal(expectedPingId, doc.RootElement.GetProperty("id").GetInt32())
                Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
            }

            let oldSleepReply = await ReadPipeFrameAsync(outputPipe.Reader, outputFrameReader, TimeSpan.FromSeconds(10))
            Assert.NotNull(oldSleepReply)
            {
                using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](oldSleepReply!!))
                Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
                Assert.False(doc.RootElement.TryGetProperty("error", out _))
                Assert.Equal(100.0, doc.RootElement.GetProperty("result").GetProperty("sleptMs").GetDouble())
            }

            // Old sleep(id=1)'s finally has now run; verify the newer sleep(id=1) is still registered by cancelling it.
            await WritePipeFrameAsync(inputPipe.Writer, BuildCancelNotificationBody(1))
            let newSleepCancelReply = await ReadPipeFrameAsync(outputPipe.Reader, outputFrameReader, TimeSpan.FromSeconds(10))
            Assert.NotNull(newSleepCancelReply)
            {
                using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](newSleepCancelReply!!))
                Assert.Equal(1, doc.RootElement.GetProperty("id").GetInt32())
                Assert.Equal(
                    JsonRpcProtocol.RequestCancelledCode,
                    doc.RootElement.GetProperty("error").GetProperty("code").GetInt32()
                )
            }

            // Phase 2: Tight immediate reuse loops for both normal completion and cancellation replies.
            for _ in 0 ... 50 {
                await WritePipeFrameAsync(inputPipe.Writer, BuildSleepRequestBody(42, 0))
                let reply = await ReadPipeFrameAsync(outputPipe.Reader, outputFrameReader, TimeSpan.FromSeconds(10))
                Assert.NotNull(reply)
                using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
                Assert.Equal(42, doc.RootElement.GetProperty("id").GetInt32())
                Assert.False(doc.RootElement.TryGetProperty("error", out _))
                Assert.Equal(0.0, doc.RootElement.GetProperty("result").GetProperty("sleptMs").GetDouble())
            }

            for _ in 0 ... 25 {
                await WritePipeFrameAsync(inputPipe.Writer, BuildSleepRequestBody(43, 60000))
                Assert.True(await recordingClock.WaitForTimerAsync(TimeSpan.FromSeconds(10)))
                await WritePipeFrameAsync(inputPipe.Writer, BuildCancelNotificationBody(43))
                let reply = await ReadPipeFrameAsync(outputPipe.Reader, outputFrameReader, TimeSpan.FromSeconds(10))
                Assert.NotNull(reply)
                using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
                Assert.Equal(43, doc.RootElement.GetProperty("id").GetInt32())
                Assert.Equal(
                    JsonRpcProtocol.RequestCancelledCode,
                    doc.RootElement.GetProperty("error").GetProperty("code").GetInt32()
                )
            }

            await inputPipe.Writer.CompleteAsync()
            let exitCode = await serverTask.WaitAsync(TimeSpan.FromSeconds(10))
            Assert.Equal(0, exitCode)
        } finally {
            gatedOutput.Resume()
            await inputPipe.Writer.CompleteAsync()
            try {
                let _ = await serverTask.WaitAsync(TimeSpan.FromSeconds(5))
            } catch (Exception) { }
            await outputPipe.Writer.CompleteAsync()
            await outputPipe.Reader.CompleteAsync()
        }
    }

    @Fact
    public async func ContentLengthFrameReader_LargeHeaderMultiChunkBody_ParsesHeaderOnceAndRejectsTruncatedBodyAtEof() Task {
        // Frame 1: near-64 KiB header + 128 KiB body arriving in 4 KiB chunks.
        let body1 = Encoding.UTF8.GetBytes("{\"pad\":\"" + String('z', 128 * 1024) + "\"}")
        let fixedHeader1 = "Content-Length: ${body1.Length}\r\n\r\n"
        let padHeaderPrefix = "X-Pad: "
        let padHeaderSuffix = "\r\n"
        let headerPadLen = 65000 - fixedHeader1.Length - padHeaderPrefix.Length - padHeaderSuffix.Length
        let header1 = Encoding.ASCII.GetBytes(padHeaderPrefix + String('h', headerPadLen) + padHeaderSuffix + fixedHeader1)
        Assert.Equal(65000, header1.Length)

        let pipe = Pipe(PipeOptions(nil, nil, nil, 0L, 0L))
        let frameReader = ContentLengthFrameReader()

        // Deliver header1 in two chunks; header must not be parsed until \r\n\r\n arrives.
        let halfHeader = header1.Length / 2
        let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](header1, 0, halfHeader))
        {
            let r = await pipe.Reader.ReadAsync()
            let o = frameReader.TryReadFrame(r.Buffer)
            Assert.Equal(FrameReadStatus.NeedMoreData, o.Status)
            Assert.False(frameReader.HasPendingBody)
            Assert.Equal(0L, frameReader.HeaderParseCount)
            pipe.Reader.AdvanceTo(o.Remaining.Start, o.Remaining.End)
        }

        let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](header1, halfHeader, header1.Length - halfHeader))
        {
            let r = await pipe.Reader.ReadAsync()
            let o = frameReader.TryReadFrame(r.Buffer)
            Assert.Equal(FrameReadStatus.NeedMoreData, o.Status)
            Assert.True(frameReader.HasPendingBody)
            Assert.Equal(body1.Length, frameReader.PendingBodyLength)
            Assert.Equal(0L, o.Remaining.Length)
            Assert.Equal(1L, frameReader.HeaderParseCount)
            pipe.Reader.AdvanceTo(o.Remaining.Start, o.Remaining.End)
        }

        // Deliver the 128 KiB body in 4 KiB chunks; HeaderParseCount must remain 1 on every read.
        var decoded1 ([]uint8)? = nil
        var offset = 0
        while offset < body1.Length {
            let chunkLen = Math.Min(4096, body1.Length - offset)
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](body1, offset, chunkLen))
            offset += chunkLen

            let r = await pipe.Reader.ReadAsync()
            let o = frameReader.TryReadFrame(r.Buffer)
            Assert.Equal(1L, frameReader.HeaderParseCount)
            if offset < body1.Length {
                Assert.Equal(FrameReadStatus.NeedMoreData, o.Status)
                Assert.True(frameReader.HasPendingBody)
                pipe.Reader.AdvanceTo(o.Remaining.Start, o.Remaining.End)
            } else {
                Assert.Equal(FrameReadStatus.FrameReady, o.Status)
                Assert.False(frameReader.HasPendingBody)
                decoded1 = o.Payload
                pipe.Reader.AdvanceTo(o.Remaining.Start, o.Remaining.Start)
            }
        }
        Assert.NotNull(decoded1)
        Assert.Equal(body1, decoded1!!)

        // Frame 2: 1-byte-at-a-time delivery across header and body must parse header exactly once more.
        let body2 = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}")
        let frame2 = Encoding.ASCII.GetBytes("X-Extra: " + String('q', 512) + "\r\nContent-Length: ${body2.Length}\r\n\r\n")
        let fullFrame2 = [frame2.Length + body2.Length]uint8
        Buffer.BlockCopy(frame2, 0, fullFrame2, 0, frame2.Length)
        Buffer.BlockCopy(body2, 0, fullFrame2, frame2.Length, body2.Length)

        var decoded2 ([]uint8)? = nil
        for i in 0 ... fullFrame2.Length {
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](fullFrame2, i, 1))
            let r = await pipe.Reader.ReadAsync()
            let o = frameReader.TryReadFrame(r.Buffer)
            if i < fullFrame2.Length - 1 {
                Assert.Equal(FrameReadStatus.NeedMoreData, o.Status)
                pipe.Reader.AdvanceTo(o.Remaining.Start, o.Remaining.End)
            } else {
                Assert.Equal(FrameReadStatus.FrameReady, o.Status)
                decoded2 = o.Payload
                pipe.Reader.AdvanceTo(o.Remaining.Start, o.Remaining.Start)
            }
        }
        Assert.Equal(2L, frameReader.HeaderParseCount)
        Assert.NotNull(decoded2)
        Assert.Equal(body2, decoded2!!)
        await pipe.Writer.CompleteAsync()
        await pipe.Reader.CompleteAsync()

        // Truncated EOF right after a consumed header (0 body bytes) and mid-body must fail with exit code 2.
        for truncatedText in []string{"Content-Length: 20\r\n\r\n", "Content-Length: 20\r\n\r\n12345"} {
            using let truncIn = MemoryStream(Encoding.ASCII.GetBytes(truncatedText))
            using let truncOut = MemoryStream()
            let truncServer = TransportServer(truncIn, truncOut, ManualTimeProvider())
            let truncExit = await truncServer.RunAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10))
            Assert.Equal(2, truncExit)
        }
    }

    @Fact
    public async func JsonRpcProtocol_MissingOrInvalidVersion_ReturnsInvalidRequestForRequestsAndNotifications() Task {
        let missingWithId = Encoding.UTF8.GetBytes("{\"id\":101,\"method\":\"ping\"}")
        let v1WithId = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"1.0\",\"id\":102,\"method\":\"ping\"}")
        let numWithId = Encoding.UTF8.GetBytes("{\"jsonrpc\":2,\"id\":\"req-103\",\"method\":\"ping\"}")
        let missingNoId = Encoding.UTF8.GetBytes("{\"method\":\"ping\"}")
        let v1NoId = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"1.0\",\"method\":\"ping\"}")
        let numNoId = Encoding.UTF8.GetBytes("{\"jsonrpc\":2,\"method\":\"ping\"}")
        let v1Cancel = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"1.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":100}}")

        // Direct parser assertions.
        for raw in [][]uint8{missingWithId, v1WithId, numWithId, missingNoId, v1NoId, numNoId, v1Cancel} {
            let parsed = JsonRpcProtocol.ParseMessage(raw)
            Assert.Equal(RpcMessageKind.InvalidRequest, parsed.Kind)
        }

        // End-to-end transport verification (both with and without id, plus invalid $/cancelRequest).
        let invocation = artifacts.GetReleaseInvocation(TransportRuntimeMode.Jit)
        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, nil)

        // Keep an active sleep(id=100) so an invalid-version $/cancelRequest must NOT cancel it.
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildSleepRequestBody(100, 60000)), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(missingWithId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(v1WithId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(numWithId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(missingNoId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(v1NoId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(numNoId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(v1Cancel), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(104, 104)), CancellationToken.None)

        // 1. Missing jsonrpc with numeric id=101 -> -32600, id=101.
        {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(101, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 2. jsonrpc="1.0" with numeric id=102 -> -32600, id=102.
        {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(102, doc.RootElement.GetProperty("id").GetInt32())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 3. jsonrpc=2 with string id="req-103" -> -32600, id="req-103".
        {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal("req-103", doc.RootElement.GetProperty("id").GetString())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 4-7. Missing/invalid jsonrpc without id (including $/cancelRequest) -> -32600 with id=null.
        for _ in 0 ... 4 {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("id").ValueKind)
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 8. Valid jsonrpc="2.0" sentinel ping -> pong(104), and sleep(100) was NOT cancelled by v1Cancel.
        {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(104, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(15))
        Assert.Equal(0, summary.ExitCode)
        Assert.Equal(8L, summary.ReportedOutboundFrames)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
    }

    @Theory
    @InlineData(TransportRuntimeMode.Jit)
    @InlineData(TransportRuntimeMode.NativeAot)
    public async func MalformedUnicodeEscapes_ReturnProtocolErrorAndTransportStaysAlive(
        mode TransportRuntimeMode
    ) Task {
        let badMethod = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"\\uD800\"}")
        let badStringId = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"\\uD800\",\"method\":\"ping\"}")
        let badLowSurrogateId = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"\\uDC00\",\"method\":\"ping\"}")
        let badCancelTarget = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":\"\\uD800\"}}")
        let badVersion = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"\\uD800\",\"id\":2,\"method\":\"ping\"}")
        let validSurrogatePair = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"\\uD83D\\uDE00\",\"method\":\"ping\"}")

        // Direct parser checks: deferred GetString() failures must produce ParseError (-32700), not throw.
        for badPayload in [][]uint8{badMethod, badStringId, badLowSurrogateId, badCancelTarget} {
            let parsed = JsonRpcProtocol.ParseMessage(badPayload)
            Assert.Equal(RpcMessageKind.ParseError, parsed.Kind)
            Assert.Null(parsed.IdRawJson)
        }
        let parsedBadVersion = JsonRpcProtocol.ParseMessage(badVersion)
        Assert.True(
            parsedBadVersion.Kind == RpcMessageKind.ParseError || parsedBadVersion.Kind == RpcMessageKind.InvalidRequest,
            "Expected ParseError or InvalidRequest for malformed jsonrpc version, got ${parsedBadVersion.Kind}."
        )
        let parsedValidSurrogate = JsonRpcProtocol.ParseMessage(validSurrogatePair)
        Assert.Equal(RpcMessageKind.Ping, parsedValidSurrogate.Kind)

        // End-to-end transport verification across JIT and NativeAOT.
        let invocation = artifacts.GetReleaseInvocation(mode)
        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, nil)

        // Keep an active sleep so a malformed $/cancelRequest target neither crashes nor cancels it.
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildSleepRequestBody(10, 60000)), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(badMethod), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(badStringId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(badLowSurrogateId), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(badCancelTarget), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(badVersion), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(99, 99)), CancellationToken.None)

        // 1-4. Malformed method, string IDs, and cancel target return -32700 ParseError with id=null.
        for _ in 0 ... 4 {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("id").ValueKind)
            Assert.Equal(JsonRpcProtocol.ParseErrorCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }
        // 5. Malformed jsonrpc returns -32700 ParseError or -32600 InvalidRequest cleanly.
        {
            let reply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            let code = doc.RootElement.GetProperty("error").GetProperty("code").GetInt32()
            Assert.True(
                code == JsonRpcProtocol.ParseErrorCode || code == JsonRpcProtocol.InvalidRequestCode,
                "Expected -32700 or -32600 for malformed jsonrpc on $mode, got $code."
            )
        }

        // Subsequent valid ping must succeed cleanly without the transport exiting.
        let pongReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(pongReply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pongReply!!))
            Assert.Equal(99, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
            Assert.Equal(99, doc.RootElement.GetProperty("result").GetProperty("seq").GetInt32())
        }

        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(15))
        Assert.True(
            summary.ExitCode == 0,
            "Expected clean exit 0 on $mode after malformed Unicode escapes, got ${summary.ExitCode}. Stderr:\n${summary.StderrText}"
        )
        Assert.Equal(6L, summary.ReportedOutboundFrames)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
    }

    @Theory
    @InlineData(TransportRuntimeMode.Jit, false)
    @InlineData(TransportRuntimeMode.Jit, true)
    @InlineData(TransportRuntimeMode.NativeAot, false)
    @InlineData(TransportRuntimeMode.NativeAot, true)
    public async func EchoedIds_RespectUtf8ReplyBudgetAndKeepConnectionOpen(
        mode TransportRuntimeMode,
        numeric bool
    ) Task {
        let invocation = artifacts.GetReleaseInvocation(mode)
        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, nil)
        let timeout = TimeSpan.FromSeconds(30)
        using let writeTimeout = CancellationTokenSource(TimeSpan.FromSeconds(90))
        let maxId = BuildBoundaryId(JsonRpcProtocol.MaxIdBytes, numeric)

        let ping = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$maxId,\"method\":\"ping\"}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(ping), writeTimeout.Token)
        {
            let reply = await session.ReadNextFrameAsync(timeout)
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(maxId, doc.RootElement.GetProperty("id").GetRawText())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        // The method fits in the request but its escaped error text would exceed the reserved envelope.
        let method = String('<', 24)
        let unknown = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$maxId,\"method\":\"$method\"}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(unknown), writeTimeout.Token)
        {
            let reply = await session.ReadNextFrameAsync(timeout)
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(maxId, doc.RootElement.GetProperty("id").GetRawText())
            Assert.Equal(JsonRpcProtocol.MethodNotFoundCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        let oversizedId = BuildBoundaryId(JsonRpcProtocol.MaxIdBytes + 1, numeric)
        let oversized = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$oversizedId,\"method\":\"ping\"}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(oversized), writeTimeout.Token)
        {
            let reply = await session.ReadNextFrameAsync(timeout)
            Assert.NotNull(reply)
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("id").ValueKind)
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(42, 42)), writeTimeout.Token)
        let reply = await session.ReadNextFrameAsync(timeout)
        Assert.NotNull(reply)
        using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](reply!!))
        Assert.Equal(42, doc.RootElement.GetProperty("id").GetInt32())
        Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        let summary = await session.WaitForCleanExitAsync(timeout)
        Assert.Equal(0, summary.ExitCode)
        Assert.Equal(4L, summary.ReportedOutboundFrames)
    }

    private func BuildBoundaryId(bytes int32, numeric bool) string {
        if numeric {
            return "1" + String('0', bytes - 1)
        }
        let contentBytes = bytes - 2
        return "\"" + String('é', contentBytes / 2) + String('x', contentBytes % 2) + "\""
    }

    @Fact
    public func JsonRpcProtocol_CanonicalizesNumericIdsAndPreservesRawSpelling() {
        let oneVariants = []string{"1", "1.0", "1.00", "1e0", "1E+0", "1e-0", "10e-1", "0.1e1", "0.001e+3", "1.000e+00"}
        let expectedOneKey = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}")
        ).IdKey
        Assert.NotNull(expectedOneKey)
        for rawId in oneVariants {
            let parsed = JsonRpcProtocol.ParseMessage(
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$rawId,\"method\":\"ping\"}")
            )
            Assert.Equal(RpcMessageKind.Ping, parsed.Kind)
            Assert.Equal(expectedOneKey, parsed.IdKey)
            Assert.Equal(rawId, parsed.IdRawJson)

            let cancel = JsonRpcProtocol.ParseMessage(
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":$rawId}}")
            )
            Assert.Equal(RpcMessageKind.CancelRequest, cancel.Kind)
            Assert.Equal(expectedOneKey, cancel.CancelTargetIdKey)
        }

        let zeroVariants = []string{"0", "-0", "0.0", "-0.0", "0.00", "0e0", "-0e10", "0.0e-99999999999999999999"}
        let expectedZeroKey = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"ping\"}")
        ).IdKey
        Assert.NotNull(expectedZeroKey)
        Assert.NotEqual(expectedOneKey, expectedZeroKey)
        for rawId in zeroVariants {
            let parsed = JsonRpcProtocol.ParseMessage(
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$rawId,\"method\":\"ping\"}")
            )
            Assert.Equal(expectedZeroKey, parsed.IdKey)
            Assert.Equal(rawId, parsed.IdRawJson)
        }

        let negFracVariants = []string{"-1.5", "-1.50", "-15e-1", "-0.15e1"}
        let expectedNegFracKey = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":-1.5,\"method\":\"ping\"}")
        ).IdKey
        let posFracKey = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1.5,\"method\":\"ping\"}")
        ).IdKey
        Assert.NotEqual(expectedNegFracKey, posFracKey)
        for rawId in negFracVariants {
            let parsed = JsonRpcProtocol.ParseMessage(
                Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$rawId,\"method\":\"ping\"}")
            )
            Assert.Equal(expectedNegFracKey, parsed.IdKey)
            Assert.Equal(rawId, parsed.IdRawJson)
        }

        // Precision beyond IEEE-754 double (2^53) must remain distinct.
        let id53A = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":9007199254740992,\"method\":\"ping\"}")
        ).IdKey
        let id53B = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":9007199254740993,\"method\":\"ping\"}")
        ).IdKey
        let id53BFrac = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":9007199254740993.0,\"method\":\"ping\"}")
        ).IdKey
        Assert.NotEqual(id53A, id53B)
        Assert.Equal(id53B, id53BFrac)

        // Huge exponent boundary (17 vs 18 exponent digits, carry and borrow).
        let bigPosA = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1e99999999999999999,\"method\":\"ping\"}")
        ).IdKey
        let bigPosB = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":0.1e100000000000000000,\"method\":\"ping\"}")
        ).IdKey
        Assert.Equal(bigPosA, bigPosB)

        let bigCarryA = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":10e999999999999999999,\"method\":\"ping\"}")
        ).IdKey
        let bigCarryB = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1e1000000000000000000,\"method\":\"ping\"}")
        ).IdKey
        Assert.Equal(bigCarryA, bigCarryB)

        let bigNegBorrowA = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":10e-100000000000000000,\"method\":\"ping\"}")
        ).IdKey
        let bigNegBorrowB = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1e-99999999999999999,\"method\":\"ping\"}")
        ).IdKey
        Assert.Equal(bigNegBorrowA, bigNegBorrowB)

        let bigNegCarryA = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":0.1e-999999999999999999,\"method\":\"ping\"}")
        ).IdKey
        let bigNegCarryB = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1e-1000000000000000000,\"method\":\"ping\"}")
        ).IdKey
        Assert.Equal(bigNegCarryA, bigNegCarryB)

        // String IDs must remain distinct from numeric IDs with the same characters.
        let strOne = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"method\":\"ping\"}")
        ).IdKey
        let strOneExp = JsonRpcProtocol.ParseMessage(
            Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"1e0\",\"method\":\"ping\"}")
        ).IdKey
        Assert.NotEqual(expectedOneKey, strOne)
        Assert.NotEqual(expectedOneKey, strOneExp)
        Assert.NotEqual(strOne, strOneExp)
    }

    @Theory
    @InlineData(TransportRuntimeMode.Jit)
    @InlineData(TransportRuntimeMode.NativeAot)
    public async func NumericIdCanonicalization_RejectsEquivalentDuplicateAndCancelsActiveSleep_PreservingRawSpelling(
        mode TransportRuntimeMode
    ) Task {
        let invocation = artifacts.GetClockHookInvocation(mode)
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))

        using let session = TransportProcessSession.Start(invocation, artifacts.RepoRoot, clock)
        Assert.NotNull(session.ClockServer)
        Assert.True(session.ClockServer!!.WaitForClientConnected(TimeSpan.FromSeconds(15)))

        // 1. Start sleep with id: 1e0, plus sentinel ping with id: 2.0 to confirm registration and raw spelling echo.
        let sleepSci = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1e0,\"method\":\"sleep\",\"params\":{\"ms\":60000}}")
        let pingFrac = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":2.0,\"method\":\"ping\",\"params\":{\"seq\":2}}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(sleepSci), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(pingFrac), CancellationToken.None)

        let pong2 = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(pong2)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong2!!))
            Assert.Equal("2.0", doc.RootElement.GetProperty("id").GetRawText())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        // 2. Duplicate sleep with id: 1.0 must be rejected with -32600 while echoing raw id 1.0.
        let dupSleepFrac = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":1.0,\"method\":\"sleep\",\"params\":{\"ms\":60000}}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(dupSleepFrac), CancellationToken.None)

        let dupReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(dupReply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](dupReply!!))
            Assert.Equal("1.0", doc.RootElement.GetProperty("id").GetRawText())
            Assert.Equal(JsonRpcProtocol.InvalidRequestCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        // 3. String id "1" is distinct from numeric id 1e0 and must NOT be rejected as a duplicate.
        let sleepStrOne = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"method\":\"sleep\",\"params\":{\"ms\":60000}}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(sleepStrOne), CancellationToken.None)
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(BuildPingRequestBody(3, 3)), CancellationToken.None)

        let pong3 = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(pong3)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](pong3!!))
            Assert.Equal(3, doc.RootElement.GetProperty("id").GetInt32())
            Assert.True(doc.RootElement.GetProperty("result").GetProperty("pong").GetBoolean())
        }

        // 4. $/cancelRequest with id: 1 must cancel sleep(id: 1e0), preserving original raw spelling 1e0 in the reply.
        let cancelNumOne = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":1}}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(cancelNumOne), CancellationToken.None)

        let cancelNumReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(cancelNumReply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](cancelNumReply!!))
            Assert.Equal("1e0", doc.RootElement.GetProperty("id").GetRawText())
            Assert.Equal(JsonRpcProtocol.RequestCancelledCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        // 5. $/cancelRequest with id: "1" cancels the string-ID sleep without affecting numeric IDs.
        let cancelStrOne = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":\"1\"}}")
        await session.WriteFrameAsync(ContentLengthFramer.EncodeFrame(cancelStrOne), CancellationToken.None)

        let cancelStrReply = await session.ReadNextFrameAsync(TimeSpan.FromSeconds(15))
        Assert.NotNull(cancelStrReply)
        {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](cancelStrReply!!))
            Assert.Equal("\"1\"", doc.RootElement.GetProperty("id").GetRawText())
            Assert.Equal(JsonRpcProtocol.RequestCancelledCode, doc.RootElement.GetProperty("error").GetProperty("code").GetInt32())
        }

        let summary = await session.WaitForCleanExitAsync(TimeSpan.FromSeconds(15))
        Assert.True(
            summary.ExitCode == 0,
            "Expected clean exit 0 on $mode, got ${summary.ExitCode}. Stderr:\n${summary.StderrText}"
        )
        Assert.Equal(5L, summary.ReportedOutboundFrames)
        Assert.Equal(summary.TotalStdoutBytesRead, summary.ReportedOutboundBytes)
    }

    private async func WritePipeFrameAsync(writer PipeWriter, payload []uint8) Task {
        let frame = ContentLengthFramer.EncodeFrame(payload)
        let _ = await writer.WriteAsync(ReadOnlyMemory[uint8](frame))
    }

    private async func ReadPipeFrameAsync(
        reader PipeReader,
        frameReader ContentLengthFrameReader,
        timeout TimeSpan
    ) Task[([]uint8)?] {
        using let timeoutCts = CancellationTokenSource(timeout)
        while true {
            let readResult = await reader.ReadAsync(timeoutCts.Token)
            let buffer = readResult.Buffer
            let outcome = frameReader.TryReadFrame(buffer)
            if outcome.Status == FrameReadStatus.FrameReady {
                reader.AdvanceTo(outcome.Remaining.Start, outcome.Remaining.Start)
                return outcome.Payload!!
            }
            if outcome.Status == FrameReadStatus.ProtocolError {
                reader.AdvanceTo(buffer.End)
                throw InvalidOperationException("Protocol error: ${outcome.ErrorMessage ?? "unknown"}")
            }
            reader.AdvanceTo(outcome.Remaining.Start, outcome.Remaining.End)
            if readResult.IsCompleted {
                return nil
            }
        }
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
    private let failOnWrite bool
    public var BytesWritten int64 = 0L

    public init(failOnWrite bool = true) {
        this.failOnWrite = failOnWrite
    }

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
        if failOnWrite {
            throw IOException("Simulated broken stdout pipe on write.")
        }
        BytesWritten += int64(count)
    }
}

internal class RecordingTimeProvider : TimeProvider, IDisposable {
    private let inner ManualTimeProvider
    private let timerCreatedSignal SemaphoreSlim = SemaphoreSlim(0)
    private let timerDisposedSignal SemaphoreSlim = SemaphoreSlim(0)
    private let utcNowCalledSignal SemaphoreSlim = SemaphoreSlim(0)

    public init(inner ManualTimeProvider) {
        this.inner = inner
    }

    public override prop TimestampFrequency int64 -> inner.TimestampFrequency

    public override func GetTimestamp() int64 -> inner.GetTimestamp()

    public override func GetUtcNow() DateTimeOffset {
        let now = inner.GetUtcNow()
        let _ = utcNowCalledSignal.Release()
        return now
    }

    public override func CreateTimer(
        callback TimerCallback,
        state object?,
        dueTime TimeSpan,
        period TimeSpan
    ) ITimer {
        let timer = RecordingTimer(inner.CreateTimer(callback, state, dueTime, period), this)
        let _ = timerCreatedSignal.Release()
        return timer
    }

    internal func SignalTimerDisposed() {
        try {
            let _ = timerDisposedSignal.Release()
        } catch (ObjectDisposedException) { }
    }

    public func WaitForTimerAsync(timeout TimeSpan) Task[bool] {
        return timerCreatedSignal.WaitAsync(timeout)
    }

    public func WaitForTimerDisposedAsync(timeout TimeSpan) Task[bool] {
        return timerDisposedSignal.WaitAsync(timeout)
    }

    public func WaitForUtcNowAsync(timeout TimeSpan) Task[bool] {
        return utcNowCalledSignal.WaitAsync(timeout)
    }

    public func Dispose() {
        timerCreatedSignal.Dispose()
        timerDisposedSignal.Dispose()
        utcNowCalledSignal.Dispose()
    }

    private class RecordingTimer : ITimer {
        private let inner ITimer
        private let owner RecordingTimeProvider
        private var disposed int32 = 0

        public init(inner ITimer, owner RecordingTimeProvider) {
            this.inner = inner
            this.owner = owner
        }

        public func Change(dueTime TimeSpan, period TimeSpan) bool {
            return inner.Change(dueTime, period)
        }

        public func Dispose() {
            inner.Dispose()
            if Interlocked.Exchange(ref disposed, 1) == 0 {
                owner.SignalTimerDisposed()
            }
        }

        public func DisposeAsync() ValueTask {
            Dispose()
            return ValueTask.CompletedTask
        }
    }
}

internal class GatedWriteStream : Stream {
    private let inner Stream
    private let observeWrite Action[int32, int32]?
    private var pauseNextWrite int32 = 0
    private var usedThreadPool int32 = 0
    private var usedAsyncIo int32 = 0
    private var syncWriteCount int32 = 0
    private var syncFlushCount int32 = 0
    private let writePaused ManualResetEventSlim = ManualResetEventSlim(false)
    private let resumeWrite ManualResetEventSlim = ManualResetEventSlim(true)

    public prop UsedThreadPool bool -> Volatile.Read(in usedThreadPool) != 0
    public prop UsedAsyncIo bool -> Volatile.Read(in usedAsyncIo) != 0
    public prop SyncWriteCount int32 -> Volatile.Read(in syncWriteCount)
    public prop SyncFlushCount int32 -> Volatile.Read(in syncFlushCount)

    public init(inner Stream, observeWrite Action[int32, int32]? = nil) {
        this.inner = inner
        this.observeWrite = observeWrite
    }

    public func ArmPauseOnNextWrite() {
        writePaused.Reset()
        resumeWrite.Reset()
        let _ = Interlocked.Exchange(ref pauseNextWrite, 1)
    }

    public func WaitUntilWritePaused(timeout TimeSpan) bool {
        return writePaused.Wait(timeout)
    }

    public func Resume() {
        resumeWrite.Set()
    }

    public override prop CanRead bool -> false
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> true
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 {
        get -> throw NotSupportedException()
        set -> throw NotSupportedException()
    }

    public override func Flush() {
        if Thread.CurrentThread.IsThreadPoolThread {
            let _ = Interlocked.Exchange(ref usedThreadPool, 1)
        }
        let _ = Interlocked.Increment(ref syncFlushCount)
        inner.Flush()
    }

    public override func FlushAsync(cancellationToken CancellationToken) Task {
        let _ = Interlocked.Exchange(ref usedAsyncIo, 1)
        return base.FlushAsync(cancellationToken)
    }

    public override func Read(buffer []uint8, offset int32, count int32) int32 -> throw NotSupportedException()
    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func SetLength(value int64) -> throw NotSupportedException()

    public override func Write(buffer []uint8, offset int32, count int32) {
        if Thread.CurrentThread.IsThreadPoolThread {
            let _ = Interlocked.Exchange(ref usedThreadPool, 1)
        }
        let _ = Interlocked.Increment(ref syncWriteCount)
        if Interlocked.Exchange(ref pauseNextWrite, 0) == 1 {
            writePaused.Set()
            let _ = resumeWrite.Wait(TimeSpan.FromSeconds(15))
        }
        if let observe = observeWrite {
            observe.Invoke(buffer.Length, count)
        }
        inner.Write(buffer, offset, count)
    }

    public override func WriteAsync(
        buffer []uint8,
        offset int32,
        count int32,
        cancellationToken CancellationToken
    ) Task {
        let _ = Interlocked.Exchange(ref usedAsyncIo, 1)
        return base.WriteAsync(buffer, offset, count, cancellationToken)
    }

    public override func WriteAsync(
        buffer ReadOnlyMemory[uint8],
        cancellationToken CancellationToken = default(CancellationToken)
    ) ValueTask {
        let _ = Interlocked.Exchange(ref usedAsyncIo, 1)
        return base.WriteAsync(buffer, cancellationToken)
    }

    protected override func Dispose(disposing bool) {
        if disposing {
            resumeWrite.Set()
            writePaused.Dispose()
            resumeWrite.Dispose()
        }
        base.Dispose(disposing)
    }
}
