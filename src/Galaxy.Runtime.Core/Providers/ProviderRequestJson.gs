package Galaxy.Runtime.Core.Providers

import System
import System.Buffers
import System.Globalization
import System.Text.Json

internal class ProviderRequestJson {
    shared {
        internal func Serialize(body JsonElement) []uint8 -> SerializeBody(body, nil, nil)

        internal func SerializeTurn(body JsonElement, clientKind string?, maxOutputTokens float64?) []uint8 {
            if maxOutputTokens == nil { return Serialize(body) }
            let field string? = switch clientKind {
                case ClientKind.Chat or ClientKind.Anthropic: "max_tokens"
                case ClientKind.Responses or ClientKind.WebSocketResponses: "max_output_tokens"
                default: nil
            }
            return SerializeBody(body, field, maxOutputTokens)
        }

        private func SerializeBody(body JsonElement, outputTokenField string?, maxOutputTokens float64?) []uint8 {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            Write(writer, body, outputTokenField, maxOutputTokens)
            writer.Flush()
            return buffer.WrittenSpan.ToArray()
        }

        private func Write(writer Utf8JsonWriter, value JsonElement, outputTokenField string? = nil,
                           maxOutputTokens float64? = nil) {
            switch value.ValueKind {
                case JsonValueKind.Object: {
                    writer.WriteStartObject()
                    for property in value.EnumerateObject() {
                        if outputTokenField != nil && property.NameEquals(outputTokenField) { continue }
                        writer.WritePropertyName(property.Name)
                        Write(writer, property.Value)
                    }
                    if outputTokenField != nil && maxOutputTokens != nil {
                        writer.WritePropertyName(outputTokenField)
                        writer.WriteRawValue(WholeNumber(maxOutputTokens.Value.ToString("R", CultureInfo.InvariantCulture)),
                            skipInputValidation: true)
                    }
                    writer.WriteEndObject()
                }
                case JsonValueKind.Array: {
                    writer.WriteStartArray()
                    for item in value.EnumerateArray() { Write(writer, item) }
                    writer.WriteEndArray()
                }
                case JsonValueKind.Number: writer.WriteRawValue(WholeNumber(value.GetRawText()), skipInputValidation: true)
                default: value.WriteTo(writer)
            }
        }

        private func WholeNumber(raw string) string {
            let e = raw.IndexOf('e', StringComparison.OrdinalIgnoreCase)
            let point = raw.IndexOf('.')
            if e < 0 && point < 0 { return raw }
            let end = if e < 0 { raw.Length } else { e }
            let start = if raw[0] == '-' { 1 } else { 0 }
            let fraction = if point < 0 { 0 } else { end - point - 1 }
            let digits = raw.Substring(start, end - start).Replace(".", "").TrimStart('0')
            if digits.Length == 0 { return "0" }
            let mantissa = digits.TrimEnd('0')
            let shift = int64(digits.Length - mantissa.Length - fraction)
            let exponent = if e < 0 { "0" } else { raw.Substring(e + 1) }
            let sign = if start == 0 { "" } else { "-" }
            // Retain compact exponent notation when expansion would add too many bytes.
            if !int64.TryParse(exponent, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let power) ||
               power > int64.MaxValue - int32.MaxValue {
                if exponent[0] == '-' { return raw }
                let unsigned = exponent.TrimStart('+', '0')
                return sign + mantissa + "e" + ShiftLargeExponent(unsigned, shift)
            }
            if power < -int64(int32.MaxValue) { return raw }
            let zeroes = power + shift
            if zeroes < 0L { return raw }
            if zeroes > 1024L { return sign + mantissa + "e" + zeroes.ToString(CultureInfo.InvariantCulture) }
            return sign + mantissa + String('0', int32(zeroes))
        }

        private func ShiftLargeExponent(exponent string, shift int64) string {
            let digits = ("0" + exponent).ToCharArray()
            var carry = shift
            var i = digits.Length - 1
            while i >= 0 && carry != 0L {
                let sum = int64(digits[i] - '0') + carry
                let digit = (sum % 10L + 10L) % 10L
                digits[i] = char(int64('0') + digit)
                carry = (sum - digit) / 10L
                i--
            }
            return String(digits).TrimStart('0')
        }
    }
}
