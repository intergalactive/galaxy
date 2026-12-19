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

    internal init(document JsonDocument, rawUtf8 ReadOnlyMemory[uint8], idStart int32, idLength int32) {
        this.document = document
        Body = document.RootElement
        RawUtf8 = rawUtf8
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
    public const InvalidRequestCode int32 = -32600
    public const ParseErrorCode int32 = -32700
    private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)
    private let nullId JsonElement = JsonElement.Parse("null")
    private let invalidRequestFailure JsonRpcFailure = JsonRpcFailure(InvalidRequestCode, nullId)
    private let invalidRequest JsonRpcClassification = InvalidRequest(invalidRequestFailure)
    internal let DepthLimit JsonRpcClassification =
        MakeFatalLimit(EnvelopeKind.DepthLimit, invalidRequestFailure)
    internal let IdLimit JsonRpcClassification =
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
        let inspection = Inspect(utf8)
        return Classify(utf8, inspection, tryAcceptResponse, ownsInput: false)
    }

    internal func Inspect(utf8 ReadOnlyMemory[uint8]) RpcInspection {
        try {
            let _ = strictUtf8.GetCharCount(utf8.Span)
            return ScanEnvelope(utf8.Span)
        } catch (JsonException) {
            return RpcInspection(EnvelopeKind.Malformed, JsonTokenType.None, 0, 0)
        } catch (DecoderFallbackException) {
            return RpcInspection(EnvelopeKind.Malformed, JsonTokenType.None, 0, 0)
        }
    }

    internal func Classify(utf8 ReadOnlyMemory[uint8], inspection RpcInspection,
                           tryAcceptResponse Func[JsonRpcIdToken, bool]?, ownsInput bool) JsonRpcClassification {
        let kind = inspection.Kind
        let idStart = inspection.IdStart
        let idLength = inspection.IdLength
        if kind == EnvelopeKind.DepthLimit { return DepthLimit }
        if kind == EnvelopeKind.IdLimit { return IdLimit }
        if kind == EnvelopeKind.Malformed { return parseError }
        if kind == EnvelopeKind.Invalid { return invalidRequest }
        let isReply = kind == EnvelopeKind.Response || kind == EnvelopeKind.ErrorResponse
        if kind == EnvelopeKind.Unknown || (isReply &&
            (tryAcceptResponse == nil || !tryAcceptResponse(JsonRpcIdToken(inspection.IdType, utf8.Slice(idStart, idLength))))) {
            return Unknown{}
        }

        let raw = ownsInput ? utf8 : ReadOnlyMemory[uint8](utf8.ToArray())
        var document JsonDocument
        try {
            let parserInput = SanitizeSurrogates(raw)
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

    private func ScanEnvelope(utf8 ReadOnlySpan[uint8]) RpcInspection {
        var id = JsonTokenType.None
        var idStart = 0
        var idLength = 0
        // Read one extra opener so the fatal violation is not confused with invalid JSON.
        var reader = Utf8JsonReader(utf8, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth + 1})
        if !reader.Read() { throw JsonException("Expected a JSON body.") }
        if reader.TokenType != JsonTokenType.StartObject {
            if !SkipValue(ref reader) { return RpcInspection(EnvelopeKind.DepthLimit, id, 0, 0) }
            let _ = reader.Read()
            return RpcInspection(EnvelopeKind.Invalid, id, 0, 0)
        }

        let shape = RpcEnvelopeShape()
        while reader.Read() && reader.TokenType != JsonTokenType.EndObject {
            let member = GetMember(reader.ValueSpan)
            let _ = reader.Read()
            let token = reader.TokenType
            shape.Record(member, token, reader.ValueSpan)
            switch member {
                case RpcMember.Id {
                    id = token
                    idStart = int32(reader.TokenStartIndex)
                    if !SkipValue(ref reader) { return RpcInspection(EnvelopeKind.DepthLimit, id, 0, 0) }
                    idLength = int32(reader.BytesConsumed) - idStart
                    if idLength > Limits.MaxRawRequestIdBytes { return RpcInspection(EnvelopeKind.IdLimit, id, 0, 0) }
                    continue
                }
                case RpcMember.Error {
                    if !ReadErrorObject(ref reader, out let validError) { return RpcInspection(EnvelopeKind.DepthLimit, id, 0, 0) }
                    shape.ValidError = validError
                    continue
                }
                default { }
            }
            if !SkipValue(ref reader) { return RpcInspection(EnvelopeKind.DepthLimit, id, 0, 0) }
        }
        let _ = reader.Read()
        return RpcInspection(shape.Kind, id, idStart, idLength)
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
        let shape = RpcErrorShape()
        while reader.Read() && reader.TokenType != JsonTokenType.EndObject {
            let member = GetErrorMember(reader.ValueSpan)
            let _ = reader.Read()
            shape.Record(member, reader.TokenType, reader.ValueSpan)
            if !SkipValue(ref reader) { return false }
        }
        validError = shape.IsValid
        return true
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

    internal func IsInteger(number ReadOnlySpan[uint8]) bool {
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
    private func SanitizeSurrogates(source ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
        let raw = source.Span
        var copy = Array.Empty[uint8]()
        var offset = 0
        while offset < raw.Length {
            let nextSlash = raw.Slice(offset).IndexOf(uint8('\\'))
            if nextSlash < 0 { break }
            let slash = offset + nextSlash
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
            if copy.Length == 0 { copy = raw.ToArray() }
            copy[slash + 2] = uint8('F')
            copy[slash + 3] = uint8('F')
            copy[slash + 4] = uint8('F')
            copy[slash + 5] = uint8('D')
        }
        return copy.Length == 0 ? source : ReadOnlyMemory[uint8](copy)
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

    // Future IDs may be allocated while a frame arrives. Only a definitely
    // unmatched ID can be discarded without attempting the final claim.
    public func MayAcceptResponse(id JsonRpcIdToken) bool {
        if !id.TryGetPositiveInt64(out let number) { return false }
        lock gate {
            return number > lastIssued || pending.Contains(number)
        }
    }
}
internal struct RpcInspection {
    internal let Kind EnvelopeKind
    internal let IdType JsonTokenType
    internal let IdStart int32
    internal let IdLength int32

    internal init(kind EnvelopeKind, idType JsonTokenType, idStart int32, idLength int32) {
        Kind = kind
        IdType = idType
        IdStart = idStart
        IdLength = idLength
    }
}

internal enum EnvelopeKind { Malformed, Invalid, Unknown, Request, Notification, Response, ErrorResponse, DepthLimit, IdLimit }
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
    internal prop HasRequestShape bool -> method == JsonTokenType.String && id != JsonTokenType.None
    internal func HasReplyShape(member RpcMember) bool ->
        method == JsonTokenType.None && (hasResult || hasError || member == RpcMember.Result || member == RpcMember.Error)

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
