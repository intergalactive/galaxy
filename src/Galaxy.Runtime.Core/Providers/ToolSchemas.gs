package Galaxy.Runtime.Core.Providers

import System.Buffers
import System.Text.Json

internal class ToolSchemas {
    shared {
        internal func OpenAi(schema JsonElement) JsonElement -> Sanitize(schema, false)

        internal func Anthropic(schema JsonElement) JsonElement -> Sanitize(schema, true)

        private func Sanitize(schema JsonElement, anthropic bool) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            WriteSchema(writer, schema, anthropic)
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan)
        }

        private func WriteSchema(writer Utf8JsonWriter, value JsonElement, anthropic bool) {
            switch value.ValueKind {
                case JsonValueKind.Object: {
                    writer.WriteStartObject()
                    for property in value.EnumerateObject() {
                        let name = property.Name
                        let child = property.Value
                        if IsUnsupported(name, anthropic) { continue }
                        writer.WritePropertyName(name)
                        switch name {
                            case "properties" or "patternProperties" or "$$defs" or "definitions" or
                                 "dependentSchemas" or "dependencies": {
                                if child.ValueKind != JsonValueKind.Object {
                                    child.WriteTo(writer)
                                    continue
                                }
                                writer.WriteStartObject()
                                for item in child.EnumerateObject() {
                                    writer.WritePropertyName(item.Name)
                                    if item.Value.ValueKind == JsonValueKind.Array { item.Value.WriteTo(writer) }
                                    else { WriteSchema(writer, item.Value, anthropic) }
                                }
                                writer.WriteEndObject()
                            }
                            case "items" or "prefixItems" or "additionalItems" or "additionalProperties" or
                                 "unevaluatedItems" or "unevaluatedProperties" or "contains" or "propertyNames" or
                                 "allOf" or "anyOf" or "oneOf" or "not" or "if" or "then" or "else":
                                WriteSchema(writer, child, anthropic)
                            default: child.WriteTo(writer)
                        }
                    }
                    writer.WriteEndObject()
                }
                case JsonValueKind.Array: {
                    writer.WriteStartArray()
                    for item in value.EnumerateArray() { WriteSchema(writer, item, anthropic) }
                    writer.WriteEndArray()
                }
                default: value.WriteTo(writer)
            }
        }

        private func IsUnsupported(name string, anthropic bool) bool -> switch name {
            case "$$schema" or "$$comment" or "default" or "examples": true
            case "allOf" or "not" or "dependentRequired" or "dependentSchemas" or "if" or "then" or "else":
                !anthropic
            case "minimum" or "maximum" or "exclusiveMinimum" or "exclusiveMaximum" or "multipleOf" or
                 "minLength" or "maxLength" or "pattern" or "format" or "minItems" or "maxItems" or
                 "uniqueItems" or "minProperties" or "maxProperties" or "patternProperties": anthropic
            default: false
        }
    }
}
