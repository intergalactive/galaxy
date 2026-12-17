package Galaxy.Base.FeatureFlags

import System
import System.Collections.Generic
import System.Collections.Immutable

public enum FeatureFlagAvailability {
    On,
    Off,
    Experimental
}

public class FeatureFlagEntry {
    public let Ordinal int32
    public let Name string
    public let Aliases ImmutableArray[string]
    public let Availability FeatureFlagAvailability
    public let IsRuntimeScope bool
    public let ExperimentalDescription string?

    internal init(
        ordinal int32,
        name string,
        aliases ImmutableArray[string],
        availability FeatureFlagAvailability,
        isRuntimeScope bool,
        experimentalDescription string?
    ) {
        Ordinal = ordinal
        Name = name
        Aliases = aliases
        Availability = availability
        IsRuntimeScope = isRuntimeScope
        ExperimentalDescription = experimentalDescription
    }

    public func ResolveDefault(isExperimentalMode bool) bool {
        return switch Availability {
            case FeatureFlagAvailability.On: true
            case FeatureFlagAvailability.Off: false
            case FeatureFlagAvailability.Experimental: isExperimentalMode
            default: false
        }
    }
}

// Static catalog of all 63 feature flags (13 §4.5).
// Every flag carries its own explicit built-in default; there are no group defaults.
// Any name outside this catalog is unknown and ignored.
public shared class FeatureFlagCatalog {
    public const GitHubCopilotProvider string = "GITHUB_COPILOT_PROVIDER"
    public const ClaudeAgentProvider string = "CLAUDE_AGENT_PROVIDER"

    public let Entries ImmutableArray[FeatureFlagEntry] = BuildEntries()
    public prop Count int32 -> Entries.Length

    private let lookup Dictionary[string, FeatureFlagEntry] = BuildLookup()

    public func TryGet(nameOrAlias string?, out entry FeatureFlagEntry?) bool {
        if nameOrAlias == nil || nameOrAlias.Length == 0 {
            entry = nil
            return false
        }
        return lookup.TryGetValue(nameOrAlias, out entry)
    }

    public func IsKnown(nameOrAlias string?) bool {
        return TryGet(nameOrAlias, out _)
    }

    public func GetRequired(nameOrAlias string) FeatureFlagEntry {
        ArgumentException.ThrowIfNullOrWhiteSpace(nameOrAlias, "nameOrAlias")
        if TryGet(nameOrAlias, out let found) && found != nil {
            return found
        }
        throw ArgumentException("Unknown feature flag '$nameOrAlias'.", "nameOrAlias")
    }

    private func AddEntry(
        builder ImmutableArray[FeatureFlagEntry].Builder,
        name string,
        availability FeatureFlagAvailability,
        aliases IReadOnlyList[string]? = nil,
        isRuntimeScope bool = false,
        experimentalDescription string? = nil
    ) {
        let aliasList = if let raw = aliases {
            ImmutableArray.CreateRange(raw)
        } else {
            ImmutableArray[string].Empty
        }
        builder.Add(FeatureFlagEntry(builder.Count, name, aliasList, availability, isRuntimeScope, experimentalDescription))
    }

    private func BuildEntries() ImmutableArray[FeatureFlagEntry] {
        let builder = ImmutableArray.CreateBuilder[FeatureFlagEntry](63)

        // Agent loop
        AddEntry(builder, "AUTOPILOT_NO_PROGRESS_STOP", FeatureFlagAvailability.Experimental, nil, false,
            "Stop autopilot after 3 turns without progress and pause the active objective.")
        AddEntry(builder, "STREAM_INTERRUPTION_RECOVERY", FeatureFlagAvailability.Off)
        AddEntry(builder, "REASONING_EXHAUSTION_RECOVERY", FeatureFlagAvailability.Off)
        AddEntry(builder, "DECISIONS_API", FeatureFlagAvailability.Experimental, nil, false,
            "Enable the server-scope decisions.ask method.")

        // Models
        AddEntry(builder, "THINKING_DISPLAY_UPDATES", FeatureFlagAvailability.Off)
        AddEntry(builder, "CLAUDE_OPUS5_REFUSAL_FALLBACK", FeatureFlagAvailability.Off)

        // Tools
        AddEntry(builder, "TOOL_SEARCH", FeatureFlagAvailability.Experimental, nil, false,
            "Enable tool search for deferred tool discovery.")
        AddEntry(builder, "TOOL_SEARCH_DISABLED", FeatureFlagAvailability.Off)
        AddEntry(builder, "TOOL_SEARCH_ANTHROPIC", FeatureFlagAvailability.On)
        AddEntry(builder, "TOOL_SEARCH_OPENAI", FeatureFlagAvailability.On)
        AddEntry(builder, "GENERIC_CLIENT_TOOL_SEARCH", FeatureFlagAvailability.Off)
        AddEntry(builder, "BUILTIN_TOOL_DEFERRAL", FeatureFlagAvailability.Off, []string{"galaxy_builtin_tool_deferral"})
        AddEntry(builder, "STABLE_MODE_TOOLS", FeatureFlagAvailability.Off, []string{"galaxy_stable_mode_tools"})
        AddEntry(builder, "TOOL_CALL_REPAIR", FeatureFlagAvailability.Off)
        AddEntry(builder, "EDIT_RESULT_FEEDBACK", FeatureFlagAvailability.Off)
        AddEntry(builder, "EDIT_BATCHING_EXAMPLES_ABLATION", FeatureFlagAvailability.Off)
        AddEntry(builder, "REDUCE_USER_INTERVENTION_PROMPTS", FeatureFlagAvailability.Off)
        AddEntry(builder, "SHELL_SPILL_HEAD_TAIL", FeatureFlagAvailability.Off)
        AddEntry(builder, "SHELL_GUIDANCE_DEDUPE", FeatureFlagAvailability.Off, []string{"galaxy_shell_guidance_dedupe"})
        AddEntry(builder, "SHELL_PASSWORD_PROMPTS", FeatureFlagAvailability.Experimental, nil, false,
            "Allow shell password prompts answered by the user through the askpass broker.")

        // Agents
        AddEntry(builder, "STOP_AGENT", FeatureFlagAvailability.Off)
        AddEntry(builder, "EXECUTION_SUBAGENT", FeatureFlagAvailability.Off)
        AddEntry(builder, "REMOVE_TASK_SUBAGENT", FeatureFlagAvailability.Off)
        AddEntry(builder, "TASK_AGENT_LIST_PIN", FeatureFlagAvailability.Off)
        AddEntry(builder, "REPO_CONTEXT_SIDEKICK_AGENT", FeatureFlagAvailability.Off)
        AddEntry(builder, "REPO_CONTEXT_SIDEKICK_AGENT_FULL", FeatureFlagAvailability.Off)
        AddEntry(builder, "SESSION_SEARCH_SIDEKICK_AGENT", FeatureFlagAvailability.Off)

        // Context and memory
        AddEntry(builder, "galaxy-feature-agentic-memory", FeatureFlagAvailability.On)
        AddEntry(builder, "galaxy-feature-agentic-memory-disabled", FeatureFlagAvailability.Off)
        AddEntry(builder, "CONTEXT_MANAGEMENT_TOOLS", FeatureFlagAvailability.Off)
        AddEntry(builder, "CONTEXT_MANAGEMENT_TOOLS_SUBAGENTS", FeatureFlagAvailability.Off)
        AddEntry(builder, "CONTEXT_MANAGEMENT_TOOLS_ISOLATED", FeatureFlagAvailability.Off)
        AddEntry(builder, "COMPACTION_PROGRESS_DEADLINE", FeatureFlagAvailability.Off)
        AddEntry(builder, "DYNAMIC_INSTRUCTIONS_RETRIEVAL", FeatureFlagAvailability.Off)
        AddEntry(builder, "DYNAMIC_INSTRUCTIONS_RETRIEVAL_MCP", FeatureFlagAvailability.Off)
        AddEntry(builder, "CHILD_CUSTOM_INSTRUCTIONS", FeatureFlagAvailability.Off)
        AddEntry(builder, "EDIT_INSTRUCTION_DISCOVERY", FeatureFlagAvailability.Off)
        AddEntry(builder, "CHILD_ON_DEMAND_INSTRUCTION_STATE_ISOLATION", FeatureFlagAvailability.Off)

        // Transport
        AddEntry(builder, "WEBSOCKET_COMPACTION_FORK_LANE", FeatureFlagAvailability.Off)

        // MCP and extensibility
        AddEntry(builder, "MCP_APPS", FeatureFlagAvailability.Off)
        AddEntry(builder, "MCP_SKILLS", FeatureFlagAvailability.Off)
        AddEntry(builder, "MCP_TASKS", FeatureFlagAvailability.Off)
        AddEntry(builder, "MCP_REGISTRY_INSTALL", FeatureFlagAvailability.On)
        AddEntry(builder, "MANAGED_MCP_SERVERS", FeatureFlagAvailability.Off)
        AddEntry(builder, "EXTENSIONS", FeatureFlagAvailability.Experimental, nil, false,
            "Enable extensions and the canvas-renderer capability.")
        AddEntry(builder, "DISABLE_ADDITIONAL_DIRECTORY_HOOKS", FeatureFlagAvailability.Off)

        // Sessions
        AddEntry(builder, "BACKGROUND_SESSIONS", FeatureFlagAvailability.On)
        AddEntry(builder, "WORKTREE", FeatureFlagAvailability.On)

        // Safety
        AddEntry(builder, "SANDBOX", FeatureFlagAvailability.On)
        AddEntry(builder, "AUTO_APPROVAL", FeatureFlagAvailability.On)
        AddEntry(builder, "FIDES_IFC", FeatureFlagAvailability.Off)

        // GitHub
        AddEntry(builder, "GITHUB_LAYER", FeatureFlagAvailability.On)

        // Diagnostics
        AddEntry(builder, "LIFECYCLE_DIAGNOSTICS_PERSISTENCE", FeatureFlagAvailability.Off)
        AddEntry(builder, "COLLECT_DEBUG_LOGS", FeatureFlagAvailability.On)

        // UI
        AddEntry(builder, "INLINE_IMAGES", FeatureFlagAvailability.On)
        AddEntry(builder, "INLINE_IMAGES_SIXEL", FeatureFlagAvailability.Off)
        AddEntry(builder, "CONCISE_TRANSCRIPT", FeatureFlagAvailability.Off)
        AddEntry(builder, "SESSIONS_SIDEBAR_TAB", FeatureFlagAvailability.On)
        AddEntry(builder, "VOICE", FeatureFlagAvailability.On)
        AddEntry(builder, "TASKBAR_PRESENCE", FeatureFlagAvailability.Off)

        // Local models
        AddEntry(builder, "LOCAL_MODELS", FeatureFlagAvailability.Experimental, nil, false,
            "Enable local model server discovery and management.")

        // Providers (runtime-scope gates)
        AddEntry(builder, GitHubCopilotProvider, FeatureFlagAvailability.Off, nil, true)
        AddEntry(builder, ClaudeAgentProvider, FeatureFlagAvailability.Off, nil, true)

        return builder.MoveToImmutable()
    }

    private func BuildLookup() Dictionary[string, FeatureFlagEntry] {
        let table = Dictionary[string, FeatureFlagEntry](StringComparer.OrdinalIgnoreCase)
        for entry in Entries {
            if !table.TryAdd(entry.Name, entry) {
                throw InvalidOperationException("Duplicate feature flag name '${entry.Name}'.")
            }
            for alias in entry.Aliases {
                if !table.TryAdd(alias, entry) {
                    throw InvalidOperationException("Duplicate feature flag alias '$alias'.")
                }
            }
        }
        return table
    }
}
