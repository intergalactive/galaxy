package Galaxy.Base.Strings

import System
import System.Collections.Generic
import System.Linq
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

public data class SlotBinding(Spelling string, Name string)

public class StringEntry {
    public let Id string
    public let AliasOf string
    public let AliasLine int32
    public let Patterns IReadOnlyList[string]
    public let Contract string
    private let templates List[StringTemplate] = List[StringTemplate]()

    public prop Pattern string -> if Patterns.Count == 0 { "" } else { Patterns[0] }
    public prop Text string -> if templates.Count == 0 { "" } else { templates[0].Text }
    public prop Texts IEnumerable[string] -> templates.Select(t -> t.Text)

    public convenience init(id string, pattern string, contract string = "") {
        init(id, []string{pattern}, contract, nil)
    }

    public init(id string, patterns []string, contract string = "", bindings IReadOnlyList[SlotBinding]? = nil) {
        if patterns.Length == 0 {
            throw ArgumentException("$id: expected at least one pattern.")
        }
        Id = id
        AliasOf = ""
        AliasLine = 0
        Patterns = Array.AsReadOnly[string](patterns.ToArray())
        Contract = contract
        for pattern in Patterns {
            let text = if contract == "" { pattern } else { pattern.Replace("{contract}", contract, StringComparison.Ordinal) }
            templates.Add(StringTemplate(text, bindings))
        }
    }

    private init(id string, target string, line int32) {
        ArgumentException.ThrowIfNullOrWhiteSpace(target)
        ArgumentOutOfRangeException.ThrowIfNegative(line)
        Id = id
        AliasOf = target
        AliasLine = line
        Patterns = Array.Empty[string]()
        Contract = ""
    }

    shared {
        public func Alias(id string, target string, line int32 = 0) StringEntry -> StringEntry(id, target, line)
        public func Literal(id string, text string) StringEntry ->
            StringEntry(id, []string{text}, "", Array.Empty[SlotBinding]())
    }

    internal func SelectLine(id string, line int32) StringEntry {
        if templates.Count != 1 || Contract.Contains('\n') {
            throw ArgumentException("$id: a line alias requires one message with stable line boundaries.")
        }
        let template = templates.Single()
        let lines = template.Text.Split('\n')
        if line < 1 || line > lines.Length {
            throw ArgumentOutOfRangeException("line", "$id: no line $line in $Id.")
        }
        let text = lines[line - 1]
        return StringEntry(id, []string{text}, "", template.Bindings())
    }

    public func Format(variant int32, values []StringSlot) string -> templates[variant].Format(Id, values)
}

internal class StringTemplate {
    internal let Text string
    private let names Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)

    internal init(text string, bindings IReadOnlyList[SlotBinding]?) {
        Text = text
        // Explicit declarations disambiguate literal prose and reserved spellings.
        // With no declarations, paired XML wrappers remain literal around their slots.
        if bindings != nil {
            for binding in bindings {
                StringSlot.ValidateName(binding.Name)
                if !binding.Spelling.StartsWith('/') && !text.Contains("</${binding.Spelling}>", StringComparison.Ordinal) &&
                   text.Contains("<${binding.Spelling}>", StringComparison.Ordinal) {
                    names.Add(binding.Spelling, binding.Name)
                }
            }
            return
        }
        for slot in slots.Matches(text) {
            let name = slot.Groups[1].Value
            if name.StartsWith('/') || text.Contains("</$name>", StringComparison.Ordinal) {
                continue
            }
            StringSlot.ValidateName(name)
            names[name] = name
        }
    }

    shared {
        private let slots Regex = Regex("<([^<>\\r\\n]+)>", RegexOptions.CultureInvariant)
    }

    internal func Bindings() []SlotBinding -> names.Select(p -> SlotBinding(p.Key, p.Value)).ToArray()

    internal func Format(id string, values []StringSlot) string {
        let supplied = Dictionary[string, string](StringComparer.Ordinal)
        for slot in values {
            if !names.ContainsValue(slot.Name) || !supplied.TryAdd(slot.Name, slot.Value) {
                throw ArgumentException("$id: unknown or repeated slot <${slot.Name}>.", "values")
            }
        }
        for name in names.Values {
            if !supplied.ContainsKey(name) {
                throw ArgumentException("$id: missing slot <$name>.", "values")
            }
        }
        // A replacement is opaque data, even if it looks like another placeholder.
        return slots.Replace(Text, m -> if names.TryGetValue(m.Groups[1].Value, out let name) { supplied[name] } else { m.Value })
    }
}
