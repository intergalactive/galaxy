package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Protocol
import Galaxy.Shared
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.Runtime.InteropServices
import System.Text
import System.Text.Json

internal data class SchemaFragment(Resource string, Fragment string)
internal data class SchemaReference(Resource string, Value JsonElement)

internal class ToolSchemas {
    shared {
        internal func OpenAi(schema JsonElement) JsonElement -> Sanitize(schema, false)

        internal func Anthropic(schema JsonElement) JsonElement -> Sanitize(schema, true)

        private func Sanitize(schema JsonElement, anthropic bool) JsonElement {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            let references = List[SchemaReference]()
            let anchors = HashSet[SchemaFragment]()
            WriteSchema(writer, schema, anthropic, "", "", references, anchors)
            writer.Flush()
            let sanitized = JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            for reference in references {
                let text = JsonStringCodeUnits.Read(reference.Value)!!
                if !text.StartsWith("#", StringComparison.Ordinal) { continue }
                let fragment = Uri.UnescapeDataString(text.Substring(1))
                let resolves = if fragment == "" || fragment.StartsWith("/", StringComparison.Ordinal) {
                    HasSchemaAt(sanitized, reference.Resource + fragment)
                } else { anchors.Contains(SchemaFragment(reference.Resource, fragment)) }
                if !resolves {
                    throw JsonException("Tool schema reference '${DisplayToken(reference.Value)}' has no target after sanitization.")
                }
            }
            return sanitized
        }

        private func WriteSchema(writer Utf8JsonWriter, value JsonElement, anthropic bool, path string, resource string,
                                 references List[SchemaReference], anchors HashSet[SchemaFragment]) {
            switch value.ValueKind {
                case JsonValueKind.Object: {
                    let currentResource = if Keyword(value, "$$id") is JsonElement id && id.ValueKind == JsonValueKind.String &&
                                             !id.ValueEquals("") { path } else { resource }
                    if Keyword(value, "$$ref") is JsonElement reference && reference.ValueKind == JsonValueKind.String {
                        references.Add(SchemaReference(currentResource, reference))
                    }
                    if Keyword(value, "$$anchor") is JsonElement anchor && anchor.ValueKind == JsonValueKind.String {
                        let _ = anchors.Add(SchemaFragment(currentResource, JsonStringCodeUnits.Read(anchor)!!))
                    }
                    writer.WriteStartObject()
                    for property in value.EnumerateObject() {
                        // Every allowed keyword is ASCII, so an undecodable name is never one.
                        let name = KeywordName(property)
                        let child = property.Value
                        if name == nil || !IsAllowed(name, anthropic) { continue }
                        writer.WritePropertyName(name)
                        switch name {
                            case "properties" or "patternProperties" or "$$defs" or "definitions" or
                                 "dependentSchemas" or "dependencies": {
                                if child.ValueKind != JsonValueKind.Object {
                                    writer.WriteRawValue(child.GetRawText(), skipInputValidation: true)
                                    continue
                                }
                                // Map keys are opaque: copy their raw tokens and sanitize only the values.
                                let keys = RawKeys(child)
                                let mapped = ArrayBufferWriter[uint8]()
                                mapped.Write(Encoding.UTF8.GetBytes("{"))
                                var index = 0
                                for item in child.EnumerateObject() {
                                    if index > 0 { mapped.Write(Encoding.UTF8.GetBytes(",")) }
                                    let key = keys[index]
                                    mapped.Write(Encoding.UTF8.GetBytes("\"" + key + "\":"))
                                    let entry = ArrayBufferWriter[uint8]()
                                    using let entryWriter = Utf8JsonWriter(entry)
                                    WriteSchema(entryWriter, item.Value, anthropic, path + "/" + name + "/" + EscapeToken(PointerKey(item, key)),
                                        currentResource, references, anchors)
                                    entryWriter.Flush()
                                    mapped.Write(entry.WrittenSpan)
                                    index++
                                }
                                mapped.Write(Encoding.UTF8.GetBytes("}"))
                                writer.WriteRawValue(mapped.WrittenSpan, skipInputValidation: true)
                            }
                            case "items" when child.ValueKind == JsonValueKind.Array:
                                WriteSchemaArray(writer, child, anthropic, path + "/" + name, currentResource, references, anchors)
                            case "prefixItems" or "allOf" or "anyOf" or "oneOf":
                                WriteSchemaArray(writer, child, anthropic, path + "/" + name, currentResource, references, anchors)
                            case "items" or "additionalItems" or "additionalProperties" or "unevaluatedItems" or
                                 "unevaluatedProperties" or "contains" or "propertyNames" or "contentSchema" or
                                 "not" or "if" or "then" or "else":
                                WriteSchema(writer, child, anthropic, path + "/" + name, currentResource, references, anchors)
                            default: writer.WriteRawValue(child.GetRawText(), skipInputValidation: true)
                        }
                    }
                    writer.WriteEndObject()
                }
                default: writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
            }
        }

        private func WriteSchemaArray(writer Utf8JsonWriter, value JsonElement, anthropic bool, path string, resource string,
                                      references List[SchemaReference], anchors HashSet[SchemaFragment]) {
            if value.ValueKind != JsonValueKind.Array {
                writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
                return
            }
            writer.WriteStartArray()
            for i in 0 ... value.GetArrayLength() {
                WriteSchema(writer, value[i], anthropic, path + "/" + i.ToString(CultureInfo.InvariantCulture),
                    resource, references, anchors)
            }
            writer.WriteEndArray()
        }

        // Like TryGetProperty (the last duplicate wins), without decoding other names.
        private func Keyword(value JsonElement, name string) JsonElement? {
            var found JsonElement? = nil
            for property in value.EnumerateObject() {
                if KeywordName(property) == name { found = property.Value }
            }
            return found
        }

        private func KeywordName(property JsonProperty) string? {
            try { return property.Name } catch (InvalidOperationException) { return nil }
        }

        private func DisplayToken(value JsonElement) string {
            try { return value.GetString()!! } catch (InvalidOperationException) {
                let raw = value.GetRawText()
                return raw.Substring(1, raw.Length - 2)
            }
        }

        private func PointerKey(item JsonProperty, raw string? = nil) string {
            try { return item.Name } catch (InvalidOperationException) {
                let escaped = raw ?? Encoding.UTF8.GetString(JsonMarshal.GetRawUtf8PropertyName(item))
                return JsonStringCodeUnits.Read(JsonElement.Parse("\"" + escaped + "\"",
                    JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}))!!
            }
        }

        private func PointerChild(value JsonElement, key string) JsonElement? {
            if key.AsSpan().IndexOfAnyInRange(char(0xd800), char(0xdfff)) < 0 {
                try { return if value.TryGetProperty(key, out let child) { child } else { nil } }
                catch (InvalidOperationException) {}
            }
            // String lookup cannot transcode a lone surrogate in either the pointer or a candidate name.
            var found JsonElement? = nil
            for item in value.EnumerateObject() {
                if PointerKey(item) == key { found = item.Value }
            }
            return found
        }

        // The escaped source text of each property name of an object, in order.
        private func RawKeys(value JsonElement) List[string] {
            let keys = List[string]()
            let bytes = Encoding.UTF8.GetBytes(value.GetRawText())
            var reader = Utf8JsonReader(bytes, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            let _ = reader.Read()
            while reader.Read() && reader.TokenType == JsonTokenType.PropertyName {
                keys.Add(Encoding.UTF8.GetString(reader.ValueSpan))
                reader.Skip()
            }
            return keys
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
                    if value.ValueKind == JsonValueKind.Object && PointerChild(value, key) is JsonElement child {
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

        private func IsAllowed(name string, anthropic bool) bool -> switch name {
            case "$$id" or "id" or "$$anchor" or "$$ref" or "$$defs" or "definitions" or
                 "title" or "description" or "examples" or "deprecated" or "readOnly" or "writeOnly" or
                 "type" or "enum" or "const" or "required" or "properties" or "additionalProperties" or
                 "propertyNames" or "dependencies" or "items" or "prefixItems" or "additionalItems" or
                 "contains" or "minContains" or "maxContains" or "unevaluatedItems" or "unevaluatedProperties" or
                 "anyOf" or "oneOf" or "contentEncoding" or "contentMediaType" or "contentSchema": true
            case "allOf" or "not" or "dependentRequired" or "dependentSchemas" or "if" or "then" or "else":
                anthropic
            case "minimum" or "maximum" or "exclusiveMinimum" or "exclusiveMaximum" or "multipleOf" or
                 "minLength" or "maxLength" or "pattern" or "format" or "minItems" or "maxItems" or
                 "uniqueItems" or "minProperties" or "maxProperties" or "patternProperties": !anthropic
            default: false
        }
    }
}
