package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class SessionTool(Name string, Source SessionToolSource, Definition JsonElement,
                                Instructions string? = nil, OverridesBuiltin bool = false,
                                Server string? = nil, ServerTool string? = nil, ServerDisplayName string? = nil)

internal data class SessionToolSelection(AgentTools ImmutableArray[string], DefaultExcluded ImmutableArray[string],
                                         InternalExcluded ImmutableArray[string], CustomAgent bool = false) {
    internal func Allows(tool SessionTool) bool ->
        if !AgentTools.IsDefault { SessionToolPolicy.Matches(AgentTools, tool) }
        else if CustomAgent { true }
        else { !DefaultExcluded.Contains(tool.Name) && !InternalExcluded.Contains(tool.Name) }

    shared {
        internal let Default SessionToolSelection = SessionToolSelection(default(ImmutableArray[string]),
            ImmutableArray[string].Empty, ImmutableArray[string].Empty)
    }
}

internal data class SessionToolSurface(Tools ImmutableArray[SessionTool], Diagnostics ImmutableArray[string]) {
    internal func Definitions() string {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
        writer.WriteStartArray()
        for tool in Tools { tool.Definition.WriteTo(writer) }
        writer.WriteEndArray()
        writer.Flush()
        return System.Text.Encoding.UTF8.GetString(buffer.WrittenSpan)
    }

    internal func PromptBlocks() string ->
        string.Join("\n", Tools.Where(tool -> !string.IsNullOrEmpty(tool.Instructions))
            .Select(tool -> "<" + tool.Name + ">\n" + tool.Instructions + "\n</" + tool.Name + ">"))
}

internal data class SessionToolInputs(Requested ImmutableArray[string], External ImmutableArray[SessionTool],
                                     Agent SessionToolSelection) {
    internal func Build(route LiveSession, model ModelIdentity?, sessionPolicy SessionToolPolicy)
        (SessionToolSurface, SessionBuiltinTools) {
        let policies = ModelPolicyCatalog.BuiltIn
        let policy = if model != nil && model.Provider != nil {
            let provider = route.Model.Providers.Resolve(model.Provider)
            provider.Configuration.ResolvePolicy(model.BehaviorId, nil, provider.FindRow(model)).Policy
        } else { policies.ResolveProfile("default") }
        let variant = policies.ToolVariantFor(policy)
        let builtins = BuiltinToolPlan.Assemble(BuiltinToolFacts(OperatingSystem.IsWindows(),
            route.Scope.Engine.Fetch.Admission.Offline, variant.EditingToolsStyle, variant.GrepToolName,
            policy.Supports.TryGetValue("customTools", out let custom) && custom.ValueKind == JsonValueKind.True,
            Requested))
        let definitions = BuiltinToolPlan.Serialize(builtins.Tools)
        return (SessionToolComposition.Compose(SessionToolComposition.Builtins(builtins.Tools, definitions),
            ImmutableArray[SessionTool].Empty, External, sessionPolicy, Agent, root: route.AgentTree.Depth == 0),
            SessionBuiltinTools(definitions, builtins.OfflineRemoved))
    }
}

internal shared class SessionToolComposition {
    private let emptySchema JsonElement = JsonElement.Parse("{\"type\":\"object\",\"properties\":{}}")
    private let knownBuiltinNames []string = []string{
        "bash", "read_bash", "stop_bash", "list_bash", "write_bash",
        "powershell", "read_powershell", "stop_powershell", "list_powershell", "write_powershell",
        "store_memory", "vote_memory", "grep", "rg", "glob", "apply_patch", "view", "create", "edit",
        "web_fetch", "image_generation", "fetch_cli_documentation", "execution_subagent", "search_code_subagent",
        "skill", "ask_user", "list_canvas_capabilities", "open_canvas", "invoke_canvas_action",
        "run_dynamic_workflow", "dynamic_workflows_manage", "sql", "task_complete", "exit_plan_mode", "lsp",
        "task", "read_inbox", "read_agent", "list_agents", "write_agent", "stop_agent", "send_inbox",
        "curate_memories", "read_memories", "read_file", "grep_search", "file_search", "semantic_search",
        "manage_schedule", "advisor", "web_search", "edit_notebook", "code_search", "github_pr_status",
        "github_ci_failures", "github_review_threads", "ci_run", "list_sessions", "create_session",
        "send_session_message", "close_session", "rename_session", "read_resource", "run_program",
        "session_artifacts", "get_context_remaining", "session_history", "new_context", "update_todo"
    }

    internal func Compose(builtins ImmutableArray[SessionTool], mcp ImmutableArray[SessionTool],
                          external ImmutableArray[SessionTool], policy SessionToolPolicy,
                          agent SessionToolSelection, root bool = true) SessionToolSurface {
        let first = external.DistinctBy(tool -> tool.Name, StringComparer.Ordinal).ToArray()
        let overrides = HashSet[string](first.Where(tool -> tool.OverridesBuiltin).Select(tool -> tool.Name), StringComparer.Ordinal)
        let candidates = builtins.Where(tool -> !overrides.Contains(tool.Name)).Concat(mcp).ToArray()
        let enabled = candidates.Where(tool -> policy.Allows(tool)).ToArray()
        let occupied = HashSet[string](enabled.Select(tool -> tool.Name), StringComparer.Ordinal)
        let considered = first.Where(tool -> tool.OverridesBuiltin || !occupied.Contains(tool.Name)).ToArray()
        let offered = ImmutableArray.CreateRange(enabled.Concat(considered.Where(tool -> policy.Allows(tool)))
            .Where(tool -> agent.Allows(tool)))
        let known = builtins.Concat(mcp).Concat(first)
            .Concat(knownBuiltinNames.Select(name -> SessionTool(name, SessionToolSource.Builtin, default(JsonElement))))
            .ToArray()
        let messages = ImmutableArray.CreateBuilder[string]()
        if root {
            let removed = candidates.Concat(considered).Where(tool -> !policy.Allows(tool) || !agent.Allows(tool))
                .Select(tool -> tool.Name).Distinct(StringComparer.Ordinal).OrderBy(name -> name, StringComparer.Ordinal).ToArray()
            if removed.Length > 0 {
                messages.Add(InterfaceStrings.Format("SX-025", 0, []StringSlot{StringSlot("names", string.Join(", ", removed))}))
            }
        }
        Unknown(policy.Available, "tool allowlist", known, messages)
        Unknown(policy.Excluded, "tool excludedlist", known, messages)
        if agent.AgentTools.IsDefault && !agent.CustomAgent {
            for entry in agent.DefaultExcluded.Distinct(StringComparer.Ordinal) {
                if !known.Any(tool -> tool.Name == entry) {
                    messages.Add(InterfaceStrings.Format("SX-025", 2, []StringSlot{StringSlot("entry", entry)}))
                }
            }
        }
        return SessionToolSurface(offered, messages.ToImmutable())
    }

    private func Unknown(entries ImmutableArray[string], list string, known []SessionTool,
                         messages ImmutableArray[string].Builder) {
        for entry in entries.Distinct(StringComparer.Ordinal) {
            let selector = ToolSelector.Parse(entry)
            if !known.Any(tool -> selector.Matches(tool)) {
                messages.Add(InterfaceStrings.Format("SX-025", 1, []StringSlot{StringSlot("list", list), StringSlot("entry", entry)}))
            }
        }
    }

    internal func Builtins(tools ImmutableArray[BuiltinToolDefinition], definitions JsonElement) ImmutableArray[SessionTool] {
        let result = ImmutableArray.CreateBuilder[SessionTool](tools.Length)
        var index = 0
        for definition in definitions.EnumerateArray() {
            let tool = tools[index]
            result.Add(SessionTool(tool.Name, SessionToolSource.Builtin, definition, tool.Instructions))
            index++
        }
        return result.MoveToImmutable()
    }

    internal func External(definitions JsonElement) ImmutableArray[SessionTool] {
        let result = ImmutableArray.CreateBuilder[SessionTool]()
        if definitions.ValueKind != JsonValueKind.Array { return result.ToImmutable() }
        for definition in definitions.EnumerateArray() {
            let name = SessionCreate.Text(definition, "name")!!
            let description = SessionCreate.Text(definition, "description")
            let overrides = definition.TryGetProperty("overridesBuiltInTool", out let flag) && flag.ValueKind == JsonValueKind.True
            if description == nil { continue }
            let parameters = if definition.TryGetProperty("parameters", out let schema) { schema } else { emptySchema }
            if parameters.ValueKind != JsonValueKind.Object || SessionCreate.Text(parameters, "type") != "object" { continue }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            writer.WriteStartObject()
            writer.WriteString("type", "function")
            writer.WriteStartObject("function")
            writer.WriteString("name", name)
            writer.WriteString("description", description)
            writer.WritePropertyName("parameters")
            parameters.WriteTo(writer)
            writer.WriteEndObject()
            writer.WriteEndObject()
            writer.Flush()
            result.Add(SessionTool(name, SessionToolSource.Custom,
                JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4}),
                SessionCreate.Text(definition, "instructions"), overrides))
        }
        return result.ToImmutable()
    }
}
