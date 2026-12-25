package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

public data class BuiltinToolFacts(IsWindows bool, Offline bool, EditingStyle string, SearchName string,
                                   CustomTools bool, RequestedTools ImmutableArray[string])

public data class BuiltinToolPlanResult(Tools ImmutableArray[BuiltinToolDescriptor], OfflineRemoved ImmutableArray[string])

internal enum BuiltinToolRow {
    Shell, OtherShells, Memory, Search, Editing, WebFetch, ImageGeneration, Scenario,
    Skill, AskUser, Canvas, Workflows, Sql, TaskComplete, ExitPlan, Lsp, TaskSuite,
    LiteralRequests, Schedule, Advisor, ShellInput, WebSearch, Notebook, CodeIndex
}

public shared class BuiltinToolPlan {
    public const DefaultShellWaitSeconds int32 = 30
    private let rows []BuiltinToolRow = Enum.GetValues[BuiltinToolRow]()
    private let runBash BuiltinToolDescriptor = Descriptor("bash", "Run a Bash command.")
    private let runPowerShell BuiltinToolDescriptor = Descriptor("powershell", "Run a PowerShell command.")
    private let bashLifecycle []BuiltinToolDescriptor = ShellLifecycle("bash")
    private let powerShellLifecycle []BuiltinToolDescriptor = ShellLifecycle("powershell")
    private let grep BuiltinToolDescriptor = Descriptor("grep", "Search file contents.")
    private let rg BuiltinToolDescriptor = grep with { Name = "rg" }
    private let glob BuiltinToolDescriptor = Descriptor("glob", "Find files by glob pattern.")
    private let view BuiltinToolDescriptor = Descriptor("view", "Read files or list directories.")
    private let create BuiltinToolDescriptor = Descriptor("create", "Create a file.")
    private let edit BuiltinToolDescriptor = Descriptor("edit", "Edit a file using search and replacement.")
    private let readMemories BuiltinToolDescriptor = Descriptor("read_memories", "Read available memories.")
    private let emptySchema JsonElement = JsonElement.Parse("{\"type\":\"object\",\"properties\":{}}")

    public func Assemble(facts BuiltinToolFacts, applyPatch BuiltinToolDescriptor? = nil) BuiltinToolPlanResult {
        let requested = HashSet[string](StringComparer.Ordinal)
        if facts.RequestedTools.IsDefault { let _ = requested.Add("*") }
        else { requested.UnionWith(facts.RequestedTools) }
        let tools = ImmutableArray.CreateBuilder[BuiltinToolDescriptor]()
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
        return BuiltinToolPlanResult(ToolOrder.Builtins[BuiltinToolDescriptor](tools,
            (tool BuiltinToolDescriptor) -> tool.Name), removed.ToImmutable())
    }

    internal func Materialize(row BuiltinToolRow, facts BuiltinToolFacts,
                              applyPatch BuiltinToolDescriptor? = nil) IEnumerable[BuiltinToolDescriptor] -> switch row {
        case BuiltinToolRow.Shell: []BuiltinToolDescriptor{if facts.IsWindows { runPowerShell } else { runBash }}
        case BuiltinToolRow.OtherShells: if facts.IsWindows { powerShellLifecycle } else { bashLifecycle }
        case BuiltinToolRow.Search: []BuiltinToolDescriptor{if facts.SearchName == "rg" { rg } else { grep }, glob}
        case BuiltinToolRow.Editing: if facts.EditingStyle == "apply-patch" && applyPatch != nil {
            []BuiltinToolDescriptor{ResolveFreeform(applyPatch, facts.CustomTools), view}
        } else { []BuiltinToolDescriptor{view, create, edit} }
        default: Array.Empty[BuiltinToolDescriptor]()
    }

    private func Requested(name string, requested HashSet[string]) bool {
        if requested.Contains(name) || requested.Contains(ToolFilterPrefixes.Builtin + name) { return true }
        if name is "read_memories" or "send_inbox" or "curate_memories" or "read_file" or
            "grep_search" or "file_search" or "semantic_search" { return false }
        let alias = if name == "rg" { "grep" } else if name == "grep" { "rg" } else { nil }
        return requested.Contains("*") || requested.Contains("builtin:*") ||
            (alias != nil && (requested.Contains(alias) || requested.Contains(ToolFilterPrefixes.Builtin + alias)))
    }

    public func ResolveFreeform(tool BuiltinToolDescriptor, customTools bool) BuiltinToolDescriptor {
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

    private func Descriptor(name string, description string) BuiltinToolDescriptor ->
        BuiltinToolDescriptor(name, description, false, false)

    private func ShellLifecycle(shell string) []BuiltinToolDescriptor -> []BuiltinToolDescriptor{
        Descriptor("read_" + shell, "Read output from a shell session."),
        Descriptor("stop_" + shell, "Stop a shell session."),
        Descriptor("list_" + shell, "List shell sessions.")
    }

    public func Serialize(tools IEnumerable[BuiltinToolDescriptor]) JsonElement {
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
                    writer.WriteString("definition", metadata.Definition)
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

public shared class ToolOrder {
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
