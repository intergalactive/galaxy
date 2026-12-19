package Galaxy.Runtime.Core

import System
import System.Buffers
import System.Text.Json

internal abstract class CallbackReply {}

internal sealed class CallbackResult : CallbackReply {
    internal let Value JsonElement
    internal init(value JsonElement) { Value = value }
}

internal sealed class CallbackFailed : CallbackReply {
    internal let Failure CallbackFailure
    internal init(failure CallbackFailure) { Failure = failure }
}

internal sealed class CallbackClosed : CallbackReply {}

internal data class CallbackFailure(Error JsonElement?, DecodeError JsonException?, RefusalCode int32?) {
    internal prop Message string -> "callback failed"
}

internal shared class OutboundCallback {
    internal func Encode(id int64, method string, args JsonElement, sessionId string?) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteString("method", method)
        if method == "$/cancelRequest" {
            writer.WriteStartObject("params")
            writer.WriteNumber("id", id)
            writer.WriteEndObject()
        } else {
            writer.WriteNumber("id", id)
            if sessionId != nil {
                writer.WriteStartObject("params")
                if args.ValueKind == JsonValueKind.Object {
                    for member in args.EnumerateObject() {
                        if !member.NameEquals("sessionId") { member.WriteTo(writer) }
                    }
                }
                writer.WriteString("sessionId", sessionId)
                writer.WriteEndObject()
            } else if args.ValueKind != JsonValueKind.Undefined {
                writer.WritePropertyName("params")
                args.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
        writer.Flush()
        return buffer.WrittenMemory
    }

    internal func ClosedError() StructuredRequestException ->
        StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.ConnectionInactive, "connection closed", nil))
}
