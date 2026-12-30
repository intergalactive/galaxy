package Galaxy.Sdk

import Galaxy.Base.Protocol
import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.IO
import System.Text.Json

// Projects MEAI declarations onto the runtime's external tool declaration (spec 16 §11.2).
internal shared class SdkToolDeclarations {
    private const MaxNamespaceLength int32 = 64

    internal func Serialize(tools IReadOnlyList[AIFunctionDeclaration]?, parameter string) List[JsonElement]? {
        if tools == nil { return nil }
        let result = List[JsonElement](tools.Count)
        let names = HashSet[string](StringComparer.Ordinal)
        for tool in tools {
            if tool == nil { throw ArgumentException("Tool declarations must not be null.", parameter) }
            let declaration = Describe(tool, parameter)
            if !names.Add(tool.Name) { throw ArgumentException("Duplicate tool name: ${tool.Name}.", parameter) }
            result.Add(declaration)
        }
        return result
    }

    internal func Handlers(tools IReadOnlyList[AIFunctionDeclaration]?) Dictionary[string, AIFunction] {
        let handlers = Dictionary[string, AIFunction](StringComparer.Ordinal)
        if tools == nil { return handlers }
        for tool in tools {
            if let function = tool as AIFunction { handlers[function.Name] = function }
        }
        return handlers
    }

    internal func Describe(tool AIFunctionDeclaration, parameter string = "tools") JsonElement {
        if !IsToolName(tool.Name) {
            throw ArgumentException("Tool names must be non-empty and use only letters, digits, '_' or '-'.", parameter)
        }
        using let buffer = MemoryStream()
        {
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            writer.WriteString("name", tool.Name)
            writer.WriteString("description", tool.Description ?? "")
            let flags = tool.AdditionalProperties
            if let title = Text(flags, GalaxyTool.TitleKey, parameter) { writer.WriteString("title", title) }
            let schema = tool.JsonSchema
            if schema.ValueKind != JsonValueKind.Undefined {
                writer.WritePropertyName("parameters")
                schema.WriteTo(writer)
            }
            WriteFlag(writer, "overridesBuiltInTool", flags, GalaxyTool.OverrideKey, parameter)
            WriteFlag(writer, "skipPermission", flags, GalaxyTool.SkipPermissionKey, parameter)
            WriteFlag(writer, "isTerminal", flags, GalaxyTool.TerminalKey, parameter)
            WriteFlag(writer, "idempotent", flags, GalaxyTool.IdempotentKey, parameter)
            if let deferral = Text(flags, GalaxyTool.DeferKey, parameter) {
                if deferral != "auto" && deferral != "never" {
                    throw ArgumentException("The tool defer flag must be auto or never.", parameter)
                }
                writer.WriteString("defer", deferral)
            }
            if let metadata = Value(flags, GalaxyTool.MetadataKey) {
                let element = (metadata as JsonElement?) ?? default(JsonElement)
                if element.ValueKind != JsonValueKind.Object {
                    throw ArgumentException("Tool metadata must be a JSON object.", parameter)
                }
                writer.WritePropertyName("metadata")
                element.WriteTo(writer)
            }
            if let space = Value(flags, GalaxyTool.NamespaceKey) { WriteNamespace(writer, space, parameter) }
            writer.WriteBoolean("hasHandler", tool is AIFunction)
            writer.WriteEndObject()
        }
        using let document = JsonDocument.Parse(ReadOnlyMemory[byte](buffer.GetBuffer(), 0, int32(buffer.Length)),
            JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        return document.RootElement.Clone()
    }

    internal func IsToolName(name string?) bool {
        guard let text = name else { return false }
        if text.Length == 0 { return false }
        for character in text {
            let valid = (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z') ||
                (character >= '0' && character <= '9') || character == '_' || character == '-'
            if !valid { return false }
        }
        return true
    }

    internal func HasFlag(tool AIFunctionDeclaration, key string) bool {
        let value = Value(tool.AdditionalProperties, key)
        if let flag = value as bool? { return flag }
        if let element = value as JsonElement? { return element.ValueKind == JsonValueKind.True }
        return false
    }

    private func WriteNamespace(writer Utf8JsonWriter, value object, parameter string) {
        var name string? = nil
        var description string? = nil
        if let space = value as GalaxyToolNamespace {
            name = space.Name
            description = space.Description
        } else if let element = value as JsonElement? {
            if element.ValueKind != JsonValueKind.Object {
                throw ArgumentException("The tool namespace must be a JSON object.", parameter)
            }
            if element.TryGetProperty("name", out let named) && named.ValueKind == JsonValueKind.String { name = named.GetString() }
            if element.TryGetProperty("description", out let described) {
                if described.ValueKind != JsonValueKind.String {
                    throw ArgumentException("The tool namespace description must be a string.", parameter)
                }
                description = described.GetString()
            }
        }
        if name == nil || name.Length > MaxNamespaceLength || !IsToolName(name) {
            throw ArgumentException("The tool namespace needs a name of 1 to 64 letters, digits, '_' or '-'.", parameter)
        }
        writer.WriteStartObject("namespace")
        writer.WriteString("name", name)
        if description != nil { writer.WriteString("description", description) }
        writer.WriteEndObject()
    }

    private func WriteFlag(writer Utf8JsonWriter, wire string, flags IReadOnlyDictionary[string, object?], key string, parameter string) {
        let value = Value(flags, key)
        if value == nil { return }
        if let flag = value as bool? {
            writer.WriteBoolean(wire, flag)
            return
        }
        if let element = value as JsonElement? {
            if element.ValueKind == JsonValueKind.True || element.ValueKind == JsonValueKind.False {
                writer.WriteBoolean(wire, element.ValueKind == JsonValueKind.True)
                return
            }
        }
        throw ArgumentException("The tool flag $key must be a Boolean.", parameter)
    }

    private func Text(flags IReadOnlyDictionary[string, object?], key string, parameter string) string? {
        let value = Value(flags, key)
        if value == nil { return nil }
        if let text = value as string { return text }
        if let element = value as JsonElement? {
            if element.ValueKind == JsonValueKind.String { return element.GetString() }
        }
        throw ArgumentException("The tool flag $key must be a string.", parameter)
    }

    private func Value(flags IReadOnlyDictionary[string, object?]?, key string) object? {
        if flags == nil { return nil }
        if flags.TryGetValue(key, out let value) { return value }
        return nil
    }
}
