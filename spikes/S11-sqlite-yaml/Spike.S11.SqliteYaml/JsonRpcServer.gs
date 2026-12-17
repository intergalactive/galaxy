package Spike.S11.SqliteYaml

import System
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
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
    public const YamlParseErrorCode int32 = -32020

    // Worst-case JSON envelope overhead for a bounded -32603 frame-size error excluding the raw "id" token:
    // {"jsonrpc":"2.0","id":<id>,"error":{"code":-32603,"message":"Outbound frame body (2147483647 bytes) exceeds maximum body size (2147483647 bytes)."}}
    private const BoundedErrorEnvelopeOverheadBytes int32 = 144
    public const MinOutboundBodyBytes int32 = 160

    private let input Stream
    private let output Stream
    private let clock TimeProvider
    private let dbHost SqliteDatabaseHost
    private let emitClockHookMarkers bool
    private let maxOutboundBodyBytes int32
    private let maxAdmittedIdBytes int32
    private let writerOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }
    private let inflightGate object = Object()
    private let inflightTasks List[Task] = List[Task]()
    private var disposed int32 = 0

    public init(input Stream, output Stream, clock TimeProvider, dbHost SqliteDatabaseHost) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        ArgumentNullException.ThrowIfNull(clock)
        ArgumentNullException.ThrowIfNull(dbHost)
        this.input = input
        this.output = output
        this.clock = clock
        this.dbHost = dbHost
        this.emitClockHookMarkers = false
        this.maxOutboundBodyBytes = ContentLengthFramer.MaxBodyBytes
        this.maxAdmittedIdBytes = ContentLengthFramer.MaxBodyBytes - BoundedErrorEnvelopeOverheadBytes
    }

    public init(
        input Stream,
        output Stream,
        clock TimeProvider,
        dbHost SqliteDatabaseHost,
        emitClockHookMarkers bool
    ) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        ArgumentNullException.ThrowIfNull(clock)
        ArgumentNullException.ThrowIfNull(dbHost)
        this.input = input
        this.output = output
        this.clock = clock
        this.dbHost = dbHost
        this.emitClockHookMarkers = emitClockHookMarkers
        this.maxOutboundBodyBytes = ContentLengthFramer.MaxBodyBytes
        this.maxAdmittedIdBytes = ContentLengthFramer.MaxBodyBytes - BoundedErrorEnvelopeOverheadBytes
    }

    public init(
        input Stream,
        output Stream,
        clock TimeProvider,
        dbHost SqliteDatabaseHost,
        emitClockHookMarkers bool,
        maxOutboundBodyBytes int32
    ) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        ArgumentNullException.ThrowIfNull(clock)
        ArgumentNullException.ThrowIfNull(dbHost)
        if maxOutboundBodyBytes < MinOutboundBodyBytes || maxOutboundBodyBytes > ContentLengthFramer.MaxBodyBytes {
            throw ArgumentOutOfRangeException("maxOutboundBodyBytes")
        }
        this.input = input
        this.output = output
        this.clock = clock
        this.dbHost = dbHost
        this.emitClockHookMarkers = emitClockHookMarkers
        this.maxOutboundBodyBytes = maxOutboundBodyBytes
        this.maxAdmittedIdBytes = maxOutboundBodyBytes - BoundedErrorEnvelopeOverheadBytes
    }

    public async func RunAsync(cancellationToken CancellationToken) Task[int32] {
        let channelOptions = BoundedChannelOptions(256)
        channelOptions.SingleReader = true
        channelOptions.SingleWriter = false
        channelOptions.FullMode = BoundedChannelFullMode.Wait
        let outbound = Channel.CreateBounded[[]uint8](channelOptions)

        using let connectionCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
        let writerFaultTcs = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let pipeReader = PipeReader.Create(input)

        let writerTask = Task.Factory.StartNew(
            () -> RunOutboundWriterLoop(output, outbound.Reader, outbound.Writer, connectionCts, writerFaultTcs),
            CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach,
            TaskScheduler.Default
        )

        var protocolFailed = false
        var writerFailed = false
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
                    let _ = readTask.ContinueWith(
                        (t) -> { let _ = t.Exception },
                        CancellationToken.None,
                        TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
                        TaskScheduler.Default
                    )
                    break
                }

                let readResult = await readTask
                readInFlight = false
                var buffer = readResult.Buffer

                while true {
                    let outcome = ContentLengthFramer.TryReadFrame(buffer)
                    if outcome.Status == FrameReadStatus.FrameReady {
                        buffer = outcome.Remaining
                        await DispatchFrameAsync(outcome.Payload!!, outbound.Writer, connectionCts.Token)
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
        } finally {
            if !readInFlight {
                try {
                    await pipeReader.CompleteAsync()
                } catch (Exception) { }
            }

            let pending = SnapshotInflightTasks()
            if writerFailed || protocolFailed || cancellationToken.IsCancellationRequested {
                // Broken stdout / fatal framing error / abort: cancel connectionCts FIRST so active SQLite queries receive
                // sqlite3_interrupt and queued workers abort immediately without delaying exit.
                try {
                    connectionCts.Cancel()
                } catch (ObjectDisposedException) { }
                let _ = outbound.Writer.TryComplete()
                if pending.Length > 0 {
                    try {
                        await Task.WhenAll(pending)
                    } catch (Exception) { }
                }
            } else {
                // Clean stdin EOF: drain in-flight workers so their replies flush before closing stdout.
                if pending.Length > 0 {
                    try {
                        await Task.WhenAll(pending)
                    } catch (Exception) { }
                }
                try {
                    connectionCts.Cancel()
                } catch (ObjectDisposedException) { }
                let _ = outbound.Writer.TryComplete()
            }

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

    private async func DispatchFrameAsync(
        payload []uint8,
        outboundWriter ChannelWriter[[]uint8],
        ct CancellationToken
    ) Task {
        var doc JsonDocument? = nil
        try {
            doc = JsonDocument.Parse(ReadOnlyMemory[uint8](payload))
        } catch (ex JsonException) {
            await EnqueueReplyAsync(
                outboundWriter,
                nil,
                BuildErrorPayload(nil, ParseErrorCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil),
                ct
            )
            return
        }

        using let parsedDoc = doc
        var idRawJson string? = nil
        var isNotification = false
        try {
            let root = parsedDoc.RootElement
            if root.ValueKind != JsonValueKind.Object {
                await EnqueueReplyAsync(
                    outboundWriter,
                    nil,
                    BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC message must be a JSON object.", nil, nil, nil, nil, nil),
                    ct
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
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "JSON-RPC request must include \"jsonrpc\":\"2.0\".", nil, nil, nil, nil, nil),
                    ct
                )
                return
            }

            if !root.TryGetProperty("method", out let methodProp) || methodProp.ValueKind != JsonValueKind.String {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "Missing or non-string 'method' property.", nil, nil, nil, nil, nil),
                    ct
                )
                return
            }
            let method = methodProp.GetString() ?? ""
            if method.Length == 0 {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "JSON-RPC 'method' property must be non-empty.", nil, nil, nil, nil, nil),
                    ct
                )
                return
            }

            if invalidId {
                await EnqueueReplyAsync(
                    outboundWriter,
                    nil,
                    BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC 'id' must be a string, number, or null.", nil, nil, nil, nil, nil),
                    ct
                )
                return
            }

            if oversizedId {
                await EnqueueReplyAsync(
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
                    ),
                    ct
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
                    await EnqueueReplyAsync(outboundWriter, id, BuildRawResultPayload(id, bytes), ct)
                }
                return
            }

            if method == "db.open" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let path = RequireStringParam(paramsObj, "path")
                let opened = await dbHost.OpenAsync(path, ct)
                if let id = reqId {
                    let bytes = JsonSerializer.SerializeToUtf8Bytes(opened, SpikeS11JsonContext.Relaxed.DbOpenResult)
                    await EnqueueReplyAsync(outboundWriter, id, BuildRawResultPayload(id, bytes), ct)
                }
                return
            }

            if method == "db.exec" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let sql = RequireStringParam(paramsObj, "sql")
                let bindings = SqliteDatabaseHost.ParseParameters(paramsObj)
                let execRes = await dbHost.ExecAsync(sql, bindings, ct)
                if let id = reqId {
                    let bytes = JsonSerializer.SerializeToUtf8Bytes(execRes, SpikeS11JsonContext.Relaxed.DbExecResult)
                    await EnqueueReplyAsync(outboundWriter, id, BuildRawResultPayload(id, bytes), ct)
                }
                return
            }

            if method == "db.query" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let sql = RequireStringParam(paramsObj, "sql")
                let bindings = SqliteDatabaseHost.ParseParameters(paramsObj)
                let timeoutMs = OptionalInt64Param(paramsObj, "timeoutMs", 0L)
                let maxResultBytes = ComputeMaxResultJsonBytes(reqId)

                // Phase 1 runs synchronously BEFORE returning to the reader loop so the TimeProvider
                // timer is guaranteed to be registered before any subsequent 'ping' frame is processed.
                let pendingQuery = dbHost.BeginQuery(sql, bindings, timeoutMs, clock, ct)
                if timeoutMs > 0L {
                    let worker = Task.Run(async () -> await RunQueryWorkerAsync(reqId, pendingQuery, maxResultBytes, outboundWriter, ct))
                    TrackInflightTask(worker)
                    return
                }

                let queryBytes = await dbHost.ExecuteQueryToJsonUtf8Async(pendingQuery, maxResultBytes, nil)
                if let id = reqId {
                    await EnqueueReplyAsync(outboundWriter, id, BuildRawResultPayload(id, queryBytes), ct)
                }
                return
            }

            if method == "yaml.parse" {
                let paramsObj = RequireParamsObject(hasParams, paramsProp, method)
                let yamlText = RequireStringParam(paramsObj, "yaml")
                let parsed = YamlNodeReader.Parse(yamlText)
                if let id = reqId {
                    let bytes = JsonSerializer.SerializeToUtf8Bytes(parsed, SpikeS11JsonContext.Relaxed.YamlParseResult)
                    await EnqueueReplyAsync(outboundWriter, id, BuildRawResultPayload(id, bytes), ct)
                }
                return
            }

            if let id = reqId {
                await EnqueueReplyAsync(
                    outboundWriter,
                    id,
                    BuildErrorPayload(id, MethodNotFoundCode, "Method not found: '$method'.", nil, nil, nil, nil, nil),
                    ct
                )
            }
        } catch (ex InvalidRpcParamsException) {
            if !isNotification {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil),
                    ct
                )
            }
        } catch (ex SqliteOperationException) {
            if !isNotification {
                let errCode = if ex.Interrupted { SqliteInterruptedCode } else { SqliteErrorCode }
                await EnqueueReplyAsync(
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
                    ),
                    ct
                )
            }
        } catch (ex ResponseSizeLimitExceededException) {
            if !isNotification {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InternalErrorCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil),
                    ct
                )
            }
        } catch (ex YamlParseException) {
            if !isNotification {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, YamlParseErrorCode, ex.Message, ex.GetType().FullName, nil, nil, nil, ex.Line),
                    ct
                )
            }
        } catch (ex JsonException) {
            if !isNotification {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil),
                    ct
                )
            }
        } catch (ex OperationCanceledException) {
            if !isNotification && !ct.IsCancellationRequested {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InternalErrorCode, "${ex.GetType().Name}: ${ex.Message}", ex.GetType().FullName, nil, nil, nil, nil),
                    ct
                )
            }
        } catch (ex Exception) {
            if !isNotification {
                await EnqueueReplyAsync(
                    outboundWriter,
                    idRawJson,
                    BuildErrorPayload(idRawJson, InternalErrorCode, "${ex.GetType().Name}: ${ex.Message}", ex.GetType().FullName, nil, nil, nil, nil),
                    ct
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

    private async func RunQueryWorkerAsync(
        reqId string?,
        pendingQuery PendingDbQuery,
        maxResultJsonBytes int32,
        outboundWriter ChannelWriter[[]uint8],
        ct CancellationToken
    ) Task {
        let onStart Action? = if emitClockHookMarkers {
            let markerId = reqId ?? "notification"
            () -> {
                Console.Error.WriteLine("TEST_HOOK_QUERY_EXECUTING=$markerId")
                Console.Error.Flush()
            }
        } else {
            nil
        }

        var reply ([]uint8)? = nil
        try {
            let queryBytes = await dbHost.ExecuteQueryToJsonUtf8Async(pendingQuery, maxResultJsonBytes, onStart)
            if let id = reqId {
                reply = BuildRawResultPayload(id, queryBytes)
            }
        } catch (ex InvalidRpcParamsException) {
            if let id = reqId {
                reply = BuildErrorPayload(id, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil)
            }
        } catch (ex SqliteOperationException) {
            if let id = reqId {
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
        } catch (ex ResponseSizeLimitExceededException) {
            if let id = reqId {
                reply = BuildErrorPayload(id, InternalErrorCode, ex.Message, ex.GetType().FullName, nil, nil, nil, nil)
            }
        } catch (ex Exception) {
            if let id = reqId {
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

        if let id = reqId, let payload = reply {
            try {
                await EnqueueReplyAsync(outboundWriter, id, payload, ct)
            } catch (Exception) { }
        }
    }

    private async func EnqueueReplyAsync(
        outboundWriter ChannelWriter[[]uint8],
        idRawJson string?,
        replyPayload []uint8,
        ct CancellationToken
    ) Task {
        var encodedFrame ([]uint8)? = nil
        if !ContentLengthFramer.TryEncodeFrame(replyPayload, maxOutboundBodyBytes, out encodedFrame, out let sizeErr) {
            encodedFrame = EncodeBoundedFallbackError(
                idRawJson,
                InternalErrorCode,
                sizeErr ?? "Serialized response body exceeds maximum frame size."
            )
        }
        await outboundWriter.WriteAsync(encodedFrame!!, ct)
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

    private func RunOutboundWriterLoop(
        outputStream Stream,
        reader ChannelReader[[]uint8],
        writer ChannelWriter[[]uint8],
        connectionCts CancellationTokenSource,
        writerFaultTcs TaskCompletionSource[Exception]
    ) {
        try {
            for {
                let hasMore = reader.WaitToReadAsync(CancellationToken.None).AsTask().GetAwaiter().GetResult()
                if !hasMore {
                    break
                }
                while reader.TryRead(out let frame) {
                    outputStream.Write(frame, 0, frame.Length)
                }
                outputStream.Flush()
            }
        } catch (OperationCanceledException) {
        } catch (ex Exception) {
            let _ = writer.TryComplete(ex)
            let _ = writerFaultTcs.TrySetResult(ex)
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }
            rethrow
        }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        dbHost.Dispose()
    }
}
