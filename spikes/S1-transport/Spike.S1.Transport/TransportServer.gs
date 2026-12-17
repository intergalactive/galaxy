package Spike.S1.Transport

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Linq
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

internal data struct OutboundItem(Frame ([]uint8)?, StatsId string?)

public class TransportServer {
    public const OutboundChannelCapacity int32 = 256
    public const MaxInFlightAsyncRequests int32 = 256
    public const MaxFramesPerWriterBatch int32 = 64

    private let input Stream
    private let output Stream
    private let clock TimeProvider
    private let stats TransportStats = TransportStats()
    private let inFlightCts ConcurrentDictionary[string, CancellationTokenSource] = ConcurrentDictionary[string, CancellationTokenSource](StringComparer.Ordinal)
    private let inFlightTasks ConcurrentDictionary[int64, Task] = ConcurrentDictionary[int64, Task]()
    private var nextTaskId int64 = 0L

    public prop Stats TransportStats -> stats

    public init(input Stream, output Stream, clock TimeProvider) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        ArgumentNullException.ThrowIfNull(clock)
        this.input = input
        this.output = output
        this.clock = clock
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

        // One dedicated LongRunning writer task draining the bounded outbound channel in batches of up to 64 frames.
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
                let reply = JsonRpcProtocol.BuildPongPayload(msg.IdRawJson!!, msg.Seq)
                let frame = ContentLengthFramer.EncodeFrame(reply)
                await AdmitReplyAsync(
                    OutboundItem(frame, nil),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
            case RpcMessageKind.Stats {
                await AdmitReplyAsync(
                    OutboundItem(nil, msg.IdRawJson!!),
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
                    let errPayload = JsonRpcProtocol.BuildErrorPayload(
                        idRaw,
                        JsonRpcProtocol.InvalidRequestCode,
                        "Duplicate in-flight request id."
                    )
                    await AdmitReplyAsync(
                        OutboundItem(ContentLengthFramer.EncodeFrame(errPayload), nil),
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
                    let error = JsonRpcProtocol.BuildErrorPayload(
                        idRaw, JsonRpcProtocol.ServerBusyCode, "Too many in-flight requests."
                    )
                    await AdmitReplyAsync(
                        OutboundItem(ContentLengthFramer.EncodeFrame(error), nil),
                        outboundWriter,
                        outboundCompletion,
                        connectionToken,
                        shutdownToken
                    )
                    return
                }
                let requestCts = CancellationTokenSource()
                if !inFlightCts.TryAdd(idKey, requestCts) {
                    requestCts.Dispose()
                    let errPayload = JsonRpcProtocol.BuildErrorPayload(
                        idRaw,
                        JsonRpcProtocol.InvalidRequestCode,
                        "Duplicate in-flight request id."
                    )
                    await AdmitReplyAsync(
                        OutboundItem(ContentLengthFramer.EncodeFrame(errPayload), nil),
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
                    msg.SleepMs,
                    requestCts,
                    outboundWriter,
                    connectionToken,
                    shutdownToken
                )
                TrackInFlightTask(sleepTask)
            }
            case RpcMessageKind.UnknownMethod {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    msg.IdRawJson,
                    JsonRpcProtocol.MethodNotFoundCode,
                    msg.ErrorMessage ?? "Method not found."
                )
                await AdmitReplyAsync(
                    OutboundItem(ContentLengthFramer.EncodeFrame(errPayload), nil),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
            case RpcMessageKind.InvalidRequest {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    msg.IdRawJson,
                    JsonRpcProtocol.InvalidRequestCode,
                    msg.ErrorMessage ?? "Invalid request."
                )
                await AdmitReplyAsync(
                    OutboundItem(ContentLengthFramer.EncodeFrame(errPayload), nil),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
            case RpcMessageKind.ParseError {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    nil,
                    JsonRpcProtocol.ParseErrorCode,
                    msg.ErrorMessage ?? "Parse error."
                )
                await AdmitReplyAsync(
                    OutboundItem(ContentLengthFramer.EncodeFrame(errPayload), nil),
                    outboundWriter,
                    outboundCompletion,
                    connectionToken,
                    shutdownToken
                )
            }
        }
    }

    private async func AdmitReplyAsync(
        item OutboundItem,
        outboundWriter ChannelWriter[OutboundItem],
        outboundCompletion Task,
        connectionToken CancellationToken,
        shutdownToken CancellationToken
    ) Task {
        if outboundWriter.TryWrite(item) {
            return
        }
        if outboundCompletion.IsCompleted {
            throw ChannelClosedException()
        }

        // Never park the reader ahead of $/cancelRequest while any async request or pending
        // reply producer is active: admit into bounded pending capacity or shed cleanly.
        if !inFlightTasks.IsEmpty || !inFlightCts.IsEmpty {
            if inFlightTasks.Count < MaxInFlightAsyncRequests {
                TrackInFlightTask(TryWriteOutboundItemAsync(outboundWriter, item, shutdownToken))
                return
            }
            stats.RecordDroppedOverloadReply()
            return
        }

        // No async work is in flight, so applying backpressure cannot delay $/cancelRequest
        // while preserving zero-drop FIFO delivery for pipelined bursts.
        await outboundWriter.WriteAsync(item, connectionToken)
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
        sleepMs float64,
        requestCts CancellationTokenSource,
        outboundWriter ChannelWriter[OutboundItem],
        connectionToken CancellationToken,
        shutdownToken CancellationToken
    ) Task {
        using let linkedCts = CancellationTokenSource.CreateLinkedTokenSource(requestCts.Token, connectionToken)
        try {
            // Register the delay timer synchronously before the first await so subsequent
            // $/cancelRequest or ping frames observe the registered timer deterministically.
            let delayTask = Task.Delay(TimeSpan.FromMilliseconds(sleepMs), clock, linkedCts.Token)
            await delayTask

            // Release the request ID before enqueueing the response so a peer reusing the same ID
            // immediately upon receiving the reply cannot hit a false duplicate-ID error.
            let _ = TryReleaseInFlightRequest(idKey, requestCts)
            let resultPayload = JsonRpcProtocol.BuildSleepResultPayload(
                idRawJson,
                sleepMs,
                clock.GetUtcNow().UtcTicks
            )
            let frame = ContentLengthFramer.EncodeFrame(resultPayload)
            await TryWriteOutboundItemAsync(outboundWriter, OutboundItem(frame, nil), shutdownToken)
        } catch (OperationCanceledException) {
            let _ = TryReleaseInFlightRequest(idKey, requestCts)
            if requestCts.IsCancellationRequested {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    idRawJson,
                    JsonRpcProtocol.RequestCancelledCode,
                    "Request cancelled."
                )
                let frame = ContentLengthFramer.EncodeFrame(errPayload)
                await TryWriteOutboundItemAsync(outboundWriter, OutboundItem(frame, nil), shutdownToken)
            }
        } finally {
            // Guarded by exact CTS instance so late cleanup can never remove a newer request reusing idKey.
            let _ = TryReleaseInFlightRequest(idKey, requestCts)
            requestCts.Dispose()
        }
    }

    private async func TryWriteOutboundItemAsync(
        outboundWriter ChannelWriter[OutboundItem],
        item OutboundItem,
        cancellationToken CancellationToken
    ) Task {
        try {
            await outboundWriter.WriteAsync(item, cancellationToken)
        } catch (ChannelClosedException) {
        } catch (OperationCanceledException) {
        }
    }

    private func WriteBatch(batchBuffer MemoryStream, batchCount int32) {
        let byteCount = int32(batchBuffer.Length)
        output.Write(batchBuffer.GetBuffer(), 0, byteCount)
        stats.RecordWrite(int64(byteCount), batchCount)
        output.Flush()
        stats.RecordFlush()
        batchBuffer.SetLength(0L)
    }

    private func RunOutboundWriterLoop(
        reader ChannelReader[OutboundItem],
        writer ChannelWriter[OutboundItem],
        connectionCts CancellationTokenSource
    ) {
        using let batchBuffer = MemoryStream(65536)
        try {
            for {
                let hasMore = reader.WaitToReadAsync(CancellationToken.None).AsTask().GetAwaiter().GetResult()
                if !hasMore {
                    break
                }

                var batchCount int32 = 0
                while batchCount < MaxFramesPerWriterBatch && reader.TryRead(out let item) {
                    let frame = if let id = item.StatsId {
                        // Only the writer takes snapshots, after flushing all earlier replies.
                        if batchCount > 0 {
                            WriteBatch(batchBuffer, batchCount)
                            batchCount = 0
                        }
                        ContentLengthFramer.EncodeFrame(JsonRpcProtocol.BuildStatsPayload(
                            id, stats.OutboundBytes, stats.OutboundFrames,
                            stats.OutboundFlushes, stats.MaxBatchSize
                        ))
                    } else {
                        item.Frame!!
                    }
                    batchBuffer.Write(frame, 0, frame.Length)
                    batchCount += 1
                }

                if batchCount > 0 {
                    WriteBatch(batchBuffer, batchCount)
                }
            }
        } catch (ex Exception) {
            let _ = writer.TryComplete(ex)
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }
            rethrow
        }
    }
}
