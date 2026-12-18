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
    private enum EnvelopeKind { Invalid, Unknown, Request, Notification, Response, ErrorResponse }
    private enum Member { Other, Version, Id, Method, Result, Error }

    public const InvalidRequestCode int32 = -32600
    public const ParseErrorCode int32 = -32700
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)
    private let nullId JsonElement = JsonElement.Parse("null")
    private let invalidRequest JsonRpcClassification = InvalidRequest(JsonRpcFailure(InvalidRequestCode, nullId))
    private let parseError JsonRpcClassification = ParseError(JsonRpcFailure(ParseErrorCode, nullId))

    // Keep the input stable until classification returns. Accepted outcomes own a
    // message that the caller disposes after dispatch. The response hook only borrows its id.
    public func Classify(utf8 ReadOnlyMemory[uint8], tryAcceptResponse Func[JsonElement, bool]? = nil) JsonRpcClassification {
        var kind EnvelopeKind
        try {
            let _ = strictUtf8.GetCharCount(utf8.Span)
            kind = ScanEnvelope(utf8.Span)
        } catch (JsonException) {
            return parseError
        } catch (DecoderFallbackException) {
            return parseError
        }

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

    private func ScanEnvelope(utf8 ReadOnlySpan[uint8]) EnvelopeKind {
        var reader = Utf8JsonReader(utf8, JsonReaderOptions{MaxDepth: int32.MaxValue})
        if !reader.Read() { throw JsonException("Expected a JSON body.") }
        if reader.TokenType != JsonTokenType.StartObject {
            reader.Skip()
            let _ = reader.Read()
            return EnvelopeKind.Invalid
        }

        var versionSeen = false
        var method = JsonTokenType.None
        var id = JsonTokenType.None
        var integerId = false
        var hasResult = false
        var hasError = false
        var validError = false
        var valid = true
        while reader.Read() && reader.TokenType != JsonTokenType.EndObject {
            let member = GetMember(reader.ValueSpan)
            let _ = reader.Read()
            let token = reader.TokenType
            switch member {
                case Member.Version {
                    valid = valid && !versionSeen && token == JsonTokenType.String && EqualsAscii(reader.ValueSpan, "2.0")
                    versionSeen = true
                }
                case Member.Method {
                    valid = valid && method == JsonTokenType.None
                    method = token
                }
                case Member.Id {
                    valid = valid && id == JsonTokenType.None
                    id = token
                    integerId = token == JsonTokenType.Number && IsInteger(reader.ValueSpan)
                }
                case Member.Result {
                    valid = valid && !hasResult
                    hasResult = true
                }
                case Member.Error {
                    valid = valid && !hasError
                    hasError = true
                    validError = ReadErrorObject(ref reader)
                    continue
                }
                case Member.Other { }
            }
            reader.Skip()
        }
        let _ = reader.Read()
        if !valid || !versionSeen || (hasResult && hasError) { return EnvelopeKind.Invalid }
        if method != JsonTokenType.None {
            if method != JsonTokenType.String || hasResult || hasError { return EnvelopeKind.Invalid }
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
        return validError ? EnvelopeKind.ErrorResponse : EnvelopeKind.Invalid
    }

    private func ReadErrorObject(ref reader Utf8JsonReader) bool {
        if reader.TokenType != JsonTokenType.StartObject {
            reader.Skip()
            return false
        }
        var hasCode = false
        var hasMessage = false
        var valid = true
        while reader.Read() && reader.TokenType != JsonTokenType.EndObject {
            let name = reader.ValueSpan
            let isCode = EqualsAscii(name, "code")
            let isMessage = EqualsAscii(name, "message")
            let _ = reader.Read()
            if isCode {
                valid = valid && !hasCode && reader.TokenType == JsonTokenType.Number && IsInteger(reader.ValueSpan)
                hasCode = true
            } else if isMessage {
                valid = valid && !hasMessage && reader.TokenType == JsonTokenType.String
                hasMessage = true
            }
            reader.Skip()
        }
        return valid && hasCode && hasMessage
    }

    private func GetMember(name ReadOnlySpan[uint8]) Member {
        if EqualsAscii(name, "jsonrpc") { return Member.Version }
        if EqualsAscii(name, "id") { return Member.Id }
        if EqualsAscii(name, "method") { return Member.Method }
        if EqualsAscii(name, "result") { return Member.Result }
        if EqualsAscii(name, "error") { return Member.Error }
        return Member.Other
    }

    // Envelope names are ASCII. Compare escapes without decoding unrelated names,
    // which can contain the lone surrogates we repair only for accepted bodies.
    private func EqualsAscii(escaped ReadOnlySpan[uint8], expected string) bool {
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
    private func IsInteger(number ReadOnlySpan[uint8]) bool {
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
    private func SanitizeSurrogates(raw []uint8) []uint8 {
        var copy = raw
        var offset = 0
        while offset < raw.Length {
            let slash = Array.IndexOf[uint8](raw, uint8('\\'), offset)
            if slash < 0 { break }
            offset = slash + 2
            if raw[slash + 1] != uint8('u') { continue }
            offset = slash + 6
            let code = HexCodeUnit(ReadOnlySpan[uint8](raw), slash + 2)
            if code < 0xD800 || code > 0xDFFF { continue }
            if code <= 0xDBFF && offset <= raw.Length - 6 &&
                raw[offset] == uint8('\\') && raw[offset + 1] == uint8('u') {
                let nextCode = HexCodeUnit(ReadOnlySpan[uint8](raw), offset + 2)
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
