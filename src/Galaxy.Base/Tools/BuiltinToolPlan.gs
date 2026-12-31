package Galaxy.Base.Tools

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class BuiltinToolFacts(IsWindows bool, Offline bool, EditingStyle string, SearchName string,
                                   CustomTools bool, RequestedTools ImmutableArray[string],
                                   EditBatchingAblation bool = false, CredentialGuard bool = false)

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
    private let runSchema JsonElement = JsonElement.Parse("{\"type\":\"object\",\"properties\":{" +
        "\"command\":{\"type\":\"string\"},\"description\":{\"type\":\"string\",\"maxLength\":100}," +
        "\"shellId\":{\"type\":\"string\"},\"mode\":{\"type\":\"string\",\"enum\":[\"sync\",\"async\"],\"default\":\"sync\"}," +
        "\"detach\":{\"type\":\"boolean\",\"default\":false},\"initial_wait\":{\"type\":\"number\",\"default\":30}}," +
        "\"required\":[\"command\",\"description\"]}")
    private let readSchema JsonElement = JsonElement.Parse("{\"type\":\"object\",\"properties\":{" +
        "\"shellId\":{\"type\":\"string\"},\"delay\":{\"type\":\"number\",\"minimum\":0}," +
        "\"until\":{\"type\":\"string\",\"maxLength\":200}},\"required\":[\"shellId\",\"delay\"]}")
    private let stopSchema JsonElement = JsonElement.Parse("{\"type\":\"object\",\"properties\":{" +
        "\"shellId\":{\"type\":\"string\"}},\"required\":[\"shellId\"]}")
    private let listSchema JsonElement = JsonElement.Parse("{\"type\":\"object\",\"properties\":{},\"required\":[]}")
    private let runBash BuiltinToolDefinition = BuiltinToolDefinition("bash", "Run a Bash command.", InputSchema: runSchema)
    private let runPowerShell BuiltinToolDefinition = BuiltinToolDefinition("powershell", "Run a PowerShell command.", InputSchema: runSchema)
    private let bashLifecycle []BuiltinToolDefinition = ShellLifecycle(runBash.Name)
    private let powerShellLifecycle []BuiltinToolDefinition = ShellLifecycle(runPowerShell.Name)
    private let grep BuiltinToolDefinition = SearchToolDescriptors.Grep("grep", false)
    private let rg BuiltinToolDefinition = grep with { Name = "rg" }
    private let glob BuiltinToolDefinition = SearchToolDescriptors.Glob
    internal let ViewDescription string = String.Join("\n", []string{
        "Shows files, images, and directories.",
        "* Images return base64 and MIME type.",
        "* Text returns file contents.",
        "* Lists non-hidden entries one level deep.",
        "* PDFs return documents or page-by-page text; `view_range` selects pages.",
        "* MUST use absolute `path`. Use `view_range` above 20 KB to avoid truncation."})
    internal let ViewInstructions string =
        "Issue independent reads of whole files or ranges as separate `view` calls in the same response, so they run concurrently. " +
        "Use `view_range` on the first read of a likely large file to avoid truncation."
    private let view BuiltinToolDefinition = BuiltinToolDefinition("view", ViewDescription,
        InputSchema: JsonElement.Parse("{\"type\":\"object\",\"properties\":{" +
            "\"path\":{\"type\":\"string\",\"description\":\"Absolute path of an existing file or directory.\"}," +
            "\"view_range\":{\"type\":\"array\",\"items\":{\"type\":\"integer\"},\"minItems\":2,\"maxItems\":2," +
            "\"description\":\"A 1-based inclusive range of lines or PDF pages; [start, -1] reads through EOF. " +
            "Use for files over 20 KB, which otherwise truncate.\"}," +
            "\"forceReadLargeFiles\":{\"type\":\"boolean\",\"default\":false," +
            "\"description\":\"Defaults to false. Use only when the whole content is worth its context cost.\"}}," +
            "\"required\":[\"path\"]}", JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}), Instructions: ViewInstructions)
    internal let CreateDescription string = String.Join("\n", []string{
        "Creates a new file.",
        "* Writes the given content at the given path.",
        "* MUST NOT be used when the path already exists.",
        "* The parent directories MUST already exist.",
        "* `path` MUST be an ABSOLUTE path."})
    internal let EditDescription string = String.Join("\n", []string{
        "Edits an existing file by replacing text.",
        "* Replaces one occurrence of `old_str` with `new_str` in one file; with `replace_all`, every occurrence; " +
            "with `edits`, several separate passages.",
        "* SHOULD use `replace_all` for a rename or repeated literal in one file; it matches exactly only.",
        "* SHOULD use `edits` for several changes to one file: each `old_str` refers to the file before the call, " +
            "passages must not overlap, and if one fails none is applied.",
        "* `edits` excludes the top-level fields.",
        "* Several calls in one response are applied independently, in order.",
        "* `old_str` MUST match consecutive WHOLE LINES EXACTLY.",
        "* If `old_str` is not unique, nothing is replaced; SHOULD include context.",
        "* `path` MUST be ABSOLUTE; the file must exist."})
    internal let EditInstructions string = String.Join("\n", []string{
        "The `edit` tool can batch several edits to one file in a single response and applies them in sequence, " +
            "so there is no read/write conflict. You SHOULD issue independent edits as separate calls in the same " +
            "response instead of waiting for each result.",
        "",
        "Example 1: rename the variable `count` to `total` throughout one file with a single `edit` call:",
        "path: /repo/src/stats.py",
        "old_str: count",
        "new_str: total",
        "replace_all: true",
        "",
        "Example 2: change two blocks in one file and one block in another file, all in the same response. " +
            "Call `edit` once with two `edits` entries:",
        "path: /repo/src/app.py",
        "edits[0]: old_str: \"    retries = 3\" new_str: \"    retries = 5\"",
        "edits[1]: old_str: \"def start():\\n    pass\" new_str: \"def start():\\n    run()\"",
        "Then call `edit` once more, plainly, for the other file:",
        "path: /repo/README.md",
        "old_str: Retries default to 3.",
        "new_str: Retries default to 5.",
        "",
        "Each `old_str` above appears exactly once in its file. Both calls go in one response; they are applied " +
            "in the order listed."})
    internal let EditBatchingAblationInstructions string =
        "When you have several independent edits, prefer issuing several `edit` calls in the same response over " +
        "making them one at a time."
    private let create BuiltinToolDefinition = BuiltinToolDefinition("create", CreateDescription,
        InputSchema: JsonElement.Parse(
            "{\"type\":\"object\",\"properties\":{" +
            "\"path\":{\"type\":\"string\",\"description\":\"Absolute path of the new file. The path must not already exist.\"}," +
            "\"file_text\":{\"type\":\"string\",\"description\":\"The full content to write to the new file.\"}}," +
            "\"required\":[\"path\",\"file_text\"]}"))
    private let edit BuiltinToolDefinition = BuiltinToolDefinition("edit", EditDescription,
        InputSchema: JsonElement.Parse(
            "{\"type\":\"object\",\"properties\":{" +
            "\"path\":{\"type\":\"string\",\"description\":\"Absolute path of the existing file.\"}," +
            "\"old_str\":{\"type\":\"string\",\"description\":\"Exact text to replace, as consecutive whole lines; " +
            "MUST keep the file's leading and trailing whitespace. May be omitted only when the file is empty.\"}," +
            "\"new_str\":{\"type\":\"string\",\"description\":\"Replacement text.\"}," +
            "\"replace_all\":{\"type\":\"boolean\",\"description\":\"Replace every exact occurrence of `old_str`. Defaults to false.\"}," +
            "\"edits\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":50,\"description\":\"Several replacements in this file, " +
            "located in the original text and applied together or not at all. Excludes the top-level fields.\"," +
            "\"items\":{\"type\":\"object\",\"properties\":{" +
            "\"old_str\":{\"type\":\"string\",\"description\":\"Exact text to replace.\"}," +
            "\"new_str\":{\"type\":\"string\",\"description\":\"Replacement text.\"}," +
            "\"replace_all\":{\"type\":\"boolean\",\"description\":\"Replace every exact occurrence.\"}}," +
            "\"required\":[\"old_str\",\"new_str\"]}}}," +
            "\"required\":[\"path\"]}"),
        Instructions: EditInstructions)
    private let ablatedEdit BuiltinToolDefinition = edit with { Instructions = EditBatchingAblationInstructions }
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
        case BuiltinToolRow.Search: []BuiltinToolDefinition{
            if facts.CredentialGuard { SearchToolDescriptors.Grep(facts.SearchName, true) }
            else if facts.SearchName == "rg" { rg } else { grep }, glob}
        case BuiltinToolRow.Editing: if facts.EditingStyle == "apply-patch" && applyPatch != nil {
            []BuiltinToolDefinition{ResolveFreeform(applyPatch, facts.CustomTools), view}
        } else { []BuiltinToolDefinition{view, create, if facts.EditBatchingAblation { ablatedEdit } else { edit }} }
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
        BuiltinToolDefinition("read_" + shell, "Read output from a shell session.", InputSchema: readSchema),
        BuiltinToolDefinition("stop_" + shell, "Stop a shell session.", InputSchema: stopSchema),
        BuiltinToolDefinition("list_" + shell, "List shell sessions.", InputSchema: listSchema)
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
