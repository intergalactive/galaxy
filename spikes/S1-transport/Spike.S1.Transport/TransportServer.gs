package Spike.S1.Transport

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Text
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public class TransportStats {
    private var outboundBytes int64 = 0L
    private var outboundFrames int64 = 0L
    private var outboundFlushes int64 = 0L
    private var droppedOverloadReplies int64 = 0L
    private var maxBatchSize int32 = 0

    public prop OutboundBytes int64 -> Interlocked.Read(in outboundBytes)
    public prop OutboundFrames int64 -> Interlocked.Read(in outboundFrames)
    public prop OutboundFlushes int64 -> Interlocked.Read(in outboundFlushes)
    public prop DroppedOverloadReplies int64 -> Interlocked.Read(in droppedOverloadReplies)
    public prop MaxBatchSize int32 -> Volatile.Read(in maxBatchSize)

    public func RecordWrite(bytes int64, frames int32) {
        let _ = Interlocked.Add(ref outboundBytes, bytes)
        let _ = Interlocked.Add(ref outboundFrames, int64(frames))

        for {
            let current = Volatile.Read(in maxBatchSize)
            if frames <= current {
                break
            }
            if Interlocked.CompareExchange(ref maxBatchSize, frames, current) == current {
                break
            }
        }
    }

    public func RecordFlush() {
        let _ = Interlocked.Increment(ref outboundFlushes)
    }

    public func RecordDroppedOverloadReply() {
        let _ = Interlocked.Increment(ref droppedOverloadReplies)
    }
}

internal data struct OutboundItem(ReservedBytes int32, BuildPayload Func[[]uint8], FlushBefore bool = false)

internal class OutboundByteBudget {
    private let capacity int32
    private let gate object = Object()
    private var reservedBytes int32 = 0
    private var spaceAvailable TaskCompletionSource? = nil

    public init(capacity int32) {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(capacity)
        this.capacity = capacity
    }

    public func TryReserve(bytes int32, canWait bool, out waitForSpace Task?) bool {
        lock gate {
            waitForSpace = nil
            if bytes <= capacity - reservedBytes {
                reservedBytes += bytes
                return true
            }
            if canWait && bytes <= capacity {
                if spaceAvailable == nil {
                    spaceAvailable = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                }
                waitForSpace = spaceAvailable!!.Task
            }
            return false
        }
    }

    public func Release(bytes int32) {
        lock gate {
            reservedBytes -= bytes
            if let available = spaceAvailable {
                spaceAvailable = nil
                let _ = available.TrySetResult()
            }
        }
    }
}

public class TransportServer {
    public const OutboundChannelCapacity int32 = 256
    public const MaxOutboundQueuedBytes int32 = 32 * 1024 * 1024
    public const MaxInFlightAsyncRequests int32 = 256
    public const MaxFramesPerWriterBatch int32 = 64
    public const MaxWriteBatchBytes int32 = 256 * 1024

    private let input Stream
    private let output Stream
    private let clock TimeProvider
    private let outboundBudget OutboundByteBudget
    private let stats TransportStats = TransportStats()
    private let inFlightCts ConcurrentDictionary[string, CancellationTokenSource] = ConcurrentDictionary[string, CancellationTokenSource](StringComparer.Ordinal)
    private let inFlightTasks ConcurrentDictionary[int64, Task] = ConcurrentDictionary[int64, Task]()
    private var nextTaskId int64 = 0L

    public prop Stats TransportStats -> stats

    public init(input Stream, output Stream, clock TimeProvider, maxOutboundQueuedBytes int32 = MaxOutboundQueuedBytes) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        ArgumentNullException.ThrowIfNull(clock)
        this.input = input
        this.output = output
        this.clock = clock
        this.outboundBudget = OutboundByteBudget(maxOutboundQueuedBytes)
    }

    public async func RunAsync(cancellationToken CancellationToken) Task[int32] {
        let channelOptions = BoundedChannelOptions(OutboundChannelCapacity)
        channelOptions.SingleReader = true
        channelOptions.SingleWriter = false
        channelOptions.FullMode = BoundedChannelFullMode.Wait
        channelOptions.AllowSynchronousContinuations = false
        let outbound = Channel.CreateBounded[OutboundItem](channelOptions)

        using let connectionCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
        let pipeReader = PipeReader.Create(input)

        // One dedicated LongRunning writer task drains the bounded outbound channel.
        // If stdout write/flush fails, the writer completes the channel exceptionally and cancels connectionCts
        // so neither DispatchPayloadAsync nor PipeReader.ReadAsync can deadlock.
        let writerTask = Task.Factory.StartNew(
            () -> RunOutboundWriterLoop(outbound.Reader, outbound.Writer, connectionCts),
            CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach,
            TaskScheduler.Default
        )

        let frameReader = ContentLengthFrameReader()
        var pendingRead Task[ReadResult]? = nil
        var protocolFailed = false
        var writerFailed = false
        try {
            while true {
                // Real stdin can ignore cancellation. Cancel the wait independently of the read.
                let read = pipeReader.ReadAsync(connectionCts.Token).AsTask()
                pendingRead = read
                let readResult = await read.WaitAsync(connectionCts.Token)
                pendingRead = nil
                var buffer = readResult.Buffer

                while true {
                    let outcome = frameReader.TryReadFrame(buffer)
                    if outcome.Status == FrameReadStatus.FrameReady {
                        buffer = outcome.Remaining
                        await DispatchPayloadAsync(
                            outcome.Payload!!,
                            outbound.Writer,
                            outbound.Reader.Completion,
                            connectionCts.Token,
                            cancellationToken
                        )
                    } else if outcome.Status == FrameReadStatus.ProtocolError {
                        protocolFailed = true
                        Console.Error.WriteLine("PROTOCOL_ERROR=${outcome.ErrorMessage ?? "invalid frame"}")
                        break
                    } else {
                        buffer = outcome.Remaining
                        break
                    }
                }

                pipeReader.AdvanceTo(buffer.Start, buffer.End)

                if protocolFailed {
                    break
                }
                if readResult.IsCompleted {
                    if frameReader.HasPendingBody {
                        protocolFailed = true
                        Console.Error.WriteLine(
                            "PROTOCOL_ERROR=Truncated frame body at stdin EOF (expected ${frameReader.PendingBodyLength} bytes, got ${buffer.Length})."
                        )
                    } else if buffer.Length > 0L {
                        protocolFailed = true
                        Console.Error.WriteLine("PROTOCOL_ERROR=Truncated trailing bytes (${buffer.Length}) at stdin EOF.")
                    }
                    break
                }
            }
        } catch (OperationCanceledException) {
            if !cancellationToken.IsCancellationRequested {
                writerFailed = true
            }
        } catch (ChannelClosedException) {
            writerFailed = true
        } finally {
            let cleanup = CompleteReaderAsync(pipeReader, pendingRead)
            if pendingRead == nil {
                await cleanup
            }

            // Cancel any remaining non-cancelled in-flight requests so clean EOF shuts down promptly.
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }

            let pendingTasks = inFlightTasks.Values.ToArray()
            if pendingTasks.Length > 0 {
                try {
                    await Task.WhenAll(pendingTasks)
                } catch (Exception) { }
            }

            let _ = outbound.Writer.TryComplete()
            try {
                await writerTask
            } catch (ex Exception) {
                writerFailed = true
                Console.Error.WriteLine("WRITER_ERROR=${ex.GetType().Name}: ${ex.Message}")
            }
        }

        if writerFailed {
            return 1
        }
        return if protocolFailed { 2 } else { 0 }
    }

    private async func CompleteReaderAsync(reader PipeReader, pendingRead Task[ReadResult]?) Task {
        // An abandoned read still owns its buffers. Observe any late fault before releasing them.
        if let read = pendingRead {
            try {
                let _ = await read
            } catch (Exception) { }
        }
        try {
            await reader.CompleteAsync()
        } catch (Exception) { }
    }

    private async func DispatchPayloadAsync(
        payload []uint8,
        outboundWriter ChannelWriter[OutboundItem],
        outboundCompletion Task,
        connectionToken CancellationToken,
        shutdownToken CancellationToken
    ) Task {
        connectionToken.ThrowIfCancellationRequested()
        let msg = JsonRpcProtocol.ParseMessage(payload)

        switch msg.Kind {
            case RpcMessageKind.Ping {
                await AdmitReplyAsync(
                    PongReply(msg.IdRawJson!!, msg.Seq),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
            case RpcMessageKind.Stats {
                await AdmitReplyAsync(
                    StatsReply(msg.IdRawJson!!),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
            case RpcMessageKind.CancelRequest {
                if let targetKey = msg.CancelTargetIdKey {
                    if inFlightCts.TryGetValue(targetKey, out let targetCts) {
                        try {
                            targetCts.Cancel()
                        } catch (ObjectDisposedException) { }
                    }
                }
            }
            case RpcMessageKind.Notification {
                // Valid JSON-RPC notifications without an 'id' must not receive a reply.
            }
            case RpcMessageKind.Sleep {
                let idKey = msg.IdKey!!
                let idRaw = msg.IdRawJson!!
                if inFlightCts.ContainsKey(idKey) {
                    await AdmitReplyAsync(
                        ErrorReply(idRaw, JsonRpcProtocol.InvalidRequestCode, "Duplicate in-flight request id."),
                        outboundWriter,
                        outboundCompletion,
                        connectionToken,
                        shutdownToken
                    )
                    return
                }
                // Only the reader adds tasks. Unlike request IDs, tasks stay registered
                // until their response has cleared any channel-capacity wait.
                if inFlightTasks.Count >= MaxInFlightAsyncRequests {
                    await AdmitReplyAsync(
                        ErrorReply(idRaw, JsonRpcProtocol.ServerBusyCode, "Too many in-flight requests."),
                        outboundWriter,
                        outboundCompletion,
                        connectionToken,
                        shutdownToken
                    )
                    return
                }
                // Reserve the reply's raw ID/frame allowance plus the canonical key kept by the delay.
                let retainedIdBytes = JsonRpcProtocol.GetReplyReservationBytes(idRaw) +
                                      Math.Max(2 * idKey.Length, Encoding.UTF8.GetByteCount(idKey))
                if !outboundBudget.TryReserve(retainedIdBytes, false, out _) {
                    await AdmitReplyAsync(
                        ErrorReply(idRaw, JsonRpcProtocol.ServerBusyCode, "Not enough space for another in-flight request."),
                        outboundWriter,
                        outboundCompletion,
                        connectionToken,
                        shutdownToken,
                        false
                    )
                    return
                }
                let requestCts = CancellationTokenSource()
                if !inFlightCts.TryAdd(idKey, requestCts) {
                    requestCts.Dispose()
                    outboundBudget.Release(retainedIdBytes)
                    await AdmitReplyAsync(
                        ErrorReply(idRaw, JsonRpcProtocol.InvalidRequestCode, "Duplicate in-flight request id."),
                        outboundWriter,
                        outboundCompletion,
                        connectionToken,
                        shutdownToken
                    )
                    return
                }

                let sleepTask = RunSleepRequestAsync(
                    idKey,
                    idRaw,
                    retainedIdBytes,
                    msg.SleepMs,
                    requestCts,
                    outboundWriter,
                    connectionToken,
                    shutdownToken
                )
                TrackInFlightTask(sleepTask)
            }
            case RpcMessageKind.UnknownMethod {
                await AdmitReplyAsync(
                    ErrorReply(msg.IdRawJson, JsonRpcProtocol.MethodNotFoundCode, msg.ErrorMessage ?? "Method not found."),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
            case RpcMessageKind.InvalidRequest {
                await AdmitReplyAsync(
                    ErrorReply(msg.IdRawJson, JsonRpcProtocol.InvalidRequestCode, msg.ErrorMessage ?? "Invalid request."),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
            case RpcMessageKind.ParseError {
                await AdmitReplyAsync(
                    ErrorReply(nil, JsonRpcProtocol.ParseErrorCode, msg.ErrorMessage ?? "Parse error."),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
        }
    }

    private func PongReply(id string, seq int64?) OutboundItem {
        return OutboundItem(JsonRpcProtocol.GetReplyReservationBytes(id), () -> JsonRpcProtocol.BuildPongPayload(id, seq))
    }

    private func StatsReply(id string) OutboundItem {
        return OutboundItem(
            JsonRpcProtocol.GetReplyReservationBytes(id),
            () -> JsonRpcProtocol.BuildStatsPayload(
                id, stats.OutboundBytes, stats.OutboundFrames, stats.OutboundFlushes, stats.MaxBatchSize
            ),
            true
        )
    }

    private func SleepReply(id string, sleepMs float64, utcTicks int64, reservedBytes int32) OutboundItem {
        return OutboundItem(
            reservedBytes,
            () -> JsonRpcProtocol.BuildSleepResultPayload(id, sleepMs, utcTicks)
        )
    }

    private func ErrorReply(id string?, code int32, message string, reservedBytes int32? = nil) OutboundItem {
        let encodedMessage = JsonRpcProtocol.EncodeErrorMessage(message)
        return OutboundItem(
            reservedBytes ?? JsonRpcProtocol.GetReplyReservationBytes(id),
            () -> JsonRpcProtocol.BuildErrorPayload(id, code, encodedMessage)
        )
    }

    private async func AdmitReplyAsync(
        item OutboundItem,
        outboundWriter ChannelWriter[OutboundItem],
        outboundCompletion Task,
        connectionToken CancellationToken,
        shutdownToken CancellationToken,
        allowWait bool = true
    ) Task {
        // Only the reader can start new async work. If none is active, it can wait
        // for bytes or a channel slot without blocking a cancellable request.
        let canWait = allowWait && inFlightTasks.IsEmpty && inFlightCts.IsEmpty
        while !outboundBudget.TryReserve(item.ReservedBytes, canWait, out let waitForSpace) {
            if let space = waitForSpace {
                await space.WaitAsync(connectionToken)
            } else {
                stats.RecordDroppedOverloadReply()
                return
            }
        }

        var handedOff = false
        try {
            if outboundWriter.TryWrite(item) {
                handedOff = true
                return
            }
            if outboundCompletion.IsCompleted {
                throw ChannelClosedException()
            }
            if !canWait {
                if inFlightTasks.Count < MaxInFlightAsyncRequests {
                    handedOff = true
                    TrackInFlightTask(WriteReservedReplyAsync(outboundWriter, item, shutdownToken))
                } else {
                    stats.RecordDroppedOverloadReply()
                }
                return
            }
            await outboundWriter.WriteAsync(item, connectionToken)
            handedOff = true
        } finally {
            if !handedOff {
                outboundBudget.Release(item.ReservedBytes)
            }
        }
    }

    private func TrackInFlightTask(task Task) {
        if task.IsCompleted {
            return
        }
        let taskId = Interlocked.Increment(ref nextTaskId)
        inFlightTasks[taskId] = task
        let _ = task.ContinueWith(
            (_) -> { let _ = inFlightTasks.TryRemove(taskId, out _) },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default
        )
    }

    private func TryReleaseInFlightRequest(idKey string, requestCts CancellationTokenSource) bool {
        return inFlightCts.TryRemove(KeyValuePair.Create(idKey, requestCts))
    }

    private async func RunSleepRequestAsync(
        idKey string,
        idRawJson string,
        retainedIdBytes int32,
        sleepMs float64,
        requestCts CancellationTokenSource,
        outboundWriter ChannelWriter[OutboundItem],
        connectionToken CancellationToken,
        shutdownToken CancellationToken
    ) Task {
        var reservationHandedOff = false
        try {
            using let linkedCts = CancellationTokenSource.CreateLinkedTokenSource(requestCts.Token, connectionToken)
            var cancelled = false
            try {
                // Register the timer before yielding to the reader again.
                await Task.Delay(TimeSpan.FromMilliseconds(sleepMs), clock, linkedCts.Token)
            } catch (OperationCanceledException) {
                if !requestCts.IsCancellationRequested {
                    return
                }
                cancelled = true
            }

            // Release the request ID before enqueueing the response so a peer reusing the same ID
            // immediately upon receiving the reply cannot hit a false duplicate-ID error.
            let _ = TryReleaseInFlightRequest(idKey, requestCts)
            let reply = if cancelled {
                ErrorReply(idRawJson, JsonRpcProtocol.RequestCancelledCode, "Request cancelled.", retainedIdBytes)
            } else {
                SleepReply(idRawJson, sleepMs, clock.GetUtcNow().UtcTicks, retainedIdBytes)
            }
            reservationHandedOff = true
            await WriteReservedReplyAsync(outboundWriter, reply, shutdownToken)
        } finally {
            // Guarded by exact CTS instance so late cleanup can never remove a newer request reusing idKey.
            let _ = TryReleaseInFlightRequest(idKey, requestCts)
            requestCts.Dispose()
            if !reservationHandedOff {
                outboundBudget.Release(retainedIdBytes)
            }
        }
    }

    private async func WriteReservedReplyAsync(
        outboundWriter ChannelWriter[OutboundItem],
        item OutboundItem,
        cancellationToken CancellationToken
    ) Task {
        var handedOff = false
        try {
            await outboundWriter.WriteAsync(item, cancellationToken)
            handedOff = true
        } catch (ChannelClosedException) {
        } catch (OperationCanceledException) {
        } finally {
            if !handedOff {
                outboundBudget.Release(item.ReservedBytes)
            }
        }
    }

    private func WriteAndFlush(buffer []uint8, byteCount int32, batchCount int32, reservedBytes int32) {
        try {
            output.Write(buffer, 0, byteCount)
        } finally {
            outboundBudget.Release(reservedBytes)
        }
        stats.RecordWrite(int64(byteCount), batchCount)
        output.Flush()
        stats.RecordFlush()
    }

    private func WriteBatch(batchBuffer MemoryStream, ref batchCount int32, ref batchReservedBytes int32) {
        if batchCount == 0 {
            return
        }
        let bytes = int32(batchBuffer.Length)
        let frames = batchCount
        let reserved = batchReservedBytes
        batchBuffer.SetLength(0L)
        batchCount = 0
        batchReservedBytes = 0
        WriteAndFlush(batchBuffer.GetBuffer(), bytes, frames, reserved)
    }

    private func RunOutboundWriterLoop(
        reader ChannelReader[OutboundItem],
        writer ChannelWriter[OutboundItem],
        connectionCts CancellationTokenSource
    ) {
        using let batchBuffer = MemoryStream(MaxWriteBatchBytes)
        var batchCount int32 = 0
        var batchReservedBytes int32 = 0
        try {
            for {
                let hasMore = reader.WaitToReadAsync(CancellationToken.None).AsTask().GetAwaiter().GetResult()
                if !hasMore {
                    break
                }

                while batchCount < MaxFramesPerWriterBatch && reader.TryRead(out let item) {
                    var itemReservedBytes = item.ReservedBytes
                    try {
                        if item.FlushBefore {
                            // A stats snapshot must include all earlier replies.
                            WriteBatch(batchBuffer, ref batchCount, ref batchReservedBytes)
                        }
                        let frame = ContentLengthFramer.EncodeFrame(item.BuildPayload.Invoke())
                        if batchBuffer.Length + int64(frame.Length) > int64(MaxWriteBatchBytes) {
                            WriteBatch(batchBuffer, ref batchCount, ref batchReservedBytes)
                        }
                        if frame.Length > MaxWriteBatchBytes {
                            itemReservedBytes = 0
                            WriteAndFlush(frame, frame.Length, 1, item.ReservedBytes)
                        } else {
                            batchBuffer.Write(frame, 0, frame.Length)
                            batchCount += 1
                            batchReservedBytes += itemReservedBytes
                            itemReservedBytes = 0
                        }
                    } finally {
                        if itemReservedBytes != 0 {
                            outboundBudget.Release(itemReservedBytes)
                        }
                    }
                }

                WriteBatch(batchBuffer, ref batchCount, ref batchReservedBytes)
            }
        } catch (ex Exception) {
            let _ = writer.TryComplete(ex)
            if batchReservedBytes != 0 {
                outboundBudget.Release(batchReservedBytes)
            }
            while reader.TryRead(out let abandoned) {
                outboundBudget.Release(abandoned.ReservedBytes)
            }
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }
            rethrow
        }
    }
}
