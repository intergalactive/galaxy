package Galaxy.Base.Strings

import System
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.RegularExpressions

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.StringCatalog.Tests")

public class StringSlot {
    public let Name string
    public let Value string

    public init(name string, value string) {
        ValidateName(name)
        if value == nil { throw ArgumentNullException("value") }
        Name = name
        Value = value
    }

    shared {
        // Literal model-visible XML tags and markers must never become formatter variables.
        private let reserved HashSet[string] = BuildReserved(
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
        )

        private func BuildReserved(words string) HashSet[string] {
            let names = HashSet[string](StringComparer.Ordinal)
            for name in words.Split(' ') {
                if name != nil {
                    let _ = names.Add(name)
                }
            }
            return names
        }

        private let slotName Regex = Regex("\\A[A-Za-z][A-Za-z0-9 _.-]*\\z", RegexOptions.CultureInvariant)

        private func ValidateAsciiName(name string) {
            if name == nil { throw ArgumentNullException("name") }
            if !slotName.IsMatch(name) || name.EndsWith(" ", StringComparison.Ordinal) {
                throw ArgumentException("Expected an ASCII slot name beginning with a letter.", "name")
            }
        }

        internal func ValidateSpelling(id string, name string) {
            if name != "m:ss" && !(id == StringKeys.S08_001 && name == "names joined by \", \"") &&
                !(id == "S08-061" && name == "paths joined by \", \"") &&
                !(id == "S01-011" && name == "true|false") && !(id == StringKeys.S08_042 && name == "file|directory") {
                ValidateAsciiName(name)
            }
        }

        internal func ValidateName(name string) {
            ValidateAsciiName(name)
            if reserved.Contains(name) || name.EndsWith("-*", StringComparison.Ordinal) {
                throw ArgumentException("Reserved tag is not a slot: <$name>.", "name")
            }
        }
    }
}

public data class SlotBinding(Spelling string, Name string, SecondName string? = nil)

public class StringEntry {
    public let Id string
    public let AliasOf string
    public let AliasLine int32
    public let Patterns IReadOnlyList[string]
    public let Contract string
    public let Bindings IReadOnlyList[SlotBinding]
    private let templates List[StringTemplate] = List[StringTemplate]()

    public prop Pattern string -> if Patterns.Count == 0 { "" } else { Patterns[0] }
    public prop Text string -> if templates.Count == 0 { "" } else { templates[0].Text }
    public prop Texts IEnumerable[string] -> templates.Select(t -> t.Text)

    public convenience init(id string, pattern string, contract string = "", bindings IReadOnlyList[SlotBinding]? = nil) {
        init(id, []string{pattern}, contract, bindings)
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
        let declared = Dictionary[string, SlotBinding](StringComparer.Ordinal)
        Bindings = Array.AsReadOnly[SlotBinding](if bindings == nil { Array.Empty[SlotBinding]() } else { bindings.ToArray() })
        for binding in Bindings {
            StringSlot.ValidateSpelling(id, binding.Spelling)
            StringSlot.ValidateName(binding.Name)
            if let second = binding.SecondName { StringSlot.ValidateName(second) }
            declared.Add(binding.Spelling, binding)
        }
        for pattern in Patterns {
            let text = if contract == "" { pattern } else { pattern.Replace("{contract}", contract) }
            templates.Add(StringTemplate(text, declared))
        }
    }

    private init(id string, target string, line int32) {
        if target == nil { throw ArgumentNullException("target") }
        if string.IsNullOrWhiteSpace(target) { throw ArgumentException("Expected a nonblank alias target.", "target") }
        if line < 0 { throw ArgumentOutOfRangeException("line", line, "Expected a nonnegative alias line.") }
        Id = id
        AliasOf = target
        AliasLine = line
        Patterns = Array.Empty[string]()
        Contract = ""
        Bindings = Array.Empty[SlotBinding]()
    }

    private init(id string, template StringTemplate) {
        Id = id
        AliasOf = ""
        AliasLine = 0
        Patterns = Array.AsReadOnly[string]([]string{template.Text})
        Contract = ""
        Bindings = Array.Empty[SlotBinding]()
        templates.Add(template)
    }

    shared {
        public func Alias(id string, target string, line int32 = 0) StringEntry -> StringEntry(id, target, line)
        public func Literal(id string, text string) StringEntry ->
            StringEntry(id, []string{text}, "", Array.Empty[SlotBinding]())

        internal func OptionalSegment(id string, pattern string, segment string, bindings []SlotBinding) StringEntry {
            let marker = "[$segment]"
            let start = pattern.IndexOf(marker, StringComparison.Ordinal)
            if start < 0 { throw ArgumentException("$id: missing optional segment.", nameof(segment)) }
            let entry = StringEntry(id, pattern, bindings: bindings)
            let declared = Dictionary[string, SlotBinding](StringComparer.Ordinal)
            for binding in bindings {
                declared.Add(binding.Spelling, binding)
            }
            entry.templates[0] = StringTemplate(pattern.Remove(start, marker.Length), declared)
            entry.templates.Add(StringTemplate(pattern.Remove(start, marker.Length).Insert(start, segment), declared))
            return entry
        }
    }

    internal func SelectLine(id string, line int32) StringEntry {
        if templates.Count != 1 || Contract.IndexOf('\n') >= 0 {
            throw ArgumentException("$id: a line alias requires one message with stable line boundaries.")
        }
        let template = templates.Single()
        if line > 0 {
            var start = 0
            var number = 1
            while start >= 0 {
                let newline = template.Text.IndexOf('\n', start)
                if number == line {
                    let end = if newline < 0 { template.Text.Length } else { newline }
                    return StringEntry(id, template.Slice(start, end - start))
                }
                start = if newline < 0 { -1 } else { newline + 1 }
                number += 1
            }
        }
        throw ArgumentOutOfRangeException("line", "$id: no line $line in $Id.")
    }

    public func Format(variant int32, values []StringSlot) string -> templates[variant].Format(Id, values)
}

internal data class TemplateSpan(Start int32, Length int32, Name string)

internal class StringTemplate {
    internal let Text string
    private let spans []TemplateSpan
    private let names HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal convenience init(text string, bindings IReadOnlyDictionary[string, SlotBinding]) {
        init(text, Compile(text, bindings))
    }

    private init(text string, compiled []TemplateSpan) {
        Text = text
        spans = compiled
        for span in spans {
            let _ = names.Add(span.Name)
        }
    }

    shared {
        private func Compile(text string, bindings IReadOnlyDictionary[string, SlotBinding]) []TemplateSpan {
            if bindings.Count == 0 {
                return Array.Empty[TemplateSpan]()
            }
            let spans = List[TemplateSpan]()
            var start = -1
            for var index = 0; index < text.Length; index += 1 {
                let character = text[index]
                if character == '<' {
                    start = index
                } else if character == '>' {
                    if start >= 0 && index > start + 1 &&
                        bindings.TryGetValue(text.Substring(start + 1, index - start - 1), out let binding) {
                        let name = if let second = binding.SecondName {
                            if spans.Any(s -> s.Name == binding.Name) { second } else { binding.Name }
                        } else { binding.Name }
                        spans.Add(TemplateSpan(start, index - start + 1, name))
                    }
                    start = -1
                } else if character == '\r' || character == '\n' {
                    start = -1
                }
            }
            return spans.ToArray()
        }
    }

    internal func Slice(start int32, length int32) StringTemplate {
        let selected = spans.Where(s -> s.Start >= start && s.Start + s.Length <= start + length)
            .Select(s -> TemplateSpan(s.Start - start, s.Length, s.Name)).ToArray()
        return StringTemplate(Text.Substring(start, length), selected)
    }

    internal func Format(id string, values []StringSlot) string {
        let supplied = Dictionary[string, string](StringComparer.Ordinal)
        for slot in values {
            if !names.Contains(slot.Name) || supplied.ContainsKey(slot.Name) {
                throw ArgumentException("$id: unknown or repeated slot <${slot.Name}>.", "values")
            }
            supplied.Add(slot.Name, slot.Value)
        }
        for name in names {
            if !supplied.ContainsKey(name) {
                throw ArgumentException("$id: missing slot <$name>.", "values")
            }
        }
        if spans.Length == 0 {
            return Text
        }
        let output = StringBuilder(Text.Length)
        var start = 0
        for span in spans {
            let _ = output.Append(Text, start, span.Start - start).Append(supplied[span.Name])
            start = span.Start + span.Length
        }
        let _ = output.Append(Text, start, Text.Length - start)
        return output.ToString()
    }
}
