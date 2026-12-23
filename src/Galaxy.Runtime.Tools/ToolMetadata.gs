package Galaxy.Runtime.Tools

import System
import System.Buffers
import System.Text.Json

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

public shared class ToolMetadata {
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
                WriteClientValue(writer, value)
            }
        }
        return Complete(writer, buffer, name, ToolSource.External)
    }

    private func WriteClientValue(writer Utf8JsonWriter, value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Object: {
                writer.WriteStartObject()
                for field in value.EnumerateObject() {
                    if !string.Equals(field.Name, "runtimeManagedDefer", StringComparison.OrdinalIgnoreCase) {
                        writer.WritePropertyName(field.Name)
                        WriteClientValue(writer, field.Value)
                    }
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array: {
                writer.WriteStartArray()
                for item in value.EnumerateArray() { WriteClientValue(writer, item) }
                writer.WriteEndArray()
            }
            default: writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
        }
    }

    private func Complete(writer Utf8JsonWriter, buffer ArrayBufferWriter[byte], name string,
                          source ToolSource) ToolMetadataEntry {
        writer.WriteEndObject()
        writer.Flush()
        using let document = JsonDocument.Parse(buffer.WrittenMemory)
        return ToolMetadataEntry(name, source, document.RootElement.Clone())
    }
}
