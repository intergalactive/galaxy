package Galaxy.Base.Tests

import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import Xunit

public class FeatureFlagCatalogTests {
    @Fact
    public func CatalogMatchesTheSpecificationTable() {
        let expected = Dictionary[string, FeatureFlagAvailability](StringComparer.Ordinal)
        Add(expected, FeatureFlagAvailability.On, []string{
            "TOOL_SEARCH_ANTHROPIC", "TOOL_SEARCH_OPENAI", "galaxy-feature-agentic-memory",
            "MCP_REGISTRY_INSTALL", "BACKGROUND_SESSIONS", "WORKTREE", "SANDBOX", "AUTO_APPROVAL",
            "GITHUB_LAYER", "COLLECT_DEBUG_LOGS", "INLINE_IMAGES", "SESSIONS_SIDEBAR_TAB", "VOICE"
        })
        Add(expected, FeatureFlagAvailability.Experimental, []string{
            "AUTOPILOT_NO_PROGRESS_STOP", "DECISIONS_API", "TOOL_SEARCH", "SHELL_PASSWORD_PROMPTS",
            "EXTENSIONS", "LOCAL_MODELS"
        })
        Add(expected, FeatureFlagAvailability.Off, []string{
            "STREAM_INTERRUPTION_RECOVERY", "REASONING_EXHAUSTION_RECOVERY", "THINKING_DISPLAY_UPDATES",
            "CLAUDE_OPUS5_REFUSAL_FALLBACK", "TOOL_SEARCH_DISABLED", "GENERIC_CLIENT_TOOL_SEARCH",
            "BUILTIN_TOOL_DEFERRAL", "STABLE_MODE_TOOLS", "TOOL_CALL_REPAIR", "EDIT_RESULT_FEEDBACK",
            "EDIT_BATCHING_EXAMPLES_ABLATION", "REDUCE_USER_INTERVENTION_PROMPTS", "SHELL_SPILL_HEAD_TAIL",
            "SHELL_GUIDANCE_DEDUPE", "STOP_AGENT", "EXECUTION_SUBAGENT", "REMOVE_TASK_SUBAGENT",
            "TASK_AGENT_LIST_PIN", "REPO_CONTEXT_SIDEKICK_AGENT", "REPO_CONTEXT_SIDEKICK_AGENT_FULL",
            "SESSION_SEARCH_SIDEKICK_AGENT", "galaxy-feature-agentic-memory-disabled", "CONTEXT_MANAGEMENT_TOOLS",
            "CONTEXT_MANAGEMENT_TOOLS_SUBAGENTS", "CONTEXT_MANAGEMENT_TOOLS_ISOLATED", "COMPACTION_PROGRESS_DEADLINE",
            "DYNAMIC_INSTRUCTIONS_RETRIEVAL", "DYNAMIC_INSTRUCTIONS_RETRIEVAL_MCP", "CHILD_CUSTOM_INSTRUCTIONS",
            "EDIT_INSTRUCTION_DISCOVERY", "CHILD_ON_DEMAND_INSTRUCTION_STATE_ISOLATION",
            "WEBSOCKET_COMPACTION_FORK_LANE", "MCP_APPS", "MCP_SKILLS", "MCP_TASKS", "MANAGED_MCP_SERVERS",
            "DISABLE_ADDITIONAL_DIRECTORY_HOOKS", "FIDES_IFC", "LIFECYCLE_DIAGNOSTICS_PERSISTENCE",
            "INLINE_IMAGES_SIXEL", "CONCISE_TRANSCRIPT", "TASKBAR_PRESENCE", "GITHUB_COPILOT_PROVIDER", "CLAUDE_AGENT_PROVIDER"
        })
        for row in FeatureFlagCatalog.Entries {
            Assert.True(expected.Remove(row.Name, out let tier), "Unexpected flag: ${row.Name}")
            Assert.Equal(tier, row.Availability)
            let aliases = switch row.Name {
                case "BUILTIN_TOOL_DEFERRAL": []string{"galaxy_builtin_tool_deferral"}
                case "STABLE_MODE_TOOLS": []string{"galaxy_stable_mode_tools"}
                case "SHELL_GUIDANCE_DEDUPE": []string{"galaxy_shell_guidance_dedupe"}
                default: Array.Empty[string]()
            }
            Assert.Equal(aliases, row.Aliases)
            Assert.Equal(tier == FeatureFlagAvailability.Experimental, !string.IsNullOrWhiteSpace(row.ExperimentalDescription))
        }
        Assert.Empty(expected)
    }

    private func Add(expected Dictionary[string, FeatureFlagAvailability], tier FeatureFlagAvailability, names []string) {
        for name in names {
            expected.Add(name, tier)
        }
    }
}
