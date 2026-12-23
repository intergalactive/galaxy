package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Text.Json

internal class ProviderToolDefinitions {
    shared {
        internal func Write(writer Utf8JsonWriter, definitions IReadOnlyList[ToolDefinition], wire string,
                            toolSearchActive bool = false) {
            let responses = wire == ClientKind.Responses || wire == ClientKind.WebSocketResponses
            let anthropic = wire == ClientKind.Anthropic
            if !responses && !anthropic && wire != ClientKind.Chat {
                throw ArgumentException("Unsupported tool-definition wire.", nameof(wire))
            }
            let groups = Dictionary[string, List[ToolDefinition]](StringComparer.Ordinal)
            if responses {
                for definition in definitions {
                    if let toolNamespace = definition.Namespace {
                        if definition.Deferred == true && !toolSearchActive { continue }
                        if !groups.TryGetValue(toolNamespace.Name, out var group) {
                            group = List[ToolDefinition]()
                            groups.Add(toolNamespace.Name, group)
                        }
                        group.Add(definition)
                    }
                }
            }
            writer.WriteStartArray()
            var searchNeeded = false
            for definition in definitions {
                if definition.Deferred == true && (!toolSearchActive || wire == ClientKind.Chat) { continue }
                searchNeeded = searchNeeded || definition.Deferred == true
                if responses && definition.Namespace != nil {
                    let toolNamespace = definition.Namespace
                    if groups.Remove(toolNamespace.Name, out let group) {
                        writer.WriteStartObject()
                        writer.WriteString("type", "namespace")
                        writer.WriteString("name", toolNamespace.Name)
                        writer.WriteString("description", NamespaceDescription(toolNamespace.Name, group))
                        writer.WriteStartArray("tools")
                        for item in group { WriteDefinition(writer, item, wire) }
                        writer.WriteEndArray()
                        writer.WriteEndObject()
                    }
                } else {
                    WriteDefinition(writer, definition, wire)
                }
            }
            if responses && searchNeeded {
                writer.WriteStartObject()
                writer.WriteString("type", "tool_search")
                writer.WriteString("execution", "client")
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
        }

        private func NamespaceDescription(name string, group IReadOnlyList[ToolDefinition]) string {
            for definition in group {
                if let description = definition.Namespace?.Description { return description }
            }
            return "Tools in the \"$name\" namespace."
        }

        private func WriteDefinition(writer Utf8JsonWriter, definition ToolDefinition, wire string) {
            let chat = wire == ClientKind.Chat
            let anthropic = wire == ClientKind.Anthropic
            let shape = definition.Shape
            let kind = if shape is CustomTool { "custom" } else { "function" }
            writer.WriteStartObject()
            if !anthropic { writer.WriteString("type", kind) }
            if chat { writer.WriteStartObject(kind) }
            ToolRecords.WriteName(writer, shape)
            switch shape {
                case function is FunctionTool: {
                    if anthropic {
                        ToolRecords.WriteValue(writer, "input_schema", ToolSchemas.Anthropic(function.Parameters))
                    } else {
                        ToolRecords.WriteValue(writer, "parameters", ToolSchemas.OpenAi(function.Parameters))
                        if !chat { writer.WriteBoolean("strict", false) }
                        else if let strict = function.Strict { writer.WriteBoolean("strict", strict) }
                        ToolRecords.WriteValue(writer, "output_schema", function.OutputSchema)
                    }
                }
                case custom is CustomTool: {
                    if anthropic { WriteCustomFallback(writer) }
                    else {
                        ToolRecords.WriteValue(writer, "format",
                            custom.Format ?? JsonElement.Parse("{\"type\":\"text\"}"))
                    }
                }
            }
            if chat { writer.WriteEndObject() }
            else if definition.Deferred == true { writer.WriteBoolean("defer_loading", true) }
            else if anthropic { ToolRecords.WriteValue(writer, "cache_control", definition.CacheControl) }
            writer.WriteEndObject()
        }

        private func WriteCustomFallback(writer Utf8JsonWriter) {
            writer.WriteStartObject("input_schema")
            writer.WriteString("type", "object")
            writer.WriteStartObject("properties")
            writer.WriteStartObject("input")
            writer.WriteString("type", "string")
            writer.WriteString("description", InterfaceStrings.Format("S08-050"))
            writer.WriteEndObject()
            writer.WriteEndObject()
            writer.WriteStartArray("required")
            writer.WriteStringValue("input")
            writer.WriteEndArray()
            writer.WriteEndObject()
        }
    }
}
