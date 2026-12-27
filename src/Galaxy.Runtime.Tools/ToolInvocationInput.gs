package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import Galaxy.Shared
import System
import System.Buffers
import System.Text
import System.Text.Json

internal shared class ToolInvocationInput {
    private let options JsonDocumentOptions = JsonDocumentOptions{MaxDepth: JsonNesting.RuntimeLimit}

    internal func Prepare(call ToolCall, name string, route ToolDispatchRoute, entry ToolMetadataEntry?)
        (ToolDispatchRequest?, ToolResult?) {
        if call.Input is CustomInput custom {
            return (ToolDispatchRequest(call, route, nil, custom.Input), nil)
        }
        let function = (call.Input as FunctionInput) ?? throw InvalidOperationException("Unknown tool input type.")
        let raw = function.Arguments
        let barePatch = route == ToolDispatchRoute.External && name == "apply_patch" && entry != nil &&
            Text(Field(entry.Value, "input_schema"), "type") == "string"
        let (parsed, parseError) = Parse(raw, barePatch)
        if parseError != nil { return Invalid(parseError) }
        if barePatch && parsed.ValueKind == JsonValueKind.String {
            return (ToolDispatchRequest(call, route, nil, parsed.GetString()), nil)
        }
        if route == ToolDispatchRoute.External {
            if barePatch {
                let key = PatchField(parsed)
                if let error = Check(parsed, key, "string", true) { return Invalid(error) }
                return (ToolDispatchRequest(call, route, nil, Text(parsed, key)), nil)
            }
            return (ToolDispatchRequest(call, route, parsed, nil), nil)
        }

        let (normalized, validationError) = Validate(name, route, parsed)
        if validationError != nil { return Invalid(validationError) }
        return (ToolDispatchRequest(call, route, normalized, nil), nil)
    }

    private func Invalid(reason string) (ToolDispatchRequest?, ToolResult?) ->
        (nil, ToolResult("Invalid input: " + reason, ToolResultType.Failure))

    private func Parse(raw string, allowBareString bool) (JsonElement, string?) {
        if raw.Length == 0 { return (JsonElement.Parse("{}"), nil) }
        var text = raw
        var wrapped = false
        while true {
            let safe = ReplaceLoneSurrogates(text)
            var value JsonElement = default(JsonElement)
            try { value = JsonElement.Parse(safe, options) }
            catch (JsonException) {
                return (default(JsonElement), if wrapped { ExpectedObject("string") } else { "Invalid JSON" })
            }
            if value.ValueKind == JsonValueKind.Object || (allowBareString && value.ValueKind == JsonValueKind.String) {
                return (value, nil)
            }
            if value.ValueKind != JsonValueKind.String { return (default(JsonElement), ExpectedObject(Kind(value))) }
            let inner = value.GetString() ?? ""
            // Each valid string wrapper must shrink the input, ensuring progress.
            if inner.Length >= text.Length { return (default(JsonElement), ExpectedObject("string")) }
            text = inner
            wrapped = true
        }
    }

    private func ExpectedObject(kind string) string ->
        InterfaceStrings.Format("SX-028", []StringSlot{StringSlot("kind", kind)})

    private func ReplaceLoneSurrogates(raw string) string {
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

    private func Validate(name string, route ToolDispatchRoute, args JsonElement) (JsonElement, string?) {
        if route == ToolDispatchRoute.Shell { return ValidateShell(name, args) }
        if name == "view" { return ValidateView(args) }
        let error = switch name {
            case "create": Check(args, "path", "string", true) ?? Check(args, "file_text", "string", true)
            case "edit": ValidateEdit(args)
            case "apply_patch": Check(args, PatchField(args), "string", true)
            case "edit_notebook": Check(args, "path", "string", true) ?? Check(args, "cell", "string", true) ??
                Check(args, "operation", "string") ?? Check(args, "source", "string", Text(args, "operation") != "delete") ??
                Check(args, "cell_type", "string")
            case "grep" or "rg" or "glob": ValidateSearch(name, args)
            case "exit_plan_mode": Check(args, "summary", "string", true) ?? Check(args, "showFleet", "boolean") ??
                Check(args, "recommendedAction", "string")
            case "tool_search_tool": Check(args, if Has(args, "pattern") { "pattern" } else { "query" }, "string", true) ??
                Check(args, "limit", "integer")
            case "read_resource": Check(args, "server", "string", true) ?? Check(args, "uri", "string", true)
            case "skill": if Has(args, "server") || Has(args, "uri") {
                Check(args, "server", "string", true) ?? Check(args, "uri", "string", true)
            } else { Check(args, "skill", "string", true) }
            case "task": Check(args, "name", "string", true) ?? Check(args, "prompt", "string", true) ??
                Check(args, "agent_type", "string", true) ?? Check(args, "description", "string", true) ??
                Check(args, "model", "string") ?? Check(args, "reasoning_effort", "string") ??
                Check(args, "context_tier", "string") ?? Check(args, "mode", "string")
            case "read_agent": Check(args, "agent_id", "string", true) ?? Check(args, "wait", "boolean") ??
                Check(args, "timeout", "number") ?? Check(args, "since_turn", "integer")
            case "stop_agent": Check(args, "agent_id", "string", true)
            case "list_agents": Check(args, "include_completed", "boolean") ?? Check(args, "scope", "string")
            case "write_agent": Check(args, "message", "string", true) ?? Check(args, "agent_id", "string") ??
                Check(args, "agent_ids", "array") ?? Check(args, "scope", "string")
            case "read_inbox": Check(args, "entry_id", "string") ?? Check(args, "mark_as_read", "boolean")
            case "search_code_subagent": Check(args, "query", "string", true) ?? Check(args, "details", "string") ??
                Check(args, "thoroughness", "string")
            case "execution_subagent": Check(args, "query", "string", true) ?? Check(args, "description", "string", true)
            case "manage_schedule": Check(args, "action", "string", true) ?? Check(args, "interval", "string") ??
                Check(args, "cron", "string") ?? Check(args, "prompt", "string") ?? Check(args, "id", "integer") ??
                Check(args, "delaySeconds", "number") ?? Check(args, "reason", "string")
            case "list_canvas_capabilities": Check(args, "canvasId", "string", true) ?? Check(args, "extensionId", "string")
            case "open_canvas": Check(args, "canvasId", "string", true) ?? Check(args, "instanceId", "string", true) ??
                Check(args, "extensionId", "string") ?? CheckNullableObject(args, "input")
            case "invoke_canvas_action": Check(args, "instanceId", "string", true) ??
                Check(args, "actionName", "string", true) ?? CheckNullableObject(args, "input")
            default: nil
        }
        return (args, error)
    }

    private func ValidateView(args JsonElement) (JsonElement, string?) {
        if let error = Check(args, "path", "string", true) ?? Check(args, "forceReadLargeFiles", "boolean") {
            return (args, error)
        }
        let direct = Field(args, "view_range")
        var hasFlat = false
        for member in args.EnumerateObject() {
            let key = member.Name
            if !key.StartsWith("view_range[", StringComparison.Ordinal) { continue }
            if key != "view_range[0]" && key != "view_range[1]" { return (args, "\"$key\": Unexpected index") }
            hasFlat = true
        }
        if hasFlat {
            if direct.ValueKind != JsonValueKind.Undefined { return (args, "\"view_range\": Cannot combine array and indexed fields") }
            for key in []string{"view_range[0]", "view_range[1]"} {
                if let error = Check(args, key, "integer", true) { return (args, error) }
            }
            let buffer = ArrayBufferWriter[byte]()
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            for member in args.EnumerateObject() {
                if member.Name != "view_range[0]" && member.Name != "view_range[1]" { member.WriteTo(writer) }
            }
            writer.WriteStartArray("view_range")
            Field(args, "view_range[0]").WriteTo(writer)
            Field(args, "view_range[1]").WriteTo(writer)
            writer.WriteEndArray()
            writer.WriteEndObject()
            writer.Flush()
            return (JsonElement.Parse(buffer.WrittenSpan, options), nil)
        }
        if let error = Check(args, "view_range", "array") { return (args, error) }
        if direct.ValueKind == JsonValueKind.Array {
            let count = direct.GetArrayLength()
            if count < 2 { return (args, Required("view_range.$count")) }
            if count > 2 { return (args, "\"view_range.2\": Unexpected index") }
            for index in 0 ... 2 {
                if let error = Match(direct[index], "view_range.$index", "integer", true) { return (args, error) }
            }
        }
        return (args, nil)
    }

    private func ValidateShell(name string, args JsonElement) (JsonElement, string?) {
        let run = name is "bash" or "powershell"
        if name is "list_bash" or "list_powershell" { return (args, nil) }
        let id = Field(args, "shellId")
        let description = Field(args, "description")
        let numericId = id.ValueKind == JsonValueKind.Number
        let emptyDescription = run && description.ValueKind is (JsonValueKind.Null or JsonValueKind.Undefined)
        let error = if numericId { nil } else { Check(args, "shellId", "string", !run) }
        if error != nil { return (args, error) }
        let fields = if run {
            Check(args, "command", "string", true) ?? (if emptyDescription { nil } else { Check(args, "description", "string") }) ??
                Check(args, "mode", "string") ?? Check(args, "detach", "boolean") ??
                Check(args, "initial_wait", "number") ?? Check(args, "pty", "boolean")
        } else if name is "read_bash" or "read_powershell" or "write_bash" or "write_powershell" {
            let read = name is "read_bash" or "read_powershell"
            (if read { nil } else { Check(args, "input", "string", true) }) ??
                Check(args, "delay", "number", read) ?? Check(args, "until", "string")
        } else { nil }
        if fields != nil { return (args, fields) }
        if !numericId && !emptyDescription { return (args, nil) }
        let buffer = ArrayBufferWriter[byte]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        for member in args.EnumerateObject() {
            if (numericId && member.Name == "shellId") || (emptyDescription && member.Name == "description") { continue }
            member.WriteTo(writer)
        }
        if numericId { writer.WriteString("shellId", id.GetRawText()) }
        if emptyDescription { writer.WriteString("description", "") }
        writer.WriteEndObject()
        writer.Flush()
        return (JsonElement.Parse(buffer.WrittenSpan, options), nil)
    }

    private func ValidateEdit(args JsonElement) string? {
        if let error = Check(args, "path", "string", true) ?? Check(args, "old_str", "string") ??
            Check(args, "new_str", "string") ?? Check(args, "replace_all", "boolean") ?? Check(args, "edits", "array") {
            return error
        }
        let edits = Field(args, "edits")
        if edits.ValueKind != JsonValueKind.Array { return nil }
        for index in 0 ... edits.GetArrayLength() {
            let edit = edits[index]
            let path = "edits.$index"
            if let error = Match(edit, path, "object", true) ?? Match(Field(edit, "old_str"), path + ".old_str", "string", true) ??
                Match(Field(edit, "new_str"), path + ".new_str", "string", true) ??
                Match(Field(edit, "replace_all"), path + ".replace_all", "boolean", false) { return error }
        }
        return nil
    }

    private func ValidateSearch(name string, args JsonElement) string? {
        if let error = Check(args, "pattern", "string", true) { return error }
        let paths = Field(args, "paths")
        if paths.ValueKind == JsonValueKind.Array {
            for index in 0 ... paths.GetArrayLength() {
                if let error = Match(paths[index], "paths.$index", "string", true) { return error }
            }
        } else if paths.ValueKind != JsonValueKind.Undefined && paths.ValueKind != JsonValueKind.String {
            return Expected("paths", "string or array", Kind(paths))
        }
        if name == "glob" { return nil }
        return Check(args, "output_mode", "string") ?? Check(args, "glob", "string") ?? Check(args, "type", "string") ??
            Check(args, "-i", "boolean") ?? Check(args, "-n", "boolean") ?? Check(args, "-A", "number") ??
            Check(args, "-B", "number") ?? Check(args, "-C", "number") ?? Check(args, "i", "boolean") ??
            Check(args, "n", "boolean") ?? Check(args, "A", "number") ?? Check(args, "B", "number") ??
            Check(args, "C", "number") ?? Check(args, "head_limit", "number") ?? Check(args, "multiline", "boolean")
    }

    private func Check(args JsonElement, field string, kind string, required bool = false) string? ->
        Match(Field(args, field), field, kind, required)

    private func CheckNullableObject(args JsonElement, field string) string? {
        let value = Field(args, field)
        return if value.ValueKind == JsonValueKind.Null { nil } else { Match(value, field, "object", false) }
    }

    private func Match(value JsonElement, path string, kind string, required bool) string? {
        if value.ValueKind == JsonValueKind.Undefined { return if required { Required(path) } else { nil } }
        let actual = Kind(value)
        if kind == "integer" {
            if value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let _) { return nil }
        } else if kind == actual { return nil }
        return Expected(path, kind, actual)
    }

    private func Required(path string) string ->
        InterfaceStrings.Format("SX-060", []StringSlot{StringSlot("field", path)})

    private func Expected(path string, kind string, actual string) string ->
        InterfaceStrings.Format("SX-060", 1, []StringSlot{
            StringSlot("field", path), StringSlot("type", kind), StringSlot("received type", actual)
        })

    private func Field(args JsonElement, field string) JsonElement ->
        if args.ValueKind == JsonValueKind.Object && args.TryGetProperty(field, out let value) { value }
        else { default(JsonElement) }

    private func Has(args JsonElement, field string) bool -> Field(args, field).ValueKind != JsonValueKind.Undefined

    private func PatchField(args JsonElement) string -> if !Has(args, "input") && Has(args, "patch") { "patch" } else { "input" }

    private func Text(args JsonElement, field string) string? {
        let value = Field(args, field)
        return if value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
    }

    private func Kind(value JsonElement) string -> switch value.ValueKind {
        case JsonValueKind.Object: "object"
        case JsonValueKind.Array: "array"
        case JsonValueKind.String: "string"
        case JsonValueKind.Number: "number"
        case JsonValueKind.True or JsonValueKind.False: "boolean"
        default: "null"
    }
}
