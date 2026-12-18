package Galaxy.Runtime.Replay

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Text
import System.Text.RegularExpressions

internal shared class CatalogRecognizers {
    private let slotToken Regex = Regex("<([^<>\\r\\n]+)>", RegexOptions.CultureInvariant)
    private let compactionPrefix string = BuildCompactionOpeningPrefix()
    private let unknownToolWithList Regex = BuildUnknownToolWithListMatcher()
    private let completedNotification Regex = BuildAgentNotificationMatcher(StringKeys.S11_027, 0)
    private let failedNotification Regex = BuildAgentNotificationMatcher(StringKeys.S11_027, 1)
    private let idleNotification Regex = BuildAgentNotificationMatcher(StringKeys.S11_028, 0)
    private let shellNotFound Regex = BuildExactSlotMatcher(StringKeys.S08_031, 0, "id", "[^\\s\\r\\n]+")
    private let abortMessagePattern string = BuildAbortMessagePattern()
    private let requestAborted Regex = Regex("\\A" + abortMessagePattern + "\\z", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)
    private let handlerAborted Regex = BuildHandlerAbortedMatcher()
    private let backgroundStart Regex = BuildBackgroundStartMatcher(StringKeys.S18_029)
    private let subagentBackgroundStart Regex = BuildBackgroundStartMatcher(StringKeys.S11_006)
    private let largeOutputHeader Regex = BuildLargeOutputHeaderMatcher()
    private let readAgentIdlePrefix string = ExtractPrefixBeforeSlot(StringKeys.SX_045, 4, "<status_text>")
    private let readAgentCompletedPrefix string = ExtractPrefixBeforeSlot(StringKeys.SX_045, 6, "<status_text>")
    private let readAgentQueuedNote Regex = BuildInlineSlotMatcher(StringKeys.SX_045, 5, "n", "[0-9]+")

    internal func InterruptedToolText() string {
        // S03-001 is an alias of S18-019; reading through the catalog avoids embedding literal text.
        return InterfaceStrings.Format(StringKeys.S18_019)
    }

    internal func CompactionOpeningPrefix() string -> compactionPrefix

    internal func IsShellNotFound(text string) bool -> shellNotFound.IsMatch(text)

    internal func IsAbort(text string) bool -> requestAborted.IsMatch(text) || handlerAborted.IsMatch(text)

    internal func TryExtractBackgroundStartAgentId(text string, out agentId string) bool {
        let match = MatchBackgroundStart(text)
        if match.Success {
            agentId = match.Groups["id"].Value
            return agentId.Length > 0
        }
        agentId = ""
        return false
    }

    internal func TryNormalizeBackgroundStart(text string, resolveStableId Func[string, string], out normalized string) bool {
        let match = MatchBackgroundStart(text)
        if !match.Success {
            normalized = text
            return false
        }
        let rawId = match.Groups["id"].Value
        let stableId = resolveStableId(rawId)
        normalized = InterfaceStrings.Format(StringKeys.S18_029, []StringSlot{
            StringSlot("agent id", stableId)
        })
        return true
    }

    internal func NormalizeReadAgentStatusHeading(headerLine string) string {
        var result = headerLine
        if result.StartsWith(readAgentIdlePrefix, StringComparison.Ordinal) {
            result = readAgentCompletedPrefix + result.Substring(readAgentIdlePrefix.Length)
        }
        result = readAgentQueuedNote.Replace(result, "")
        return result
    }

    internal func NormalizeUnknownToolError(content string) string {
        return unknownToolWithList.Replace(content, m -> {
            let toolName = m.Groups["tool"].Value
            return InterfaceStrings.Format(StringKeys.S05_001, []StringSlot{
                StringSlot("tool name", toolName)
            })
        })
    }

    internal func NormalizeAgentNotifications(text string) string {
        var result = completedNotification.Replace(text, m ->
            m.Groups["prefix"].Value + ReplayPlaceholders.AgentCompleted + m.Groups["dot"].Value)
        result = failedNotification.Replace(result, m ->
            m.Groups["prefix"].Value + ReplayPlaceholders.AgentFailed + m.Groups["dot"].Value)
        result = idleNotification.Replace(result, m ->
            m.Groups["prefix"].Value + ReplayPlaceholders.AgentIdle + m.Groups["dot"].Value)
        return result
    }

    internal func IsLargeOutputSpill(text string) bool -> largeOutputHeader.IsMatch(text)

    private func BuildAbortMessagePattern() string {
        let variants = List[string]()
        for text in InterfaceStrings.Resolve(StringKeys.S05_006).Texts {
            variants.Add(Regex.Escape(text.TrimEnd('.')).Replace(Regex.Escape("Error: "), "Error:\\s*", StringComparison.Ordinal))
        }
        variants.Add("(?:Error:\\s*)?Session aborted")
        return "(?:" + string.Join("|", variants) + ")\\.?"
    }

    private func BuildHandlerAbortedMatcher() Regex {
        let template = InterfaceStrings.Format(StringKeys.S08_012, 0, []StringSlot{
            StringSlot("tool", "{TOOL}"), StringSlot("json", "{JSON}"), StringSlot("message value", "{MESSAGE}")
        })
        let pattern = Regex.Escape(template)
            .Replace(Regex.Escape("Error: "), "(?:Error:\\s*)?", StringComparison.Ordinal)
            .Replace(Regex.Escape("{MESSAGE}"), abortMessagePattern, StringComparison.Ordinal)
            .Replace(Regex.Escape("{TOOL}"), "[^`\\r\\n]+", StringComparison.Ordinal)
            .Replace(Regex.Escape("{JSON}"), "[\\s\\S]*?", StringComparison.Ordinal)
        return Regex("\\A(?:<error>)?" + pattern + "(?:</error>)?\\z", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)
    }

    private func MatchBackgroundStart(text string) Match {
        let match = backgroundStart.Match(text)
        return if match.Success { match } else { subagentBackgroundStart.Match(text) }
    }

    private func BuildCompactionOpeningPrefix() string {
        let pattern = InterfaceStrings.Resolve(StringKeys.S07_001).Pattern
        let marker = pattern.IndexOf("{contract}", StringComparison.Ordinal)
        return if marker >= 0 { pattern.Substring(0, marker) } else { pattern }
    }

    private func ExtractPrefixBeforeSlot(id string, variant int32, slot string) string {
        let pattern = InterfaceStrings.Resolve(id).Patterns[variant]
        let idx = pattern.IndexOf(slot, StringComparison.Ordinal)
        if idx < 0 {
            throw InvalidOperationException("$id[$variant]: expected slot $slot.")
        }
        return pattern.Substring(0, idx)
    }

    private func BuildExactSlotMatcher(id string, variant int32, slotName string, valuePattern string) Regex {
        let pattern = InterfaceStrings.Resolve(id).Patterns[variant]
        let builder = StringBuilder("^")
        var cursor = 0
        for match in slotToken.Matches(pattern) {
            let _ = builder.Append(Regex.Escape(pattern.Substring(cursor, match.Index - cursor)))
            if match.Groups[1].Value == slotName {
                let _ = builder.Append("(?<value>").Append(valuePattern).Append(")")
            } else {
                let _ = builder.Append("[^\\r\\n]+")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(pattern.Substring(cursor))).Append("$")
        return Regex(builder.ToString(), RegexOptions.CultureInvariant)
    }

    private func BuildInlineSlotMatcher(id string, variant int32, slotName string, valuePattern string) Regex {
        let pattern = InterfaceStrings.Resolve(id).Patterns[variant]
        let builder = StringBuilder()
        var cursor = 0
        for match in slotToken.Matches(pattern) {
            let _ = builder.Append(Regex.Escape(pattern.Substring(cursor, match.Index - cursor)))
            if match.Groups[1].Value == slotName {
                let _ = builder.Append(valuePattern)
            } else {
                let _ = builder.Append("[^\\r\\n]+")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(pattern.Substring(cursor)))
        return Regex(builder.ToString(), RegexOptions.CultureInvariant)
    }

    private func BuildBackgroundStartMatcher(id string) Regex {
        let pattern = InterfaceStrings.Resolve(id).Pattern
        let builder = StringBuilder("^")
        var cursor = 0
        for match in slotToken.Matches(pattern) {
            let _ = builder.Append(Regex.Escape(pattern.Substring(cursor, match.Index - cursor)))
            let _ = builder.Append("(?<id>[^\\r\\n]+?)")
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(pattern.Substring(cursor))).Append("[\\s\\S]*$")
        return Regex(builder.ToString(), RegexOptions.CultureInvariant)
    }

    private func BuildUnknownToolWithListMatcher() Regex {
        let pattern = InterfaceStrings.Resolve(StringKeys.S08_001).Pattern
        let builder = StringBuilder()
        var cursor = 0
        for match in slotToken.Matches(pattern) {
            let _ = builder.Append(Regex.Escape(pattern.Substring(cursor, match.Index - cursor)))
            let name = match.Groups[1].Value
            if name == "name" {
                let _ = builder.Append("(?<tool>[^'\\r\\n]+)")
            } else {
                let _ = builder.Append("(?<list>[^\\r\\n]+?)")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(pattern.Substring(cursor)))
        return Regex(builder.ToString(), RegexOptions.CultureInvariant)
    }

    private func BuildAgentNotificationMatcher(id string, variant int32) Regex {
        let pattern = InterfaceStrings.Resolve(id).Patterns[variant]
        let closeIdx = pattern.IndexOf(") ", StringComparison.Ordinal)
        if closeIdx < 0 || !pattern.EndsWith('.') {
            throw InvalidOperationException("$id[$variant]: unexpected notification template.")
        }
        let headTemplate = pattern.Substring(0, closeIdx + 2)
        let statePhrase = pattern.Substring(closeIdx + 2, pattern.Length - closeIdx - 3)
        let builder = StringBuilder()
        let _ = builder.Append("(?<prefix>")
        var cursor = 0
        for match in slotToken.Matches(headTemplate) {
            let _ = builder.Append(Regex.Escape(headTemplate.Substring(cursor, match.Index - cursor)))
            let slotName = match.Groups[1].Value
            if slotName == "display name" {
                let _ = builder.Append("[^\"\\r\\n]+")
            } else {
                let _ = builder.Append("[^)\\r\\n]+")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(headTemplate.Substring(cursor)))
        let _ = builder.Append(")")
        let _ = builder.Append(Regex.Escape(statePhrase))
        let _ = builder.Append("(?<dot>\\.)")
        return Regex(builder.ToString(), RegexOptions.CultureInvariant)
    }

    private func BuildLargeOutputHeaderMatcher() Regex {
        let pattern = InterfaceStrings.Resolve("S18-027").Pattern
        let firstLineEnd = pattern.IndexOf('\n')
        let firstLine = if firstLineEnd >= 0 { pattern.Substring(0, firstLineEnd) } else { pattern }
        let builder = StringBuilder("^")
        var cursor = 0
        for match in slotToken.Matches(firstLine) {
            let _ = builder.Append(Regex.Escape(firstLine.Substring(cursor, match.Index - cursor)))
            let slotName = match.Groups[1].Value
            if slotName == "size" {
                let _ = builder.Append("[^)\\r\\n]+")
            } else {
                let _ = builder.Append("[^\\r\\n]+")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(firstLine.Substring(cursor)))
        return Regex(builder.ToString(), RegexOptions.CultureInvariant)
    }
}
