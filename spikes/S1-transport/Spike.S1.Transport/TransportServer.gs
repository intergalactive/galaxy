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
    private var maxBatchSize int32 = 0

    public prop OutboundBytes int64 -> Interlocked.Read(in outboundBytes)
    public prop OutboundFrames int64 -> Interlocked.Read(in outboundFrames)
    public prop OutboundFlushes int64 -> Interlocked.Read(in outboundFlushes)
    public prop MaxBatchSize int32 -> Volatile.Read(in maxBatchSize)

    public func RecordBatch(bytes int64, frames int32) {
        let _ = Interlocked.Add(ref outboundBytes, bytes)
        let _ = Interlocked.Add(ref outboundFrames, int64(frames))
        let _ = Interlocked.Increment(ref outboundFlushes)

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
}

public class TransportServer {
    public const OutboundChannelCapacity int32 = 256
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
        let outbound = Channel.CreateBounded[[]uint8](channelOptions)

        using let connectionCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
        let pipeReader = PipeReader.Create(input)

        // One dedicated LongRunning writer task draining the bounded outbound channel in batches of up to 64 frames.
        // If stdout write/flush fails, the writer completes the channel exceptionally and cancels connectionCts
        // so neither DispatchPayloadAsync nor PipeReader.ReadAsync can deadlock.
        let writerTask = Task.Factory.StartNew(
            () -> RunOutboundWriterLoop(output, outbound.Reader, outbound.Writer, connectionCts, stats, CancellationToken.None),
            CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach,
            TaskScheduler.Default
        )

        let frameReader = ContentLengthFrameReader()
        var protocolFailed = false
        var writerFailed = false
        try {
            while true {
                let readResult = await pipeReader.ReadAsync(connectionCts.Token)
                var buffer = readResult.Buffer

                while true {
                    let outcome = frameReader.TryReadFrame(buffer)
                    if outcome.Status == FrameReadStatus.FrameReady {
                        buffer = outcome.Remaining
                        await DispatchPayloadAsync(outcome.Payload!!, outbound.Writer, connectionCts.Token)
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
            try {
                await pipeReader.CompleteAsync()
            } catch (Exception) { }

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

    private async func DispatchPayloadAsync(
        payload []uint8,
        outboundWriter ChannelWriter[[]uint8],
        connectionToken CancellationToken
    ) Task {
        let msg = JsonRpcProtocol.ParseMessage(payload)

        switch msg.Kind {
            case RpcMessageKind.Ping {
                let reply = JsonRpcProtocol.BuildPongPayload(msg.IdRawJson!!, msg.Seq)
                let frame = ContentLengthFramer.EncodeFrame(reply)
                await outboundWriter.WriteAsync(frame, connectionToken)
            }
            case RpcMessageKind.Stats {
                let reply = JsonRpcProtocol.BuildStatsPayload(
                    msg.IdRawJson!!,
                    stats.OutboundBytes,
                    stats.OutboundFrames,
                    stats.OutboundFlushes,
                    stats.MaxBatchSize
                )
                let frame = ContentLengthFramer.EncodeFrame(reply)
                await outboundWriter.WriteAsync(frame, connectionToken)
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
                let requestCts = CancellationTokenSource()
                if !inFlightCts.TryAdd(idKey, requestCts) {
                    requestCts.Dispose()
                    let errPayload = JsonRpcProtocol.BuildErrorPayload(
                        idRaw,
                        JsonRpcProtocol.InvalidRequestCode,
                        "Duplicate in-flight request id."
                    )
                    await outboundWriter.WriteAsync(ContentLengthFramer.EncodeFrame(errPayload), connectionToken)
                    return
                }

                let taskId = Interlocked.Increment(ref nextTaskId)
                let sleepTask = RunSleepRequestAsync(
                    idKey,
                    idRaw,
                    msg.SleepMs,
                    requestCts,
                    outboundWriter,
                    connectionToken
                )
                inFlightTasks[taskId] = sleepTask
                let _ = sleepTask.ContinueWith(
                    (_) -> { let _ = inFlightTasks.TryRemove(taskId, out _) },
                    CancellationToken.None,
                    TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default
                )
            }
            case RpcMessageKind.UnknownMethod {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    msg.IdRawJson,
                    JsonRpcProtocol.MethodNotFoundCode,
                    msg.ErrorMessage ?? "Method not found."
                )
                await outboundWriter.WriteAsync(ContentLengthFramer.EncodeFrame(errPayload), connectionToken)
            }
            case RpcMessageKind.InvalidRequest {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    msg.IdRawJson,
                    JsonRpcProtocol.InvalidRequestCode,
                    msg.ErrorMessage ?? "Invalid request."
                )
                await outboundWriter.WriteAsync(ContentLengthFramer.EncodeFrame(errPayload), connectionToken)
            }
            case RpcMessageKind.ParseError {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    nil,
                    JsonRpcProtocol.ParseErrorCode,
                    msg.ErrorMessage ?? "Parse error."
                )
                await outboundWriter.WriteAsync(ContentLengthFramer.EncodeFrame(errPayload), connectionToken)
            }
        }
    }

    private func TryReleaseInFlightRequest(idKey string, requestCts CancellationTokenSource) bool {
        return inFlightCts.TryRemove(KeyValuePair.Create(idKey, requestCts))
    }

    private async func RunSleepRequestAsync(
        idKey string,
        idRawJson string,
        sleepMs float64,
        requestCts CancellationTokenSource,
        outboundWriter ChannelWriter[[]uint8],
        connectionToken CancellationToken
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
            await TryWriteOutboundFrameAsync(outboundWriter, frame)
        } catch (OperationCanceledException) {
            let _ = TryReleaseInFlightRequest(idKey, requestCts)
            if requestCts.IsCancellationRequested {
                let errPayload = JsonRpcProtocol.BuildErrorPayload(
                    idRawJson,
                    JsonRpcProtocol.RequestCancelledCode,
                    "Request cancelled."
                )
                let frame = ContentLengthFramer.EncodeFrame(errPayload)
                await TryWriteOutboundFrameAsync(outboundWriter, frame)
            }
        } finally {
            // Guarded by exact CTS instance so late cleanup can never remove a newer request reusing idKey.
            let _ = TryReleaseInFlightRequest(idKey, requestCts)
            requestCts.Dispose()
        }
    }

    private async func TryWriteOutboundFrameAsync(
        outboundWriter ChannelWriter[[]uint8],
        frame []uint8
    ) Task {
        try {
            await outboundWriter.WriteAsync(frame, CancellationToken.None)
        } catch (ChannelClosedException) {
        } catch (OperationCanceledException) {
        }
    }

    private func RunOutboundWriterLoop(
        outputStream Stream,
        reader ChannelReader[[]uint8],
        writer ChannelWriter[[]uint8],
        connectionCts CancellationTokenSource,
        counters TransportStats,
        cancellationToken CancellationToken
    ) {
        using let batchBuffer = MemoryStream(65536)
        try {
            for {
                let hasMore = reader.WaitToReadAsync(cancellationToken).AsTask().GetAwaiter().GetResult()
                if !hasMore {
                    break
                }

                batchBuffer.SetLength(0L)
                var batchCount int32 = 0
                var batchBytes int64 = 0L

                while batchCount < MaxFramesPerWriterBatch && reader.TryRead(out let frame) {
                    batchBuffer.Write(frame, 0, frame.Length)
                    batchBytes += int64(frame.Length)
                    batchCount += 1
                }

                if batchCount > 0 {
                    let rawBuffer = batchBuffer.GetBuffer()
                    let byteCount = int32(batchBuffer.Length)
                    // Record batch accounting before writing to the pipe so any peer observing
                    // the flushed frame and immediately querying `stats` sees the updated totals.
                    counters.RecordBatch(batchBytes, batchCount)
                    outputStream.Write(rawBuffer, 0, byteCount)
                    outputStream.Flush()
                }
            }
        } catch (OperationCanceledException) {
        } catch (ex Exception) {
            let _ = writer.TryComplete(ex)
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }
            rethrow
        }
    }
}
