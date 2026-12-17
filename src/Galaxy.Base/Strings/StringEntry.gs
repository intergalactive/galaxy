package Galaxy.Base.Strings

import System
import System.Collections.Generic
import System.Text.RegularExpressions

public class StringSlot {
    public let Name string
    public let Value string

    public init(name string, value string) {
        ValidateName(name)
        ArgumentNullException.ThrowIfNull(value)
        Name = name
        Value = value
    }

    shared {
        // Literal model-visible XML tags and markers must never become formatter variables.
        private let reserved HashSet[string] = HashSet[string]((
            "system_reminder current_datetime ide_selection working_directory_changed additional_directories_changed " +
            "tools_changed_notice mode_changed_notice plan_mode autopilot_mode todo_status lsp_servers code_context " +
            "additional_tool_instructions available_skills skill name description location untrusted_mcp_metadata " +
            "server uri skills_instructions skill-context tools memories environment_limitations system_notification " +
            "context_window context_window_reminder context_management session_memory_recovery tagged_files " +
            "github_references github_commits github_releases github_actions_jobs github_repositories github_file_diffs " +
            "github_tree_comparisons github_urls github_files github_snippets extension_context payload placeholder " +
            "session_references session attachment user_shell_command_output version_information model_information " +
            "environment_context executor_system_prompt tool_call tool_result agent_instructions system_notifications " +
            "unavailable agent_definition_context custom_instruction subagent_model_preferences peer_message " +
            "user_message agent_message summary current_state plan autopilot_objective todos invoked_skills " +
            "active_workflows git_commit_trailer github_repository github_status new_diagnostics untrusted_content " +
            "cleared_tool_result user_messages message fleet_mode_instructions completion_checks check_output " +
            "worktree delegated_instructions skill-result review-result galaxy_runtime conversation_checkpoint " +
            "memory_consolidation stored_memories session_transcript"
        ).Split(' '), StringComparer.Ordinal)

        internal func ValidateName(name string) {
            ArgumentException.ThrowIfNullOrWhiteSpace(name)
            if name != name.Trim() || name.Contains('<') || name.Contains('>') || name.Contains('\n') || name.Contains('\r') {
                throw ArgumentException("Expected the slot name without angle brackets.", "name")
            }
            if reserved.Contains(name) || name.EndsWith("-*", StringComparison.Ordinal) {
                throw ArgumentException("Reserved tag is not a slot: <$name>.", "name")
            }
        }
    }
}

public class StringEntry {
    public let Id string
    public let AliasOf string
    public let Pattern string
    public let Contract string
    public let Text string
    private let required HashSet[string] = HashSet[string](StringComparer.Ordinal)

    public init(id string, pattern string, contract string = "", aliasOf string = "") {
        Id = id
        AliasOf = aliasOf
        Pattern = pattern
        Contract = contract
        Text = if contract == "" { pattern } else { pattern.Replace("{contract}", contract, StringComparison.Ordinal) }
        for slot in slots.Matches(Text) {
            let name = slot.Groups[1].Value
            StringSlot.ValidateName(name)
            let _ = required.Add(name)
        }
    }

    shared {
        private let slots Regex = Regex("<([^<>\\r\\n]+)>", RegexOptions.CultureInvariant)
        public func Alias(id string, target string) StringEntry -> StringEntry(id, "", "", target)
    }

    internal func Format(values []StringSlot) string {
        let supplied = Dictionary[string, string](StringComparer.Ordinal)
        for slot in values {
            if !required.Contains(slot.Name) || !supplied.TryAdd(slot.Name, slot.Value) {
                throw ArgumentException("$Id: unknown or repeated slot <${slot.Name}>.", "values")
            }
        }
        for name in required {
            if !supplied.ContainsKey(name) {
                throw ArgumentException("$Id: missing slot <$name>.", "values")
            }
        }
        // A replacement is opaque data, even if it looks like another placeholder.
        return slots.Replace(Text, m -> supplied[m.Groups[1].Value])
    }
}
