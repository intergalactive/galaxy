package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Protocol
import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Text
import System.Text.Json

internal class ProviderRequestJson {
    shared {
        internal func Serialize(body JsonElement, stream bool? = nil, modelVisible bool = false,
                                messagesWire bool = false) []uint8 {
            let visible = if modelVisible { ModelVisibleJson.WithoutPrivateMembers(body) } else { body }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            if visible.ValueKind == JsonValueKind.Object || stream != nil {
                writer.WriteStartObject()
                for property in visible.EnumerateObject() {
                    if stream != nil && property.NameEquals("stream") { continue }
                    let name = property.Name
                    writer.WritePropertyName(name)
                    if name == "tools" { WriteNormalizedToolTokens(writer, Encoding.UTF8.GetBytes(property.Value.GetRawText())) }
                    else if modelVisible && name is ("messages" or "input") &&
                            property.Value.ValueKind == JsonValueKind.Array {
                        WriteModelMessages(writer, property.Value, stripFileControls: !messagesWire)
                    }
                    else if name is ("messages" or "input" or "system" or "instructions" or "metadata" or
                                     "text" or "output_config" or "response_format") ||
                            (modelVisible && property.Value.ValueKind != JsonValueKind.Number) {
                        // History and provider-owned payloads can contain opaque JSON tokens.
                        ModelVisibleJson.Write(writer, property.Value, stripPrivate: false)
                    }
                    else { Write(writer, property.Value) }
                }
                if let streaming = stream { writer.WriteBoolean("stream", streaming) }
                writer.WriteEndObject()
            } else { Write(writer, visible) }
            writer.Flush()
            return buffer.WrittenSpan.ToArray()
        }

        private func WriteModelMessages(writer Utf8JsonWriter, messages JsonElement, stripFileControls bool) {
            for message in messages.EnumerateArray() {
                if !IsReasoningBoundary(message) && !(stripFileControls && HasFileControls(message)) { continue }
                writer.WriteStartArray()
                for item in messages.EnumerateArray() {
                    if IsReasoningBoundary(item) { continue }
                    if stripFileControls && HasFileControls(item) { WriteModelMessage(writer, item) }
                    else { ModelVisibleJson.Write(writer, item, stripPrivate: false) }
                }
                writer.WriteEndArray()
                return
            }
            ModelVisibleJson.Write(writer, messages, stripPrivate: false)
        }

        private func HasFileControls(message JsonElement) bool {
            let content = ProjectionField.Member(message, "content")
            if content.ValueKind != JsonValueKind.Array { return false }
            for part in content.EnumerateArray() {
                if ProjectionField.Text(part, "type") != "file" { continue }
                for field in part.EnumerateObject() {
                    if field.NameEquals("file") && field.Value.ValueKind == JsonValueKind.Object &&
                        (field.Value.TryGetProperty("title", out _) || field.Value.TryGetProperty("citations", out _)) {
                        return true
                    }
                }
            }
            return false
        }

        private func WriteModelMessage(writer Utf8JsonWriter, message JsonElement) {
            writer.WriteStartObject()
            for field in message.EnumerateObject() {
                if field.NameEquals("content") && field.Value.ValueKind == JsonValueKind.Array {
                    writer.WriteStartArray("content")
                    for part in field.Value.EnumerateArray() { WriteWirePart(writer, part) }
                    writer.WriteEndArray()
                } else { CopyRaw(writer, field) }
            }
            writer.WriteEndObject()
        }

        private func WriteWirePart(writer Utf8JsonWriter, part JsonElement) {
            if ProjectionField.Text(part, "type") != "file" {
                ModelVisibleJson.Write(writer, part, stripPrivate: false)
                return
            }
            writer.WriteStartObject()
            for field in part.EnumerateObject() {
                if field.NameEquals("file") && field.Value.ValueKind == JsonValueKind.Object {
                    writer.WriteStartObject("file")
                    for member in field.Value.EnumerateObject() {
                        if !member.NameEquals("title") && !member.NameEquals("citations") { CopyRaw(writer, member) }
                    }
                    writer.WriteEndObject()
                } else { CopyRaw(writer, field) }
            }
            writer.WriteEndObject()
        }

        private func CopyRaw(writer Utf8JsonWriter, field JsonProperty) {
            writer.WritePropertyName(field.Name)
            ModelVisibleJson.Write(writer, field.Value, stripPrivate: false)
        }

        private func IsReasoningBoundary(message JsonElement) bool ->
            message.ValueKind == JsonValueKind.Object && message.TryGetProperty("role", out let role) &&
            role.ValueKind == JsonValueKind.String && role.ValueEquals(MessageRole.ResponsesReasoningBoundary)

        // A nil replacement removes the member; replacements for absent members are appended.
        // Untouched values are copied raw rather than decoded by an intermediate DOM.
        internal func RewriteMembers(wire JsonElement, replacements []KeyValuePair[string, string?]) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            let written = HashSet[string](StringComparer.Ordinal)
            if wire.ValueKind == JsonValueKind.Object {
                for property in wire.EnumerateObject() {
                    var replaced = false
                    for replacement in replacements {
                        if !property.NameEquals(replacement.Key) { continue }
                        replaced = true
                        if written.Add(replacement.Key) && replacement.Value != nil {
                            writer.WritePropertyName(replacement.Key)
                            writer.WriteRawValue(replacement.Value!!, skipInputValidation: true)
                        }
                        break
                    }
                    if replaced { continue }
                    writer.WritePropertyName(property.Name)
                    writer.WriteRawValue(property.Value.GetRawText(), skipInputValidation: true)
                }
            }
            for replacement in replacements {
                if replacement.Value == nil || !written.Add(replacement.Key) { continue }
                writer.WritePropertyName(replacement.Key)
                writer.WriteRawValue(replacement.Value!!, skipInputValidation: true)
            }
            writer.WriteEndObject()
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        }

        private func WriteNormalizedToolTokens(writer Utf8JsonWriter, raw ReadOnlySpan[uint8]) {
            // Normalize numbers without decoding opaque schema strings or object keys.
            var reader = Utf8JsonReader(raw, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            let normalized = ArrayBufferWriter[uint8]()
            var start = 0
            while reader.Read() {
                if reader.TokenType != JsonTokenType.Number { continue }
                let text = Encoding.UTF8.GetString(reader.ValueSpan)
                let whole = WholeNumber(text)
                if text == whole { continue }
                let index = int32(reader.TokenStartIndex)
                normalized.Write(raw.Slice(start, index - start))
                normalized.Write(Encoding.UTF8.GetBytes(whole))
                start = int32(reader.BytesConsumed)
            }
            if start == 0 { writer.WriteRawValue(raw, skipInputValidation: true) }
            else {
                normalized.Write(raw.Slice(start))
                writer.WriteRawValue(normalized.WrittenSpan, skipInputValidation: true)
            }
        }

        private func Write(writer Utf8JsonWriter, value JsonElement) {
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

        internal func IsOneNumber(value JsonElement) bool ->
            value.ValueKind == JsonValueKind.Number && WholeNumber(value.GetRawText()) == "1"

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
