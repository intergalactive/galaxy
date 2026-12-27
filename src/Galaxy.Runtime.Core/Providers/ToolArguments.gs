package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import Galaxy.Shared
import Json.Schema
import System
import System.Collections.Generic
import System.Text
import System.Text.Json

internal enum ToolArgumentStatus {
    Ready,
    Repaired,
    Failed,
    IncompleteResponse
}

internal data class CheckedToolCall(Status ToolArgumentStatus, Call ToolCall, Failure CanonicalMessage? = nil,
                                  AddedClosingDelimiter bool = false, ArgumentError string? = nil,
                                  Arguments JsonElement = default(JsonElement))

internal class ToolArguments {
    shared {
        internal func MissingNameFailure(raw string) string ->
            InterfaceStrings.Format(StringKeys.S18_020, []StringSlot{StringSlot("raw arguments", raw)})

        internal func AnthropicInputFailure(raw string, error string = "Expected a JSON object") string ->
            InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", error), StringSlot("raw json", raw)})

        internal func CheckOffered(checked CheckedToolCall, offeredTools JsonElement,
                                   builtinToolNames IReadOnlySet[string]?) CheckedToolCall {
            if checked.Failure != nil || checked.Call.Input is not FunctionInput input ||
                checked.Arguments.ValueKind != JsonValueKind.Object ||
                offeredTools.ValueKind != JsonValueKind.Array { return checked }
            for tool in offeredTools.EnumerateArray() {
                if ProjectionField.Text(tool, "name") != input.Name { continue }
                let definition = ProjectionField.Member(tool, "input_schema")
                if definition.ValueKind != JsonValueKind.Object { return checked }
                var error = "Arguments do not match the offered tool schema"
                try {
                    let schema = JsonSchema.FromText(definition.GetRawText(), BuildOptions{SchemaRegistry: SchemaRegistry()})
                    let options = EvaluationOptions{OutputFormat: OutputFormat.List}
                    let result = schema.Evaluate(checked.Arguments, options)
                    if result.IsValid { return checked }
                    if builtinToolNames?.Contains(input.Name) == true {
                        let normalized = ToolArgumentJson.Normalize(input.Name, checked.Arguments)
                        if !normalized.Equals(checked.Arguments) && schema.Evaluate(normalized, options).IsValid {
                            return checked
                        }
                        // An unresolved flattened range belongs to the built-in's field validator.
                        if input.Name == "view" && ToolArgumentJson.HasFlattenedViewRange(normalized) { return checked }
                    }
                    if let findings = result.Details {
                        for finding in findings {
                            if finding.IsValid || finding.Errors == nil { continue }
                            let path = finding.InstanceLocation.ToString()
                            if path != "" {
                                error = "Parameter '$path' does not match the offered tool schema"
                                break
                            }
                            for pair in finding.Errors!! {
                                error = pair.Value
                                break
                            }
                        }
                    }
                } catch (failure Exception) when (failure is JsonException || failure is JsonSchemaException ||
                    failure is RefResolutionException || failure is InvalidOperationException) {
                    error = "The offered tool schema could not be evaluated"
                }
                return Fail(checked.Call with { Input = FunctionInput(input.Name, "{}") },
                    AnthropicInputFailure(input.Arguments, error), error)
            }
            return checked
        }

        internal func Check(call ToolCall, wire string, truncated bool = false) CheckedToolCall {
            if call.MissingName && call.PrecomputedFailure is string missingName { return Fail(call, missingName) }
            if truncated {
                let cleared = call with { Input = if call.Input is CustomInput {
                    CustomInput(call.Input.Name, "")
                } else { FunctionInput(call.Input.Name, "{}") } }
                if wire == ClientKind.Responses || wire == ClientKind.WebSocketResponses || wire == ClientKind.Interactions {
                    return CheckedToolCall(ToolArgumentStatus.IncompleteResponse, cleared)
                }
                return Fail(cleared, InterfaceStrings.Format(StringKeys.S18_021, []StringSlot{StringSlot("tool name", call.Input.Name)}))
            }
            if let failure = call.PrecomputedFailure { return Fail(call, failure) }
            if call.Input is FunctionInput function {
                let raw = function.Arguments
                var error = "Expected a JSON object"
                try {
                    try {
                        let value = ToolArgumentJson.Parse(raw)
                        if value.ValueKind == JsonValueKind.Object {
                            return CheckedToolCall(ToolArgumentStatus.Ready, call with {
                                Input = FunctionInput(function.Name, value.GetRawText())
                            }, Arguments: value)
                        }
                    } catch (exception JsonException) {
                        error = exception.Message
                        var addedClosingDelimiter = false
                        if let arguments = TryRepair(raw, ref addedClosingDelimiter) {
                            let value = ToolArgumentJson.Parse(arguments)
                            return CheckedToolCall(ToolArgumentStatus.Repaired, call with {
                                Input = FunctionInput(function.Name, value.GetRawText())
                            }, AddedClosingDelimiter: addedClosingDelimiter, Arguments: value)
                        }
                    }
                } catch (exception InvalidOperationException) {
                    error = exception.Message
                } catch (exception ArgumentException) when (exception.InnerException is EncoderFallbackException) {
                    error = exception.Message
                }
                let message = if wire == ClientKind.Anthropic {
                    AnthropicInputFailure(raw, error)
                } else { "Tool call failed: ${error.TrimEnd('.')}." }
                return Fail(call with { Input = FunctionInput(function.Name, "{}") }, message,
                    if wire == ClientKind.Anthropic { error } else { nil })
            }
            return CheckedToolCall(ToolArgumentStatus.Ready, call)
        }

        private func Fail(call ToolCall, text string, argumentError string? = nil) CheckedToolCall ->
            CheckedToolCall(ToolArgumentStatus.Failed, call,
                CanonicalMessage(MessageRole.Tool, TextContent(text), ToolCallId: call.Id, Caller: call.Caller),
                ArgumentError: argumentError)

        private func TryRepair(raw string, ref addedClosingDelimiter bool) string? {
            let closes = Stack[char]()
            let commas = List[int32]()
            var comma = -1
            var inString = false
            var escaped = false
            for i in 0 ... raw.Length {
                let c = raw[i]
                if inString {
                    if escaped { escaped = false }
                    else if c == '\\' { escaped = true }
                    else if c == '"' { inString = false }
                } else {
                    switch c {
                        case '"': inString = true
                        case '{': closes.Push('}')
                        case '[': closes.Push(']')
                        case '}' or ']': {
                            if closes.Count == 0 || closes.Pop() != c { return nil }
                            if comma >= 0 { commas.Add(comma) }
                        }
                    }
                    if closes.Count > 64 { return nil }
                    if c != ' ' && c != '\t' && c != '\n' && c != '\r' {
                        comma = if c == ',' { i } else { -1 }
                    }
                }
            }
            if inString { return nil }
            if closes.Count != 0 && comma >= 0 { commas.Add(comma) }
            if closes.Count == 0 && commas.Count == 0 { return nil }
            addedClosingDelimiter = closes.Count != 0
            let candidate = StringBuilder(raw)
            for c in closes { let _ = candidate.Append(c) }
            let text = candidate.ToString()
            try {
                // Validate before deleting commas so missing values (such as [,]) are never repaired.
                let value = JsonElement.Parse(text, JsonDocumentOptions{AllowTrailingCommas: true})
                if value.ValueKind != JsonValueKind.Object { return nil }
                if commas.Count == 0 { return text }
                let repaired = StringBuilder(text.Length - commas.Count)
                var start = 0
                for index in commas {
                    let _ = repaired.Append(text, start, index - start)
                    start = index + 1
                }
                let _ = repaired.Append(text, start, text.Length - start)
                return repaired.ToString()
            } catch (exception Exception) when (exception is JsonException or InvalidOperationException ||
                (exception is ArgumentException && exception.InnerException is EncoderFallbackException)) {
                return nil
            }
        }
    }
}
