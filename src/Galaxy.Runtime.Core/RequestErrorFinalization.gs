package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System
import System.Buffers
import System.Text
import System.Text.Encodings.Web
import System.Text.Json

internal data class RequestErrorEnvelope(Code int32, Message string, Data JsonElement?)
internal enum ErrorMetricStage { Finalization }
internal enum ErrorMetricOutcome { Structured, Plain, NoDetails, Offline }
internal data class ErrorMetric(Stage ErrorMetricStage, Outcome ErrorMetricOutcome)
internal data class FinalizedRequestError(Error RequestErrorEnvelope, Metric ErrorMetric)

internal shared class RequestErrorCode {
    internal const ParseError int32 = -32700
    internal const InvalidRequest int32 = -32600
    internal const MethodNotFound int32 = -32601
    internal const InvalidParams int32 = -32602
    internal const InternalError int32 = -32603
    internal const ShuttingDown int32 = -32000
    internal const AuthenticationRequired int32 = -32001
    internal const AuthenticationFailed int32 = -32002
    internal const AuthenticationNotConfigured int32 = -32003
    internal const CredentialContext int32 = -32004
    internal const TaskNotFound int32 = -32010
    internal const TaskNotOwner int32 = -32011
    internal const TaskConflict int32 = -32012
    internal const TaskUnsupported int32 = -32013
    internal const ExperimentalNotEnabled int32 = -32020
    internal const Offline int32 = -32021
    internal const LocalAuthorityRequired int32 = -32022
    internal const TranscriptRecoveryRejected int32 = -32075
    internal const ConnectionInactive int32 = -32096
    internal const RequestCancelled int32 = -32800
}

internal sealed class StructuredRequestException : Exception {
    internal let Error RequestErrorEnvelope
    internal init(error RequestErrorEnvelope) : base(error.Message) { Error = error }
}

internal sealed class OfflineRequestRefusal : Exception {
    internal let Target string
    internal init(target string) { Target = target }
}

public shared class NativeHandlerErrors {
    public func Structured(code int32, message string, data JsonElement? = nil) Exception ->
        StructuredRequestException(RequestErrorEnvelope(code, message, data?.Clone()))

    public func Offline(target string) Exception -> OfflineRequestRefusal(target)

    public func ApplicationFailure(error string) JsonElement -> RequestErrorFinalization.ApplicationFailure(error)
}

internal shared class RequestErrorFinalization {
    internal func FromException(method string, failure Exception) FinalizedRequestError {
        if let structured = failure as StructuredRequestException {
            return FromStructured(structured.Error)
        }
        if let offline = failure as OfflineRequestRefusal {
            return FromOfflineRefusal(offline.Target)
        }
        return FromPlain(method, failure.Message)
    }

    // Keep absent data distinct from JSON null; structured payload ownership stays with the caller.
    internal func FromStructured(error RequestErrorEnvelope) FinalizedRequestError ->
        Finish(error, ErrorMetricOutcome.Structured)

    internal func FromPlain(method string, message string?) FinalizedRequestError {
        let methodSlot = StringSlot("method", method)
        if message == nil || message == "" {
            let text = InterfaceStrings.Format("SX-009", []StringSlot{methodSlot})
            return Finish(RequestErrorEnvelope(RequestErrorCode.InternalError, text, nil), ErrorMetricOutcome.NoDetails)
        }
        let text = InterfaceStrings.Format("SX-001", []StringSlot{methodSlot, StringSlot("msg", message)})
        return Finish(RequestErrorEnvelope(RequestErrorCode.InternalError, text, nil), ErrorMetricOutcome.Plain)
    }

    internal func FromOfflineRefusal(target string) FinalizedRequestError {
        let error = RequestErrorEnvelope(RequestErrorCode.Offline, InterfaceStrings.Format("S02-014"), StringData("target", target))
        return Finish(error, ErrorMetricOutcome.Offline)
    }

    internal func InvalidEnumValue(label string, value JsonElement, supported []string) RequestErrorEnvelope {
        let received = if value.ValueKind == JsonValueKind.String { SessionId.ReadString(value) }
                       else { CompactJson(value) }
        let text = InterfaceStrings.Format("SX-005", []StringSlot{
            StringSlot("label", label), StringSlot("value", received), StringSlot("values", string.Join(", ", supported))
        })
        return RequestErrorEnvelope(RequestErrorCode.InvalidParams, text, nil)
    }

    private func CompactJson(value JsonElement) string {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{
            MaxDepth: Limits.MaxJsonNestingDepth, Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        })
        value.WriteTo(writer)
        writer.Flush()
        return Encoding.UTF8.GetString(buffer.WrittenSpan)
    }

    internal func StringData(key string, value string) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString(key, value)
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }

    internal func ApplicationFailure(error string) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteBoolean("success", false)
        writer.WriteString("error", error)
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }

    private func Finish(error RequestErrorEnvelope, outcome ErrorMetricOutcome) FinalizedRequestError ->
        FinalizedRequestError(error, ErrorMetric(ErrorMetricStage.Finalization, outcome))
}
