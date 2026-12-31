package Galaxy.Base.Protocol

import System
import System.Buffers
import System.Text
import System.Text.Json

// Utf8JsonReader needs a complete token, even in incremental mode. Validate
// oversized scalar lexemes as they arrive and feed equivalent token types to
// the reader so that a single giant string cannot grow its input window.
internal class RejectedRpcEnvelope {
    private let scalar RejectedJsonScalar = RejectedJsonScalar()
    private let bytes []uint8 = [2 * RejectedJsonScalar.CaptureBytes + 16]uint8
    private let utf8 Decoder = UTF8Encoding(false, true).GetDecoder()
    private let chars []char = [4096]char
    // Keep both wire offsets even when an entire scalar becomes one byte.
    private data struct WireRange(Start int64, End int64)
    private let positions []WireRange = [2 * RejectedJsonScalar.CaptureBytes + 16]WireRange
    private var sourceOffset int64
    private var scalarStart int64
    private var idStart int64 = -1L
    private var shape RpcEnvelopeShape = RpcEnvelopeShape()
    private var state JsonReaderState = JsonReaderState(JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth + 1})
    private var used int32
    private var whitespace bool
    private var root JsonTokenType
    private var member RpcMember
    private var error RpcErrorShape?
    private var errorMember RpcErrorMember
    private var id []uint8 = Array.Empty[uint8]()
    private var idType JsonTokenType
    private var idSeen bool
    private var failed bool
    private var invalidUtf8 bool
    internal prop Limit JsonRpcClassification?
    internal prop RawId ReadOnlyMemory[uint8] -> ReadOnlyMemory[uint8](id)
    internal prop IdToken JsonRpcIdToken -> JsonRpcIdToken(idType, RawId)
    internal prop HasFailure bool -> failed || Limit != nil
    internal prop HasRequestShape bool -> shape.HasRequestShape
    internal prop HasReplyShape bool -> idSeen && shape.HasReplyShape(member, scalar.HasTruthyPrefix)
    internal prop Kind EnvelopeKind ->
        failed || root == JsonTokenType.None ? EnvelopeKind.Malformed :
        root != JsonTokenType.StartObject ? EnvelopeKind.Invalid : shape.Kind

    shared {
        private let whitespaceBytes SearchValues[uint8] = SearchValues.Create([]uint8{32, 9, 10, 13}.AsSpan())
    }

    internal func Feed(chunk ReadOnlySequence[uint8], isFinal bool) {
        if invalidUtf8 { return }
        try {
            for segment in chunk {
                ValidateUtf8(segment.Span, false)
            }
            if isFinal { ValidateUtf8(ReadOnlySpan[uint8].Empty, true) }
        } catch (DecoderFallbackException) {
            invalidUtf8 = true
            failed = true
            Limit = nil
            return
        }
        if failed || Limit != nil { return }
        try {
            for segment in chunk {
                Compact(segment.Span)
                if Limit != nil { return }
            }
            if isFinal {
                if scalar.IsActive {
                    EndScalarInput()
                    EmitScalar()
                }
                if Limit == nil { Parse(true) }
            } else {
                Parse(false)
            }
        } catch (JsonException) {
            failed = true
        }
    }

    internal func Reset() {
        scalar.Reset()
        utf8.Reset()
        sourceOffset = 0L
        scalarStart = 0L
        idStart = -1L
        shape = RpcEnvelopeShape()
        state = JsonReaderState(JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth + 1})
        used = 0
        whitespace = false
        root = JsonTokenType.None
        member = RpcMember.Other
        error = nil
        errorMember = RpcErrorMember.Other
        id = Array.Empty[uint8]()
        idType = JsonTokenType.None
        idSeen = false
        failed = false
        invalidUtf8 = false
        Limit = nil
    }

    private func ValidateUtf8(span ReadOnlySpan[uint8], final bool) {
        var remaining = span
        for {
            utf8.Convert(remaining, chars.AsSpan(), final, out let consumed, out _, out let completed)
            if completed { return }
            remaining = remaining.Slice(consumed)
        }
    }

    private func Compact(span ReadOnlySpan[uint8]) {
        var i = 0
        while i < span.Length && Limit == nil {
            if scalar.IsActive {
                let count = ConsumeScalar(span.Slice(i))
                i += count
                sourceOffset += count
                if scalar.IsComplete { EmitScalar() }
                continue
            }
            let value = span[i]
            if value == uint8('"') {
                scalar.StartString()
                scalarStart = sourceOffset
            } else if value == uint8('-') || (value >= uint8('0') && value <= uint8('9')) {
                scalar.StartNumber()
                scalarStart = sourceOffset
                whitespace = false
                continue
            } else if value == 32 || value == 9 || value == 10 || value == 13 {
                if !whitespace { EmitByte(32) }
                whitespace = true
                let next = span.Slice(i).IndexOfAnyExcept(whitespaceBytes)
                let count = next < 0 ? span.Length - i : next
                sourceOffset += count
                i += count
                continue
            } else {
                EmitByte(value)
            }
            whitespace = false
            i += 1
            sourceOffset += 1L
        }
    }

    private func ConsumeScalar(span ReadOnlySpan[uint8]) int32 {
        try {
            return scalar.Consume(span)
        } catch (JsonException) {
            // A malformed later lexeme must not mask a limit in a completed token.
            Parse(false)
            rethrow
        }
    }

    private func EndScalarInput() {
        try {
            scalar.EndInput()
        } catch (JsonException) {
            Parse(false)
            rethrow
        }
    }

    private func EmitScalar() {
        let span = scalar.Value
        if used + span.Length > bytes.Length { Parse(false) }
        if Limit != nil { return }
        span.CopyTo(bytes.AsSpan(used))
        let last = span.Length - 1
        for i in 0 ... span.Length {
            positions[used + i] = WireRange(scalarStart + i, i == last ? sourceOffset : scalarStart + i + 1L)
        }
        used += span.Length
        scalar.Reset()
    }

    private func EmitByte(value uint8) {
        if used == bytes.Length { Parse(false) }
        if Limit != nil { return }
        bytes[used] = value
        positions[used] = WireRange(sourceOffset, sourceOffset + 1L)
        used += 1
    }

    private func Parse(final bool) {
        let input = ReadOnlySpan[uint8](bytes, 0, used)
        var reader = Utf8JsonReader(input, final, state)
        while reader.Read() {
            Observe(ref reader, input)
            if Limit != nil { return }
        }
        state = reader.CurrentState
        let consumed = int32(reader.BytesConsumed)
        input.Slice(consumed).CopyTo(bytes.AsSpan())
        positions.AsSpan(consumed, used - consumed).CopyTo(positions.AsSpan())
        used -= consumed
    }

    private func Observe(ref reader Utf8JsonReader, input ReadOnlySpan[uint8]) {
        let token = reader.TokenType
        let opener = token == JsonTokenType.StartObject || token == JsonTokenType.StartArray
        if opener && reader.CurrentDepth >= Limits.MaxJsonNestingDepth {
            Limit = JsonRpcClassifier.DepthLimit
            return
        }
        if root == JsonTokenType.None { root = token }
        if root != JsonTokenType.StartObject { return }
        if idStart >= 0L && reader.CurrentDepth == 1 && (token == JsonTokenType.EndObject || token == JsonTokenType.EndArray) {
            if positions[int32(reader.BytesConsumed) - 1].End - idStart > Limits.MaxRawRequestIdBytes {
                Limit = JsonRpcClassifier.IdLimit
            }
            idStart = -1L
        }
        if reader.CurrentDepth == 1 {
            if token == JsonTokenType.PropertyName {
                member = JsonRpcClassifier.GetMember(reader.ValueSpan)
            } else if let currentError = error {
                if token == JsonTokenType.EndObject {
                    shape.ValidError = currentError.IsValid
                    error = nil
                }
            } else if member != RpcMember.Other {
                shape.Record(member, token, reader.ValueSpan)
                if member == RpcMember.Id {
                    let start = int32(reader.TokenStartIndex)
                    let end = int32(reader.BytesConsumed)
                    if opener {
                        idStart = positions[start].Start
                    } else if positions[end - 1].End - positions[start].Start > Limits.MaxRawRequestIdBytes {
                        Limit = JsonRpcClassifier.IdLimit
                        return
                    } else if !idSeen && (token == JsonTokenType.String || token == JsonTokenType.Number || token == JsonTokenType.Null) {
                        idType = token
                        id = input.Slice(start, end - start).ToArray()
                    }
                    idSeen = true
                }
                if member == RpcMember.Error {
                    shape.ValidError = false
                    if token == JsonTokenType.StartObject { error = RpcErrorShape() }
                }
                member = RpcMember.Other
            }
        } else if reader.CurrentDepth == 2 {
            if let currentError = error {
                if token == JsonTokenType.PropertyName {
                    errorMember = JsonRpcClassifier.GetErrorMember(reader.ValueSpan)
                } else if errorMember != RpcErrorMember.Other {
                    currentError.Record(errorMember, token, reader.ValueSpan)
                    errorMember = RpcErrorMember.Other
                }
            }
        }
    }
}

internal class RejectedJsonScalar {
    internal const CaptureBytes int32 = Limits.MaxRawRequestIdBytes
    private enum NumberPart { Start, Sign, Zero, Digits, Dot, Fraction, Exponent, ExponentSign, ExponentDigits }

    shared {
        private let special SearchValues[uint8] = MakeStringSpecials()
        private let nonemptyString []uint8 = []uint8{34, 120, 34}
        private let zero []uint8 = []uint8{48}
        private let one []uint8 = []uint8{49}
        private let fraction []uint8 = []uint8{48, 46, 53}

        private func MakeStringSpecials() SearchValues[uint8] {
            let bytes = [34]uint8
            for i in 0 ... 32 { bytes[i] = uint8(i) }
            bytes[32] = 34
            bytes[33] = 92
            return SearchValues.Create(ReadOnlySpan[uint8](bytes))
        }
    }

    private let capture []uint8 = [CaptureBytes]uint8
    private var length int32
    private var quoted bool
    private var escaping bool
    private var hexRemaining int32
    private var number NumberPart
    private var fractionDigits int64
    private var trailingZeros int64
    private var nonZero bool
    private var exponent int64
    private var negativeExponent bool
    internal var IsActive bool
    internal var IsComplete bool
    internal var WasReduced bool

    // An unfinished string has no closing quote in its capture. For numbers,
    // nonZero tracks only significand digits, not the exponent.
    internal prop HasTruthyPrefix bool -> IsActive && !IsComplete && (quoted ? WasReduced || length > 1 : nonZero)

    internal prop Value ReadOnlySpan[uint8] {
        get {
            if !WasReduced { return capture.AsSpan(0, length) }
            if quoted { return ReadOnlySpan[uint8](nonemptyString) }
            if !nonZero { return ReadOnlySpan[uint8](zero) }
            let signedExponent = negativeExponent ? -exponent : exponent
            return ReadOnlySpan[uint8](signedExponent >= fractionDigits - trailingZeros ? one : fraction)
        }
    }

    internal func StartString() {
        IsActive = true
        quoted = true
        capture[0] = 34
        length = 1
    }

    internal func StartNumber() { IsActive = true }

    internal func Reset() {
        IsActive = false
        IsComplete = false
        WasReduced = false
        quoted = false
        escaping = false
        hexRemaining = 0
        length = 0
        number = NumberPart.Start
        fractionDigits = 0L
        trailingZeros = 0L
        nonZero = false
        exponent = 0L
        negativeExponent = false
    }

    internal func Consume(bytes ReadOnlySpan[uint8]) int32 {
        let count = quoted ? ReadString(bytes) : ReadNumber(bytes)
        if !WasReduced {
            if count > capture.Length - length {
                WasReduced = true
            } else {
                bytes.Slice(0, count).CopyTo(capture.AsSpan(length))
                length += count
            }
        }
        return count
    }

    internal func EndInput() {
        if quoted { throw JsonException("Unterminated JSON string.") }
        EndNumber()
    }

    private func ReadString(bytes ReadOnlySpan[uint8]) int32 {
        var i = 0
        while i < bytes.Length {
            if hexRemaining == 0 && !escaping {
                let next = bytes.Slice(i).IndexOfAny(special)
                if next < 0 { return bytes.Length }
                i += next
            }
            let c = bytes[i]
            i += 1
            if hexRemaining != 0 {
                let lower = c | 32
                if !IsDigit(c) && (lower < int32('a') || lower > int32('f')) {
                    throw JsonException("Invalid JSON Unicode escape.")
                }
                hexRemaining -= 1
            } else if escaping {
                escaping = false
                switch c {
                    case 117 { hexRemaining = 4 }
                    case 34 or 92 or 47 or 98 or 102 or 110 or 114 or 116 { }
                    default { throw JsonException("Invalid JSON string escape.") }
                }
            } else if c == 34 {
                IsComplete = true
                return i
            } else if c == 92 {
                escaping = true
            } else {
                throw JsonException("Unescaped control byte in a JSON string.")
            }
        }
        return i
    }

    private func ReadNumber(bytes ReadOnlySpan[uint8]) int32 {
        for i in 0 ... bytes.Length {
            let c = bytes[i]
            if !IsDigit(c) && c != 45 && c != 43 && c != 46 && c != 101 && c != 69 {
                EndNumber()
                return i
            }
            let next = switch number {
                case NumberPart.Start: c == 45 ? NumberPart.Sign : FirstDigit(c)
                case NumberPart.Sign: FirstDigit(c)
                case NumberPart.Zero: NumberSeparator(c)
                case NumberPart.Digits: IsDigit(c) ? NumberPart.Digits : NumberSeparator(c)
                case NumberPart.Dot: RequireDigit(c, NumberPart.Fraction)
                case NumberPart.Fraction: IsDigit(c) ? NumberPart.Fraction : ReadExponent(c)
                case NumberPart.Exponent: c == 45 || c == 43 ? NumberPart.ExponentSign : RequireDigit(c, NumberPart.ExponentDigits)
                default: RequireDigit(c, NumberPart.ExponentDigits)
            }
            if next == NumberPart.Fraction { fractionDigits += 1L }
            if next == NumberPart.ExponentSign { negativeExponent = c == 45 }
            if next == NumberPart.ExponentDigits {
                exponent = Math.Min(1L + int32.MaxValue, exponent * 10L + int64(c) - 48L)
            } else if IsDigit(c) {
                if c == 48 { trailingZeros += 1L }
                else {
                    trailingZeros = 0L
                    nonZero = true
                }
            }
            number = next
        }
        return bytes.Length
    }

    private func EndNumber() {
        if number != NumberPart.Zero && number != NumberPart.Digits &&
           number != NumberPart.Fraction && number != NumberPart.ExponentDigits {
            throw JsonException("Invalid JSON number.")
        }
        IsComplete = true
    }

    private func FirstDigit(c uint8) NumberPart -> c == 48 ? NumberPart.Zero : RequireDigit(c, NumberPart.Digits)
    private func NumberSeparator(c uint8) NumberPart -> c == 46 ? NumberPart.Dot : ReadExponent(c)
    private func ReadExponent(c uint8) NumberPart {
        if c != 101 && c != 69 { throw JsonException("Invalid JSON number.") }
        return NumberPart.Exponent
    }

    private func RequireDigit(c uint8, next NumberPart) NumberPart {
        if !IsDigit(c) { throw JsonException("Invalid JSON number.") }
        return next
    }

    private func IsDigit(c uint8) bool -> c >= 48 && c <= 57
}
