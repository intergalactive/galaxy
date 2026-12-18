package Spike.S1.Transport

import System
import System.Globalization
import System.IO
import System.Text
import System.Text.Json

public enum RpcMessageKind {
    Ping,
    Sleep,
    Stats,
    CancelRequest,
    Notification,
    UnknownMethod,
    InvalidRequest,
    ParseError
}

public data class ParsedRpcMessage(
    Kind RpcMessageKind,
    IdKey string?,
    IdRawJson string?,
    Method string?,
    Seq int64?,
    SleepMs float64,
    CancelTargetIdKey string?,
    ErrorMessage string?
)

public shared class JsonRpcProtocol {
    public const ParseErrorCode int32 = -32700
    public const InvalidRequestCode int32 = -32600
    public const MethodNotFoundCode int32 = -32601
    public const ServerBusyCode int32 = -32000
    public const RequestCancelledCode int32 = -32800
    // Maximum non-infinite timeout accepted by .NET Task.Delay / TimeProvider.CreateTimer (uint.MaxValue - 1 ms).
    public const MaxSleepMs float64 = 4294967294.0

    private const MaxEncodedErrorMessageBytes int32 = 96
    private let errorDetailsTooLarge JsonEncodedText = JsonEncodedText.Encode("Error details exceeded the response limit.")
    // Measure the widest envelopes using a one-byte ID; error text is bounded after JSON escaping.
    private let maxReplyEnvelopeBytes int32 = Math.Max(
        Math.Max(
            BuildPongPayload("0", int64.MinValue).Length,
            BuildSleepResultPayload("0", float64.MinValue, int64.MinValue).Length
        ),
        Math.Max(
            BuildStatsPayload("0", int64.MinValue, int64.MinValue, int64.MinValue, int32.MinValue).Length,
            BuildErrorPayload("0", int32.MinValue, String('x', MaxEncodedErrorMessageBytes)).Length
        )
    ) - 1
    public prop MaxIdBytes int32 -> ContentLengthFramer.MaxBodyBytes - maxReplyEnvelopeBytes

    internal func GetReplyReservationBytes(idRawJson string?) int32 {
        // Reserve the larger of the retained UTF-16 ID and the framed UTF-8 size.
        // Only the writer materializes a reply's frame.
        let idBytes = if let id = idRawJson { Encoding.UTF8.GetByteCount(id) } else { 4 }
        let frameBytes = idBytes + maxReplyEnvelopeBytes + ContentLengthFramer.MaxEncodedHeaderBytes
        return Math.Max(2 * (idRawJson?.Length ?? 0), frameBytes)
    }

    public func ParseMessage(payload []uint8) ParsedRpcMessage {
        try {
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](payload))
            let root = doc.RootElement
            if root.ValueKind != JsonValueKind.Object {
                return ParsedRpcMessage(
                    RpcMessageKind.InvalidRequest,
                    nil,
                    nil,
                    nil,
                    nil,
                    0.0,
                    nil,
                    "JSON-RPC message must be a JSON object."
                )
            }

            let hasId = root.TryGetProperty("id", out let idProp)
            var idKey string? = nil
            let idRawJson = if hasId { GetRawId(idProp) } else { nil }
            if let raw = idRawJson {
                if Encoding.UTF8.GetByteCount(raw) > MaxIdBytes {
                    return ParsedRpcMessage(
                        RpcMessageKind.InvalidRequest,
                        nil,
                        nil,
                        nil,
                        nil,
                        0.0,
                        nil,
                        "JSON-RPC 'id' is too large to echo in a response."
                    )
                }
                idKey = FormatIdKey(idProp, raw)
            }

            if !root.TryGetProperty("jsonrpc", out let versionProp) ||
               versionProp.ValueKind != JsonValueKind.String ||
               !versionProp.ValueEquals("2.0") {
                return ParsedRpcMessage(
                    RpcMessageKind.InvalidRequest,
                    idKey,
                    idRawJson,
                    nil,
                    nil,
                    0.0,
                    nil,
                    "Missing or invalid 'jsonrpc' version (expected string \"2.0\")."
                )
            }

            if !root.TryGetProperty("method", out let methodProp) || methodProp.ValueKind != JsonValueKind.String {
                return ParsedRpcMessage(
                    RpcMessageKind.InvalidRequest,
                    idKey,
                    idRawJson,
                    nil,
                    nil,
                    0.0,
                    nil,
                    "Missing or non-string 'method' property."
                )
            }
            let method = methodProp.GetString() ?? ""

            if hasId && idRawJson == nil {
                return ParsedRpcMessage(
                    RpcMessageKind.InvalidRequest,
                    nil,
                    nil,
                    method,
                    nil,
                    0.0,
                    nil,
                    "JSON-RPC 'id' must be a non-null number or string."
                )
            }

            if method == "$/cancelRequest" {
                var cancelTargetKey string? = nil
                if root.TryGetProperty("params", out let cancelParams) &&
                   cancelParams.ValueKind == JsonValueKind.Object &&
                   cancelParams.TryGetProperty("id", out let cancelIdProp) {
                    if let raw = GetRawId(cancelIdProp) {
                        cancelTargetKey = FormatIdKey(cancelIdProp, raw)
                    }
                }
                return ParsedRpcMessage(
                    RpcMessageKind.CancelRequest,
                    idKey,
                    idRawJson,
                    method,
                    nil,
                    0.0,
                    cancelTargetKey,
                    nil
                )
            }

            // Per JSON-RPC 2.0, valid messages without an 'id' member are notifications and must not receive replies.
            if !hasId {
                return ParsedRpcMessage(
                    RpcMessageKind.Notification,
                    nil,
                    nil,
                    method,
                    nil,
                    0.0,
                    nil,
                    nil
                )
            }

            if method == "ping" {
                var seq int64? = nil
                if root.TryGetProperty("params", out let pingParams) &&
                   pingParams.ValueKind == JsonValueKind.Object &&
                   pingParams.TryGetProperty("seq", out let seqProp) &&
                   seqProp.ValueKind == JsonValueKind.Number &&
                   seqProp.TryGetInt64(out let parsedSeq) {
                    seq = parsedSeq
                }
                return ParsedRpcMessage(RpcMessageKind.Ping, idKey, idRawJson, method, seq, 0.0, nil, nil)
            }

            if method == "sleep" {
                var sleepMs float64 = 0.0
                var hasDuration = false
                if root.TryGetProperty("params", out let sleepParams) && sleepParams.ValueKind == JsonValueKind.Object {
                    if sleepParams.TryGetProperty("ms", out let msProp) && msProp.ValueKind == JsonValueKind.Number {
                        if msProp.TryGetDouble(out let parsedMs) {
                            sleepMs = parsedMs
                            hasDuration = true
                        }
                    } else if sleepParams.TryGetProperty("seconds", out let secProp) && secProp.ValueKind == JsonValueKind.Number {
                        if secProp.TryGetDouble(out let parsedSec) {
                            sleepMs = parsedSec * 1000.0
                            hasDuration = true
                        }
                    }
                }
                if !hasDuration ||
                   float64.IsNaN(sleepMs) ||
                   float64.IsInfinity(sleepMs) ||
                   sleepMs < 0.0 ||
                   sleepMs > MaxSleepMs {
                    return ParsedRpcMessage(
                        RpcMessageKind.InvalidRequest,
                        idKey,
                        idRawJson,
                        method,
                        nil,
                        0.0,
                        nil,
                        "Request 'sleep' duration must be a finite value in [0, 4294967294] ms."
                    )
                }
                return ParsedRpcMessage(RpcMessageKind.Sleep, idKey, idRawJson, method, nil, sleepMs, nil, nil)
            }

            if method == "stats" {
                return ParsedRpcMessage(RpcMessageKind.Stats, idKey, idRawJson, method, nil, 0.0, nil, nil)
            }

            return ParsedRpcMessage(
                RpcMessageKind.UnknownMethod,
                idKey,
                idRawJson,
                method,
                nil,
                0.0,
                nil,
                if method.Length <= MaxEncodedErrorMessageBytes { "Method not found: '$method'." } else { "Method not found." }
            )
        } catch (ex JsonException) {
            return MakeParseError(ex.Message)
        } catch (ex InvalidOperationException) {
            // JsonDocument defers UTF-16 escape decoding until GetString/ValueEquals/TryGetProperty.
            return MakeParseError(ex.Message)
        } catch (ex FormatException) {
            return MakeParseError(ex.Message)
        } catch (ex DecoderFallbackException) {
            return MakeParseError(ex.Message)
        }
    }

    private func MakeParseError(message string?) ParsedRpcMessage {
        return ParsedRpcMessage(
            RpcMessageKind.ParseError,
            nil,
            nil,
            nil,
            nil,
            0.0,
            nil,
            message
        )
    }

    private func GetRawId(idProp JsonElement) string? {
        if idProp.ValueKind == JsonValueKind.Number || idProp.ValueKind == JsonValueKind.String {
            return idProp.GetRawText()
        }
        return nil
    }

    private func FormatIdKey(idProp JsonElement, raw string) string {
        return if idProp.ValueKind == JsonValueKind.Number {
            "n:${CanonicalizeJsonNumber(raw)}"
        } else {
            "s:${idProp.GetString() ?? ""}"
        }
    }

    private func CanonicalizeJsonNumber(raw string) string {
        let len = raw.Length
        var pos = 0
        var isNegative = false
        if pos < len && raw[pos] == '-' {
            isNegative = true
            pos += 1
        }

        let intStart = pos
        while pos < len && raw[pos] >= '0' && raw[pos] <= '9' {
            pos += 1
        }
        let intLen = pos - intStart

        var fracStart = pos
        var fracLen = 0
        if pos < len && raw[pos] == '.' {
            pos += 1
            fracStart = pos
            while pos < len && raw[pos] >= '0' && raw[pos] <= '9' {
                pos += 1
            }
            fracLen = pos - fracStart
        }

        let totalDigits = intLen + fracLen
        var firstNonZero = -1
        var lastNonZero = -1
        var d = 0
        while d < totalDigits {
            let ch = if d < intLen { raw[intStart + d] } else { raw[fracStart + (d - intLen)] }
            if ch != '0' {
                if firstNonZero < 0 {
                    firstNonZero = d
                }
                lastNonZero = d
            }
            d += 1
        }

        if firstNonZero < 0 {
            return "0"
        }

        let sigLen = lastNonZero - firstNonZero + 1
        let sigChars = [sigLen]char
        var s = 0
        while s < sigLen {
            let idx = firstNonZero + s
            sigChars[s] = if idx < intLen { raw[intStart + idx] } else { raw[fracStart + (idx - intLen)] }
            s += 1
        }
        let sigDigits = String(sigChars)

        let trailingZeros = (totalDigits - 1) - lastNonZero
        let delta = int64(trailingZeros) - int64(fracLen)

        var expNeg = false
        var expDigits = ""
        if pos < len && (raw[pos] == 'e' || raw[pos] == 'E') {
            pos += 1
            if pos < len && (raw[pos] == '+' || raw[pos] == '-') {
                expNeg = raw[pos] == '-'
                pos += 1
            }
            while pos < len && raw[pos] == '0' {
                pos += 1
            }
            if pos < len {
                expDigits = raw.Substring(pos)
            }
        }

        let expText = ComputeCanonicalExponent(expDigits, expNeg, delta)
        return if isNegative { "-${sigDigits}e$expText" } else { "${sigDigits}e$expText" }
    }

    private func ComputeCanonicalExponent(expDigits string, expNeg bool, delta int64) string {
        if expDigits.Length == 0 {
            return delta.ToString(CultureInfo.InvariantCulture)
        }
        if expDigits.Length <= 17 {
            let expMag = int64.Parse(expDigits, NumberStyles.None, CultureInfo.InvariantCulture)
            let signedExp = if expNeg { -expMag } else { expMag }
            let finalExp = signedExp + delta
            return finalExp.ToString(CultureInfo.InvariantCulture)
        }

        // expDigits has >= 18 digits with a non-zero leading digit (|exp| >= 10^17) while |delta| <= int32.MaxValue,
        // so exp + delta preserves expNeg and never crosses zero.
        let absDelta = if delta < 0L { -delta } else { delta }
        if absDelta == 0L {
            return if expNeg { "-$expDigits" } else { expDigits }
        }
        let sameSign = (delta > 0L && !expNeg) || (delta < 0L && expNeg)
        let adjusted = if sameSign {
            AddUnsignedDecimal(expDigits, absDelta)
        } else {
            SubtractUnsignedDecimal(expDigits, absDelta)
        }
        return if expNeg { "-$adjusted" } else { adjusted }
    }

    private func AddUnsignedDecimal(digits string, addend int64) string {
        let n = digits.Length
        let result = [n]char
        var carry = addend
        var i = n - 1
        while i >= 0 {
            let digit = int64(int32(digits[i]) - int32('0'))
            let sum = digit + carry
            result[i] = char(int32('0') + int32(sum % 10L))
            carry = sum / 10L
            i -= 1
        }
        let tail = String(result)
        if carry > 0L {
            return carry.ToString(CultureInfo.InvariantCulture) + tail
        }
        return tail
    }

    private func SubtractUnsignedDecimal(digits string, subtrahend int64) string {
        let n = digits.Length
        let result = [n]char
        var borrow = subtrahend
        var i = n - 1
        while i >= 0 {
            let digit = int64(int32(digits[i]) - int32('0'))
            let subDigit = borrow % 10L
            borrow = borrow / 10L
            var diff = digit - subDigit
            if diff < 0L {
                diff += 10L
                borrow += 1L
            }
            result[i] = char(int32('0') + int32(diff))
            i -= 1
        }
        var start = 0
        while start < n - 1 && result[start] == '0' {
            start += 1
        }
        return String(result, start, n - start)
    }

    public func BuildPongPayload(idRawJson string, seq int64?) []uint8 {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        writer.WriteRawValue(idRawJson)
        writer.WritePropertyName("result")
        writer.WriteStartObject()
        writer.WriteBoolean("pong", true)
        if seq != nil {
            writer.WriteNumber("seq", seq.Value)
        }
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return stream.ToArray()
    }

    public func BuildSleepResultPayload(idRawJson string, sleptMs float64, utcTicks int64) []uint8 {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        writer.WriteRawValue(idRawJson)
        writer.WritePropertyName("result")
        writer.WriteStartObject()
        writer.WriteNumber("sleptMs", sleptMs)
        writer.WriteNumber("utcTicks", utcTicks)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return stream.ToArray()
    }

    public func BuildStatsPayload(
        idRawJson string,
        outboundBytes int64,
        outboundFrames int64,
        outboundFlushes int64,
        maxBatchSize int32
    ) []uint8 {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WritePropertyName("id")
        writer.WriteRawValue(idRawJson)
        writer.WritePropertyName("result")
        writer.WriteStartObject()
        writer.WriteNumber("outboundBytes", outboundBytes)
        writer.WriteNumber("outboundFrames", outboundFrames)
        writer.WriteNumber("outboundFlushes", outboundFlushes)
        writer.WriteNumber("maxBatchSize", maxBatchSize)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return stream.ToArray()
    }

    public func BuildErrorPayload(idRawJson string?, code int32, message string) []uint8 {
        return BuildErrorPayload(idRawJson, code, EncodeErrorMessage(message))
    }

    internal func EncodeErrorMessage(message string) JsonEncodedText {
        if message.Length <= MaxEncodedErrorMessageBytes {
            let encoded = JsonEncodedText.Encode(message)
            if encoded.EncodedUtf8Bytes.Length <= MaxEncodedErrorMessageBytes {
                return encoded
            }
        }
        return errorDetailsTooLarge
    }

    internal func BuildErrorPayload(idRawJson string?, code int32, errorMessage JsonEncodedText) []uint8 {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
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
        writer.WriteString("message", errorMessage)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return stream.ToArray()
    }
}
