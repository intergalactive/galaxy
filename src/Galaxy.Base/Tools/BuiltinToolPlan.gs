package Galaxy.Base.Tools

import Galaxy.Base.Strings
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class BuiltinToolFacts(IsWindows bool, Offline bool, EditingStyle string, SearchName string,
                                   CustomTools bool, RequestedTools ImmutableArray[string])

internal data class BuiltinToolDefinition(Name string, Description string, IsCustom bool = false,
                                          Grammar string? = nil, InputSchema JsonElement? = nil,
                                          Instructions string? = nil, IsTerminal bool = false)

internal data class BuiltinToolPlanResult(Tools ImmutableArray[BuiltinToolDefinition], OfflineRemoved ImmutableArray[string])

internal enum BuiltinToolRow {
    Shell, OtherShells, Memory, Search, Editing, WebFetch, ImageGeneration, Scenario,
    Skill, AskUser, Canvas, Workflows, Sql, TaskComplete, ExitPlan, Lsp, TaskSuite,
    LiteralRequests, Schedule, Advisor, ShellInput, WebSearch, Notebook, CodeIndex,
    GitHub, Ci
}

internal shared class BuiltinToolPlan {
    public const DefaultShellWaitSeconds int32 = 30
    // Assembly positions are independent of ToolOrder ranks.
    private let rows []BuiltinToolRow = Enum.GetValues[BuiltinToolRow]()
    private let runBash BuiltinToolDefinition = BuiltinToolDefinition("bash", "Run a Bash command.")
    private let runPowerShell BuiltinToolDefinition = BuiltinToolDefinition("powershell", "Run a PowerShell command.")
    private let bashLifecycle []BuiltinToolDefinition = ShellLifecycle(runBash.Name)
    private let powerShellLifecycle []BuiltinToolDefinition = ShellLifecycle(runPowerShell.Name)
    private let grep BuiltinToolDefinition = BuiltinToolDefinition("grep", "Search file contents.")
    private let rg BuiltinToolDefinition = grep with { Name = "rg" }
    private let glob BuiltinToolDefinition = BuiltinToolDefinition("glob", "Find files by glob pattern.")
    private let view BuiltinToolDefinition = BuiltinToolDefinition("view", "Read files or list directories.")
    private let create BuiltinToolDefinition = BuiltinToolDefinition("create", "Create a file.")
    private let edit BuiltinToolDefinition = BuiltinToolDefinition("edit", "Edit a file using search and replacement.")
    private let readMemories BuiltinToolDefinition = BuiltinToolDefinition("read_memories", "Read available memories.")
    private let emptySchema JsonElement = JsonElement.Parse("{\"type\":\"object\",\"properties\":{}}")
    private let canonicalApplyPatch BuiltinToolDefinition = BuiltinToolDefinition("apply_patch",
        "Use the `apply_patch` tool to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
        IsCustom: true, Grammar: String.Join("\n", []string{
            "start: begin_patch hunk+ end_patch",
            "begin_patch: \"*** Begin Patch\" LF",
            "end_patch: \"*** End Patch\" LF?",
            "",
            "hunk: add_hunk | delete_hunk | update_hunk",
            "add_hunk: \"*** Add File: \" filename LF add_line+",
            "delete_hunk: \"*** Delete File: \" filename LF",
            "update_hunk: \"*** Update File: \" filename LF change_move? change?",
            "",
            "filename: /(.+)/",
            "add_line: \"+\" /(.*)/ LF -> line",
            "",
            "change_move: \"*** Move to: \" filename LF",
            "change: (change_context | change_line)+ eof_line?",
            "change_context: (\"@@\" | \"@@ \" /(.+)/) LF",
            "change_line: (\"+\" | \"-\" | \" \") /(.*)/ LF",
            "eof_line: \"*** End of File\" LF",
            "",
            "%import common.LF",
            ""}))
    private let taskComplete BuiltinToolDefinition = BuiltinToolDefinition("task_complete",
        "Mark the current task as complete. Use this only when you are certain that the whole task is finished. " +
        "Verify that your changes work before calling it. If you are unsure, keep working instead.",
        InputSchema: JsonElement.Parse(
            "{\"type\":\"object\",\"properties\":{\"summary\":{\"type\":\"string\",\"description\":\"A summary of the completed work.\"}},\"required\":[\"summary\"]}"),
        IsTerminal: true)

    public func Assemble(facts BuiltinToolFacts, applyPatch BuiltinToolDefinition? = nil) BuiltinToolPlanResult {
        let requested = HashSet[string](StringComparer.Ordinal)
        if facts.RequestedTools.IsDefault { let _ = requested.Add("*") }
        else { requested.UnionWith(facts.RequestedTools) }
        let tools = ImmutableArray.CreateBuilder[BuiltinToolDefinition]()
        for row in rows {
            for tool in Materialize(row, facts, applyPatch) {
                if Requested(tool.Name, requested) { tools.Add(tool) }
            }
        }
        // The literal-only catalog is independent of the standard plan's deferred operations.
        if Requested(readMemories.Name, requested) { tools.Add(readMemories) }
        let removed = ImmutableArray.CreateBuilder[string]()
        // Fetch is normally eligible; its execution row has not landed yet.
        if facts.Offline && Requested("web_fetch", requested) { removed.Add("web_fetch") }
        return BuiltinToolPlanResult(ToolOrder.Builtins[BuiltinToolDefinition](tools,
            (tool BuiltinToolDefinition) -> tool.Name), removed.ToImmutable())
    }

    internal func Materialize(row BuiltinToolRow, facts BuiltinToolFacts,
                              applyPatch BuiltinToolDefinition? = nil) IEnumerable[BuiltinToolDefinition] -> switch row {
        case BuiltinToolRow.Shell: []BuiltinToolDefinition{RunShell(facts.IsWindows)}
        case BuiltinToolRow.OtherShells: if facts.IsWindows { powerShellLifecycle } else { bashLifecycle }
        case BuiltinToolRow.Search: []BuiltinToolDefinition{if facts.SearchName == "rg" { rg } else { grep }, glob}
        case BuiltinToolRow.Editing: if facts.EditingStyle == "apply-patch" && applyPatch != nil {
            []BuiltinToolDefinition{ResolveFreeform(applyPatch, facts.CustomTools), view}
        } else { []BuiltinToolDefinition{view, create, edit} }
        default: Array.Empty[BuiltinToolDefinition]()
    }

    // Every built-in this build can materialize, on either platform and with either search name.
    public func Catalog() ImmutableArray[BuiltinToolDefinition] {
        let tools = List[BuiltinToolDefinition]()
        tools.Add(runBash)
        tools.Add(runPowerShell)
        tools.AddRange(bashLifecycle)
        tools.AddRange(powerShellLifecycle)
        tools.Add(ShellInput(runBash.Name))
        tools.Add(ShellInput(runPowerShell.Name))
        tools.AddRange([]BuiltinToolDefinition{grep, rg, glob, canonicalApplyPatch, view, create, edit, readMemories, taskComplete})
        return ToolOrder.Builtins[BuiltinToolDefinition](tools, (tool BuiltinToolDefinition) -> tool.Name)
    }

    // Tools whose permission requests carry a human-readable intention.
    public func HasIntention(name string) bool ->
        name is "bash" or "read_bash" or "stop_bash" or "list_bash" or "write_bash" or
            "powershell" or "read_powershell" or "stop_powershell" or "list_powershell" or "write_powershell" or
            "view" or "create" or "edit" or "apply_patch" or "edit_notebook" or
            "grep" or "rg" or "glob" or "web_fetch" or "web_search"

    internal func ShellName(windows bool) string -> RunShell(windows).Name

    private func RunShell(windows bool) BuiltinToolDefinition -> if windows { runPowerShell } else { runBash }

    private func Requested(name string, requested HashSet[string]) bool {
        if requested.Contains(name) || requested.Contains("builtin:" + name) { return true }
        if name is "read_memories" or "send_inbox" or "curate_memories" or "read_file" or
            "grep_search" or "file_search" or "semantic_search" { return false }
        let alias = if name == "rg" { "grep" } else if name == "grep" { "rg" } else { nil }
        return requested.Contains("*") || requested.Contains("builtin:*") ||
            (alias != nil && (requested.Contains(alias) || requested.Contains("builtin:" + alias)))
    }

    public func ResolveFreeform(tool BuiltinToolDefinition, customTools bool) BuiltinToolDefinition {
        if !tool.IsCustom || customTools { return tool }
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("type", "object")
        writer.WriteStartObject("properties")
        writer.WriteStartObject("input")
        writer.WriteString("type", "string")
        writer.WriteString("description", InterfaceStrings.Format("S08-050"))
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.WriteStartArray("required")
        writer.WriteStringValue("input")
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.Flush()
        using let schema = JsonDocument.Parse(buffer.WrittenMemory)
        return tool with { IsCustom = false, Grammar = nil, InputSchema = schema.RootElement.Clone() }
    }

    private func ShellLifecycle(shell string) []BuiltinToolDefinition -> []BuiltinToolDefinition{
        BuiltinToolDefinition("read_" + shell, "Read output from a shell session."),
        BuiltinToolDefinition("stop_" + shell, "Stop a shell session."),
        BuiltinToolDefinition("list_" + shell, "List shell sessions.")
    }

    private func ShellInput(shell string) BuiltinToolDefinition ->
        BuiltinToolDefinition("write_" + shell, "Send input to a command running on a pseudo-terminal.")

    public func Serialize(tools IEnumerable[BuiltinToolDefinition]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartArray()
        for tool in tools {
            writer.WriteStartObject()
            let kind = if tool.IsCustom { "custom" } else { "function" }
            writer.WriteString("type", kind)
            writer.WriteStartObject(kind)
            writer.WriteString("name", tool.Name)
            writer.WriteString("description", tool.Description)
            if tool.IsCustom {
                if let metadata = tool.Grammar {
                    writer.WriteStartObject("format")
                    writer.WriteString("type", "grammar")
                    writer.WriteString("syntax", "lark")
                    writer.WriteString("definition", metadata)
                    writer.WriteEndObject()
                }
            } else {
                writer.WritePropertyName("parameters")
                (tool.InputSchema ?? emptySchema).WriteTo(writer)
            }
            writer.WriteEndObject()
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
        writer.Flush()
        using let result = JsonDocument.Parse(buffer.WrittenMemory)
        return result.RootElement.Clone()
    }
}

internal shared class ToolOrder {
    public func Rank(name string) int32 -> switch name {
        case "bash" or "powershell": 0
        case "read_bash" or "read_powershell": 1
        case "stop_bash" or "stop_powershell": 2
        case "list_bash" or "list_powershell": 3
        case "write_bash" or "write_powershell": 4
        case "store_memory": 10
        case "vote_memory": 11
        case "apply_patch": 20
        case "view": 21
        case "create": 22
        case "edit": 23
        case "web_fetch": 24
        case "web_search": 25
        case "edit_notebook": 26
        case "github_pr_status": 27
        case "github_ci_failures": 28
        case "github_review_threads": 29
        case "fetch_cli_documentation": 30
        case "execution_subagent": 31
        case "search_code_subagent": 32
        case "ci_run": 33
        case "skill": 40
        case "ask_user": 41
        case "list_canvas_capabilities": 42
        case "open_canvas": 43
        case "invoke_canvas_action": 44
        case "run_dynamic_workflow": 50
        case "dynamic_workflows_manage": 51
        case "sql": 52
        case "task_complete": 53
        case "exit_plan_mode": 54
        case "lsp": 55
        case "read_agent": 60
        case "list_agents": 61
        case "read_inbox": 62
        case "write_agent": 63
        case "stop_agent": 64
        case "list_sessions": 65
        case "create_session": 66
        case "send_session_message": 67
        case "close_session": 68
        case "rename_session": 69
        case "send_inbox": 70
        case "curate_memories": 71
        case "read_memories": 72
        case "read_file": 73
        case "grep_search": 74
        case "file_search": 75
        case "semantic_search": 76
        case "manage_schedule": 77
        case "code_search": 99
        case "grep" or "rg": 100
        case "glob": 101
        case "task": 102
        default: 90
    }

    public func Builtins[T](tools IEnumerable[T], name Func[T, string]) ImmutableArray[T] ->
        ImmutableArray.CreateRange(tools.OrderBy((tool T) -> Rank(name(tool))))

    public func Compose[T](builtins IEnumerable[T], mcp IEnumerable[T], external IEnumerable[T],
                           toolSearch IEnumerable[T], name Func[T, string]) ImmutableArray[T] ->
        ImmutableArray.CreateRange(Builtins(builtins, name).Concat(mcp).Concat(external).Concat(toolSearch))
}
