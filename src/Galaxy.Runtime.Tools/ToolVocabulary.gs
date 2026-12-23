package Galaxy.Runtime.Tools

import System.Text.Json

public enum ToolSource {
    Builtin, Mcp, External
}

public enum ToolResultType {
    Success, Failure, Timeout, Rejected, Denied
}

public shared class ToolFilterPrefixes {
    public const Builtin string = "builtin:"
    public const Mcp string = "mcp:"
    public const External string = "custom:"
}

public data class ToolGrammar(Definition string)

public data class BuiltinToolDescriptor(Name string, Description string, IsTerminal bool, HasSummariseIntention bool,
                                        Title string? = nil, InputSchema JsonElement? = nil, Instructions string? = nil,
                                        IsCustom bool = false, Grammar ToolGrammar? = nil)

public class ToolMetadataEntry {
    public let Name string
    public let Source ToolSource
    public let Value JsonElement

    internal init(name string, source ToolSource, value JsonElement) {
        Name = name
        Source = source
        Value = value
    }
}

public sealed class ToolInput(Name string?) {}

public class FunctionInput(Name string?, Arguments string) : ToolInput(Name) {}

public class CustomInput(Name string?, Input string) : ToolInput(Name) {}

public data class ProgramCaller(CallerId string)

public data class ToolCall(Id string, Input ToolInput, Caller ProgramCaller? = nil) {
    shared {
        public func Read(value JsonElement) ToolCall {
            let kind = RequiredText(value, "type")
            let payload = if value.TryGetProperty(kind, out let input) { input } else { default(JsonElement) }
            let name = Text(payload, "name")
            let toolInput ToolInput = switch kind {
                case "function": FunctionInput(name, ReadInput(payload, "arguments", name))
                case "custom": CustomInput(name, ReadInput(payload, "input", name))
                default: throw JsonException("Unknown tool call type.")
            }
            let caller = if value.TryGetProperty("caller", out let program) && program.ValueKind != JsonValueKind.Null {
                if RequiredText(program, "type") != "program" { throw JsonException("Unknown tool caller type.") }
                ProgramCaller(RequiredText(program, "callerId"))
            } else { nil }
            return ToolCall(RequiredText(value, "id"), toolInput, caller)
        }

        private func ReadInput(payload JsonElement, propertyName string, name string?) string ->
            if string.IsNullOrWhiteSpace(name) { "" } else { RequiredText(payload, propertyName) }

        private func RequiredText(value JsonElement, propertyName string) string ->
            Text(value, propertyName) ?? throw JsonException("Expected $propertyName to be a string.")

        private func Text(value JsonElement, propertyName string) string? ->
            if value.ValueKind == JsonValueKind.Object && value.TryGetProperty(propertyName, out let field) &&
                field.ValueKind == JsonValueKind.String { field.GetString() } else { nil }
    }
}

public data class ToolResult(TextResultForLlm string, ResultType ToolResultType)

public shared class EditClass {
    public func Contains(source ToolSource, name string, operation string? = nil) bool ->
        source == ToolSource.Builtin &&
        ((name is "create" or "edit" or "apply_patch" or "edit_notebook" or "run_program") ||
         (name == "lsp" && operation == "rename"))
}
