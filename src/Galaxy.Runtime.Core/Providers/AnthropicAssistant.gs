package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Json

internal shared class AnthropicAssistant {
    internal func Blocks(message JsonElement, text List[JsonElement], toolPairs List[ToolPairKey])
        (List[JsonElement], List[JsonElement]?, bool) {
        let calls = List[JsonElement]()
        var matchable = true
        for call in ProjectionField.Items(message, "tool_calls") {
            let (block, validInput) = ToolUse(call)
            if let tool = block {
                calls.Add(tool)
                toolPairs.Add(ToolPairKey(tool.GetProperty("id").GetString()!!, ToolRecords.ReadCaller(call, "caller")?.CallerId))
            }
            matchable = matchable && validInput
        }
        let blocks = List[JsonElement]()
        var rebuiltSignedToolTurn = false
        let envelope = ProjectionField.Member(message, "reasoningBlocks")
        if ProjectionField.Text(envelope, "provider") == ReasoningFamily.AnthropicMessages {
            let ordered = ProjectionField.Member(envelope, "orderedBlocks")
            let joined = if ProjectionField.Text(message, "apiCallId") != nil {
                ProjectionField.Text(message, "content")
            } else { nil }
            if matchable && ordered.ValueKind == JsonValueKind.Array && Matches(ordered, text, calls, joined) {
                blocks.AddRange(ordered.EnumerateArray())
                for block in blocks {
                    if ValidThinking(block) { return (blocks, CanonicalBlocks(text, calls), false) }
                }
                return (blocks, nil, false)
            }
            let thinking = if ordered.ValueKind == JsonValueKind.Array { ordered }
                           else { ProjectionField.Member(envelope, "blocks") }
            if thinking.ValueKind == JsonValueKind.Array {
                for block in thinking.EnumerateArray() {
                    if !ValidThinking(block) { break }
                    blocks.Add(block)
                }
            }
            rebuiltSignedToolTurn = ordered.ValueKind == JsonValueKind.Array &&
                ((blocks.Count != 0 && calls.Count != 0) || HasSignedToolTurn(ordered))
        }
        let canonical = CanonicalBlocks(text, calls)
        if blocks.Count == 0 { return (canonical, nil, rebuiltSignedToolTurn) }
        blocks.AddRange(canonical)
        return (blocks, canonical, rebuiltSignedToolTurn)
    }

    private func HasSignedToolTurn(ordered JsonElement) bool {
        var thinking = false
        var tool = false
        for block in ordered.EnumerateArray() {
            thinking = thinking || ValidThinking(block)
            tool = tool || ProjectionField.Text(block, "type") == "tool_use"
            if thinking && tool { return true }
        }
        return false
    }

    private func CanonicalBlocks(text List[JsonElement], calls List[JsonElement]) List[JsonElement] {
        let blocks = List[JsonElement](text.Count + calls.Count)
        for block in text {
            let trimmed = ProjectionField.Text(block, "text")?.TrimEnd()
            if !string.IsNullOrEmpty(trimmed) {
                if ProjectionField.Text(block, "text") == trimmed { blocks.Add(block) }
                else { blocks.Add(ProviderRequestJson.RewriteMembers(block, []KeyValuePair[string, string?]{
                    KeyValuePair[string, string?]("text", "\"" + JsonEncodedText.Encode(trimmed).ToString() + "\"")
                })) }
            }
        }
        blocks.AddRange(calls)
        return blocks
    }

    private func Matches(ordered JsonElement, text List[JsonElement], calls List[JsonElement], joined string?) bool {
        var index = 0
        var callIndex = 0
        let visible = if joined == nil { nil } else { StringBuilder() }
        for block in ordered.EnumerateArray() {
            let kind = ProjectionField.Text(block, "type")
            switch kind {
                case "thinking" or "redacted_thinking": {
                    if !ValidThinking(block) { return false }
                }
                case "text": {
                    let value = ProjectionField.Text(block, "text")
                    if value == nil { return false }
                    if visible != nil { let _ = visible.Append(value) }
                    else {
                        if index >= text.Count || value != ProjectionField.Text(text[index], "text") { return false }
                        index++
                    }
                }
                case "tool_use": {
                    if (visible == nil && index != text.Count) || callIndex >= calls.Count ||
                        !SameCall(block, calls[callIndex]) { return false }
                    callIndex++
                }
                case "server_tool_use" or "mcp_tool_use": {}
                default: {
                    if kind?.EndsWith("_tool_result", StringComparison.Ordinal) != true { return false }
                }
            }
        }
        return callIndex == calls.Count && (if visible == nil { index == text.Count } else { visible.ToString() == joined })
    }

    private func SameCall(block JsonElement, call JsonElement) bool {
        if ProjectionField.Text(block, "id") != ProjectionField.Text(call, "id") ||
           ProjectionField.Text(block, "name") != ProjectionField.Text(call, "name") { return false }
        let input = ProjectionField.Member(block, "input")
        if input.ValueKind != JsonValueKind.Object { return false }
        let expected = call.GetProperty("input")
        if input.GetRawText() == expected.GetRawText() { return true }
        try { return JsonElement.DeepEquals(input, expected) }
        catch (InvalidOperationException) { return false }
    }

    private func ValidThinking(block JsonElement) bool -> switch ProjectionField.Text(block, "type") {
        case "thinking": ProjectionField.Member(block, "thinking").ValueKind == JsonValueKind.String &&
            HasOpaqueString(block, "signature")
        case "redacted_thinking": HasOpaqueString(block, "data")
        default: false
    }

    private func HasOpaqueString(block JsonElement, name string) bool {
        let value = ProjectionField.Member(block, name)
        return value.ValueKind == JsonValueKind.String && value.GetRawText().Length > 2
    }

    private func ToolUse(call JsonElement) (JsonElement?, bool) {
        let source = ProjectionField.Text(call, "type")
        if source is not ("function" or "custom") { return (nil, false) }
        let payload = ProjectionField.Member(call, source)
        let id = ProjectionField.Text(call, "id")
        let name = ProjectionField.Text(payload, "name")
        if string.IsNullOrEmpty(id) || string.IsNullOrEmpty(name) { return (nil, false) }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("type", "tool_use")
        writer.WriteString("id", id)
        writer.WriteString("name", name)
        writer.WritePropertyName("input")
        var valid = true
        if source == "custom" {
            let input = ProjectionField.Text(payload, "input")
            valid = input != nil
            writer.WriteStartObject()
            writer.WriteString("input", input ?? "")
            writer.WriteEndObject()
        } else {
            var input = default(JsonElement)
            let arguments = ProjectionField.Text(payload, "arguments")
            if arguments != nil {
                try { input = JsonElement.Parse(arguments, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting}) }
                catch (JsonException) {}
            }
            valid = input.ValueKind == JsonValueKind.Object
            if valid {
                writer.WriteRawValue(input.GetRawText(), skipInputValidation: true)
            } else { writer.WriteRawValue("{}") }
        }
        writer.WriteEndObject()
        writer.Flush()
        return (JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting}), valid)
    }
}
