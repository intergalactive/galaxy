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

public class JsonRpcMessage : IDisposable {
    private let document JsonDocument
    public prop Body JsonElement
    public prop RawUtf8 ReadOnlyMemory[uint8]
    public prop Id JsonElement
    public prop Parameters JsonElement?

    internal init(document JsonDocument, rawUtf8 []uint8, id JsonElement) {
        this.document = document
        Body = document.RootElement
        RawUtf8 = ReadOnlyMemory[uint8](rawUtf8)
        Id = id
        if Body.TryGetProperty("params", out let parameters) && parameters.ValueKind != JsonValueKind.Null {
            Parameters = parameters
        }
    }

    public func Dispose() { document.Dispose() }
}

public shared class JsonRpcClassifier {
    public const InvalidRequestCode int32 = -32600
    public const ParseErrorCode int32 = -32700
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)
    private let nullId JsonElement = JsonElement.Parse("null")
    private let invalidRequest JsonRpcClassification = InvalidRequest(JsonRpcFailure(InvalidRequestCode, nullId))
    private let parseError JsonRpcClassification = ParseError(JsonRpcFailure(ParseErrorCode, nullId))

    // Keep the input stable until classification returns. Accepted outcomes own a
    // message that the caller disposes after dispatch. The response hook only borrows its id.
    public func Classify(utf8 ReadOnlyMemory[uint8], tryAcceptResponse Func[JsonElement, bool]? = nil) JsonRpcClassification {
        return Classify(utf8, Inspect(utf8), tryAcceptResponse)
    }

    internal func Inspect(utf8 ReadOnlyMemory[uint8]) EnvelopeKind -> Inspect(utf8, out _)

    // The returned token borrows the input; no body copy or document is needed.
    internal func Inspect(utf8 ReadOnlyMemory[uint8], out id ReadOnlyMemory[uint8]) EnvelopeKind {
        id = ReadOnlyMemory[uint8].Empty
        try {
            let _ = strictUtf8.GetCharCount(utf8.Span)
            return ScanEnvelope(utf8, out id)
        } catch (JsonException) {
            return EnvelopeKind.Malformed
        } catch (DecoderFallbackException) {
            return EnvelopeKind.Malformed
        }
    }

    internal func OpenInspectedId(id ReadOnlyMemory[uint8]) JsonDocument {
        let input = id.Span.IndexOf(uint8('\\')) < 0 ?
            id : ReadOnlyMemory[uint8](SanitizeSurrogates(id.ToArray()))
        return JsonDocument.Parse(input)
    }

    internal func Classify(utf8 ReadOnlyMemory[uint8], kind EnvelopeKind,
                           tryAcceptResponse Func[JsonElement, bool]?) JsonRpcClassification {
        if kind == EnvelopeKind.Malformed { return parseError }
        if kind == EnvelopeKind.Invalid { return invalidRequest }
        let isReply = kind == EnvelopeKind.Response || kind == EnvelopeKind.ErrorResponse
        if kind == EnvelopeKind.Unknown || (isReply && tryAcceptResponse == nil) { return Unknown{} }

        let raw = utf8.ToArray()
        var document JsonDocument
        try {
            let parserInput = ReadOnlyMemory[uint8](SanitizeSurrogates(raw))
            document = JsonDocument.Parse(parserInput, JsonDocumentOptions{MaxDepth: int32.MaxValue})
        } catch (JsonException) {
            return parseError
        }
        var transferred = false
        try {
            let body = document.RootElement
            let _ = body.TryGetProperty("id", out let id)
            if isReply && !tryAcceptResponse!!(id) { return Unknown{} }
            let message = JsonRpcMessage(document, raw, id)
            let classified = switch kind {
                case EnvelopeKind.Request: Request(message, body.GetProperty("method").GetString()!!)
                case EnvelopeKind.Notification: Notification(message, body.GetProperty("method").GetString()!!)
                case EnvelopeKind.Response: Response(message)
                case EnvelopeKind.ErrorResponse: ErrorResponse(message)
                default: throw InvalidOperationException("The envelope does not carry a message.")
            }
            transferred = true
            return classified
        } finally {
            if !transferred { document.Dispose() }
        }
    }

    private func ScanEnvelope(utf8 ReadOnlyMemory[uint8], out id ReadOnlyMemory[uint8]) EnvelopeKind {
        id = ReadOnlyMemory[uint8].Empty
        var reader = Utf8JsonReader(utf8.Span, JsonReaderOptions{MaxDepth: int32.MaxValue})
        if !reader.Read() { throw JsonException("Expected a JSON body.") }
        if reader.TokenType != JsonTokenType.StartObject {
            reader.Skip()
            let _ = reader.Read()
            return EnvelopeKind.Invalid
        }

        let shape = RpcEnvelopeShape()
        var idStart = 0
        var idLength = 0
        while reader.Read() && reader.TokenType != JsonTokenType.EndObject {
            let member = GetMember(reader.ValueSpan)
            let _ = reader.Read()
            shape.Record(member, reader.TokenType, reader.ValueSpan)
            if member == RpcMember.Id &&
               (reader.TokenType == JsonTokenType.String || reader.TokenType == JsonTokenType.Number) {
                idStart = int32(reader.TokenStartIndex)
                idLength = int32(reader.BytesConsumed) - idStart
            }
            if member == RpcMember.Error {
                shape.ValidError = ReadErrorObject(ref reader)
            } else {
                reader.Skip()
            }
        }
        let _ = reader.Read()
        let kind = shape.Kind
        if kind == EnvelopeKind.Request || kind == EnvelopeKind.Response || kind == EnvelopeKind.ErrorResponse {
            id = utf8.Slice(idStart, idLength)
        }
        return kind
    }

    private func ReadErrorObject(ref reader Utf8JsonReader) bool {
        if reader.TokenType != JsonTokenType.StartObject {
            reader.Skip()
            return false
        }
        let shape = RpcErrorShape()
        while reader.Read() && reader.TokenType != JsonTokenType.EndObject {
            let member = GetErrorMember(reader.ValueSpan)
            let _ = reader.Read()
            shape.Record(member, reader.TokenType, reader.ValueSpan)
            reader.Skip()
        }
        return shape.IsValid
    }

    internal func GetMember(name ReadOnlySpan[uint8]) RpcMember {
        if EqualsAscii(name, "jsonrpc") { return RpcMember.Version }
        if EqualsAscii(name, "id") { return RpcMember.Id }
        if EqualsAscii(name, "method") { return RpcMember.Method }
        if EqualsAscii(name, "result") { return RpcMember.Result }
        if EqualsAscii(name, "error") { return RpcMember.Error }
        return RpcMember.Other
    }

    internal func GetErrorMember(name ReadOnlySpan[uint8]) RpcErrorMember {
        if EqualsAscii(name, "code") { return RpcErrorMember.Code }
        if EqualsAscii(name, "message") { return RpcErrorMember.Message }
        return RpcErrorMember.Other
    }

    // Envelope names are ASCII. Compare escapes without decoding unrelated names,
    // which can contain the lone surrogates we repair only for accepted bodies.
    internal func EqualsAscii(escaped ReadOnlySpan[uint8], expected string) bool {
        if escaped.Length < expected.Length || escaped.Length > 6 * expected.Length { return false }
        var offset = 0
        for c in expected {
            if offset == escaped.Length { return false }
            if escaped[offset] == uint8('\\') {
                if escaped.Length - offset < 6 || escaped[offset + 1] != uint8('u') ||
                    HexCodeUnit(escaped, offset + 2) != int32(c) { return false }
                offset += 6
            } else {
                if escaped[offset] != uint8(c) { return false }
                offset += 1
            }
        }
        return offset == escaped.Length
    }

    // For d × 10^(exponent - fractionDigits), each trailing zero of d cancels
    // one negative power. Compare those counts without rounding or bounding d.
    internal func IsInteger(number ReadOnlySpan[uint8]) bool {
        var index = number[0] == uint8('-') ? 1 : 0
        var fractionDigits = 0
        var trailingZeroes = 0
        var fraction = false
        var nonZero = false
        while index < number.Length {
            let c = number[index]
            if c == uint8('e') || c == uint8('E') { break }
            if c == uint8('.') {
                fraction = true
            } else {
                if fraction { fractionDigits += 1 }
                if c == uint8('0') {
                    trailingZeroes += 1
                } else {
                    nonZero = true
                    trailingZeroes = 0
                }
            }
            index += 1
        }
        if !nonZero { return true }
        let requiredExponent = int64(fractionDigits - trailingZeroes)
        if index == number.Length { return requiredExponent <= 0L }
        index += 1
        let negative = number[index] == uint8('-')
        if negative || number[index] == uint8('+') { index += 1 }
        var magnitude = 0L
        let cap = int64(number.Length) + 1L
        for i in index ... number.Length {
            magnitude = Math.Min(cap, 10L * magnitude + int64(number[i]) - int64('0'))
        }
        let exponent = negative ? -magnitude : magnitude
        return exponent >= requiredExponent
    }

    // JSON syntax has already been checked. Only touch unpaired escapes, not literal
    // backslashes or valid pairs, and keep the original bytes for lossless forwarding.
    internal func SanitizeSurrogates(raw []uint8) []uint8 ->
        SanitizeSurrogates(raw, 0, raw.Length, false)

    internal func RepairInspectedIdInPlace(reply []uint8, start int32, length int32) {
        let _ = SanitizeSurrogates(reply, start, length, true)
    }

    private func SanitizeSurrogates(raw []uint8, start int32, length int32, inPlace bool) []uint8 {
        var copy = raw
        var offset = start
        let end = start + length
        while offset < end {
            let slash = Array.IndexOf[uint8](raw, uint8('\\'), offset, end - offset)
            if slash < 0 { break }
            offset = slash + 2
            if raw[slash + 1] != uint8('u') { continue }
            offset = slash + 6
            let code = HexCodeUnit(ReadOnlySpan[uint8](raw), slash + 2)
            if code < 0xD800 || code > 0xDFFF { continue }
            if code <= 0xDBFF && offset <= end - 6 &&
                raw[offset] == uint8('\\') && raw[offset + 1] == uint8('u') {
                let nextCode = HexCodeUnit(ReadOnlySpan[uint8](raw), offset + 2)
                if nextCode >= 0xDC00 && nextCode <= 0xDFFF {
                    offset += 6
                    continue
                }
            }
            if !inPlace && Object.ReferenceEquals(copy, raw) { copy = raw.AsSpan().ToArray() }
            copy[slash + 2] = uint8('F')
            copy[slash + 3] = uint8('F')
            copy[slash + 4] = uint8('F')
            copy[slash + 5] = uint8('D')
        }
        return copy
    }

    private func HexCodeUnit(raw ReadOnlySpan[uint8], start int32) int32 {
        var code = 0
        for i in start ... start + 4 {
            let c = int32(raw[i])
            let nibble = c <= int32('9') ? c - int32('0') : (c | 0x20) - int32('a') + 10
            code = (code << 4) | nibble
        }
        return code
    }
}

internal enum EnvelopeKind { Malformed, Invalid, Unknown, Request, Notification, Response, ErrorResponse }
internal enum RpcMember { Other, Version, Id, Method, Result, Error }
internal enum RpcErrorMember { Other, Code, Message }

internal class RpcEnvelopeShape {
    private var versionSeen bool
    private var method JsonTokenType
    private var id JsonTokenType
    private var integerId bool
    private var hasResult bool
    private var hasError bool
    private var valid bool = true
    internal var ValidError bool

    internal func Record(member RpcMember, token JsonTokenType, value ReadOnlySpan[uint8]) {
        switch member {
            case RpcMember.Version {
                valid = valid && !versionSeen && token == JsonTokenType.String && JsonRpcClassifier.EqualsAscii(value, "2.0")
                versionSeen = true
            }
            case RpcMember.Method {
                valid = valid && method == JsonTokenType.None
                method = token
            }
            case RpcMember.Id {
                valid = valid && id == JsonTokenType.None
                id = token
                integerId = token == JsonTokenType.Number && JsonRpcClassifier.IsInteger(value)
            }
            case RpcMember.Result {
                valid = valid && !hasResult
                hasResult = true
            }
            case RpcMember.Error {
                valid = valid && !hasError
                hasError = true
            }
            default { }
        }
    }

    internal prop Kind EnvelopeKind {
        get {
            if !valid || !versionSeen || (hasResult && hasError) { return EnvelopeKind.Invalid }
            if method != JsonTokenType.None {
                if method != JsonTokenType.String { return EnvelopeKind.Invalid }
                if id == JsonTokenType.None { return EnvelopeKind.Notification }
                return id == JsonTokenType.String || integerId ? EnvelopeKind.Request : EnvelopeKind.Invalid
            }
            if !hasResult && !hasError {
                return id == JsonTokenType.None ? EnvelopeKind.Unknown : EnvelopeKind.Invalid
            }
            if id != JsonTokenType.String && id != JsonTokenType.Number && id != JsonTokenType.Null {
                return EnvelopeKind.Invalid
            }
            if hasResult { return EnvelopeKind.Response }
            return ValidError ? EnvelopeKind.ErrorResponse : EnvelopeKind.Invalid
        }
    }
}

internal class RpcErrorShape {
    private var hasCode bool
    private var hasMessage bool
    private var valid bool = true
    internal prop IsValid bool -> valid && hasCode && hasMessage

    internal func Record(member RpcErrorMember, token JsonTokenType, value ReadOnlySpan[uint8]) {
        if member == RpcErrorMember.Code {
            valid = valid && !hasCode && token == JsonTokenType.Number && JsonRpcClassifier.IsInteger(value)
            hasCode = true
        } else if member == RpcErrorMember.Message {
            valid = valid && !hasMessage && token == JsonTokenType.String
            hasMessage = true
        }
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
