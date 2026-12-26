package Galaxy.Runtime.Core.PromptPreparation

import Galaxy.Contracts
import Galaxy.Runtime.Core.Prompts
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Numerics
import System.Security.Cryptography
import System.Text.Json

internal data class PreparedPromptContext(Fingerprint string, SystemMessage string, Tools JsonElement,
                                          Variables JsonElement) {
    internal func Event(interactionId string?) SystemMessageEventBuilder ->
        SystemMessageEventBuilder(SystemMessage, "system")
            .WithInteractionId(interactionId).WithMetadata(SystemMessageMetadataBuilder().WithVariables(Variables))
}

internal sealed class PreparedPromptCache {
    private let gate object = Object()
    private var prepared PreparedPromptContext? = nil

    internal func Prepare(inputs JsonElement) PreparedPromptContext {
        let fingerprint = Fingerprint(inputs)
        lock gate {
            if let previous = prepared {
                if previous.Fingerprint == fingerprint { return previous }
            }
            let prompt = SystemPromptAssembler.Assemble(SystemPromptInput.Parse(inputs.GetProperty("assembler")))
            let next = PreparedPromptContext(fingerprint, prompt.SystemMessage, JsonElement.Parse("[]"),
                inputs.GetProperty("variables").Clone())
            prepared = next
            return next
        }
    }

    shared {
        internal func Fingerprint(value JsonElement) string {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            WriteCanonical(writer, value)
            writer.Flush()
            return "sha256:" + Convert.ToHexStringLower(SHA256.HashData(buffer.WrittenSpan))
        }

        private func WriteCanonical(writer Utf8JsonWriter, value JsonElement) {
            switch value.ValueKind {
                case JsonValueKind.Object {
                    writer.WriteStartObject()
                    // Duplicate names use the same last-value semantics as JsonElement.GetProperty.
                    let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
                    for field in value.EnumerateObject() { fields[field.Name] = field.Value }
                    for field in fields.OrderBy(field -> field.Key, StringComparer.Ordinal) {
                        writer.WritePropertyName(field.Key)
                        WriteCanonical(writer, field.Value)
                    }
                    writer.WriteEndObject()
                }
                case JsonValueKind.Array {
                    writer.WriteStartArray()
                    for item in value.EnumerateArray() { WriteCanonical(writer, item) }
                    writer.WriteEndArray()
                }
                case JsonValueKind.Number { writer.WriteRawValue(CanonicalNumber(value.GetRawText()), skipInputValidation: true) }
                case JsonValueKind.String { writer.WriteStringValue(value.GetString()) }
                default { value.WriteTo(writer) }
            }
        }

        // Normalize decimal spelling without rounding or expanding large exponents.
        private func CanonicalNumber(text string) string {
            let negative = text[0] == '-'
            let parts = text.Split([]char{'e', 'E'}, 2)
            let coefficient = if negative { parts[0].Substring(1) } else { parts[0] }
            let point = coefficient.IndexOf('.')
            let digits = coefficient.Replace(".", "").TrimStart('0')
            if digits.Length == 0 { return "0" }
            let significant = digits.TrimEnd('0')
            let fraction = if point < 0 { 0 } else { coefficient.Length - point - 1 }
            let exponent = (if parts.Length == 2 { BigInteger.Parse(parts[1], CultureInfo.InvariantCulture) } else { BigInteger.Zero }) +
                digits.Length - significant.Length - fraction
            return (if negative { "-" } else { "" }) + significant +
                (if exponent.IsZero { "" } else { "e" + exponent.ToString(CultureInfo.InvariantCulture) })
        }
    }
}
