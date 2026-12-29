package Galaxy.Runtime.Tools

import System
import Galaxy.Shared
import System.Collections.Generic
import System.Text.Json

public data class ToolResult(TextResultForLlm string, ResultType ToolResultType, SessionLog string? = nil,
                             Error string? = nil, BinaryResultsForLlm JsonElement? = nil, Contents JsonElement? = nil,
                             StructuredContent JsonElement? = nil, ToolReferences IReadOnlyList[string]? = nil,
                             NewMessages JsonElement? = nil, SkipLargeOutputProcessing bool = false,
                             McpMeta JsonElement? = nil, Remediation JsonElement? = nil, McpResultMeta JsonElement? = nil) {
    public func DetailedContent() string -> SessionLog ?? TextResultForLlm
}

public data class ToolFileSnapshot(Path string, Content string)

public data class ToolFileEdit(Before ToolFileSnapshot?, After ToolFileSnapshot?)

public data class ToolBackendResult(DurationMs long, Result ToolResult, FileEdits IReadOnlyList[ToolFileEdit]? = nil,
                                    ToolUsage JsonElement? = nil, Dispatched bool = true)

public data class ToolExecutionEnvelope(DurationMs long, OriginalCall ToolCall, ToolResult ToolResult,
                                        CommittedFileEdits IReadOnlyList[ToolFileEdit]? = nil, ToolUsage JsonElement? = nil,
                                        Dispatched bool = false)

internal shared class ToolResultShaping {
    internal func Shape(call ToolCall, backend ToolBackendResult) ToolExecutionEnvelope {
        let result = if call.Caller != nil { backend.Result } else { ProcessOutput(backend.Result) }
        return ToolExecutionEnvelope(backend.DurationMs, call, result, backend.FileEdits, backend.ToolUsage, backend.Dispatched)
    }

    // Large-output processing and spill attribution attach here, never on the raw program-child path.
    private func ProcessOutput(result ToolResult) ToolResult -> result
}

public shared class ToolResultNormalization {
    public func Read(value JsonElement) ToolResult {
        if value.ValueKind == JsonValueKind.String {
            return ToolResult(JsonStringCodeUnits.Read(value) ?? "", ToolResultType.Success)
        }
        if value.ValueKind != JsonValueKind.Object { throw JsonException("Tool result must be a string or an object.") }
        let text = Text(FindMember(value, "textResultForLlm")) ?? throw JsonException("Tool result textResultForLlm must be a string.")
        let error = FindMember(value, "error")
        let kind = if let declared = FindMember(value, "resultType") {
            ReadKind(declared)
        } else if error != nil && IsTruthy(error) { ToolResultType.Failure } else { ToolResultType.Success }

        return ToolResult(text, kind, Text(FindMember(value, "sessionLog")), Text(error),
            Payload(value, "binaryResultsForLlm", JsonValueKind.Array), Payload(value, "contents", JsonValueKind.Array),
            FindMember(value, "structuredContent")?.Clone(),
            ReadReferences(value), Payload(value, "newMessages", JsonValueKind.Array),
            FindMember(value, "skipLargeOutputProcessing")?.ValueKind == JsonValueKind.True,
            Payload(value, "mcpMeta", JsonValueKind.Object), Payload(value, "remediation", JsonValueKind.Object),
            Payload(value, "mcpResultMeta", JsonValueKind.Object))
    }

    private func ReadKind(value JsonElement) ToolResultType {
        if value.ValueKind != JsonValueKind.String { return ToolResultType.Failure }
        try {
            if value.ValueEquals("success") { return ToolResultType.Success }
            if value.ValueEquals("timeout") { return ToolResultType.Timeout }
            if value.ValueEquals("rejected") { return ToolResultType.Rejected }
            if value.ValueEquals("denied") { return ToolResultType.Denied }
        } catch (InvalidOperationException) {
            // Comparing an escaped token can itself encounter a lone surrogate.
            return ToolResultType.Failure
        }
        return ToolResultType.Failure
    }

    private func IsTruthy(value JsonElement) bool -> switch value.ValueKind {
        case JsonValueKind.Null or JsonValueKind.False: false
        case JsonValueKind.String: value.GetRawText().Length > 2
        case JsonValueKind.Number: value.GetDouble() != 0
        default: true
    }

    private func Text(value JsonElement?) string? ->
        if value?.ValueKind == JsonValueKind.String { JsonStringCodeUnits.Read(value!!) }
        else { nil }

    private func Payload(value JsonElement, name string, kind JsonValueKind) JsonElement? {
        let field = FindMember(value, name)
        return if field?.ValueKind == kind { field!!.Clone() } else { nil }
    }

    private func ReadReferences(value JsonElement) IReadOnlyList[string]? {
        let field = FindMember(value, "toolReferences")
        if field?.ValueKind != JsonValueKind.Array { return nil }
        let names = List[string]()
        for item in field!!.EnumerateArray() {
            if item.ValueKind == JsonValueKind.String && JsonStringCodeUnits.Read(item) is string name &&
                ToolNames.Validate(name) == ToolNameValidation.Valid { names.Add(name) }
        }
        return if names.Count != 0 { names.AsReadOnly() } else { nil }
    }

    private func FindMember(value JsonElement, name string) JsonElement? {
        try {
            return if value.TryGetProperty(name, out let member) { member } else { nil }
        } catch (InvalidOperationException) {
            // Skip undecodable names, while keeping the last matching member.
            var found JsonElement? = nil
            for property in value.EnumerateObject() {
                try {
                    if property.NameEquals(name) { found = property.Value }
                } catch (InvalidOperationException) { }
            }
            return found
        }
    }
}
