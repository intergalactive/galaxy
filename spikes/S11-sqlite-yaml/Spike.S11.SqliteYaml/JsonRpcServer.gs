package Spike.S11.SqliteYaml

import System
import System.Buffers
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Runtime.ExceptionServices
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public class JsonRpcServer : IDisposable {
    public const ParseErrorCode int32 = -32700
    public const InvalidRequestCode int32 = -32600
    public const MethodNotFoundCode int32 = -32601
    public const InvalidParamsCode int32 = -32602
    public const InternalErrorCode int32 = -32603
    public const SqliteErrorCode int32 = -32010
    public const SqliteInterruptedCode int32 = -32011
    public const ServerBusyCode int32 = -32012
    public const YamlParseErrorCode int32 = -32020

    // Worst-case JSON envelope overhead for a bounded -32603 frame-size error excluding the raw "id" token:
    // {"jsonrpc":"2.0","id":<id>,"error":{"code":-32603,"message":"Outbound frame body (2147483647 bytes) exceeds maximum body size (2147483647 bytes)."}}
    private const BoundedErrorEnvelopeOverheadBytes int32 = 144
    public const MinOutboundBodyBytes int32 = 160
    public const DefaultMaxPendingDbOperations int32 = 32
    public const DefaultMaxOutboundQueuedBytes int32 = 32 * 1024 * 1024
    private const MaxPendingReplies int32 = 256
    internal const NativeStepPauseEnvironmentVariable string = "GALAXY_S11_TEST_PAUSE_AT_NATIVE_STEP"

    private let input Stream
    private let output Stream
    private let clock TimeProvider
    private let dbHost SqliteDatabaseHost
    private let emitClockHookMarkers bool
    private let pauseAtNativeStep bool
    private let maxOutboundBodyBytes int32
    private let maxAdmittedIdBytes int32
    private let maxPendingDbOperations int32
    private let maxOutboundQueuedBytes int32
    private let writerOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }
    private let inflightGate object = Object()
    private let inflightTasks List[Task] = List[Task]()
    private var disposed int32 = 0

    public init(
        input Stream,
        output Stream,
        clock TimeProvider,
        dbHost SqliteDatabaseHost,
        emitClockHookMarkers bool = false,
        maxOutboundBodyBytes int32 = ContentLengthFramer.MaxBodyBytes,
        maxPendingDbOperations int32 = DefaultMaxPendingDbOperations,
        maxOutboundQueuedBytes int32 = DefaultMaxOutboundQueuedBytes
    ) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        ArgumentNullException.ThrowIfNull(clock)
        ArgumentNullException.ThrowIfNull(dbHost)
        if maxOutboundBodyBytes < MinOutboundBodyBytes || maxOutboundBodyBytes > ContentLengthFramer.MaxBodyBytes {
            throw ArgumentOutOfRangeException("maxOutboundBodyBytes")
        }
        if maxPendingDbOperations < 1 {
            throw ArgumentOutOfRangeException("maxPendingDbOperations")
        }
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxOutboundQueuedBytes)
        this.input = input
        this.output = output
        this.clock = clock
        this.dbHost = dbHost
        this.emitClockHookMarkers = emitClockHookMarkers
        pauseAtNativeStep = emitClockHookMarkers &&
            Environment.GetEnvironmentVariable(NativeStepPauseEnvironmentVariable) == "1"
        this.maxOutboundBodyBytes = maxOutboundBodyBytes
        this.maxAdmittedIdBytes = maxOutboundBodyBytes - BoundedErrorEnvelopeOverheadBytes
        this.maxPendingDbOperations = maxPendingDbOperations
        this.maxOutboundQueuedBytes = maxOutboundQueuedBytes
    }

    public async func RunAsync(cancellationToken CancellationToken) Task[int32] {
        using let connectionCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
        using let writerAbortCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
        using let dbQueue = DbWorkQueue(maxPendingDbOperations)
        let writerFaultTcs = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let outbound = OutboundReplyQueue(MaxPendingReplies, maxOutboundQueuedBytes, (ex) -> {
            if writerFaultTcs.TrySetResult(ex) {
                connectionCts.Cancel()
                writerAbortCts.Cancel()
            }
        })
        let pipeReader = PipeReader.Create(input)

        let writerTask = Task.Run(async () -> await RunOutboundWriterLoopAsync(
            output,
            outbound,
            connectionCts,
            writerFaultTcs,
            writerAbortCts.Token
        ))

        let dbExecutorTask = Task.Run(async () -> await RunDbExecutorLoopAsync(
            dbQueue,
            outbound,
            connectionCts.Token
        ))

        var protocolFailed = false
        var writerFailed = false
        var ingestionFailure ExceptionDispatchInfo? = nil
        var readInFlight = false
        try {
            while true {
                if writerFaultTcs.Task.IsCompleted {
                    writerFailed = true
                    break
                }

                // Race PipeReader.ReadAsync against writerFaultTcs so broken-pipe writer faults terminate
                // promptly even when stdin is parked in a blocking OS read.
                let readTask = pipeReader.ReadAsync(connectionCts.Token).AsTask()
                readInFlight = true
                let completed = await Task.WhenAny(readTask, writerFaultTcs.Task)
                if object.ReferenceEquals(completed, writerFaultTcs.Task) {
                    writerFailed = true
                    ObserveAbandonedTask(readTask)
                    break
                }

                readInFlight = false
                let readResult = await readTask
                var buffer = readResult.Buffer

                while true {
                    let outcome = ContentLengthFramer.TryReadFrame(buffer)
                    if outcome.Status == FrameReadStatus.FrameReady {
                        buffer = outcome.Remaining
                        DispatchFrame(outcome.Payload!!, dbQueue, outbound, connectionCts.Token)
                    } else if outcome.Status == FrameReadStatus.ProtocolError {
                        protocolFailed = true
                        Console.Error.WriteLine("PROTOCOL_ERROR=${outcome.ErrorMessage ?? "invalid frame"}")
                        break
                    } else {
                        break
                    }
                }

                pipeReader.AdvanceTo(buffer.Start, buffer.End)

                if protocolFailed {
                    break
                }
                if readResult.IsCompleted {
                    if buffer.Length > 0L {
                        protocolFailed = true
                        Console.Error.WriteLine("PROTOCOL_ERROR=Truncated trailing bytes (${buffer.Length}) at stdin EOF.")
                    }
                    break
                }
            }
        } catch (OperationCanceledException) {
            if !cancellationToken.IsCancellationRequested || writerFaultTcs.Task.IsCompleted {
                writerFailed = true
            }
        } catch (ChannelClosedException) {
            writerFailed = true
        } catch (OutboundQueueFullException) {
            writerFailed = true
        } catch (ex Exception) {
            ingestionFailure = ExceptionDispatchInfo.Capture(ex)
        } finally {
            if writerFaultTcs.Task.IsCompleted {
                writerFailed = true
            }

            let isFatalAbort = writerFailed || protocolFailed || ingestionFailure != nil || cancellationToken.IsCancellationRequested
            if isFatalAbort {
                try {
                    connectionCts.Cancel()
                } catch (ObjectDisposedException) { }
                try {
                    writerAbortCts.Cancel()
                } catch (ObjectDisposedException) { }

                dbQueue.AbortAndDrain()
                outbound.Complete()
                outbound.DiscardQueuedFrames()
            }

            if !readInFlight {
                try {
                    await pipeReader.CompleteAsync()
                } catch (Exception) { }
            }

            if isFatalAbort {
                try {
                    await dbExecutorTask
                } catch (Exception) { }

                let pending = SnapshotInflightTasks()
                if pending.Length > 0 {
                    try {
                        await Task.WhenAll(pending)
                    } catch (Exception) { }
                }

                if !writerTask.IsCompleted {
                    let completedWriter = await Task.WhenAny(writerTask, Task.Delay(50))
                    if !object.ReferenceEquals(completedWriter, writerTask) {
                        ObserveAbandonedTask(writerTask)
                    }
                }
                if writerTask.IsCompleted {
                    try {
                        await writerTask
                    } catch (OperationCanceledException) {
                    } catch (ex Exception) {
                        writerFailed = true
                        Console.Error.WriteLine("WRITER_ERROR=${ex.GetType().Name}: ${ex.Message}")
                    }
                }
            } else {
                // Clean stdin EOF: drain all admitted DB work in FIFO order and flush all buffered replies
                // completely to stdout without cancelling writerAbortCts.
                dbQueue.CompleteClean()
                try {
                    await dbExecutorTask
                } catch (Exception) { }

                let pending = SnapshotInflightTasks()
                if pending.Length > 0 {
                    try {
                        await Task.WhenAll(pending)
                    } catch (Exception) { }
                }

                try {
                    connectionCts.Cancel()
                } catch (ObjectDisposedException) { }
                outbound.Complete()

                try {
                    await writerTask.WaitAsync(cancellationToken)
                } catch (OperationCanceledException) {
                    try {
                        writerAbortCts.Cancel()
                    } catch (ObjectDisposedException) { }
                    ObserveAbandonedTask(writerTask)
                } catch (ex Exception) {
                    writerFailed = true
                    Console.Error.WriteLine("WRITER_ERROR=${ex.GetType().Name}: ${ex.Message}")
                }
            }
        }

        if writerFaultTcs.Task.IsCompletedSuccessfully {
            writerFailed = true
            if writerFaultTcs.Task.Result is OutboundQueueFullException overload {
                Console.Error.WriteLine("WRITER_ERROR=${overload.Message}")
            }
        }
        ingestionFailure?.Throw()
        if writerFailed {
            return 1
        }
        return if protocolFailed { 2 } else { 0 }
    }

    private func DispatchFrame(
        payload []uint8,
        dbQueue DbWorkQueue,
        outboundWriter OutboundReplyQueue,
        ct CancellationToken
    ) {
        var doc JsonDocument? = nil
        try {
            doc = JsonDocument.Parse(ReadOnlyMemory[uint8](payload))
        } catch (ex JsonException) {
            EnqueueReaderReply(
                outboundWriter,
                nil,
                BuildErrorPayload(nil, ParseErrorCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil)
            )
            return
        }

        using let parsedDoc = doc
        var idRawJson string? = nil
        var isNotification = false
        try {
            let root = parsedDoc.RootElement
            if root.ValueKind != JsonValueKind.Object {
                EnqueueReaderReply(
                    outboundWriter,
                    nil,
                    BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC message must be a JSON object.", nil, nil, nil, nil, nil)
                )
                return
            }

            let hasId = root.TryGetProperty("id", out let idProp)
            var invalidId = false
            var oversizedId = false
            if hasId {
                if idProp.ValueKind == JsonValueKind.Number ||
                   idProp.ValueKind == JsonValueKind.String ||
                   idProp.ValueKind == JsonValueKind.Null {
                    let candidateId = idProp.GetRawText()
                    if Encoding.UTF8.GetByteCount(candidateId) <= maxAdmittedIdBytes {
                        idRawJson = candidateId
                    } else {
                        oversizedId = true
                    }
                } else {
                    invalidId = true
                }
            }

            if !root.TryGetProperty("jsonrpc", out let versionProp) ||
               versionProp.ValueKind != JsonValueKind.String ||
               !string.Equals(versionProp.GetString(), "2.0", StringComparison.Ordinal) {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "JSON-RPC request must include \"jsonrpc\":\"2.0\".", nil, nil, nil, nil, nil)
                )
                return
            }

            if !root.TryGetProperty("method", out let methodProp) || methodProp.ValueKind != JsonValueKind.String {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "Missing or non-string 'method' property.", nil, nil, nil, nil, nil)
                )
                return
            }
            let method = methodProp.GetString() ?? ""
            if method.Length == 0 {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "JSON-RPC 'method' property must be non-empty.", nil, nil, nil, nil, nil)
                )
                return
            }

            if invalidId {
                EnqueueReaderReply(
                    outboundWriter,
                    nil,
                    BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC 'id' must be a string, number, or null.", nil, nil, nil, nil, nil)
                )
                return
            }

            if oversizedId {
                EnqueueReaderReply(
                    outboundWriter,
                    nil,
                    BuildErrorPayload(
                        nil,
                        InvalidRequestCode,
                        "JSON-RPC 'id' exceeds maximum admitted size ($maxAdmittedIdBytes bytes).",
                        nil,
                        nil,
                        nil,
                        nil,
                        nil
                    )
                )
                return
            }

            isNotification = !hasId
            let reqId string? = if hasId { idRawJson } else { nil }
            let hasParams = root.TryGetProperty("params", out let paramsProp)

            if method == "ping" {
                if let id = reqId {
                    let res = PingResult()
                    let bytes = JsonSerializer.SerializeToUtf8Bytes(res, SpikeS11JsonContext.Relaxed.PingResult)
                    EnqueueReaderReply(outboundWriter, id, BuildRawResultPayload(id, bytes))
                }
                return
            }

            if method == "db.open" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let path = RequireStringParam(paramsObj, "path")
                if string.IsNullOrWhiteSpace(path) {
                    throw InvalidRpcParamsException("Parameter 'path' must be a non-empty database path.")
                }
                if !dbQueue.TryReserveSlot(true, out _) {
                    if let id = reqId {
                        EnqueueReaderReply(
                            outboundWriter,
                            id,
                            BuildErrorPayload(
                                id,
                                ServerBusyCode,
                                "Database operation queue limit ($maxPendingDbOperations) exceeded.",
                                nil,
                                nil,
                                nil,
                                nil,
                                nil
                            )
                        )
                    }
                    return
                }
                let item = DbWorkItem(
                    DbWorkKind.Open,
                    reqId,
                    path,
                    "",
                    Array.Empty[DbParameterBinding](),
                    0L,
                    0,
                    false
                )
                let _ = dbQueue.EnqueueReserved(item)
                return
            }

            if method == "db.exec" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let sql = RequireStringParam(paramsObj, "sql")
                if string.IsNullOrWhiteSpace(sql) {
                    throw InvalidRpcParamsException("Parameter 'sql' must be a non-empty SQL string.")
                }
                let bindings = SqliteDatabaseHost.ParseParameters(paramsObj)
                if !dbQueue.TryReserveSlot(false, out _) {
                    if let id = reqId {
                        EnqueueReaderReply(
                            outboundWriter,
                            id,
                            BuildErrorPayload(
                                id,
                                ServerBusyCode,
                                "Database operation queue limit ($maxPendingDbOperations) exceeded.",
                                nil,
                                nil,
                                nil,
                                nil,
                                nil
                            )
                        )
                    }
                    return
                }
                let item = DbWorkItem(
                    DbWorkKind.Exec,
                    reqId,
                    "",
                    sql,
                    bindings,
                    0L,
                    0,
                    false
                )
                let _ = dbQueue.EnqueueReserved(item)
                return
            }

            if method == "db.query" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let sql = RequireStringParam(paramsObj, "sql")
                if string.IsNullOrWhiteSpace(sql) {
                    throw InvalidRpcParamsException("Parameter 'sql' must be a non-empty SQL string.")
                }
                let bindings = SqliteDatabaseHost.ParseParameters(paramsObj)
                let timeoutMs = OptionalInt64Param(paramsObj, "timeoutMs", 0L)
                if timeoutMs < 0L || timeoutMs > int64(int32.MaxValue) {
                    throw InvalidRpcParamsException("Parameter 'timeoutMs' must be between 0 and ${int32.MaxValue}.")
                }
                let maxResultBytes = ComputeMaxResultJsonBytes(reqId)

                // Enforce active+queued DB admission limit BEFORE BeginQuery so excess timed queries
                // never retain SQL/parameters, linked cancellation sources, timers, or workers.
                if !dbQueue.TryReserveSlot(false, out let hasPrecedingOpen) {
                    if let id = reqId {
                        EnqueueReaderReply(
                            outboundWriter,
                            id,
                            BuildErrorPayload(
                                id,
                                ServerBusyCode,
                                "Database operation queue limit ($maxPendingDbOperations) exceeded.",
                                nil,
                                nil,
                                nil,
                                nil,
                                nil
                            )
                        )
                    }
                    return
                }

                let enforceGeneration = !hasPrecedingOpen
                let item = DbWorkItem(
                    DbWorkKind.Query,
                    reqId,
                    "",
                    sql,
                    bindings,
                    timeoutMs,
                    maxResultBytes,
                    enforceGeneration
                )

                if timeoutMs > 0L {
                    // Arm the TimeProvider timer synchronously BEFORE returning to the reader loop so
                    // any subsequent 'ping' frame is guaranteed to observe the armed timer.
                    try {
                        let pendingQuery = dbHost.BeginQueuedQuery(sql, bindings, timeoutMs, clock, ct, enforceGeneration)
                        item.PendingQuery = pendingQuery
                        let reg = pendingQuery.WaitCancellationToken.Register(() -> OnQueuedQuerySignaled(item, dbQueue, outboundWriter, ct))
                        item.SetTimeoutRegistration(reg)
                    } catch (Exception) {
                        item.Dispose()
                        dbQueue.ReleaseSlot(false)
                        rethrow
                    }
                }

                let _ = dbQueue.EnqueueReserved(item)
                return
            }

            if method == "yaml.parse" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let yamlText = RequireStringParam(paramsObj, "yaml")
                if let id = reqId {
                    let parsed = YamlNodeReader.ParseForReply(yamlText, maxOutboundBodyBytes)
                    outboundWriter.WriteFromReader(EncodeYamlReply(id, parsed))
                } else {
                    let _ = YamlNodeReader.Parse(yamlText)
                }
                return
            }

            if let id = reqId {
                EnqueueReaderReply(
                    outboundWriter,
                    id,
                    BuildErrorPayload(id, MethodNotFoundCode, "Method not found: '$method'.", nil, nil, nil, nil, nil)
                )
            }
        } catch (OutboundQueueFullException) {
            rethrow
        } catch (ex InvalidRpcParamsException) {
            if !isNotification {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil)
                )
            }
        } catch (ex SqliteOperationException) {
            if !isNotification {
                let errCode = if ex.Interrupted { SqliteInterruptedCode } else { SqliteErrorCode }
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(
                        idRawJson,
                        errCode,
                        ex.Message,
                        ex.GetType().FullName,
                        ex.SqliteErrorCode,
                        ex.SqliteExtendedErrorCode,
                        ex.Interrupted,
                        nil
                    )
                )
            }
        } catch (ex ResponseSizeLimitExceededException) {
            if !isNotification {
                outboundWriter.WriteFromReader(EncodeBoundedFallbackError(idRawJson, InternalErrorCode, ex.Message))
            }
        } catch (ex YamlParseException) {
            if !isNotification {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, YamlParseErrorCode, ex.Message, ex.GetType().FullName, nil, nil, nil, ex.Line)
                )
            }
        } catch (ex JsonException) {
            if !isNotification {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil)
                )
            }
        } catch (ex OperationCanceledException) {
            if !isNotification && !ct.IsCancellationRequested {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InternalErrorCode, "${ex.GetType().Name}: ${ex.Message}", ex.GetType().FullName, nil, nil, nil, nil)
                )
            }
        } catch (ex Exception) {
            if !isNotification {
                EnqueueReaderReply(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InternalErrorCode, "${ex.GetType().Name}: ${ex.Message}", ex.GetType().FullName, nil, nil, nil, nil)
                )
            }
        }
    }

    private func ComputeMaxResultJsonBytes(idRawJson string?) int32 {
        let idBytes = if let raw = idRawJson { Encoding.UTF8.GetByteCount(raw) } else { 4 }
        // Envelope: {"jsonrpc":"2.0","id":<id>,"result":<result>} => 33 fixed ASCII bytes + id bytes.
        let remaining = maxOutboundBodyBytes - (33 + idBytes)
        return if remaining > 64 { remaining } else { 64 }
    }

    private func OnQueuedQuerySignaled(
        item DbWorkItem,
        dbQueue DbWorkQueue,
        outboundWriter OutboundReplyQueue,
        connectionCt CancellationToken
    ) {
        let pending = item.PendingQuery
        if pending == nil || !pending.WasTimedOut {
            return
        }
        // Track completion before claiming the item from dbQueue so clean-EOF drain cannot
        // observe an empty dbQueue before this timeout completion task is registered.
        let completionTcs = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        TrackInflightTask(completionTcs.Task)
        if !dbQueue.TryClaimQueuedForTimeout(item) {
            let _ = completionTcs.TrySetResult(false)
            return
        }
        let _ = Task.Run(async () -> {
            try {
                await CompleteQueuedTimeoutAsync(item, dbQueue, outboundWriter, connectionCt)
            } finally {
                let _ = completionTcs.TrySetResult(true)
            }
        })
    }

    private async func CompleteQueuedTimeoutAsync(
        item DbWorkItem,
        dbQueue DbWorkQueue,
        outboundWriter OutboundReplyQueue,
        connectionCt CancellationToken
    ) Task {
        try {
            item.Dispose()
            if let id = item.RequestId {
                if !connectionCt.IsCancellationRequested {
                    let payload = BuildErrorPayload(
                        id,
                        SqliteInterruptedCode,
                        "SQLite query timed out while waiting for the database connection lock.",
                        typeof(SqliteOperationException).FullName,
                        SqliteDatabaseHost.SqliteInterruptCode,
                        SqliteDatabaseHost.SqliteInterruptCode,
                        true,
                        nil
                    )
                    try {
                        await EnqueueReplyAsync(outboundWriter, id, payload, connectionCt)
                    } catch (Exception) { }
                }
            }
        } finally {
            dbQueue.ReleaseSlot(false)
        }
    }

    private async func RunDbExecutorLoopAsync(
        dbQueue DbWorkQueue,
        outboundWriter OutboundReplyQueue,
        connectionCt CancellationToken
    ) Task {
        while true {
            let nextItem = await dbQueue.DequeueAsync(connectionCt)
            if nextItem == nil {
                break
            }
            await ExecuteDbWorkItemAsync(nextItem, dbQueue, outboundWriter, connectionCt)
        }
    }

    private async func ExecuteDbWorkItemAsync(
        item DbWorkItem,
        dbQueue DbWorkQueue,
        outboundWriter OutboundReplyQueue,
        connectionCt CancellationToken
    ) Task {
        let isOpen = item.Kind == DbWorkKind.Open
        let reqId = item.RequestId
        var reply ([]uint8)? = nil
        try {
            try {
                if item.Kind == DbWorkKind.Open {
                    let opened = await dbHost.OpenAsync(item.Path, connectionCt)
                    if let id = reqId {
                        let bytes = JsonSerializer.SerializeToUtf8Bytes(opened, SpikeS11JsonContext.Relaxed.DbOpenResult)
                        reply = BuildRawResultPayload(id, bytes)
                    }
                } else if item.Kind == DbWorkKind.Exec {
                    let execRes = await dbHost.ExecAsync(item.Sql, item.Parameters, connectionCt)
                    if let id = reqId {
                        let bytes = JsonSerializer.SerializeToUtf8Bytes(execRes, SpikeS11JsonContext.Relaxed.DbExecResult)
                        reply = BuildRawResultPayload(id, bytes)
                    }
                } else {
                    let onStart Action? = if emitClockHookMarkers && item.TimeoutMs > 0L {
                        let markerId = reqId ?? "notification"
                        () -> {
                            Console.Error.WriteLine("TEST_HOOK_QUERY_EXECUTING=$markerId")
                            Console.Error.Flush()
                        }
                    } else {
                        nil
                    }
                    var sawLockWait = false
                    let onLockWait Action? = if emitClockHookMarkers && item.TimeoutMs > 0L {
                        let markerId = reqId ?? "notification"
                        () -> {
                            if !sawLockWait {
                                sawLockWait = true
                                Console.Error.WriteLine("TEST_HOOK_QUERY_LOCK_WAIT=$markerId")
                                Console.Error.Flush()
                            }
                        }
                    } else {
                        nil
                    }

                    let pendingQuery = item.PendingQuery ?? dbHost.BeginQueuedQuery(
                        item.Sql,
                        item.Parameters,
                        0L,
                        clock,
                        connectionCt,
                        item.EnforceGeneration
                    )
                    item.PendingQuery = pendingQuery
                    let onNativeStep Action? = if emitClockHookMarkers && item.TimeoutMs > 0L {
                        let markerId = reqId ?? "notification"
                        () -> {
                            if pauseAtNativeStep {
                                PauseUntilCancellationAtNativeStep(pendingQuery, markerId)
                            } else if sawLockWait && pendingQuery.StopRequested {
                                Console.Error.WriteLine("TEST_HOOK_QUERY_RETRIED_AFTER_CANCELLATION=$markerId")
                                Console.Error.Flush()
                            }
                        }
                    } else {
                        nil
                    }
                    let queryBytes = await dbHost.ExecuteQueryToJsonUtf8Async(
                        pendingQuery, item.MaxResultBytes, onStart, onLockWait, onNativeStep
                    )
                    if let id = reqId {
                        reply = BuildRawResultPayload(id, queryBytes)
                    }
                }
            } catch (ex InvalidRpcParamsException) {
                if let id = reqId {
                    reply = BuildErrorPayload(id, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil)
                }
            } catch (ex SqliteOperationException) {
                if let id = reqId {
                    if !connectionCt.IsCancellationRequested {
                        let errCode = if ex.Interrupted { SqliteInterruptedCode } else { SqliteErrorCode }
                        reply = BuildErrorPayload(
                            id,
                            errCode,
                            ex.Message,
                            ex.GetType().FullName,
                            ex.SqliteErrorCode,
                            ex.SqliteExtendedErrorCode,
                            ex.Interrupted,
                            nil
                        )
                    }
                }
            } catch (ex ResponseSizeLimitExceededException) {
                if let id = reqId {
                    reply = BuildErrorPayload(id, InternalErrorCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil)
                }
            } catch (ex OperationCanceledException) {
                if let id = reqId {
                    if !connectionCt.IsCancellationRequested {
                        reply = BuildErrorPayload(
                            id,
                            InternalErrorCode,
                            "${ex.GetType().Name}: ${ex.Message}",
                            ex.GetType().FullName,
                            nil,
                            nil,
                            nil,
                            nil
                        )
                    }
                }
            } catch (ex Exception) {
                if let id = reqId {
                    if !connectionCt.IsCancellationRequested {
                        reply = BuildErrorPayload(
                            id,
                            InternalErrorCode,
                            "${ex.GetType().Name}: ${ex.Message}",
                            ex.GetType().FullName,
                            nil,
                            nil,
                            nil,
                            nil
                        )
                    }
                }
            } finally {
                item.Dispose()
            }

            if let id = reqId, let payload = reply {
                if !connectionCt.IsCancellationRequested {
                    try {
                        await EnqueueReplyAsync(outboundWriter, id, payload, connectionCt)
                    } catch (Exception) { }
                }
            }
        } finally {
            dbQueue.ReleaseSlot(isOpen)
        }
    }

    private func PauseUntilCancellationAtNativeStep(pending PendingDbQuery, markerId string) {
        // Isolate the native callbacks from the interrupt signal and its periodic nudge.
        if !pending.TryBindHandle(nil) {
            return
        }
        Console.Error.WriteLine("TEST_HOOK_QUERY_NATIVE_STEP=$markerId")
        Console.Error.Flush()
        if !pending.WaitCancellationToken.WaitHandle.WaitOne(TimeSpan.FromSeconds(15)) {
            throw TimeoutException("Test clock did not cancel the query at native step entry.")
        }
    }

    private func ObserveAbandonedTask(task Task) {
        let _ = task.ContinueWith(
            (t) -> { let _ = t.Exception },
            CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default
        )
    }

    private async func EnqueueReplyAsync(
        outboundWriter OutboundReplyQueue,
        idRawJson string?,
        replyPayload []uint8,
        ct CancellationToken
    ) Task {
        await outboundWriter.WriteAsync(EncodeReply(idRawJson, replyPayload), ct)
    }

    private func EnqueueReaderReply(outboundWriter OutboundReplyQueue, idRawJson string?, replyPayload []uint8) {
        outboundWriter.WriteFromReader(EncodeReply(idRawJson, replyPayload))
    }

    private func EncodeReply(idRawJson string?, replyPayload []uint8) []uint8 {
        var encodedFrame ([]uint8)? = nil
        if !ContentLengthFramer.TryEncodeFrame(replyPayload, maxOutboundBodyBytes, out encodedFrame, out let sizeErr) {
            encodedFrame = EncodeBoundedFallbackError(
                idRawJson,
                InternalErrorCode,
                sizeErr ?? "Serialized response body exceeds maximum frame size."
            )
        }
        return encodedFrame!!
    }

    private func EncodeBoundedFallbackError(
        idRawJson string?,
        code int32,
        message string
    ) []uint8 {
        if idRawJson != nil {
            let withId = BuildErrorPayload(idRawJson, code, message, nil, nil, nil, nil, nil)
            if ContentLengthFramer.TryEncodeFrame(withId, maxOutboundBodyBytes, out let frameWithId, out _) {
                return frameWithId!!
            }
        }

        let withNullId = BuildErrorPayload(nil, code, message, nil, nil, nil, nil, nil)
        if ContentLengthFramer.TryEncodeFrame(withNullId, maxOutboundBodyBytes, out let frameWithNullId, out _) {
            return frameWithNullId!!
        }

        let shortFallback = BuildErrorPayload(nil, code, "Response exceeds maximum frame size.", nil, nil, nil, nil, nil)
        if ContentLengthFramer.TryEncodeFrame(shortFallback, maxOutboundBodyBytes, out let shortFrame, out _) {
            return shortFrame!!
        }

        let minimalFallback = BuildErrorPayload(nil, code, "", nil, nil, nil, nil, nil)
        if ContentLengthFramer.TryEncodeFrame(minimalFallback, maxOutboundBodyBytes, out let minimalFrame, out _) {
            return minimalFrame!!
        }

        throw InvalidOperationException(
            "Configured maxOutboundBodyBytes ($maxOutboundBodyBytes) cannot fit even a minimal JSON-RPC error frame."
        )
    }

    private func TrackInflightTask(task Task) {
        lock inflightGate {
            inflightTasks.Add(task)
        }
        let _ = task.ContinueWith(
            (t) -> {
                lock inflightGate {
                    let _ = inflightTasks.Remove(t)
                }
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default
        )
    }

    private func SnapshotInflightTasks() []Task {
        lock inflightGate {
            return inflightTasks.ToArray()
        }
    }

    private func RequireParamsObject(hasParams bool, paramsProp JsonElement, method string) JsonElement {
        if !hasParams || paramsProp.ValueKind != JsonValueKind.Object {
            throw InvalidRpcParamsException("Method '$method' requires a JSON object in 'params'.")
        }
        return paramsProp
    }

    private func RequireStringParam(paramsObj JsonElement, name string) string {
        if !paramsObj.TryGetProperty(name, out let prop) || prop.ValueKind != JsonValueKind.String {
            throw InvalidRpcParamsException("Parameter '$name' is required and must be a JSON string.")
        }
        return prop.GetString() ?? ""
    }

    private func OptionalInt64Param(paramsObj JsonElement, name string, defaultValue int64) int64 {
        if !paramsObj.TryGetProperty(name, out let prop) || prop.ValueKind == JsonValueKind.Null {
            return defaultValue
        }
        if prop.ValueKind != JsonValueKind.Number || !prop.TryGetInt64(out let value) {
            throw InvalidRpcParamsException("Parameter '$name' must be a 64-bit integer.")
        }
        return value
    }

    private func BuildRawResultPayload(idRawJson string, resultRawUtf8 []uint8) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, writerOptions)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        writer.WriteRawValue(idRawJson, true)
        writer.WritePropertyName("result")
        writer.WriteRawValue(ReadOnlySpan[uint8](resultRawUtf8), true)
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private func EncodeYamlReply(idRawJson string, result YamlParseResult) []uint8 {
        let body = BoundedBufferWriter(maxOutboundBodyBytes)
        using let writer = Utf8JsonWriter(body, writerOptions)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        writer.WriteRawValue(idRawJson, true)
        writer.WritePropertyName("result")
        JsonSerializer.Serialize(writer, result, SpikeS11JsonContext.Relaxed.YamlParseResult)
        writer.WriteEndObject()
        writer.Flush()
        return ContentLengthFramer.EncodeFrame(body.WrittenSpan())
    }

    private func BuildErrorPayload(
        idRawJson string?,
        code int32,
        message string,
        exceptionType string?,
        sqliteErrorCode int32?,
        sqliteExtendedErrorCode int32?,
        interrupted bool?,
        yamlLine int32?
    ) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, writerOptions)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        if let raw = idRawJson {
            writer.WriteRawValue(raw, true)
        } else {
            writer.WriteNullValue()
        }
        writer.WritePropertyName("error")
        writer.WriteStartObject()
        writer.WriteNumber("code", code)
        writer.WriteString("message", message)

        let hasData = exceptionType != nil ||
                      sqliteErrorCode != nil ||
                      sqliteExtendedErrorCode != nil ||
                      interrupted != nil ||
                      yamlLine != nil
        if hasData {
            writer.WritePropertyName("data")
            writer.WriteStartObject()
            if let exType = exceptionType {
                writer.WriteString("exceptionType", exType)
            }
            if sqliteErrorCode != nil {
                writer.WriteNumber("sqliteErrorCode", sqliteErrorCode.Value)
            }
            if sqliteExtendedErrorCode != nil {
                writer.WriteNumber("sqliteExtendedErrorCode", sqliteExtendedErrorCode.Value)
            }
            if interrupted != nil {
                writer.WriteBoolean("interrupted", interrupted.Value)
            }
            if yamlLine != nil {
                writer.WriteNumber("line", yamlLine.Value)
            }
            writer.WriteEndObject()
        }

        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return ms.ToArray()
    }

    private async func RunOutboundWriterLoopAsync(
        outputStream Stream,
        outbound OutboundReplyQueue,
        connectionCts CancellationTokenSource,
        writerFaultTcs TaskCompletionSource[Exception],
        writerAbortToken CancellationToken
    ) Task {
        let reader = outbound.Reader
        try {
            while await reader.WaitToReadAsync(writerAbortToken) {
                while !writerAbortToken.IsCancellationRequested && reader.TryRead(out let frame) {
                    try {
                        await outputStream.WriteAsync(ReadOnlyMemory[uint8](frame), writerAbortToken)
                    } finally {
                        outbound.Release(frame.Length)
                    }
                }
                if writerAbortToken.IsCancellationRequested {
                    break
                }
                await outputStream.FlushAsync(writerAbortToken)
            }
        } catch (ex OperationCanceledException) {
            if !writerAbortToken.IsCancellationRequested {
                outbound.Complete(ex)
                let _ = writerFaultTcs.TrySetResult(ex)
                try {
                    connectionCts.Cancel()
                } catch (ObjectDisposedException) { }
                rethrow
            }
        } catch (ex Exception) {
            outbound.Complete(ex)
            let _ = writerFaultTcs.TrySetResult(ex)
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }
            rethrow
        } finally {
            outbound.Complete()
            outbound.DiscardQueuedFrames()
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        dbHost.Dispose()
    }
}

internal class OutboundQueueFullException : Exception {
    public init(message string) : base(message) { }
}

internal class OutboundReplyQueue {
    private let channel Channel[[]uint8]
    private let maxReplies int32
    private let maxBytes int32
    private let onOverload Action[Exception]
    private var reservedBytes int32 = 0

    public init(maxReplies int32, maxBytes int32, onOverload Action[Exception]) {
        this.maxReplies = maxReplies
        this.maxBytes = maxBytes
        this.onOverload = onOverload
        channel = Channel.CreateBounded[[]uint8](maxReplies)
    }

    public prop Reader ChannelReader[[]uint8] -> channel.Reader

    public func WriteFromReader(frame []uint8) {
        Reserve(frame.Length)
        // Never block stdin framing or control messages on stalled stdout.
        if !channel.Writer.TryWrite(frame) {
            Release(frame.Length)
            throw FailOverload("Outbound reply queue limit ($maxReplies) exceeded.")
        }
    }

    public async func WriteAsync(frame []uint8, ct CancellationToken) Task {
        ct.ThrowIfCancellationRequested()
        Reserve(frame.Length)
        var handedOff = false
        try {
            await channel.Writer.WriteAsync(frame, ct)
            handedOff = true
        } finally {
            if !handedOff {
                Release(frame.Length)
            }
        }
    }

    public func Complete(error Exception? = nil) {
        let _ = channel.Writer.TryComplete(error)
    }

    public func DiscardQueuedFrames() {
        while channel.Reader.TryRead(out let frame) {
            Release(frame.Length)
        }
    }

    public func Release(bytes int32) {
        let _ = Interlocked.Add(ref reservedBytes, -bytes)
    }

    private func Reserve(bytes int32) {
        for {
            let current = Volatile.Read(in reservedBytes)
            if bytes > maxBytes - current {
                throw FailOverload("Outbound reply byte budget ($maxBytes bytes) exceeded.")
            }
            if Interlocked.CompareExchange(ref reservedBytes, current + bytes, current) == current {
                return
            }
        }
    }

    private func FailOverload(message string) OutboundQueueFullException {
        let ex = OutboundQueueFullException(message)
        onOverload.Invoke(ex)
        Complete()
        return ex
    }
}

internal class BoundedBufferWriter : IBufferWriter[uint8] {
    private let maxBytes int32
    private var buffer []uint8 = Array.Empty[uint8]()
    private var written int32 = 0

    public init(maxBytes int32) {
        this.maxBytes = maxBytes
    }

    public func WrittenSpan() ReadOnlySpan[uint8] -> ReadOnlySpan[uint8](buffer, 0, written)

    public func Advance(count int32) {
        if count > maxBytes - written {
            throw ResponseSizeLimitExceededException.ForYaml(maxBytes)
        }
        written += count
    }

    public func GetMemory(sizeHint int32) Memory[uint8] {
        EnsureCapacity(sizeHint)
        return Memory[uint8](buffer, written, buffer.Length - written)
    }

    public func GetSpan(sizeHint int32) Span[uint8] {
        EnsureCapacity(sizeHint)
        return Span[uint8](buffer, written, buffer.Length - written)
    }

    private func EnsureCapacity(sizeHint int32) {
        let remaining = maxBytes - written
        // Utf8JsonWriter requests 4 KiB growth blocks and can reserve up to 3 bytes
        // per UTF-16 code unit. Bound the reservation separately from bytes committed.
        let requested = Math.Max(1, sizeHint)
        if remaining == 0 || requested > Math.Max(4096, 3 * remaining + 16) {
            throw ResponseSizeLimitExceededException.ForYaml(maxBytes)
        }
        if requested > buffer.Length - written {
            let capacity = Math.Max(written + requested, Math.Min(maxBytes, buffer.Length * 2))
            Array.Resize[uint8](ref buffer, capacity)
        }
    }
}

internal enum DbWorkKind {
    Open,
    Exec,
    Query
}

internal shared class DbWorkState {
    public const PendingEnqueue int32 = 0
    public const Queued int32 = 1
    public const Dequeued int32 = 2
    public const TimedOut int32 = 3
    public const Aborted int32 = 4
}

internal class DbWorkItem : IDisposable {
    private let disposeGate object = Object()
    private var disposed bool = false
    private var timeoutReg CancellationTokenRegistration? = nil

    public prop Kind DbWorkKind
    public prop RequestId string?
    public prop Path string
    public prop Sql string
    public var Parameters []DbParameterBinding
    public prop TimeoutMs int64
    public prop MaxResultBytes int32
    public prop EnforceGeneration bool
    public var PendingQuery PendingDbQuery? = nil
    public var State int32 = DbWorkState.PendingEnqueue
    public var QueueNode LinkedListNode[DbWorkItem]? = nil

    public init(
        kind DbWorkKind,
        requestId string?,
        path string,
        sql string,
        parameters []DbParameterBinding,
        timeoutMs int64,
        maxResultBytes int32,
        enforceGeneration bool
    ) {
        Kind = kind
        RequestId = requestId
        Path = path
        Sql = sql
        Parameters = parameters
        TimeoutMs = timeoutMs
        MaxResultBytes = maxResultBytes
        EnforceGeneration = enforceGeneration
    }

    public func SetTimeoutRegistration(reg CancellationTokenRegistration) {
        var disposeNow = false
        lock disposeGate {
            if disposed {
                disposeNow = true
            } else {
                timeoutReg = reg
            }
        }
        if disposeNow {
            try {
                reg.Dispose()
            } catch (Exception) { }
        }
    }

    public func Dispose() {
        var regToDispose CancellationTokenRegistration? = nil
        var queryToDispose PendingDbQuery? = nil
        lock disposeGate {
            if disposed {
                return
            }
            disposed = true
            regToDispose = timeoutReg
            timeoutReg = nil
            queryToDispose = PendingQuery
            PendingQuery = nil
            Parameters = Array.Empty[DbParameterBinding]()
        }
        if regToDispose != nil {
            try {
                regToDispose.Value.Dispose()
            } catch (Exception) { }
        }
        if let q = queryToDispose {
            try {
                q.Dispose()
            } catch (Exception) { }
        }
    }
}

internal class DbWorkQueue : IDisposable {
    private let maxPending int32
    private let gate object = Object()
    private let items LinkedList[DbWorkItem] = LinkedList[DbWorkItem]()
    private var parkedWorker TaskCompletionSource[bool]? = nil
    private var activeAndQueued int32 = 0
    private var queuedOpenCount int32 = 0
    private var completed bool = false
    private var aborted bool = false
    private var disposed int32 = 0

    public init(maxPending int32) {
        this.maxPending = maxPending
    }

    public func TryReserveSlot(isOpen bool, out hasPrecedingOpen bool) bool {
        lock gate {
            if completed || aborted || activeAndQueued >= maxPending {
                hasPrecedingOpen = false
                return false
            }
            hasPrecedingOpen = queuedOpenCount > 0
            activeAndQueued += 1
            if isOpen {
                queuedOpenCount += 1
            }
            return true
        }
    }

    public func ReleaseSlot(isOpen bool) {
        lock gate {
            if activeAndQueued > 0 {
                activeAndQueued -= 1
            }
            if isOpen && queuedOpenCount > 0 {
                queuedOpenCount -= 1
            }
        }
    }

    public func EnqueueReserved(item DbWorkItem) bool {
        var disposeItem = false
        var accepted = false
        lock gate {
            if aborted {
                if item.State == DbWorkState.PendingEnqueue {
                    item.State = DbWorkState.Aborted
                    if activeAndQueued > 0 {
                        activeAndQueued -= 1
                    }
                    if item.Kind == DbWorkKind.Open && queuedOpenCount > 0 {
                        queuedOpenCount -= 1
                    }
                    disposeItem = true
                }
                accepted = false
            } else if item.State == DbWorkState.TimedOut {
                // Timer already fired before enqueue completed; timeout handler owns disposal & slot release.
                accepted = true
            } else {
                item.State = DbWorkState.Queued
                item.QueueNode = items.AddLast(item)
                WakeWorkerLocked()
                accepted = true
            }
        }
        if disposeItem {
            item.Dispose()
        }
        return accepted
    }

    public func TryClaimQueuedForTimeout(item DbWorkItem) bool {
        lock gate {
            if aborted {
                return false
            }
            if item.State == DbWorkState.PendingEnqueue {
                item.State = DbWorkState.TimedOut
                return true
            }
            if item.State == DbWorkState.Queued {
                item.State = DbWorkState.TimedOut
                if let node = item.QueueNode {
                    items.Remove(node)
                    item.QueueNode = nil
                }
                return true
            }
            return false
        }
    }

    public async func DequeueAsync(ct CancellationToken) Task[DbWorkItem?] {
        while true {
            var wakeup Task[bool]
            lock gate {
                if aborted {
                    return nil
                }
                if let first = items.First {
                    items.RemoveFirst()
                    let candidate = first.Value
                    candidate.QueueNode = nil
                    candidate.State = DbWorkState.Dequeued
                    return candidate
                }
                if completed {
                    return nil
                }
                // Register only when empty, under the same lock as enqueue and shutdown.
                let waiter = parkedWorker ?? TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
                parkedWorker = waiter
                wakeup = waiter.Task
            }
            try {
                let _ = await wakeup.WaitAsync(ct)
            } catch (OperationCanceledException) {
                return nil
            }
        }
    }

    private func WakeWorkerLocked() {
        if let waiter = parkedWorker {
            parkedWorker = nil
            let _ = waiter.TrySetResult(true)
        }
    }

    public func CompleteClean() {
        lock gate {
            if !completed {
                completed = true
                WakeWorkerLocked()
            }
        }
    }

    public func AbortAndDrain() {
        let drained = List[DbWorkItem]()
        lock gate {
            aborted = true
            completed = true
            while let first = items.First {
                items.RemoveFirst()
                let item = first.Value
                item.QueueNode = nil
                item.State = DbWorkState.Aborted
                if activeAndQueued > 0 {
                    activeAndQueued -= 1
                }
                if item.Kind == DbWorkKind.Open && queuedOpenCount > 0 {
                    queuedOpenCount -= 1
                }
                drained.Add(item)
            }
            WakeWorkerLocked()
        }
        for item in drained {
            item.Dispose()
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        AbortAndDrain()
    }
}
