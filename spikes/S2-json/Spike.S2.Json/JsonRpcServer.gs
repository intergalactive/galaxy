package Spike.S2.Json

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

internal data class RequestDispatchOutcome(
    Reply ([]uint8)?,
    IdRawJson string?
)

public class JsonRpcServer {
    public const ParseErrorCode int32 = -32700
    public const InvalidRequestCode int32 = -32600
    public const MethodNotFoundCode int32 = -32601
    public const InvalidParamsCode int32 = -32602
    public const InternalErrorCode int32 = -32603
    public const ReflectionDisabledErrorCode int32 = -32001

    // Worst-case JSON envelope overhead for a bounded -32603 frame-size error excluding the raw "id" token:
    // {"jsonrpc":"2.0","id":<id>,"error":{"code":-32603,"message":"Outbound frame body (2147483647 bytes) exceeds maximum body size (2147483647 bytes)."}}
    private const BoundedErrorEnvelopeOverheadBytes int32 = 144
    public const MinOutboundBodyBytes int32 = 160

    private let input Stream
    private let output Stream
    private let maxOutboundBodyBytes int32
    private let maxAdmittedIdBytes int32
    private let writerOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }

    public init(input Stream, output Stream) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        this.input = input
        this.output = output
        this.maxOutboundBodyBytes = ContentLengthFramer.MaxBodyBytes
        this.maxAdmittedIdBytes = ContentLengthFramer.MaxBodyBytes - BoundedErrorEnvelopeOverheadBytes
    }

    public init(input Stream, output Stream, maxOutboundBodyBytes int32) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        if maxOutboundBodyBytes < MinOutboundBodyBytes || maxOutboundBodyBytes > ContentLengthFramer.MaxBodyBytes {
            throw ArgumentOutOfRangeException("maxOutboundBodyBytes")
        }
        this.input = input
        this.output = output
        this.maxOutboundBodyBytes = maxOutboundBodyBytes
        this.maxAdmittedIdBytes = maxOutboundBodyBytes - BoundedErrorEnvelopeOverheadBytes
    }

    public async func RunAsync(cancellationToken CancellationToken) Task[int32] {
        let channelOptions = BoundedChannelOptions(256)
        channelOptions.SingleReader = true
        channelOptions.SingleWriter = true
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

                // Race PipeReader.ReadAsync against writerFaultTcs so a writer fault terminates
                // promptly even when Console.OpenStandardInput() is parked in a blocking OS read.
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
                        let dispatch = HandleRequest(outcome.Payload!!)
                        if let reply = dispatch.Reply {
                            var encodedFrame ([]uint8)? = nil
                            if !ContentLengthFramer.TryEncodeFrame(reply, maxOutboundBodyBytes, out encodedFrame, out let sizeErr) {
                                encodedFrame = EncodeBoundedFallbackError(
                                    dispatch.IdRawJson,
                                    InternalErrorCode,
                                    sizeErr ?? "Serialized response body exceeds maximum frame size."
                                )
                            }
                            await outbound.Writer.WriteAsync(encodedFrame!!, connectionCts.Token)
                        }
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
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }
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

    private func HandleRequest(payload []uint8) RequestDispatchOutcome {
        var doc JsonDocument? = nil
        try {
            doc = JsonDocument.Parse(ReadOnlyMemory[uint8](payload))
        } catch (ex JsonException) {
            return RequestDispatchOutcome(
                BuildErrorPayload(nil, ParseErrorCode, ex.Message, ex.GetType().FullName, nil),
                nil
            )
        }

        using let parsedDoc = doc
        var idRawJson string? = nil
        try {
            let root = parsedDoc.RootElement
            if root.ValueKind != JsonValueKind.Object {
                return RequestDispatchOutcome(
                    BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC message must be a JSON object.", nil, nil),
                    nil
                )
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
                return RequestDispatchOutcome(
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "JSON-RPC request must include \"jsonrpc\":\"2.0\".", nil, nil),
                    idRawJson
                )
            }

            if !root.TryGetProperty("method", out let methodProp) || methodProp.ValueKind != JsonValueKind.String {
                return RequestDispatchOutcome(
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "Missing or non-string 'method' property.", nil, nil),
                    idRawJson
                )
            }
            let method = methodProp.GetString() ?? ""
            if method.Length == 0 {
                return RequestDispatchOutcome(
                    BuildErrorPayload(idRawJson, InvalidRequestCode, "JSON-RPC 'method' property must be non-empty.", nil, nil),
                    idRawJson
                )
            }

            if invalidId {
                return RequestDispatchOutcome(
                    BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC 'id' must be a string, number, or null.", nil, nil),
                    nil
                )
            }

            if oversizedId {
                return RequestDispatchOutcome(
                    BuildErrorPayload(
                        nil,
                        InvalidRequestCode,
                        "JSON-RPC 'id' exceeds maximum admitted size ($maxAdmittedIdBytes bytes).",
                        nil,
                        nil
                    ),
                    nil
                )
            }

            if !hasId {
                // JSON-RPC 2.0 notification: no reply.
                return RequestDispatchOutcome(nil, nil)
            }

            let reqId = idRawJson!!
            let hasParams = root.TryGetProperty("params", out let paramsProp)

            if method == "ping" {
                return RequestDispatchOutcome(
                    BuildRawResultPayload(reqId, Encoding.UTF8.GetBytes("{\"pong\":true}")),
                    reqId
                )
            }

            if method == "event.roundtrip" {
                if !hasParams || paramsProp.ValueKind != JsonValueKind.Object {
                    return RequestDispatchOutcome(
                        BuildErrorPayload(reqId, InvalidParamsCode, "Method 'event.roundtrip' requires a JSON object in 'params'.", nil, nil),
                        reqId
                    )
                }
                let rawEventBytes = Encoding.UTF8.GetBytes(paramsProp.GetRawText())
                let evt = SessionEventCodec.Deserialize(ReadOnlySpan[uint8](rawEventBytes))
                let roundTrippedBytes = SessionEventCodec.SerializeToUtf8Bytes(evt)

                using let ms = MemoryStream()
                using let writer = Utf8JsonWriter(ms, writerOptions)
                writer.WriteStartObject()
                writer.WriteString("runtimeType", evt.GetType().Name)
                writer.WritePropertyName("eventType")
                JsonFidelityCodec.WriteStringWithLoneSurrogateSupport(writer, evt.Type)
                writer.WriteBoolean("isUnknown", evt is UnknownSessionEvent)
                writer.WritePropertyName("event")
                writer.WriteRawValue(ReadOnlySpan[uint8](roundTrippedBytes), true)
                writer.WriteEndObject()
                writer.Flush()
                return RequestDispatchOutcome(BuildRawResultPayload(reqId, ms.ToArray()), reqId)
            }

            if method == "probe.nativePolymorphism" {
                if !hasParams || paramsProp.ValueKind != JsonValueKind.Object {
                    return RequestDispatchOutcome(
                        BuildErrorPayload(reqId, InvalidParamsCode, "Method 'probe.nativePolymorphism' requires 'params' object.", nil, nil),
                        reqId
                    )
                }
                if !paramsProp.TryGetProperty("knownOutOfOrder", out let knownProp) ||
                   !paramsProp.TryGetProperty("unknownEvent", out let unknownProp) {
                    return RequestDispatchOutcome(
                        BuildErrorPayload(reqId, InvalidParamsCode, "Method 'probe.nativePolymorphism' requires 'knownOutOfOrder' and 'unknownEvent'.", nil, nil),
                        reqId
                    )
                }
                let probeResult = NativePolymorphismProbeRunner.Run(knownProp.GetRawText(), unknownProp.GetRawText())
                let resultBytes = JsonSerializer.SerializeToUtf8Bytes(probeResult, SpikeJsonContext.Default.NativePolymorphismProbeResult)
                return RequestDispatchOutcome(BuildRawResultPayload(reqId, resultBytes), reqId)
            }

            if method == "fidelity.roundtrip" {
                if !hasParams {
                    return RequestDispatchOutcome(
                        BuildErrorPayload(reqId, InvalidParamsCode, "Method 'fidelity.roundtrip' requires 'params'.", nil, nil),
                        reqId
                    )
                }
                let rawParamsUtf8 = Encoding.UTF8.GetBytes(paramsProp.GetRawText())
                let roundTrippedUtf8 = JsonFidelityCodec.RoundTripUtf8(ReadOnlySpan[uint8](rawParamsUtf8))
                return RequestDispatchOutcome(BuildRawResultPayload(reqId, roundTrippedUtf8), reqId)
            }

            if method == "fidelity.inspect" {
                if !hasParams || paramsProp.ValueKind != JsonValueKind.Object ||
                   !paramsProp.TryGetProperty("payload", out let payloadProp) {
                    return RequestDispatchOutcome(
                        BuildErrorPayload(reqId, InvalidParamsCode, "Method 'fidelity.inspect' requires 'params.payload'.", nil, nil),
                        reqId
                    )
                }

                let checkKeys = List[string]()
                if paramsProp.TryGetProperty("checkKeys", out let keysProp) {
                    if keysProp.ValueKind != JsonValueKind.Array {
                        return RequestDispatchOutcome(
                            BuildErrorPayload(reqId, InvalidParamsCode, "Parameter 'checkKeys' must be a JSON array of strings.", nil, nil),
                            reqId
                        )
                    }
                    for k in keysProp.EnumerateArray() {
                        if k.ValueKind != JsonValueKind.String {
                            return RequestDispatchOutcome(
                                BuildErrorPayload(reqId, InvalidParamsCode, "Every entry in 'checkKeys' must be a JSON string.", nil, nil),
                                reqId
                            )
                        }
                        checkKeys.Add(JsonFidelityCodec.UnescapeJsonStringElement(k))
                    }
                }

                var int64Key string? = nil
                if paramsProp.TryGetProperty("int64Key", out let iKeyProp) && iKeyProp.ValueKind == JsonValueKind.String {
                    int64Key = JsonFidelityCodec.UnescapeJsonStringElement(iKeyProp)
                }
                var uint64Key string? = nil
                if paramsProp.TryGetProperty("uint64Key", out let uKeyProp) && uKeyProp.ValueKind == JsonValueKind.String {
                    uint64Key = JsonFidelityCodec.UnescapeJsonStringElement(uKeyProp)
                }

                let rawPayloadUtf8 = Encoding.UTF8.GetBytes(payloadProp.GetRawText())
                let inspection = JsonFidelityCodec.InspectObject(
                    ReadOnlySpan[uint8](rawPayloadUtf8),
                    checkKeys.ToArray(),
                    int64Key,
                    uint64Key
                )

                using let ms = MemoryStream()
                using let writer = Utf8JsonWriter(ms, writerOptions)
                writer.WriteStartObject()

                writer.WritePropertyName("propertyOrder")
                writer.WriteStartArray()
                for key in inspection.PropertyOrder {
                    JsonFidelityCodec.WriteStringWithLoneSurrogateSupport(writer, key)
                }
                writer.WriteEndArray()

                writer.WritePropertyName("keyStates")
                let keyStatesUtf8 = JsonFidelityCodec.WriteStringKeyedObjectUtf8(inspection.KeyStates)
                writer.WriteRawValue(ReadOnlySpan[uint8](keyStatesUtf8), true)

                if let i64s = inspection.ExactInt64String {
                    writer.WriteString("exactInt64", i64s)
                }
                if let i64rt = inspection.ExactInt64NodeRoundTrip {
                    writer.WriteString("exactInt64NodeRoundTrip", i64rt)
                }
                if let u64s = inspection.ExactUInt64String {
                    writer.WriteString("exactUInt64", u64s)
                }
                if let u64rt = inspection.ExactUInt64NodeRoundTrip {
                    writer.WriteString("exactUInt64NodeRoundTrip", u64rt)
                }

                writer.WritePropertyName("roundTripped")
                writer.WriteRawValue(ReadOnlySpan[uint8](inspection.RoundTrippedUtf8), true)

                writer.WriteEndObject()
                writer.Flush()
                return RequestDispatchOutcome(BuildRawResultPayload(reqId, ms.ToArray()), reqId)
            }

            if method == "probe.reflection" {
                try {
                    let unexpectedJson = ReflectionProbe.InvokeUncontextedSerialize()
                    using let ms = MemoryStream()
                    using let writer = Utf8JsonWriter(ms, writerOptions)
                    writer.WriteStartObject()
                    writer.WriteBoolean("isReflectionEnabledByDefault", JsonSerializer.IsReflectionEnabledByDefault)
                    writer.WriteString("unexpectedJson", unexpectedJson)
                    writer.WriteEndObject()
                    writer.Flush()
                    return RequestDispatchOutcome(BuildRawResultPayload(reqId, ms.ToArray()), reqId)
                } catch (ex InvalidOperationException) {
                    return RequestDispatchOutcome(
                        BuildErrorPayload(
                            reqId,
                            ReflectionDisabledErrorCode,
                            "${ex.GetType().Name}: ${ex.Message}",
                            ex.GetType().FullName,
                            JsonSerializer.IsReflectionEnabledByDefault
                        ),
                        reqId
                    )
                }
            }

            return RequestDispatchOutcome(
                BuildErrorPayload(reqId, MethodNotFoundCode, "Method not found: '$method'.", nil, nil),
                reqId
            )
        } catch (ex InvalidRpcParamsException) {
            return RequestDispatchOutcome(
                BuildErrorPayload(idRawJson, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil),
                idRawJson
            )
        } catch (ex JsonException) {
            return RequestDispatchOutcome(
                BuildErrorPayload(idRawJson, InvalidParamsCode, ex.Message, ex.GetType().FullName, nil),
                idRawJson
            )
        } catch (ex Exception) {
            return RequestDispatchOutcome(
                BuildErrorPayload(idRawJson, InternalErrorCode, "${ex.GetType().Name}: ${ex.Message}", ex.GetType().FullName, nil),
                idRawJson
            )
        }
    }

    private func EncodeBoundedFallbackError(
        idRawJson string?,
        code int32,
        message string
    ) []uint8 {
        if idRawJson != nil {
            let withId = BuildErrorPayload(idRawJson, code, message, nil, nil)
            if ContentLengthFramer.TryEncodeFrame(withId, maxOutboundBodyBytes, out let frameWithId, out _) {
                return frameWithId!!
            }
        }

        let withNullId = BuildErrorPayload(nil, code, message, nil, nil)
        if ContentLengthFramer.TryEncodeFrame(withNullId, maxOutboundBodyBytes, out let frameWithNullId, out _) {
            return frameWithNullId!!
        }

        let shortFallback = BuildErrorPayload(nil, code, "Response exceeds maximum frame size.", nil, nil)
        if ContentLengthFramer.TryEncodeFrame(shortFallback, maxOutboundBodyBytes, out let shortFrame, out _) {
            return shortFrame!!
        }

        let minimalFallback = BuildErrorPayload(nil, code, "", nil, nil)
        if ContentLengthFramer.TryEncodeFrame(minimalFallback, maxOutboundBodyBytes, out let minimalFrame, out _) {
            return minimalFrame!!
        }

        throw InvalidOperationException(
            "Configured maxOutboundBodyBytes ($maxOutboundBodyBytes) cannot fit even a minimal JSON-RPC error frame."
        )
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
        reflectionEnabled bool?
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
        if exceptionType != nil || reflectionEnabled != nil {
            writer.WritePropertyName("data")
            writer.WriteStartObject()
            if let exType = exceptionType {
                writer.WriteString("exceptionType", exType)
            }
            if reflectionEnabled != nil {
                writer.WriteBoolean("isReflectionEnabledByDefault", reflectionEnabled.Value)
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
}
