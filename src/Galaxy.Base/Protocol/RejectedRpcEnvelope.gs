package Galaxy.Base.Protocol

import System
import System.Buffers
import System.Collections.Generic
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
    private let placeholders Queue[int64] = Queue[int64]()
    private let shape RpcEnvelopeShape = RpcEnvelopeShape()
    private var state JsonReaderState = JsonReaderState(JsonReaderOptions{MaxDepth: 1000})
    private var used int32
    private var offset int64
    private var whitespace bool
    private var root JsonTokenType
    private var member RpcMember
    private var error RpcErrorShape?
    private var errorMember RpcErrorMember
    private var id []uint8 = Array.Empty[uint8]()
    private var idSeen bool
    private var failed bool

    internal func Feed(chunk ReadOnlySequence[uint8], isFinal bool) {
        if failed { return }
        try {
            for segment in chunk {
                ValidateUtf8(segment.Span, false)
                Compact(segment.Span)
            }
            if isFinal {
                ValidateUtf8(ReadOnlySpan[uint8].Empty, true)
                if scalar.IsActive {
                    scalar.EndInput()
                    EmitScalar()
                }
                Parse(true)
            }
        } catch (JsonException) {
            failed = true
        } catch (DecoderFallbackException) {
            failed = true
        }
    }

    internal func Failure() JsonRpcFailure? {
        let nullId = default(JsonElement)
        if failed || root == JsonTokenType.None { return JsonRpcFailure(JsonRpcClassifier.ParseErrorCode, nullId) }
        if root != JsonTokenType.StartObject || shape.Kind == EnvelopeKind.Invalid {
            return JsonRpcFailure(JsonRpcClassifier.InvalidRequestCode, nullId)
        }
        if shape.Kind != EnvelopeKind.Request { return nil }
        // An ID larger than the capture window cannot be echoed without
        // retaining an unbounded token or inventing a different ID.
        if id.Length == 0 { return JsonRpcFailure(JsonRpcClassifier.InvalidRequestCode, nullId) }
        return JsonRpcFailure(RetainedBytesBudget.RejectionCode,
            ReadId())
    }

    internal func TryGetResponseId(out result JsonElement) bool {
        result = default(JsonElement)
        if failed || root != JsonTokenType.StartObject || id.Length == 0 { return false }
        let kind = shape.Kind
        if kind != EnvelopeKind.Response && kind != EnvelopeKind.ErrorResponse { return false }
        result = ReadId()
        return true
    }

    private func ReadId() JsonElement ->
        JsonElement.Parse(ReadOnlySpan[uint8](JsonRpcClassifier.SanitizeSurrogates(id)))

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
        while i < span.Length {
            if scalar.IsActive {
                i += scalar.Consume(span.Slice(i))
                if scalar.IsComplete { EmitScalar() }
                continue
            }
            let value = span[i]
            if value == uint8('"') {
                scalar.StartString()
            } else if value == uint8('-') || (value >= uint8('0') && value <= uint8('9')) {
                scalar.StartNumber()
                whitespace = false
                continue
            } else if value == 32 || value == 9 || value == 10 || value == 13 {
                if !whitespace { EmitByte(32) }
                whitespace = true
                i += 1
                continue
            } else {
                EmitByte(value)
            }
            whitespace = false
            i += 1
        }
    }

    private func EmitScalar() {
        let span = scalar.Value
        if used + span.Length > bytes.Length { Parse(false) }
        if scalar.WasReduced { placeholders.Enqueue(offset + used) }
        span.CopyTo(bytes.AsSpan(used))
        used += span.Length
        scalar.Reset()
    }

    private func EmitByte(value uint8) {
        if used == bytes.Length { Parse(false) }
        bytes[used] = value
        used += 1
    }

    private func Parse(final bool) {
        let input = ReadOnlySpan[uint8](bytes, 0, used)
        var reader = Utf8JsonReader(input, final, state)
        while reader.Read() {
            let replaced = placeholders.TryPeek(out let marker) && marker == offset + reader.TokenStartIndex
            if replaced { let _ = placeholders.Dequeue() }
            Observe(ref reader, input, replaced)
        }
        state = reader.CurrentState
        let consumed = int32(reader.BytesConsumed)
        input.Slice(consumed).CopyTo(bytes.AsSpan())
        used -= consumed
        offset += consumed
    }

    private func Observe(ref reader Utf8JsonReader, input ReadOnlySpan[uint8], replaced bool) {
        let token = reader.TokenType
        if root == JsonTokenType.None { root = token }
        if root != JsonTokenType.StartObject { return }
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
                if member == RpcMember.Id && !idSeen {
                    idSeen = true
                    if !replaced && (token == JsonTokenType.String || token == JsonTokenType.Number) {
                        let start = int32(reader.TokenStartIndex)
                        id = input.Slice(start, int32(reader.BytesConsumed) - start).ToArray()
                    }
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
    internal const CaptureBytes int32 = 32 * 1024
    private enum NumberPart { Start, Sign, Zero, Digits, Dot, Fraction, Exponent, ExponentSign, ExponentDigits }

    shared {
        private let special SearchValues[uint8] = MakeStringSpecials()
        private let emptyString []uint8 = []uint8{34, 34}
        private let zero []uint8 = []uint8{48}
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

    internal prop Value ReadOnlySpan[uint8] {
        get {
            if !WasReduced { return capture.AsSpan(0, length) }
            if quoted { return ReadOnlySpan[uint8](emptyString) }
            let signedExponent = negativeExponent ? -exponent : exponent
            return ReadOnlySpan[uint8](!nonZero || signedExponent >= fractionDigits - trailingZeros ? zero : fraction)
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
