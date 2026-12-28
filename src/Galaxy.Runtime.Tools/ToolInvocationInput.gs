package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import Galaxy.Shared
import System
import System.Collections.Generic
import System.Globalization
import System.Text.Json

internal shared class ToolInvocationInput {
    internal func Prepare(call ToolCall, name string, route ToolDispatchRoute, entry ToolMetadataEntry?,
                          repaired JsonElement? = nil, fixture bool = false)
        (ToolDispatchRequest?, ToolResult?) {
        if call.Input is CustomInput custom {
            if route != ToolDispatchRoute.External && name != "apply_patch" {
                return Invalid(InterfaceStrings.Format("SX-060", 2, []StringSlot{StringSlot("type", "string")}))
            }
            return (ToolDispatchRequest(call, route, nil, custom.Input), nil)
        }
        let function = (call.Input as FunctionInput) ?? throw InvalidOperationException("Unknown tool input type.")
        let raw = function.Arguments
        let barePatch = route == ToolDispatchRoute.External && name == "apply_patch" && entry != nil &&
            Text(Field(entry.Value, "input_schema"), "type") == "string"
        var parsed JsonElement = default(JsonElement)
        try { parsed = repaired ?? ToolArgumentJson.Parse(raw, barePatch) }
        catch (JsonException) { return Invalid("Invalid JSON") }
        if barePatch && parsed.ValueKind == JsonValueKind.String {
            return (ToolDispatchRequest(call, route, nil, parsed.GetString()), nil)
        }
        if parsed.ValueKind != JsonValueKind.Object {
            return Invalid(InterfaceStrings.Format("SX-028", []StringSlot{StringSlot("kind", Kind(parsed))}))
        }
        if route == ToolDispatchRoute.External || fixture {
            if barePatch {
                let key = PatchField(parsed)
                if let error = Check(parsed, key, "string", true) { return Invalid(error) }
                return (ToolDispatchRequest(call, route, nil, Text(parsed, key)), nil)
            }
            return (ToolDispatchRequest(call, route, parsed, nil), nil)
        }

        let normalized = ToolArgumentJson.Normalize(name, parsed)
        if let validationError = Validate(name, route, normalized) { return Invalid(validationError) }
        return (ToolDispatchRequest(call, route, normalized, nil), nil)
    }

    private func Invalid(reason string) (ToolDispatchRequest?, ToolResult?) ->
        (nil, ToolResult("Invalid input: " + reason, ToolResultType.Failure))

    private func Validate(name string, route ToolDispatchRoute, args JsonElement) string? {
        if route == ToolDispatchRoute.Shell { return ValidateShell(name, args) }
        if name == "view" { return ValidateView(args) }
        return switch name {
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
            case "write_agent": ValidateWriteAgent(args)
            case "run_dynamic_workflow": ValidateWorkflow(args)
            case "read_inbox": Check(args, "entry_id", "string") ?? Check(args, "mark_as_read", "boolean")
            case "search_code_subagent": Check(args, "query", "string", true) ?? Check(args, "details", "string") ??
                Check(args, "thoroughness", "string")
            case "execution_subagent": Check(args, "query", "string", true) ?? Check(args, "description", "string", true)
            case "manage_schedule": ValidateSchedule(args)
            case "list_canvas_capabilities": Check(args, "canvasId", "string", true) ?? Check(args, "extensionId", "string")
            case "open_canvas": Check(args, "canvasId", "string", true) ?? Check(args, "instanceId", "string", true) ??
                Check(args, "extensionId", "string") ?? CheckNullableObject(args, "input")
            case "invoke_canvas_action": Check(args, "instanceId", "string", true) ??
                Check(args, "actionName", "string", true) ?? CheckNullableObject(args, "input")
            default: throw InvalidOperationException("No validator for $name.")
        }
    }

    private func ValidateView(args JsonElement) string? {
        if let error = Check(args, "path", "string", true) ?? Check(args, "forceReadLargeFiles", "boolean") {
            return error
        }
        let direct = Field(args, "view_range")
        var hasFlat = false
        for member in args.EnumerateObject() {
            let key = member.Name
            if !key.StartsWith("view_range[", StringComparison.Ordinal) { continue }
            if key != "view_range[0]" && key != "view_range[1]" { return "\"$key\": Unexpected index" }
            hasFlat = true
        }
        if hasFlat {
            if direct.ValueKind != JsonValueKind.Undefined { return "\"view_range\": Cannot combine array and indexed fields" }
            for key in []string{"view_range[0]", "view_range[1]"} {
                if let error = Check(args, key, "integer", true) { return error }
            }
        }
        if let error = Check(args, "view_range", "array") { return error }
        if direct.ValueKind == JsonValueKind.Array {
            let count = direct.GetArrayLength()
            if count < 2 { return Required("view_range.$count") }
            if count > 2 { return "\"view_range.2\": Unexpected index" }
            for index in 0 ... 2 {
                if let error = Match(direct[index], "view_range.$index", "integer", true) { return error }
            }
        }
        return nil
    }

    private func ValidateShell(name string, args JsonElement) string? {
        let run = name is "bash" or "powershell"
        if name is "list_bash" or "list_powershell" { return nil }
        if let error = Check(args, "shellId", "string", !run) { return error }
        return if run {
            Check(args, "command", "string", true) ?? Check(args, "description", "string") ??
                Check(args, "mode", "string") ?? Check(args, "detach", "boolean") ??
                Check(args, "initial_wait", "number") ?? Check(args, "pty", "boolean")
        } else if name is "read_bash" or "read_powershell" or "write_bash" or "write_powershell" {
            let read = name is "read_bash" or "read_powershell"
            (if read { nil } else { Check(args, "input", "string", true) }) ??
                Check(args, "delay", "number", read) ?? Check(args, "until", "string")
        } else { nil }
    }

    private func ValidateWriteAgent(args JsonElement) string? {
        if let error = Check(args, "message", "string", true) { return error }
        let keys = []string{"agent_id", "agent_ids", "scope"}
        if let error = ExactlyOne(args, keys, "agent_id") { return error }
        if let error = Check(args, "agent_id", "string") ?? Check(args, "agent_ids", "array") ??
            Check(args, "scope", "string") { return error }
        if Has(args, "scope") && Text(args, "scope") is not ("siblings" or "children") {
            return "\"scope\": Expected siblings or children"
        }
        let ids = Field(args, "agent_ids")
        if ids.ValueKind != JsonValueKind.Array { return nil }
        let count = ids.GetArrayLength()
        if count < 1 || count > 16 { return "\"agent_ids\": Expected 1 to 16 entries" }
        let seen = HashSet[string](StringComparer.Ordinal)
        for index in 0 ... count {
            let path = "agent_ids.$index"
            if let error = Match(ids[index], path, "string", true) { return error }
            let id = ids[index].GetString() ?? ""
            if id == "" { return "\"$path\": Expected a non-empty string" }
            if !seen.Add(id) { return "\"$path\": Duplicate agent ID" }
        }
        return nil
    }

    private func ValidateWorkflow(args JsonElement) string? {
        if let error = ExactlyOne(args, []string{"name", "resumeFromRunId"}, "name") ??
            Check(args, "name", "string") ?? Check(args, "resumeFromRunId", "string") ??
            CheckNullableObject(args, "args") ?? Check(args, "limits", "object") { return error }
        if Has(args, "resumeFromRunId") && Has(args, "args") { return "\"args\": Not allowed when resuming" }
        let limits = Field(args, "limits")
        if let error = CheckCountLimit(limits, "maxConcurrentSubagents", 2147483647L, "2147483647") ??
            CheckCountLimit(limits, "maxTotalSubagents", 4294967295L, "4294967295") { return error }
        let timeout = Field(limits, "timeoutSeconds")
        let path = "limits.timeoutSeconds"
        if let error = Match(timeout, path, "number", false) { return error }
        if timeout.ValueKind != JsonValueKind.Undefined &&
            (!timeout.TryGetDouble(out let seconds) || !(seconds > 0 && seconds <= 2147483.647)) {
            return "\"$path\": Expected a number greater than 0 and at most 2147483.647"
        }
        return nil
    }

    private func CheckCountLimit(limits JsonElement, field string, maximum int64, bound string) string? {
        let value = Field(limits, field)
        if value.ValueKind == JsonValueKind.Undefined { return nil }
        let path = "limits.$field"
        if value.ValueKind != JsonValueKind.Number { return Expected(path, "integer", Kind(value)) }
        let normalized = JsonWholeNumbers.Normalize(value.GetRawText())
        if !int64.TryParse(normalized, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let count) ||
            count < 1L || count > maximum { return "\"$path\": Expected an integer from 1 to $bound" }
        return nil
    }

    private func ValidateSchedule(args JsonElement) string? {
        if let error = Check(args, "action", "string", true) ?? Check(args, "interval", "string") ??
            Check(args, "cron", "string") ?? Check(args, "prompt", "string") ?? Check(args, "id", "integer") ??
            Check(args, "delaySeconds", "number") ?? Check(args, "reason", "string") { return error }
        return switch Text(args, "action") {
            case "list": nil
            case "create": Check(args, "prompt", "string", true) ??
                ExactlyOne(args, []string{"interval", "cron"}, "interval")
            case "stop": Check(args, "id", "integer", true)
            case "wakeup": Check(args, "id", "integer", true) ??
                Check(args, "reason", "string", Has(args, "delaySeconds"))
            default: "\"action\": Expected list, create, stop, or wakeup"
        }
    }

    private func ExactlyOne(args JsonElement, keys []string, path string) string? {
        var found = false
        for key in keys {
            if !Has(args, key) { continue }
            if found { return "\"$path\": Exactly one of ${string.Join(", ", keys)} is required" }
            found = true
        }
        return if found { nil } else { "\"$path\": Exactly one of ${string.Join(", ", keys)} is required" }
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
