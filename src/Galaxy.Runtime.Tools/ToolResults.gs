package Galaxy.Runtime.Tools

import System.Collections.Generic
import System.Text.Json

public data class ToolResult(TextResultForLlm string, ResultType ToolResultType, SessionLog string? = nil,
                             Error string? = nil, BinaryResultsForLlm JsonElement? = nil, Contents JsonElement? = nil,
                             StructuredContent JsonElement? = nil, ToolReferences IReadOnlyList[string]? = nil,
                             NewMessages JsonElement? = nil, SkipLargeOutputProcessing bool = false,
                             McpMeta JsonElement? = nil, Remediation JsonElement? = nil) {
    public func DetailedContent() string -> SessionLog ?? TextResultForLlm
}

public data class ToolFileSnapshot(Path string, Content string)

public data class ToolFileEdit(Before ToolFileSnapshot?, After ToolFileSnapshot?)

public data class ToolExecutionEnvelope(DurationMs long, OriginalCall ToolCall, ToolResult ToolResult,
                                        CommittedFileEdits IReadOnlyList[ToolFileEdit]? = nil, ToolUsage JsonElement? = nil)

public shared class ToolResultNormalization {
    public func Read(value JsonElement) ToolResult {
        if value.ValueKind == JsonValueKind.String {
            return ToolResult(value.GetString() ?? throw JsonException("Tool result must be a string."), ToolResultType.Success)
        }
        if value.ValueKind != JsonValueKind.Object { throw JsonException("Tool result must be a string or an object.") }
        let text = Text(value, "textResultForLlm") ?? throw JsonException("Tool result textResultForLlm must be a string.")
        let hasError = value.TryGetProperty("error", out let error)
        let kind = if value.TryGetProperty("resultType", out let declared) {
            switch (if declared.ValueKind == JsonValueKind.String { declared.GetString() } else { nil }) {
                case "success": ToolResultType.Success
                case "timeout": ToolResultType.Timeout
                case "rejected": ToolResultType.Rejected
                case "denied": ToolResultType.Denied
                default: ToolResultType.Failure
            }
        } else if hasError && IsTruthy(error) { ToolResultType.Failure } else { ToolResultType.Success }

        return ToolResult(text, kind, Text(value, "sessionLog"), Text(value, "error"),
            Payload(value, "binaryResultsForLlm", JsonValueKind.Array), Payload(value, "contents", JsonValueKind.Array),
            if value.TryGetProperty("structuredContent", out let structured) { structured.Clone() } else { nil },
            ReadReferences(value), Payload(value, "newMessages", JsonValueKind.Array),
            value.TryGetProperty("skipLargeOutputProcessing", out let skip) && skip.ValueKind == JsonValueKind.True,
            Payload(value, "mcpMeta", JsonValueKind.Object), Payload(value, "remediation", JsonValueKind.Object))
    }

    private func IsTruthy(value JsonElement) bool -> switch value.ValueKind {
        case JsonValueKind.Null or JsonValueKind.False: false
        case JsonValueKind.String: value.GetString() != ""
        case JsonValueKind.Number: value.GetDouble() != 0
        default: true
    }

    private func Text(value JsonElement, name string) string? ->
        if value.TryGetProperty(name, out let field) && field.ValueKind == JsonValueKind.String { field.GetString() }
        else { nil }

    private func Payload(value JsonElement, name string, kind JsonValueKind) JsonElement? ->
        if value.TryGetProperty(name, out let field) && field.ValueKind == kind { field.Clone() } else { nil }

    private func ReadReferences(value JsonElement) IReadOnlyList[string]? {
        if !value.TryGetProperty("toolReferences", out let field) || field.ValueKind != JsonValueKind.Array { return nil }
        let names = List[string]()
        for item in field.EnumerateArray() {
            if item.ValueKind != JsonValueKind.String { return nil }
            if let name = item.GetString() { names.Add(name) } else { return nil }
        }
        return names.AsReadOnly()
    }
}
