package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Protocol
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

internal shared class ModelVisibleJson {
    internal func WithoutPrivateMembers(value JsonElement) JsonElement {
        if value.ValueKind is JsonValueKind.Object or JsonValueKind.Array {
            if let stripped = Strip(value.GetRawText(), request: true) {
                return JsonElement.Parse(stripped, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            }
        }
        return value
    }

    internal func Write(writer Utf8JsonWriter, value JsonElement, stripPrivate bool = true, nativeToolInputs bool = false) {
        let raw = value.GetRawText()
        if stripPrivate && value.ValueKind is JsonValueKind.Object or JsonValueKind.Array {
            let stripped = Strip(raw, nativeToolInputs: nativeToolInputs)
            if stripped != nil {
                writer.WriteRawValue(stripped, skipInputValidation: true)
                return
            }
        }
        writer.WriteRawValue(raw, skipInputValidation: true)
    }

    // Work on token spans so escapes, numbers and untouched subtrees stay opaque.
    private func Strip(raw string, request bool = false, nativeToolInputs bool = false) string? {
        let input = Encoding.UTF8.GetBytes(raw)
        var reader = Utf8JsonReader(input, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        var ranges List[(int32, int32)]? = nil
        let path = List[(int32, string)]()
        var toolInputDepth = -1
        while reader.Read() {
            let depth = reader.CurrentDepth
            let property = reader.TokenType == JsonTokenType.PropertyName
            let nativeObject = nativeToolInputs && reader.TokenType == JsonTokenType.StartObject
            if (request || nativeToolInputs) && (property || nativeObject) {
                while path.Count != 0 && path[path.Count - 1].Item1 >= depth { path.RemoveAt(path.Count - 1) }
            }
            if nativeObject && toolInputDepth < 0 {
                // Native blocks are written individually or under the raw reasoning envelope.
                if depth == 0 || (depth == 2 && path.Count == 1 && path[0].Item2 is ("blocks" or "orderedBlocks")) {
                    toolInputDepth = if IsNativeToolUse(reader) { depth + 1 } else { -1 }
                }
            }
            if nativeToolInputs && reader.TokenType == JsonTokenType.EndObject && depth == toolInputDepth - 1 {
                toolInputDepth = -1
            }
            if !property { continue }
            let name = MemberName(ref reader)
            if (request && IsOpaqueRequestData(path, name)) || (depth == toolInputDepth && name == "input") {
                reader.Skip()
                continue
            }
            let reasoning = request && (path.Count == 0 ||
                (path.Count == 1 && depth == 3 && path[0].Item2 is ("messages" or "input")))
            let runtimeMessage = request && path.Count == 1 && depth == 3 && path[0].Item2 is ("messages" or "input") &&
                name is ("apiCallId" or "outputTokens" or "truncatorLatestUserPrompt" or "synthetic")
            if !runtimeMessage && !IsPrivate(name, reasoning) {
                if request || nativeToolInputs { path.Add((depth, name)) }
                continue
            }
            let start = int32(reader.TokenStartIndex)
            reader.Skip()
            let end = int32(reader.BytesConsumed)
            ranges ??= List[(int32, int32)]()
            if ranges.Count != 0 {
                let last = ranges.Count - 1
                let (priorStart, priorEnd) = ranges[last]
                let comma = SkipWhitespace(input, priorEnd)
                if input[comma] == uint8(',') && SkipWhitespace(input, comma + 1) == start {
                    ranges[last] = (priorStart, end)
                    continue
                }
            }
            ranges.Add((start, end))
        }
        if ranges == nil { return nil }
        using let output = MemoryStream(input.Length)
        var keptFrom = 0
        for (start, end) in ranges {
            let next = SkipWhitespace(input, end)
            var before = start
            let skipTo = if input[next] == uint8(',') {
                next + 1
            } else {
                while before > keptFrom && IsWhitespace(input[before - 1]) { before-- }
                if before > keptFrom && input[before - 1] == uint8(',') { before-- }
                end
            }
            output.Write(input, keptFrom, before - keptFrom)
            keptFrom = skipTo
        }
        output.Write(input, keptFrom, input.Length - keptFrom)
        return Encoding.UTF8.GetString(output.GetBuffer(), 0, int32(output.Length))
    }

    private func IsNativeToolUse(start Utf8JsonReader) bool {
        var reader = start
        while reader.Read() && reader.TokenType == JsonTokenType.PropertyName {
            if MemberName(ref reader) == "type" {
                return reader.Read() && reader.TokenType == JsonTokenType.String &&
                    MemberName(ref reader) is ("tool_use" or "server_tool_use" or "mcp_tool_use")
            }
            reader.Skip()
        }
        return false
    }

    // Schema definitions and tool arguments are caller data, not runtime envelopes.
    private func IsOpaqueRequestData(path List[(int32, string)], name string) bool {
        if path.Count == 0 { return false }
        let root = path[0].Item2
        let parent = path[path.Count - 1].Item2
        return (root == "tools" && parent is ("function" or "tools") &&
                name is ("parameters" or "input_schema" or "output_schema")) ||
            (root == "response_format" && parent is ("response_format" or "json_schema") && name == "schema") ||
            (root is ("output_config" or "text") && parent == "format" && name == "schema") ||
            (root is ("messages" or "input") &&
                ((parent == "content" && name == "input") ||
                 (parent == "definition" && name == "input_schema" && path.Count == 4 &&
                    path[1].Item2 == "content" && path[2].Item2 == "tool") ||
                 (parent == "function" && name == "arguments")))
    }

    private func MemberName(ref reader Utf8JsonReader) string {
        var name string?
        try { name = reader.GetString() }
        catch (InvalidOperationException) {
            let quoted = "\"" + Encoding.UTF8.GetString(reader.ValueSpan) + "\""
            name = JsonElement.Parse(ContractWire.SanitizeLoneSurrogates(quoted)).GetString()
        }
        return name ?? ""
    }

    private func IsPrivate(name string, reasoning bool) bool ->
        name.StartsWith("__galaxy", StringComparison.Ordinal) ||
        name.StartsWith("galaxy", StringComparison.Ordinal) ||
        (reasoning && name is ("reasoning_text" or "reasoning_opaque" or "reasoningBlocks" or "reasoningWireField" or "responsesReasoning"))

    private func SkipWhitespace(input []uint8, index int32) int32 {
        var next = index
        while next < input.Length && IsWhitespace(input[next]) { next++ }
        return next
    }

    private func IsWhitespace(value uint8) bool ->
        value == uint8(' ') || value == uint8('\t') || value == uint8('\r') || value == uint8('\n')
}
