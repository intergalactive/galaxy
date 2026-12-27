package Galaxy.Shared

import System
import System.Buffers
import System.Text
import System.Text.Json

internal shared class ToolArgumentJson {
    private let options JsonDocumentOptions = JsonDocumentOptions{MaxDepth: JsonNesting.RuntimeLimit}

    // Invalid JSON still throws so the provider can retain its wire diagnostic.
    internal func Parse(raw string, allowBareString bool = false) JsonElement {
        if raw.Length == 0 { return JsonElement.Parse("{}") }
        var text = raw
        var value = JsonElement.Parse(ReplaceLoneSurrogates(text), options)
        while !allowBareString && value.ValueKind == JsonValueKind.String {
            let inner = value.GetString() ?? ""
            if inner.Length >= text.Length { break }
            try {
                value = JsonElement.Parse(ReplaceLoneSurrogates(inner), options)
                text = inner
            } catch (JsonException) { break }
        }
        return value
    }

    internal func Normalize(name string, args JsonElement) JsonElement {
        if name == "view" { return NormalizeView(args) }
        let run = name is "bash" or "powershell"
        if !run && name is not ("read_bash" or "read_powershell" or "write_bash" or "write_powershell" or
            "stop_bash" or "stop_powershell") { return args }
        let id = Field(args, "shellId")
        let numeric = id.ValueKind == JsonValueKind.Number
        let description = Field(args, "description")
        let blank = run && description.ValueKind is (JsonValueKind.Null or JsonValueKind.Undefined)
        if !numeric && !blank { return args }
        let buffer = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for member in args.EnumerateObject() {
            if (numeric && member.NameEquals("shellId")) || (blank && member.NameEquals("description")) { continue }
            member.WriteTo(writer)
        }
        if numeric { writer.WriteString("shellId", ShellId(id.GetRawText())) }
        if blank { writer.WriteString("description", "") }
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, options)
    }

    private func NormalizeView(args JsonElement) JsonElement {
        if Field(args, "view_range").ValueKind != JsonValueKind.Undefined { return args }
        let start = Field(args, "view_range[0]")
        let end = Field(args, "view_range[1]")
        if !IsInteger(start) || !IsInteger(end) { return args }
        for member in args.EnumerateObject() {
            if member.Name.StartsWith("view_range[", StringComparison.Ordinal) &&
                !member.NameEquals("view_range[0]") && !member.NameEquals("view_range[1]") { return args }
        }
        let buffer = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for member in args.EnumerateObject() {
            if !member.NameEquals("view_range[0]") && !member.NameEquals("view_range[1]") { member.WriteTo(writer) }
        }
        writer.WriteStartArray("view_range")
        start.WriteTo(writer)
        end.WriteTo(writer)
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, options)
    }

    internal func HasFlattenedViewRange(args JsonElement) bool {
        for member in args.EnumerateObject() {
            if member.Name.StartsWith("view_range[", StringComparison.Ordinal) { return true }
        }
        return false
    }

    private func Field(args JsonElement, name string) JsonElement ->
        if args.TryGetProperty(name, out let value) { value } else { default(JsonElement) }

    private func IsInteger(value JsonElement) bool ->
        value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let _)

    private func ShellId(raw string) string -> if raw == "-0" { "0" } else { JsonWholeNumbers.Normalize(raw) }

    internal func ReplaceLoneSurrogates(raw string) string {
        var builder StringBuilder? = nil
        var start = 0
        var i = 0
        while i < raw.Length {
            let c = raw[i]
            let escaped = if c == '\\' { EscapedUnit(raw, i) } else { c }
            let width = if c == '\\' { if escaped != '\0' { 6 } else { 2 } } else { 1 }
            if char.IsHighSurrogate(escaped) {
                let next = i + width
                if next < raw.Length {
                    let low = if c == '\\' { EscapedUnit(raw, next) } else { raw[next] }
                    if char.IsLowSurrogate(low) {
                        i = next + width
                        continue
                    }
                }
            }
            if char.IsSurrogate(escaped) {
                let output = builder ?? StringBuilder(raw.Length)
                builder = output
                let _ = output.Append(raw, start, i - start).Append('\uFFFD')
                start = i + width
            }
            i += width
        }
        if builder == nil { return raw }
        return builder.Append(raw, start, raw.Length - start).ToString()
    }

    private func EscapedUnit(raw string, start int32) char {
        if start + 5 >= raw.Length || raw[start] != '\\' || raw[start + 1] != 'u' { return '\0' }
        var value = 0
        for offset in 2 ... 6 {
            let c = raw[start + offset]
            let digit = switch c {
                case >= '0' and <= '9': int32(c) - int32('0')
                case >= 'a' and <= 'f': int32(c) - int32('a') + 10
                case >= 'A' and <= 'F': int32(c) - int32('A') + 10
                default: -1
            }
            if digit < 0 { return '\0' }
            value = value * 16 + digit
        }
        return char(value)
    }
}
