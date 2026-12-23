package Galaxy.Runtime.Core.Providers

import System
import System.Buffers
import System.Globalization
import System.Text.Json

internal class ProviderRequestJson {
    shared {
        internal func Serialize(body JsonElement, stream bool? = nil) []uint8 {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            if let streaming = stream {
                writer.WriteStartObject()
                for property in body.EnumerateObject() {
                    if property.NameEquals("stream") { continue }
                    writer.WritePropertyName(property.Name)
                    Write(writer, property.Value)
                }
                writer.WriteBoolean("stream", streaming)
                writer.WriteEndObject()
            } else { Write(writer, body) }
            writer.Flush()
            return buffer.WrittenSpan.ToArray()
        }

        internal func SerializeModel(body JsonElement, stream bool? = nil) []uint8 {
            if body.ValueKind != JsonValueKind.Object { return Serialize(body, stream) }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            for field in body.EnumerateObject() {
                if stream != nil && field.NameEquals("stream") { continue }
                writer.WritePropertyName(field.Name)
                if (field.NameEquals("messages") || field.NameEquals("input")) && field.Value.ValueKind == JsonValueKind.Array {
                    writer.WriteStartArray()
                    for message in field.Value.EnumerateArray() {
                        if message.ValueKind == JsonValueKind.Object && message.TryGetProperty("role", out let role) &&
                           role.ValueKind == JsonValueKind.String && role.ValueEquals(MessageRole.ResponsesReasoningBoundary) { continue }
                        ModelVisibleJson.Write(writer, message)
                    }
                    writer.WriteEndArray()
                } else if field.Value.ValueKind == JsonValueKind.Number || field.NameEquals("tools") {
                    Write(writer, field.Value)
                } else { writer.WriteRawValue(field.Value.GetRawText(), skipInputValidation: true) }
            }
            if let streaming = stream { writer.WriteBoolean("stream", streaming) }
            writer.WriteEndObject()
            writer.Flush()
            return buffer.WrittenSpan.ToArray()
        }

        internal func Write(writer Utf8JsonWriter, value JsonElement) {
            switch value.ValueKind {
                case JsonValueKind.Object: {
                    writer.WriteStartObject()
                    for property in value.EnumerateObject() {
                        writer.WritePropertyName(property.Name)
                        Write(writer, property.Value)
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

        internal func IsZeroNumber(value JsonElement) bool {
            if value.ValueKind != JsonValueKind.Number { return false }
            let normalized = WholeNumber(value.GetRawText())
            return normalized == "0" || normalized == "-0"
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
