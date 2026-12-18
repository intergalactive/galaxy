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
    FatalLimit(LimitName string, Maximum int32, Failure JsonRpcFailure);
    Unknown
}

public data class JsonRpcFailure(Code int32, Id JsonElement)

public struct JsonRpcIdToken {
    public prop TokenType JsonTokenType
    public prop RawUtf8 ReadOnlyMemory[uint8]

    internal init(tokenType JsonTokenType, rawUtf8 ReadOnlyMemory[uint8]) {
        TokenType = tokenType
        RawUtf8 = rawUtf8
    }

    public func TryGetPositiveInt64(out value int64) bool {
        value = 0L
        return TokenType == JsonTokenType.Number && JsonRpcClassifier.TryParsePositiveInt64(RawUtf8.Span, out value)
    }
}

public class JsonRpcMessage : IDisposable {
    private let document JsonDocument
    public prop Body JsonElement
    public prop RawUtf8 ReadOnlyMemory[uint8]
    public prop Id JsonElement
    public prop RawIdUtf8 ReadOnlyMemory[uint8]
    public prop Parameters JsonElement?

    internal init(document JsonDocument, rawUtf8 []uint8, idStart int32, idLength int32) {
        this.document = document
        Body = document.RootElement
        RawUtf8 = ReadOnlyMemory[uint8](rawUtf8)
        let _ = Body.TryGetProperty("id", out let id)
        Id = id
        RawIdUtf8 = RawUtf8.Slice(idStart, idLength)
        if Body.TryGetProperty("params", out let parameters) && parameters.ValueKind != JsonValueKind.Null {
            Parameters = parameters
        }
    }

    public func WriteIdValue(writer Utf8JsonWriter) {
        if RawIdUtf8.IsEmpty {
            writer.WriteNullValue()
        } else {
            writer.WriteRawValue(RawIdUtf8.Span, skipInputValidation: true)
        }
    }

    public func Dispose() { document.Dispose() }
}

public shared class JsonRpcClassifier {
    private enum EnvelopeKind { Invalid, Unknown, Request, Notification, Response, ErrorResponse, DepthLimit, IdLimit }
    private enum Member { Other, Version, Id, Method, Result, Error }

    public const InvalidRequestCode int32 = -32600
    public const ParseErrorCode int32 = -32700
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)
    private let nullId JsonElement = JsonElement.Parse("null")
    private let invalidRequestFailure JsonRpcFailure = JsonRpcFailure(InvalidRequestCode, nullId)
    private let invalidRequest JsonRpcClassification = InvalidRequest(invalidRequestFailure)
    private let depthLimit JsonRpcClassification =
        MakeFatalLimit(EnvelopeKind.DepthLimit, invalidRequestFailure)
    private let idLimit JsonRpcClassification =
        MakeFatalLimit(EnvelopeKind.IdLimit, invalidRequestFailure)
    private let parseError JsonRpcClassification = ParseError(JsonRpcFailure(ParseErrorCode, nullId))

    private func MakeFatalLimit(kind EnvelopeKind, failure JsonRpcFailure) JsonRpcClassification ->
        switch kind {
            case EnvelopeKind.DepthLimit: FatalLimit("nesting", Limits.MaxJsonNestingDepth, failure)
            case EnvelopeKind.IdLimit: FatalLimit("id", Limits.MaxRawRequestIdBytes, failure)
            default: throw ArgumentOutOfRangeException("kind")
        }

    // Keep the input stable until classification returns. Accepted outcomes own a
    // message that the caller disposes after dispatch. The response hook only borrows its id.
    public func Classify(utf8 ReadOnlyMemory[uint8], tryAcceptResponse Func[JsonRpcIdToken, bool]? = nil) JsonRpcClassification {
        var kind EnvelopeKind
        var id JsonTokenType
        var idStart int32
        var idLength int32
        try {
            let _ = strictUtf8.GetCharCount(utf8.Span)
            kind = ScanEnvelope(utf8.Span, out id, out idStart, out idLength)
        } catch (JsonException) {
            return parseError
        } catch (DecoderFallbackException) {
            return parseError
        }

        if kind == EnvelopeKind.DepthLimit { return depthLimit }
        if kind == EnvelopeKind.IdLimit { return idLimit }
        if kind == EnvelopeKind.Invalid { return invalidRequest }
        let isReply = kind == EnvelopeKind.Response || kind == EnvelopeKind.ErrorResponse
        if kind == EnvelopeKind.Unknown || (isReply &&
            (tryAcceptResponse == nil || !tryAcceptResponse(JsonRpcIdToken(id, utf8.Slice(idStart, idLength))))) {
            return Unknown{}
        }

        let raw = utf8.ToArray()
        var document JsonDocument
        try {
            let parserInput = ReadOnlyMemory[uint8](SanitizeSurrogates(raw))
            document = JsonDocument.Parse(parserInput, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        } catch (JsonException) {
            return parseError
        }
        var transferred = false
        try {
            let body = document.RootElement
            let message = JsonRpcMessage(document, raw, idStart, idLength)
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

    private func ScanEnvelope(
        utf8 ReadOnlySpan[uint8], out id JsonTokenType, out idStart int32, out idLength int32
    ) EnvelopeKind {
        id = JsonTokenType.None
        idStart = 0
        idLength = 0
        // Read one extra opener so the fatal violation is not confused with invalid JSON.
        var reader = Utf8JsonReader(utf8, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth + 1})
        if !reader.Read() { throw JsonException("Expected a JSON body.") }
        if reader.TokenType != JsonTokenType.StartObject {
            if !SkipValue(ref reader) { return EnvelopeKind.DepthLimit }
            let _ = reader.Read()
            return EnvelopeKind.Invalid
        }

        var versionSeen = false
        var method = JsonTokenType.None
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
                    idStart = int32(reader.TokenStartIndex)
                    if !SkipValue(ref reader) { return EnvelopeKind.DepthLimit }
                    idLength = int32(reader.BytesConsumed) - idStart
                    if idLength > Limits.MaxRawRequestIdBytes { return EnvelopeKind.IdLimit }
                    continue
                }
                case Member.Result {
                    valid = valid && !hasResult
                    hasResult = true
                }
                case Member.Error {
                    valid = valid && !hasError
                    hasError = true
                    if !ReadErrorObject(ref reader, out validError) { return EnvelopeKind.DepthLimit }
                    continue
                }
                case Member.Other { }
            }
            if !SkipValue(ref reader) { return EnvelopeKind.DepthLimit }
        }
        let _ = reader.Read()
        if !valid || !versionSeen || (hasResult && hasError) { return EnvelopeKind.Invalid }
        if method != JsonTokenType.None {
            if method != JsonTokenType.String || hasResult || hasError { return EnvelopeKind.Invalid }
            if id == JsonTokenType.None { return EnvelopeKind.Notification }
            return id == JsonTokenType.String ||
                (id == JsonTokenType.Number && IsInteger(utf8.Slice(idStart, idLength)))
                ? EnvelopeKind.Request : EnvelopeKind.Invalid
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

    private func SkipValue(ref reader Utf8JsonReader) bool {
        let depth = reader.CurrentDepth
        if reader.TokenType != JsonTokenType.StartObject && reader.TokenType != JsonTokenType.StartArray { return true }
        if depth >= Limits.MaxJsonNestingDepth { return false }
        while reader.Read() && reader.CurrentDepth > depth {
            if reader.CurrentDepth >= Limits.MaxJsonNestingDepth &&
                (reader.TokenType == JsonTokenType.StartObject || reader.TokenType == JsonTokenType.StartArray) {
                return false
            }
        }
        return true
    }

    private func ReadErrorObject(ref reader Utf8JsonReader, out validError bool) bool {
        validError = false
        if reader.TokenType != JsonTokenType.StartObject {
            return SkipValue(ref reader)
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
            if !SkipValue(ref reader) { return false }
        }
        validError = valid && hasCode && hasMessage
        return true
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

    private func IsInteger(number ReadOnlySpan[uint8]) bool {
        let (_, digits, power, _) = DecimalLayout(number)
        return digits == 0 || power >= 0L
    }

    internal func TryParsePositiveInt64(number ReadOnlySpan[uint8], out value int64) bool {
        value = 0L
        if number[0] == uint8('-') { return false }
        let (end, digits, power, exponentOverflow) = DecimalLayout(number)
        if exponentOverflow || digits == 0 || power < 0L || digits + power > 19L { return false }
        var parsed = 0L
        for i in 0 ... end {
            if number[i] == uint8('.') { continue }
            let digit = int64(number[i]) - int64('0')
            if parsed > (int64.MaxValue - digit) / 10L { return false }
            parsed = parsed * 10L + digit
        }
        for i in 0 ... int32(power) {
            if parsed > int64.MaxValue / 10L { return false }
            parsed *= 10L
        }
        value = parsed
        return true
    }

    // Drop trailing zeros from the significand, then fold those zeros and the
    // decimal point into the exponent. The token has already passed JSON syntax validation.
    private func DecimalLayout(number ReadOnlySpan[uint8]) (int32, int32, int64, bool) {
        var index = number[0] == uint8('-') ? 1 : 0
        var fractionDigits = 0
        var trailingZeroes = 0
        var significantDigits = 0
        var significantEnd = 0
        var fraction = false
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
                    significantDigits += significantDigits == 0 ? 1 : trailingZeroes + 1
                    significantEnd = index + 1
                    trailingZeroes = 0
                }
            }
            index += 1
        }
        let shift = int64(trailingZeroes - fractionDigits)
        if significantDigits == 0 || index == number.Length {
            return (significantEnd, significantDigits, shift, false)
        }
        index += 1
        let negative = number[index] == uint8('-')
        if negative || number[index] == uint8('+') { index += 1 }
        var magnitude = 0L
        // Beyond this bound neither the decimal shift nor the 19-digit Int64
        // range can rescue the exponent. Keep its sign for IsInteger only.
        let cap = int64(number.Length) + 19L
        for i in index ... number.Length {
            magnitude = 10L * magnitude + int64(number[i]) - int64('0')
            if magnitude > cap {
                return (significantEnd, significantDigits, negative ? -cap : cap, true)
            }
        }
        let exponent = negative ? -magnitude : magnitude
        return (significantEnd, significantDigits, exponent + shift, false)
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

    public func TryAcceptResponse(id JsonRpcIdToken) bool ->
        id.TryGetPositiveInt64(out let number) && TryRemove(number)
}
