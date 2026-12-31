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
import System.Security.Cryptography
import System.Text.Json

internal data class SessionTool(Name string, Source SessionToolSource, Definition JsonElement,
                                Instructions string? = nil, OverridesBuiltin bool = false,
                                Server string? = nil, ServerTool string? = nil, ServerDisplayName string? = nil,
                                ExternalMetadata JsonElement? = nil, ExternalOwnerId string? = nil)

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
        for tool in Tools { writer.WriteRawValue(tool.Definition.GetRawText(), skipInputValidation: true) }
        writer.WriteEndArray()
        writer.Flush()
        return System.Text.Encoding.UTF8.GetString(buffer.WrittenSpan)
    }

    internal func PromptBlocks() string ->
        string.Join("\n", Tools.Where(tool -> tool.Source == SessionToolSource.Builtin && !string.IsNullOrEmpty(tool.Instructions))
            .Select(tool -> ModelVisibleTags.ToolInstructions(tool.Name, tool.Instructions!!)))
}

internal sealed class SessionToolInputs(requested ImmutableArray[string], external ImmutableArray[SessionTool],
    agent SessionToolSelection, mcp ImmutableArray[SessionTool],
    builtinInstructions ImmutableDictionary[string, string]? = nil, externalDefinitions JsonElement = default(JsonElement),
    discoverMcp Func[JsonElement, ImmutableArray[SessionTool]]? = nil) {
    internal let Fingerprint string = SessionToolComposition.InputFingerprint(requested, external, agent, mcp, builtinInstructions)
    internal let Requested ImmutableArray[string] = requested
    internal let ExternalTools ImmutableArray[SessionTool] = external
    internal let Agent SessionToolSelection = agent
    internal let BuiltinInstructions ImmutableDictionary[string, string]? = builtinInstructions
    internal prop HasMcpDiscovery bool -> discoverMcp != nil
    internal let ExternalDefinitions JsonElement = if externalDefinitions.ValueKind == JsonValueKind.Undefined {
        externalDefinitions
    } else { externalDefinitions.Clone() }

    internal func WithBuiltinInstructions(instructions ImmutableDictionary[string, string]) SessionToolInputs ->
        SessionToolInputs(requested, external, agent, mcp, instructions, ExternalDefinitions, discoverMcp)

    internal func RefreshMcp() SessionToolInputs ->
        if HasMcpDiscovery { WithDiscoveredMcp(DiscoverMcp()) } else { this }

    internal func DiscoverMcp() ImmutableArray[SessionTool] -> (discoverMcp!!)(ExternalDefinitions)

    // A live session's host discovery callback has fixed session and selector arguments.
    internal func MatchesMcpDiscovery(snapshot SessionToolInputs) bool ->
        HasMcpDiscovery && OpaqueJsonEquality.Same(ExternalDefinitions, snapshot.ExternalDefinitions)

    internal func WithDiscoveredMcp(tools ImmutableArray[SessionTool]) SessionToolInputs ->
        SessionToolInputs(requested, external, agent, tools, builtinInstructions, ExternalDefinitions, discoverMcp)

    internal func WithExternal(definitions ImmutableArray[SessionTool]) SessionToolInputs ->
        SessionToolInputs(requested, definitions, agent, mcp, builtinInstructions,
            ExternalToolDefinitions.WireFor(definitions), discoverMcp)

    internal func ResolveFacts(route LiveSession, model ModelIdentity?, windows bool,
                               shellNotifications bool? = nil) BuiltinToolFacts {
        return SessionToolComposition.ResolveFacts(route.Model.Providers, model,
            route.Scope.Engine.Fetch.Admission.Offline, windows, requested) with {
            EditBatchingAblation = route.Settings.FeatureFlags.IsEnabled("EDIT_BATCHING_EXAMPLES_ABLATION"),
            ShellNotifications = shellNotifications ?? route.Services.Shells.HasNotifications
        }
    }

    internal func Build(facts BuiltinToolFacts, sessionPolicy SessionToolPolicy, root bool, diagnostics bool = true)
        (SessionToolSurface, SessionBuiltinTools) {
        let builtins = BuiltinToolPlan.Assemble(facts)
        var tools = builtins.Tools
        if let instructions = builtinInstructions {
            let annotated = ImmutableArray.CreateBuilder[BuiltinToolDefinition](tools.Length)
            for tool in tools {
                if instructions.TryGetValue(tool.Name, out let text) { annotated.Add(tool with { Instructions = text }) }
                else { annotated.Add(tool) }
            }
            tools = annotated.MoveToImmutable()
        }
        let definitions = BuiltinToolPlan.Serialize(tools)
        return (SessionToolComposition.Compose(SessionToolComposition.Builtins(tools, definitions),
            mcp, external, sessionPolicy, agent, root: root, diagnostics: diagnostics),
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

    internal func ResolveFacts(providers ProviderRegistry, model ModelIdentity?, offline bool, windows bool,
                               requested ImmutableArray[string] = default(ImmutableArray[string])) BuiltinToolFacts {
        let policies = ModelPolicyCatalog.BuiltIn
        let policy = if model != nil && model.Provider != nil {
            let provider = providers.Resolve(model.Provider)
            provider.Configuration.ResolvePolicy(model.BehaviorId, nil, provider.FindRow(model)).Policy
        } else { policies.ResolveProfile("default") }
        return Facts(policies, policy, offline, windows, requested)
    }

    internal func ResolveServerFacts(providers ProviderRegistry, model ModelIdentity?, offline bool) BuiltinToolFacts {
        let windows = OperatingSystem.IsWindows()
        if model == nil || model.Provider != nil { return ResolveFacts(providers, model, offline, windows) }
        let (row, _) = ModelCatalog.BuiltIn.FindBehaviorMatch(model.BehaviorId)
        if row == nil { return ResolveFacts(providers, model, offline, windows) }
        let type = switch row.Line {
            case CatalogVendor.Anthropic: ProviderType.Anthropic
            case CatalogVendor.Google: ProviderType.Google
            default: ProviderType.OpenAi
        }
        let policies = ModelPolicyCatalog.BuiltIn
        return Facts(policies, policies.Resolve(model.BehaviorId, type, row.Line).Policy, offline, windows,
            default(ImmutableArray[string]))
    }

    private func Facts(policies ModelPolicyCatalog, policy ModelPolicy, offline bool, windows bool,
                       requested ImmutableArray[string]) BuiltinToolFacts {
        let variant = policies.ToolVariantFor(policy)
        return BuiltinToolFacts(windows, offline, variant.EditingToolsStyle, variant.GrepToolName,
            policy.Supports.TryGetValue("customTools", out let custom) && custom.ValueKind == JsonValueKind.True, requested,
            IsLinux: !windows && OperatingSystem.IsLinux())
    }

    internal func Compose(builtins ImmutableArray[SessionTool], mcp ImmutableArray[SessionTool],
                          external ImmutableArray[SessionTool], policy SessionToolPolicy,
                          agent SessionToolSelection, root bool = true, diagnostics bool = true) SessionToolSurface {
        let first = external.DistinctBy(tool -> tool.Name, StringComparer.Ordinal).ToArray()
        let overrides = HashSet[string](builtins.Select(tool -> tool.Name), StringComparer.Ordinal)
        overrides.IntersectWith(first.Where(tool -> tool.OverridesBuiltin && policy.Allows(tool) &&
            agent.Allows(tool)).Select(tool -> tool.Name))
        let candidates = builtins.Where(tool -> !overrides.Contains(tool.Name)).Concat(mcp).ToArray()
        let enabled = candidates.Where(tool -> policy.Allows(tool)).ToArray()
        let occupied = HashSet[string](enabled.Where(tool -> agent.Allows(tool)).Select(tool -> tool.Name), StringComparer.Ordinal)
        let considered = first.Where(tool -> overrides.Contains(tool.Name) || !occupied.Contains(tool.Name)).ToArray()
        let offered = ImmutableArray.CreateRange(enabled.Where(tool -> !overrides.Contains(tool.Name))
            .Concat(considered.Where(tool -> policy.Allows(tool))).Where(tool -> agent.Allows(tool))
            .DistinctBy(tool -> tool.Name, StringComparer.Ordinal))
        if !diagnostics { return SessionToolSurface(offered, ImmutableArray[string].Empty) }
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
        Unknown(policy.AllowLists.SelectMany(list -> list), "tool allowlist", known, messages)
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

    internal func InputFingerprint(requested ImmutableArray[string], external ImmutableArray[SessionTool],
        agent SessionToolSelection, mcp ImmutableArray[SessionTool], instructions ImmutableDictionary[string, string]?) string {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartArray()
        WriteNames(writer, requested)
        WriteNames(writer, agent.AgentTools)
        WriteNames(writer, agent.DefaultExcluded)
        WriteNames(writer, agent.InternalExcluded)
        writer.WriteBooleanValue(agent.CustomAgent)
        for block in []ImmutableArray[SessionTool]{external, mcp} {
            writer.WriteStartArray()
            for tool in block {
                writer.WriteStartArray()
                writer.WriteStringValue(tool.Name)
                writer.WriteStringValue(tool.Server)
                writer.WriteStringValue(tool.ServerTool)
                writer.WriteStringValue(tool.ServerDisplayName)
                writer.WriteBooleanValue(tool.OverridesBuiltin)
                if let owner = tool.ExternalOwnerId { writer.WriteStringValue(owner) }
                // The exact schema order is part of the wire surface.
                writer.WriteStringValue(tool.Definition.GetRawText())
                if let metadata = tool.ExternalMetadata { writer.WriteStringValue(metadata.GetRawText()) }
                writer.WriteEndArray()
            }
            writer.WriteEndArray()
        }
        writer.WriteStartObject()
        if instructions != nil {
            for name in instructions.Keys.OrderBy(key -> key, StringComparer.Ordinal) {
                writer.WriteString(name, instructions[name])
            }
        }
        writer.WriteEndObject()
        writer.WriteEndArray()
        writer.Flush()
        return Convert.ToHexStringLower(SHA256.HashData(buffer.WrittenSpan))
    }

    private func WriteNames(writer Utf8JsonWriter, names ImmutableArray[string]) {
        if names.IsDefault {
            writer.WriteNullValue()
            return
        }
        writer.WriteStartArray()
        for name in names { writer.WriteStringValue(name) }
        writer.WriteEndArray()
    }

    private func Unknown(entries IEnumerable[string], list string, known []SessionTool,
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
            let overrides = ExternalToolDefinitions.OverridesBuiltin(definition)
            if description == nil { continue }
            let parameters = if definition.TryGetProperty("parameters", out let schema) { schema } else { emptySchema }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            writer.WriteStartObject()
            writer.WriteString("type", "function")
            writer.WriteStartObject("function")
            writer.WriteString("name", name)
            writer.WriteString("description", description)
            writer.WritePropertyName("parameters")
            if ExternalToolDefinitions.IsStringPatch(name, overrides, parameters) {
                writer.WriteStartObject()
                writer.WriteString("type", "object")
                writer.WriteStartObject("properties")
                writer.WritePropertyName("input")
                writer.WriteRawValue(parameters.GetRawText(), skipInputValidation: true)
                writer.WriteEndObject()
                writer.WriteStartArray("required")
                writer.WriteStringValue("input")
                writer.WriteEndArray()
                writer.WriteEndObject()
            } else {
                writer.WriteRawValue(parameters.GetRawText(), skipInputValidation: true)
            }
            writer.WriteEndObject()
            writer.WriteEndObject()
            writer.Flush()
            result.Add(SessionTool(name, SessionToolSource.Custom,
                JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4}),
                OverridesBuiltin: overrides, ExternalMetadata: definition))
        }
        return result.ToImmutable()
    }

    internal func Mcp(candidates JsonElement) ImmutableArray[SessionTool] {
        let result = ImmutableArray.CreateBuilder[SessionTool]()
        if candidates.ValueKind != JsonValueKind.Array { return result.ToImmutable() }
        for candidate in candidates.EnumerateArray() {
            if candidate.ValueKind != JsonValueKind.Object { continue }
            let name = SessionCreate.Text(candidate, "name")
            let server = SessionCreate.Text(candidate, "server")
            let serverTool = SessionCreate.Text(candidate, "serverTool")
            if name == nil || server == nil || serverTool == nil ||
                !candidate.TryGetProperty("definition", out let definition) || definition.ValueKind != JsonValueKind.Object {
                continue
            }
            if !definition.TryGetProperty("function", out let function) || function.ValueKind != JsonValueKind.Object ||
                SessionCreate.Text(function, "name") != name { continue }
            result.Add(SessionTool(name, SessionToolSource.Mcp, definition.Clone(), Server: server, ServerTool: serverTool,
                ServerDisplayName: SessionCreate.Text(candidate, "serverDisplayName")))
        }
        return result.ToImmutable()
    }
}
