package Galaxy.Runtime.Tools

import Galaxy.Shared
import System
import System.Buffers
import System.Runtime.InteropServices
import System.Text.Json

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

public shared class ToolMetadata {
    public func FromRuntimeSurface(name string, source ToolSource, definition JsonElement, terminal bool,
                                  overridesBuiltin bool, inputSchema JsonElement?) ToolMetadataEntry {
        // Client fields and the schema are copied as raw bytes so escaped lone surrogates survive.
        let buffer = ArrayBufferWriter[byte]()
        WriteByte(buffer, uint8('{'))
        for field in definition.EnumerateObject() {
            if IsNamed(field, "isTerminal") || IsNamed(field, "overridesBuiltInTool") || IsNamed(field, "input_schema") {
                continue
            }
            WriteByte(buffer, uint8('"'))
            buffer.Write(JsonMarshal.GetRawUtf8PropertyName(field))
            WriteByte(buffer, uint8('"'))
            WriteByte(buffer, uint8(':'))
            buffer.Write(JsonMarshal.GetRawUtf8Value(field.Value))
            WriteByte(buffer, uint8(','))
        }
        WriteAscii(buffer, "\"isTerminal\":" + (if terminal { "true" } else { "false" }) +
            ",\"overridesBuiltInTool\":" + (if overridesBuiltin { "true" } else { "false" }))
        if let schema = inputSchema {
            WriteAscii(buffer, ",\"input_schema\":")
            buffer.Write(JsonMarshal.GetRawUtf8Value(schema))
        }
        WriteByte(buffer, uint8('}'))
        return Parse(buffer, name, source)
    }

    private func IsNamed(field JsonProperty, name string) bool {
        try { return field.NameEquals(name) }
        catch (InvalidOperationException) {
            // A name with an escaped lone surrogate cannot match a runtime field.
            return false
        }
    }

    // Only the runtime leaf may rehydrate entries it previously produced.
    internal func RehydrateTrustedRuntime(value JsonElement) ToolMetadataEntry {
        let name = value.GetProperty("name").GetString() ?? throw JsonException("Tool name must be a string.")
        if value.TryGetProperty("source", out let source) {
            let origin = switch source.GetString() {
                case "builtin": ToolSource.Builtin
                case "mcp": ToolSource.Mcp
                case "external": ToolSource.External
                default: throw JsonException("Unknown tool metadata source.")
            }
            return ToolMetadataEntry(name, origin, value.Clone())
        }
        let buffer = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for field in value.EnumerateObject() { field.WriteTo(writer) }
        writer.WriteString("source", "builtin")
        return Complete(writer, buffer, name, ToolSource.Builtin)
    }

    public func FromBuiltin(descriptor BuiltinToolDescriptor) ToolMetadataEntry {
        let buffer = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("name", descriptor.Name)
        writer.WriteString("source", "builtin")
        writer.WriteString("description", descriptor.Description)
        writer.WriteBoolean("isTerminal", descriptor.IsTerminal)
        if let title = descriptor.Title { writer.WriteString("title", title) }
        if let schema = descriptor.InputSchema {
            writer.WritePropertyName("input_schema")
            schema.WriteTo(writer)
        }
        if let instructions = descriptor.Instructions { writer.WriteString("instructions", instructions) }
        if descriptor.IsCustom {
            writer.WriteString("type", "custom")
            if let grammar = descriptor.Grammar {
                writer.WriteStartObject("format")
                writer.WriteString("type", "grammar")
                writer.WriteString("syntax", "lark")
                writer.WriteString("definition", grammar.Definition)
                writer.WriteEndObject()
            }
        }
        return Complete(writer, buffer, descriptor.Name, ToolSource.Builtin)
    }

    public func FromExternal(definition JsonElement) ToolMetadataEntry {
        let name = definition.GetProperty("name").GetString() ?? throw JsonException("Tool name must be a string.")
        switch ToolNames.Validate(name) {
            case ToolNameValidation.Valid: {}
            case ToolNameValidation.TooLong: throw JsonException("Tool name exceeds 64 characters.")
            case ToolNameValidation.InvalidCharacters: throw JsonException("Tool name contains invalid characters.")
        }
        let buffer = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("name", name)
        writer.WriteString("source", "external")
        writer.WritePropertyName("input_schema")
        if definition.TryGetProperty("parameters", out let parameters) && parameters.ValueKind != JsonValueKind.Null {
            if parameters.ValueKind != JsonValueKind.Object { throw JsonException("Tool parameters must be a JSON object.") }
            writer.WriteRawValue(parameters.GetRawText(), skipInputValidation: true)
        } else {
            writer.WriteStartObject()
            writer.WriteString("type", "object")
            writer.WriteStartObject("properties")
            writer.WriteEndObject()
            writer.WriteEndObject()
        }
        // Only client-owned fields are projected; runtime deferral state is never trusted.
        for field in []string{"title", "description", "isTerminal", "idempotent", "defer", "namespace",
                              "skipPermission", "overridesBuiltInTool", "hasHandler", "metadata"} {
            if definition.TryGetProperty(field, out let value) &&
                (field != "metadata" || value.ValueKind == JsonValueKind.Object) {
                writer.WritePropertyName(field)
                let filtered = ArrayBufferWriter[byte]()
                WriteClientValue(filtered, value)
                writer.WriteRawValue(filtered.WrittenSpan, skipInputValidation: true)
            }
        }
        return Complete(writer, buffer, name, ToolSource.External)
    }

    private func WriteClientValue(output ArrayBufferWriter[byte], value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Object: {
                WriteByte(output, uint8('{'))
                var separator = false
                for field in value.EnumerateObject() {
                    if IsRuntimeDeferral(field) { continue }
                    if separator { WriteByte(output, uint8(',')) }
                    WriteByte(output, uint8('"'))
                    output.Write(JsonMarshal.GetRawUtf8PropertyName(field))
                    WriteByte(output, uint8('"'))
                    WriteByte(output, uint8(':'))
                    WriteClientValue(output, field.Value)
                    separator = true
                }
                WriteByte(output, uint8('}'))
            }
            case JsonValueKind.Array: {
                WriteByte(output, uint8('['))
                var separator = false
                for item in value.EnumerateArray() {
                    if separator { WriteByte(output, uint8(',')) }
                    WriteClientValue(output, item)
                    separator = true
                }
                WriteByte(output, uint8(']'))
            }
            default: output.Write(JsonMarshal.GetRawUtf8Value(value))
        }
    }

    private func WriteAscii(output ArrayBufferWriter[byte], text string) {
        var index = 0
        while index < text.Length {
            WriteByte(output, uint8(text[index]))
            index += 1
        }
    }

    private func WriteByte(output ArrayBufferWriter[byte], value byte) {
        let destination = output.GetSpan(1)
        destination[0] = value
        output.Advance(1)
    }

    private func IsRuntimeDeferral(field JsonProperty) bool {
        try { return string.Equals(field.Name, "runtimeManagedDefer", StringComparison.OrdinalIgnoreCase) }
        catch (InvalidOperationException) {
            // A name with an escaped lone surrogate cannot match the runtime field.
            return false
        }
    }

    private func Complete(writer Utf8JsonWriter, buffer ArrayBufferWriter[byte], name string,
                          source ToolSource) ToolMetadataEntry {
        writer.WriteEndObject()
        writer.Flush()
        return Parse(buffer, name, source)
    }

    private func Parse(buffer ArrayBufferWriter[byte], name string, source ToolSource) ToolMetadataEntry {
        using let document = JsonDocument.Parse(buffer.WrittenMemory, JsonDocumentOptions{MaxDepth: JsonNesting.RuntimeLimit})
        return ToolMetadataEntry(name, source, document.RootElement.Clone())
    }
}
