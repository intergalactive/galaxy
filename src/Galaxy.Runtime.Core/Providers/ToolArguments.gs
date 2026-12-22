package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import System.Collections.Generic
import System.Text
import System.Text.Json

internal enum ToolArgumentStatus {
    Ready,
    Repaired,
    Failed,
    IncompleteResponse
}

internal data class CheckedToolCall(Status ToolArgumentStatus, Call ToolCall, Failure CanonicalMessage? = nil)

internal class ToolArguments {
    shared {
        // The reducer sets this flag from wire completion metadata, before attempting any salvage.
        internal func Check(call ToolCall, wire string, truncated bool = false) CheckedToolCall {
            if truncated {
                let cleared = call with { Input = if call.Input is CustomInput {
                    CustomInput(call.Input.Name, "")
                } else { FunctionInput(call.Input.Name, "{}") } }
                if wire == ClientKind.Responses || wire == ClientKind.WebSocketResponses || wire == ClientKind.Interactions {
                    return CheckedToolCall(ToolArgumentStatus.IncompleteResponse, cleared)
                }
                return Fail(cleared, InterfaceStrings.Format("S18-021", []StringSlot{StringSlot("tool name", call.Input.Name)}))
            }
            if call.Input is FunctionInput function {
                let raw = function.Arguments
                var error = "Expected a JSON object"
                try {
                    let value = JsonElement.Parse(raw)
                    if value.ValueKind == JsonValueKind.Object {
                        return CheckedToolCall(ToolArgumentStatus.Ready, call)
                    }
                } catch (exception JsonException) {
                    error = exception.Message.TrimEnd('.')
                    if let repaired = TryRepair(raw) {
                        return CheckedToolCall(ToolArgumentStatus.Repaired, call with {
                            Input = FunctionInput(function.Name, repaired.GetRawText())
                        })
                    }
                }
                let message = if wire == ClientKind.Anthropic {
                    InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", error), StringSlot("raw json", raw)})
                } else { "Tool call failed: ${error}." }
                return Fail(call with { Input = FunctionInput(function.Name, "{}") }, message)
            }
            return CheckedToolCall(ToolArgumentStatus.Ready, call)
        }

        private func Fail(call ToolCall, text string) CheckedToolCall ->
            CheckedToolCall(ToolArgumentStatus.Failed, call,
                CanonicalMessage(MessageRole.Tool, TextContent(text), ToolCallId: call.Id))

        private func TryRepair(raw string) JsonElement? {
            let closes = Stack[char]()
            var inString = false
            var escaped = false
            for c in raw {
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
                        }
                    }
                    if closes.Count > 64 { return nil }
                }
            }
            if inString { return nil }
            let candidate = StringBuilder(raw)
            for c in closes { let _ = candidate.Append(c) }
            try {
                let value = JsonElement.Parse(candidate.ToString(), JsonDocumentOptions{AllowTrailingCommas: true})
                return if value.ValueKind == JsonValueKind.Object {
                    JsonElement.Parse(ProviderRequestJson.Serialize(value))
                } else { nil }
            } catch (JsonException) {
                return nil
            }
        }
    }
}
