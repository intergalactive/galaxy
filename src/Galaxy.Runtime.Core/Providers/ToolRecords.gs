package Galaxy.Runtime.Core.Providers

import System.Text.Json

internal sealed class ToolInput(Name string) {}

internal class FunctionInput(Name string, Arguments string) : ToolInput(Name) {}

internal class CustomInput(Name string, Input string) : ToolInput(Name) {}

internal data class ProgramCaller(CallerId string)

internal data class ToolCall(Id string, Input ToolInput, Caller ProgramCaller? = nil,
                             PrecomputedFailure string? = nil, UiOnly bool = false, MissingName bool = false,
                             ExecutionSuppressed bool = false)

internal sealed class ToolShape(Name string, Description string?) {}

internal class FunctionTool(Name string, Description string?, Parameters JsonElement,
                            Strict bool?, OutputSchema JsonElement?) : ToolShape(Name, Description) {}

internal class CustomTool(Name string, Description string?, Format JsonElement?) : ToolShape(Name, Description) {}

internal data class ToolNamespace(Name string, Description string?)

internal data class ToolDefinition(Shape ToolShape, Namespace ToolNamespace?, Deferred bool?,
                                   CacheControl JsonElement?)

internal class ToolRecords {
    shared {
        internal func ReadCall(value JsonElement) ToolCall {
            let kind = RequiredString(value, "type")
            let payload = Required(value, kind)
            let input ToolInput = switch kind {
                case "function": FunctionInput(RequiredString(payload, "name"), RequiredString(payload, "arguments"))
                case "custom": CustomInput(RequiredString(payload, "name"), RequiredString(payload, "input"))
                default: throw JsonException("Unknown tool call type.")
            }
            return ToolCall(RequiredString(value, "id"), input, ReadCaller(value, "caller"))
        }

        internal func ReadCaller(value JsonElement, field string = "responses_caller") ProgramCaller? {
            return if let program = Optional(value, field) {
                if RequiredString(program, "type") != "program" { throw JsonException("Unknown tool caller type.") }
                ProgramCaller(RequiredString(program, "callerId"))
            } else { nil }
        }

        internal func WriteCaller(writer Utf8JsonWriter, caller ProgramCaller?, field string = "responses_caller") {
            if let program = caller {
                writer.WriteStartObject(field)
                writer.WriteString("type", "program")
                writer.WriteString("callerId", program.CallerId)
                writer.WriteEndObject()
            }
        }

        internal func WriteCall(writer Utf8JsonWriter, call ToolCall) {
            writer.WriteStartObject()
            writer.WriteString("id", call.Id)
            switch call.Input {
                case function is FunctionInput: {
                    writer.WriteString("type", "function")
                    writer.WriteStartObject("function")
                    writer.WriteString("name", function.Name)
                    writer.WriteString("arguments", function.Arguments)
                    writer.WriteEndObject()
                }
                case custom is CustomInput: {
                    writer.WriteString("type", "custom")
                    writer.WriteStartObject("custom")
                    writer.WriteString("name", custom.Name)
                    writer.WriteString("input", custom.Input)
                    writer.WriteEndObject()
                }
            }
            WriteCaller(writer, call.Caller, "caller")
            writer.WriteEndObject()
        }

        internal func ReadDefinition(value JsonElement) ToolDefinition {
            let kind = RequiredString(value, "type")
            let payload = Required(value, kind)
            let name = RequiredString(payload, "name")
            let description = Optional(payload, "description")?.GetString()
            let shape ToolShape = switch kind {
                case "function": FunctionTool(name, description, Required(payload, "parameters").Clone(),
                    Optional(payload, "strict")?.GetBoolean(), Optional(payload, "output_schema")?.Clone())
                case "custom": CustomTool(name, description, Optional(payload, "format")?.Clone())
                default: throw JsonException("Unknown tool definition type.")
            }
            let toolNamespace = if let marker = Optional(value, "galaxy_tool_namespace") {
                let namespaceName = RequiredString(marker, "name")
                ToolNamespace(namespaceName, Optional(marker, "description")?.GetString())
            } else { nil }
            return ToolDefinition(shape, toolNamespace, Optional(value, "defer_loading")?.GetBoolean(),
                Optional(value, "cache_control")?.Clone())
        }

        internal func WriteDefinition(writer Utf8JsonWriter, definition ToolDefinition, modelVisible bool = false) {
            writer.WriteStartObject()
            switch definition.Shape {
                case function is FunctionTool: {
                    writer.WriteString("type", "function")
                    writer.WriteStartObject("function")
                    WriteName(writer, function)
                    WriteValue(writer, "parameters", function.Parameters, modelVisible)
                    if let strict = function.Strict { writer.WriteBoolean("strict", strict) }
                    WriteValue(writer, "output_schema", function.OutputSchema, modelVisible)
                    writer.WriteEndObject()
                }
                case custom is CustomTool: {
                    writer.WriteString("type", "custom")
                    writer.WriteStartObject("custom")
                    WriteName(writer, custom)
                    WriteValue(writer, "format", custom.Format, modelVisible)
                    writer.WriteEndObject()
                }
            }
            if let toolNamespace = definition.Namespace {
                writer.WriteStartObject("galaxy_tool_namespace")
                writer.WriteString("name", toolNamespace.Name)
                if let description = toolNamespace.Description { writer.WriteString("description", description) }
                writer.WriteEndObject()
            }
            if let deferred = definition.Deferred { writer.WriteBoolean("defer_loading", deferred) }
            WriteValue(writer, "cache_control", definition.CacheControl, modelVisible)
            writer.WriteEndObject()
        }

        internal func WriteName(writer Utf8JsonWriter, shape ToolShape) {
            writer.WriteString("name", shape.Name)
            if let description = shape.Description { writer.WriteString("description", description) }
        }

        internal func WriteValue(writer Utf8JsonWriter, key string, value JsonElement?, modelVisible bool = false) {
            if let item = value {
                writer.WritePropertyName(key)
                ModelVisibleJson.Write(writer, item, modelVisible)
            }
        }

        private func Optional(value JsonElement, key string) JsonElement? ->
            if value.ValueKind == JsonValueKind.Object && value.TryGetProperty(key, out let field) &&
                field.ValueKind != JsonValueKind.Null { field } else { nil }

        private func Required(value JsonElement, key string) JsonElement ->
            Optional(value, key) ?? throw JsonException("Canonical tool JSON requires '${key}'.")

        private func RequiredString(value JsonElement, key string) string {
            let field = Required(value, key)
            if field.ValueKind != JsonValueKind.String { throw JsonException("Expected a string for '${key}'.") }
            return field.GetString()!!
        }
    }
}
