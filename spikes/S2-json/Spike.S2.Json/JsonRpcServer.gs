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

public class JsonRpcServer {
    public const ParseErrorCode int32 = -32700
    public const InvalidRequestCode int32 = -32600
    public const MethodNotFoundCode int32 = -32601
    public const InternalErrorCode int32 = -32603
    public const ReflectionDisabledErrorCode int32 = -32001

    private let input Stream
    private let output Stream
    private let writerOptions JsonWriterOptions = JsonWriterOptions{
        Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        Indented: false
    }

    public init(input Stream, output Stream) {
        ArgumentNullException.ThrowIfNull(input)
        ArgumentNullException.ThrowIfNull(output)
        this.input = input
        this.output = output
    }

    public async func RunAsync(cancellationToken CancellationToken) Task[int32] {
        let channelOptions = BoundedChannelOptions(256)
        channelOptions.SingleReader = true
        channelOptions.SingleWriter = true
        channelOptions.FullMode = BoundedChannelFullMode.Wait
        let outbound = Channel.CreateBounded[[]uint8](channelOptions)

        using let connectionCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
        let pipeReader = PipeReader.Create(input)

        let writerTask = Task.Factory.StartNew(
            () -> RunOutboundWriterLoop(output, outbound.Reader, outbound.Writer, connectionCts),
            CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach,
            TaskScheduler.Default
        )

        var protocolFailed = false
        var writerFailed = false
        try {
            while true {
                let readResult = await pipeReader.ReadAsync(connectionCts.Token)
                var buffer = readResult.Buffer

                while true {
                    let outcome = ContentLengthFramer.TryReadFrame(buffer)
                    if outcome.Status == FrameReadStatus.FrameReady {
                        buffer = outcome.Remaining
                        let replyPayload = HandleRequest(outcome.Payload!!)
                        if let reply = replyPayload {
                            let frame = ContentLengthFramer.EncodeFrame(reply)
                            await outbound.Writer.WriteAsync(frame, connectionCts.Token)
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
            if !cancellationToken.IsCancellationRequested {
                writerFailed = true
            }
        } catch (ChannelClosedException) {
            writerFailed = true
        } finally {
            try {
                await pipeReader.CompleteAsync()
            } catch (Exception) { }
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

    private func HandleRequest(payload []uint8) ([]uint8)? {
        var idRawJson string? = nil
        try {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](payload))
            let root = doc.RootElement
            if root.ValueKind != JsonValueKind.Object {
                return BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC message must be a JSON object.", nil, nil)
            }

            if !root.TryGetProperty("method", out let methodProp) || methodProp.ValueKind != JsonValueKind.String {
                return BuildErrorPayload(nil, InvalidRequestCode, "Missing or non-string 'method' property.", nil, nil)
            }
            let method = methodProp.GetString() ?? ""

            let hasId = root.TryGetProperty("id", out let idProp)
            if !hasId {
                // JSON-RPC 2.0 notification: no reply.
                return nil
            }
            if idProp.ValueKind != JsonValueKind.Number && idProp.ValueKind != JsonValueKind.String {
                return BuildErrorPayload(nil, InvalidRequestCode, "JSON-RPC 'id' must be a non-null number or string.", nil, nil)
            }
            let reqId = idProp.GetRawText()
            idRawJson = reqId

            let hasParams = root.TryGetProperty("params", out let paramsProp)

            if method == "ping" {
                return BuildRawResultPayload(reqId, Encoding.UTF8.GetBytes("{\"pong\":true}"))
            }

            if method == "event.roundtrip" {
                if !hasParams || paramsProp.ValueKind != JsonValueKind.Object {
                    return BuildErrorPayload(reqId, InvalidRequestCode, "Method 'event.roundtrip' requires a JSON object in 'params'.", nil, nil)
                }
                let rawEventBytes = Encoding.UTF8.GetBytes(paramsProp.GetRawText())
                let evt = SessionEventCodec.Deserialize(ReadOnlySpan[uint8](rawEventBytes))
                let roundTrippedBytes = SessionEventCodec.SerializeToUtf8Bytes(evt)

                using let ms = MemoryStream()
                using let writer = Utf8JsonWriter(ms, writerOptions)
                writer.WriteStartObject()
                writer.WriteString("runtimeType", evt.GetType().Name)
                writer.WriteString("eventType", evt.Type)
                writer.WriteBoolean("isUnknown", evt is UnknownSessionEvent)
                writer.WritePropertyName("event")
                writer.WriteRawValue(ReadOnlySpan[uint8](roundTrippedBytes), true)
                writer.WriteEndObject()
                writer.Flush()
                return BuildRawResultPayload(reqId, ms.ToArray())
            }

            if method == "probe.nativePolymorphism" {
                if !hasParams || paramsProp.ValueKind != JsonValueKind.Object {
                    return BuildErrorPayload(reqId, InvalidRequestCode, "Method 'probe.nativePolymorphism' requires 'params' object.", nil, nil)
                }
                if !paramsProp.TryGetProperty("knownOutOfOrder", out let knownProp) ||
                   !paramsProp.TryGetProperty("unknownEvent", out let unknownProp) {
                    return BuildErrorPayload(reqId, InvalidRequestCode, "Method 'probe.nativePolymorphism' requires 'knownOutOfOrder' and 'unknownEvent'.", nil, nil)
                }
                let probeResult = NativePolymorphismProbeRunner.Run(knownProp.GetRawText(), unknownProp.GetRawText())
                let resultBytes = JsonSerializer.SerializeToUtf8Bytes(probeResult, SpikeJsonContext.Default.NativePolymorphismProbeResult)
                return BuildRawResultPayload(reqId, resultBytes)
            }

            if method == "fidelity.roundtrip" {
                if !hasParams {
                    return BuildErrorPayload(reqId, InvalidRequestCode, "Method 'fidelity.roundtrip' requires 'params'.", nil, nil)
                }
                let rawParamsUtf8 = Encoding.UTF8.GetBytes(paramsProp.GetRawText())
                let roundTrippedUtf8 = JsonFidelityCodec.RoundTripUtf8(ReadOnlySpan[uint8](rawParamsUtf8))
                return BuildRawResultPayload(reqId, roundTrippedUtf8)
            }

            if method == "fidelity.inspect" {
                if !hasParams || paramsProp.ValueKind != JsonValueKind.Object ||
                   !paramsProp.TryGetProperty("payload", out let payloadProp) {
                    return BuildErrorPayload(reqId, InvalidRequestCode, "Method 'fidelity.inspect' requires 'params.payload'.", nil, nil)
                }

                let checkKeys = List[string]()
                if paramsProp.TryGetProperty("checkKeys", out let keysProp) && keysProp.ValueKind == JsonValueKind.Array {
                    for k in keysProp.EnumerateArray() {
                        if k.ValueKind == JsonValueKind.String {
                            if let ks = k.GetString() {
                                checkKeys.Add(ks)
                            }
                        }
                    }
                }

                var int64Key string? = nil
                if paramsProp.TryGetProperty("int64Key", out let iKeyProp) && iKeyProp.ValueKind == JsonValueKind.String {
                    int64Key = iKeyProp.GetString()
                }
                var uint64Key string? = nil
                if paramsProp.TryGetProperty("uint64Key", out let uKeyProp) && uKeyProp.ValueKind == JsonValueKind.String {
                    uint64Key = uKeyProp.GetString()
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
                    writer.WriteStringValue(key)
                }
                writer.WriteEndArray()

                writer.WritePropertyName("keyStates")
                writer.WriteStartObject()
                for kv in inspection.KeyStates {
                    writer.WriteString(kv.Key, kv.Value)
                }
                writer.WriteEndObject()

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
                return BuildRawResultPayload(reqId, ms.ToArray())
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
                    return BuildRawResultPayload(reqId, ms.ToArray())
                } catch (ex InvalidOperationException) {
                    return BuildErrorPayload(
                        reqId,
                        ReflectionDisabledErrorCode,
                        "${ex.GetType().Name}: ${ex.Message}",
                        ex.GetType().FullName,
                        JsonSerializer.IsReflectionEnabledByDefault
                    )
                }
            }

            return BuildErrorPayload(reqId, MethodNotFoundCode, "Method not found: '$method'.", nil, nil)
        } catch (ex JsonException) {
            return BuildErrorPayload(idRawJson, ParseErrorCode, ex.Message, ex.GetType().FullName, nil)
        } catch (ex Exception) {
            return BuildErrorPayload(idRawJson, InternalErrorCode, "${ex.GetType().Name}: ${ex.Message}", ex.GetType().FullName, nil)
        }
    }

    private func BuildRawResultPayload(idRawJson string, resultRawUtf8 []uint8) []uint8 {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, writerOptions)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        writer.WriteRawValue(idRawJson)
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
            writer.WriteRawValue(raw)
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
        connectionCts CancellationTokenSource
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
            try {
                connectionCts.Cancel()
            } catch (ObjectDisposedException) { }
            rethrow
        }
    }
}
