package Galaxy.Base.Protocol

import System
import System.Collections.Generic
import System.Text
import System.Text.Json

public enum JsonRpcClassification {
    Request(Message JsonRpcMessage, Method string);
    Notification(Message JsonRpcMessage, Method string);
    Response(Message JsonRpcMessage);
    ErrorResponse(Message JsonRpcMessage);
    InvalidRequest(Failure JsonRpcFailure);
    ParseError(Failure JsonRpcFailure);
    Unknown
}

public data class JsonRpcFailure(Code int32, Id JsonElement)

public class JsonRpcMessage {
    public prop Body JsonElement
    public prop RawUtf8 ReadOnlyMemory[uint8]
    public prop Id JsonElement
    public prop Parameters JsonElement?

    internal init(body JsonElement, rawUtf8 []uint8, id JsonElement) {
        Body = body
        RawUtf8 = ReadOnlyMemory[uint8](rawUtf8)
        Id = id
        if body.TryGetProperty("params", out let parameters) && parameters.ValueKind != JsonValueKind.Null {
            Parameters = parameters
        }
    }
}

public shared class JsonRpcClassifier {
    public const InvalidRequestCode int32 = -32600
    public const ParseErrorCode int32 = -32700
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)
    private let nullId JsonElement = ParseBody(Encoding.UTF8.GetBytes("null"))
    private let invalidRequest JsonRpcClassification = InvalidRequest(JsonRpcFailure(InvalidRequestCode, nullId))
    private let parseError JsonRpcClassification = ParseError(JsonRpcFailure(ParseErrorCode, nullId))

    // The response hook claims a pending id; returning false silently discards the response.
    public func Classify(utf8 ReadOnlyMemory[uint8], tryAcceptResponse Func[JsonElement, bool]? = nil) JsonRpcClassification {
        let raw = utf8.ToArray()
        var body JsonElement
        try {
            let _ = strictUtf8.GetCharCount(raw)
            using let document = JsonDocument.Parse(ReadOnlyMemory[uint8](raw), JsonDocumentOptions{MaxDepth: int32.MaxValue})
            let sanitized = SanitizeSurrogates(raw)
            body = Object.ReferenceEquals(sanitized, raw) ? document.RootElement.Clone() : ParseBody(sanitized)
        } catch (JsonException) {
            return parseError
        } catch (DecoderFallbackException) {
            return parseError
        }

        if body.ValueKind != JsonValueKind.Object ||
            !body.TryGetProperty("jsonrpc", out let version) ||
            version.ValueKind != JsonValueKind.String || version.GetString() != "2.0" {
            return invalidRequest
        }

        let hasMethod = body.TryGetProperty("method", out let method)
        let hasId = body.TryGetProperty("id", out let id)
        let hasScalarId = id.ValueKind == JsonValueKind.String || id.ValueKind == JsonValueKind.Number
        if method.ValueKind == JsonValueKind.String {
            let name = method.GetString()!!
            if hasScalarId {
                return Request(JsonRpcMessage(body, raw, id), name)
            }
            if !hasId {
                return Notification(JsonRpcMessage(body, raw, id), name)
            }
            return invalidRequest
        }

        let hasResult = body.TryGetProperty("result", out _)
        let hasError = body.TryGetProperty("error", out let error)
        let isError = hasError && IsTruthy(error)
        if (hasResult || isError) && (hasScalarId || id.ValueKind == JsonValueKind.Null) {
            if tryAcceptResponse == nil || !tryAcceptResponse(id) {
                return Unknown{}
            }
            let message = JsonRpcMessage(body, raw, id)
            return isError ? ErrorResponse(message) : Response(message)
        }

        return hasMethod || hasId || hasResult || hasError ? invalidRequest : Unknown{}
    }

    private func ParseBody(bytes []uint8) JsonElement {
        using let document = JsonDocument.Parse(ReadOnlyMemory[uint8](bytes), JsonDocumentOptions{MaxDepth: int32.MaxValue})
        return document.RootElement.Clone()
    }

    private func IsTruthy(value JsonElement) bool {
        switch value.ValueKind {
            case JsonValueKind.Null or JsonValueKind.False { return false }
            case JsonValueKind.String { return value.GetString()!!.Length != 0 }
            case JsonValueKind.Number {
                for c in value.GetRawText() {
                    if c == 'e' || c == 'E' { break }
                    if c >= '1' && c <= '9' { return true }
                }
                return false
            }
            default { return true }
        }
    }

    // JSON syntax has already been checked. Only touch unpaired escapes, not literal
    // backslashes or valid pairs, and keep the original bytes for lossless forwarding.
    private func SanitizeSurrogates(raw []uint8) []uint8 {
        var copy = raw
        var offset = 0
        while offset < raw.Length {
            let slash = Array.IndexOf[uint8](raw, uint8('\\'), offset)
            if slash < 0 { break }
            offset = slash + 2
            if raw[slash + 1] != uint8('u') { continue }
            offset = slash + 6
            let code = HexCodeUnit(raw, slash + 2)
            if code < 0xD800 || code > 0xDFFF { continue }
            if code <= 0xDBFF && offset <= raw.Length - 6 &&
                raw[offset] == uint8('\\') && raw[offset + 1] == uint8('u') {
                let nextCode = HexCodeUnit(raw, offset + 2)
                if nextCode >= 0xDC00 && nextCode <= 0xDFFF {
                    offset += 6
                    continue
                }
            }
            if Object.ReferenceEquals(copy, raw) { copy = raw.AsSpan().ToArray() }
            copy[slash + 2] = uint8('F')
            copy[slash + 3] = uint8('F')
            copy[slash + 4] = uint8('F')
            copy[slash + 5] = uint8('D')
        }
        return copy
    }

    private func HexCodeUnit(raw []uint8, start int32) int32 {
        var code = 0
        for i in start ... start + 4 {
            let c = int32(raw[i])
            let nibble = c <= int32('9') ? c - int32('0') : (c | 0x20) - int32('a') + 10
            code = (code << 4) | nibble
        }
        return code
    }
}

public class RuntimeRequestIds {
    private let gate object = Object()
    private let pending HashSet[int64] = HashSet[int64]()
    private var lastIssued int64 = 0L

    public func Allocate() int64 {
        lock gate {
            if lastIssued == int64.MaxValue {
                throw InvalidOperationException("The connection has exhausted its request ids.")
            }
            lastIssued += 1
            let _ = pending.Add(lastIssued)
            return lastIssued
        }
    }

    public func TryRemove(id int64) bool {
        lock gate {
            return pending.Remove(id)
        }
    }

    public func TryAcceptResponse(id JsonElement) bool ->
        id.ValueKind == JsonValueKind.Number && id.TryGetInt64(out let number) && TryRemove(number)
}
