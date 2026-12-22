package Galaxy.Runtime.Core.Providers

import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Text.Json

internal data class SchemaFragment(Resource string, Fragment string)

internal class ToolSchemas {
    shared {
        internal func OpenAi(schema JsonElement) JsonElement -> Sanitize(schema, false)

        internal func Anthropic(schema JsonElement) JsonElement -> Sanitize(schema, true)

        private func Sanitize(schema JsonElement, anthropic bool) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            let references = List[SchemaFragment]()
            let anchors = HashSet[SchemaFragment]()
            WriteSchema(writer, schema, anthropic, "", "", references, anchors)
            writer.Flush()
            let sanitized = JsonElement.Parse(buffer.WrittenSpan)
            for reference in references {
                let fragment = Uri.UnescapeDataString(reference.Fragment.Substring(1))
                let resolves = if fragment == "" || fragment.StartsWith("/", StringComparison.Ordinal) {
                    HasSchemaAt(sanitized, reference.Resource + fragment)
                } else { anchors.Contains(SchemaFragment(reference.Resource, fragment)) }
                if !resolves {
                    throw JsonException("Tool schema reference '${reference.Fragment}' has no target after sanitization.")
                }
            }
            return sanitized
        }

        private func WriteSchema(writer Utf8JsonWriter, value JsonElement, anthropic bool, path string, resource string,
                                 references List[SchemaFragment], anchors HashSet[SchemaFragment]) {
            switch value.ValueKind {
                case JsonValueKind.Object: {
                    let currentResource = if value.TryGetProperty("$$id", out let id) && id.ValueKind == JsonValueKind.String &&
                                             !id.ValueEquals("") { path } else { resource }
                    if value.TryGetProperty("$$ref", out let reference) && reference.ValueKind == JsonValueKind.String {
                        let text = reference.GetString()!!
                        if text.StartsWith("#", StringComparison.Ordinal) { references.Add(SchemaFragment(currentResource, text)) }
                    }
                    if value.TryGetProperty("$$anchor", out let anchor) && anchor.ValueKind == JsonValueKind.String {
                        let _ = anchors.Add(SchemaFragment(currentResource, anchor.GetString()!!))
                    }
                    if value.TryGetProperty("$$dynamicAnchor", out let dynamicAnchor) &&
                       dynamicAnchor.ValueKind == JsonValueKind.String {
                        let _ = anchors.Add(SchemaFragment(currentResource, dynamicAnchor.GetString()!!))
                    }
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
                                    else {
                                        WriteSchema(writer, item.Value, anthropic, path + "/" + name + "/" + EscapeToken(item.Name),
                                            currentResource, references, anchors)
                                    }
                                }
                                writer.WriteEndObject()
                            }
                            case "items" or "prefixItems" or "additionalItems" or "additionalProperties" or
                                 "unevaluatedItems" or "unevaluatedProperties" or "contains" or "propertyNames" or
                                 "allOf" or "anyOf" or "oneOf" or "not" or "if" or "then" or "else":
                                WriteSchema(writer, child, anthropic, path + "/" + name, currentResource, references, anchors)
                            default: child.WriteTo(writer)
                        }
                    }
                    writer.WriteEndObject()
                }
                case JsonValueKind.Array: {
                    writer.WriteStartArray()
                    for i in 0 ... value.GetArrayLength() {
                        WriteSchema(writer, value[i], anthropic, path + "/" + i.ToString(CultureInfo.InvariantCulture),
                            resource, references, anchors)
                    }
                    writer.WriteEndArray()
                }
                default: value.WriteTo(writer)
            }
        }

        private func EscapeToken(name string) string -> name.Replace("~", "~0").Replace("/", "~1")

        private func HasSchemaAt(root JsonElement, pointer string) bool {
            var value = root
            if pointer != "" {
                for token in pointer.Substring(1).Split('/') {
                    for i in 0 ... token.Length {
                        if token[i] == '~' && (i + 1 == token.Length || (token[i + 1] != '0' && token[i + 1] != '1')) {
                            return false
                        }
                    }
                    let key = token.Replace("~1", "/").Replace("~0", "~")
                    if value.ValueKind == JsonValueKind.Object && value.TryGetProperty(key, out let child) {
                        value = child
                    } else if value.ValueKind == JsonValueKind.Array && (key.Length == 1 || !key.StartsWith("0", StringComparison.Ordinal)) &&
                              int32.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out let index) &&
                              index < value.GetArrayLength() {
                        value = value[index]
                    } else { return false }
                }
            }
            return value.ValueKind == JsonValueKind.Object || value.ValueKind == JsonValueKind.True ||
                value.ValueKind == JsonValueKind.False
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
