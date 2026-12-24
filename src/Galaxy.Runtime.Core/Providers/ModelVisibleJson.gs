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
            if let stripped = Strip(value.GetRawText()) {
                return JsonElement.Parse(stripped, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            }
        }
        return value
    }

    internal func Write(writer Utf8JsonWriter, value JsonElement, stripPrivate bool = true) {
        let raw = value.GetRawText()
        if stripPrivate && value.ValueKind is JsonValueKind.Object or JsonValueKind.Array {
            let stripped = Strip(raw)
            if stripped != nil {
                writer.WriteRawValue(stripped, skipInputValidation: true)
                return
            }
        }
        writer.WriteRawValue(raw, skipInputValidation: true)
    }

    // Work on token spans so escapes, numbers and untouched subtrees stay opaque.
    private func Strip(raw string) string? {
        let input = Encoding.UTF8.GetBytes(raw)
        var reader = Utf8JsonReader(input, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        var ranges List[(int32, int32)]? = nil
        while reader.Read() {
            if reader.TokenType != JsonTokenType.PropertyName || !IsPrivate(ref reader) { continue }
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

    private func IsPrivate(ref reader Utf8JsonReader) bool {
        var name string?
        try { name = reader.GetString() }
        catch (InvalidOperationException) {
            let quoted = "\"" + Encoding.UTF8.GetString(reader.ValueSpan) + "\""
            name = JsonElement.Parse(ContractWire.SanitizeLoneSurrogates(quoted)).GetString()
        }
        return name?.StartsWith("__galaxy", StringComparison.Ordinal) == true ||
            name?.StartsWith("galaxy", StringComparison.Ordinal) == true ||
            name is ("reasoning_text" or "reasoning_opaque" or "reasoningBlocks" or "reasoningWireField" or "responsesReasoning")
    }

    private func SkipWhitespace(input []uint8, index int32) int32 {
        var next = index
        while next < input.Length && IsWhitespace(input[next]) { next++ }
        return next
    }

    private func IsWhitespace(value uint8) bool ->
        value == uint8(' ') || value == uint8('\t') || value == uint8('\r') || value == uint8('\n')
}
