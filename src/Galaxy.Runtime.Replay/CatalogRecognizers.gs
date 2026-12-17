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
    private let completedTail Regex = BuildNotificationTailMatcher(StringKeys.S11_029)
    private let idleTail Regex = BuildNotificationTailMatcher(StringKeys.S11_030)
    private let largeOutputHeader Regex = BuildLargeOutputHeaderMatcher()

    internal func InterruptedToolText() string {
        // S03-001 is an alias of S18-019; reading through the catalog avoids embedding literal text.
        return InterfaceStrings.Format(StringKeys.S18_019)
    }

    internal func CompactionOpeningPrefix() string -> compactionPrefix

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

    internal func ExtractNotificationTailAgentIds(text string) List[string] {
        let ids = List[string]()
        for m in completedTail.Matches(text) {
            let id = m.Groups["agentId"].Value
            if !string.IsNullOrEmpty(id) {
                ids.Add(id)
            }
        }
        for m in idleTail.Matches(text) {
            let id = m.Groups["agentId"].Value
            if !string.IsNullOrEmpty(id) {
                ids.Add(id)
            }
        }
        return ids
    }

    internal func IsLargeOutputSpill(text string) bool -> largeOutputHeader.IsMatch(text)

    private func BuildCompactionOpeningPrefix() string {
        let pattern = InterfaceStrings.Resolve(StringKeys.S07_001).Pattern
        let marker = pattern.IndexOf("{contract}", StringComparison.Ordinal)
        return if marker >= 0 { pattern.Substring(0, marker) } else { pattern }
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

    private func BuildNotificationTailMatcher(id string) Regex {
        let pattern = InterfaceStrings.Resolve(id).Pattern
        let builder = StringBuilder()
        var cursor = 0
        for match in slotToken.Matches(pattern) {
            let _ = builder.Append(Regex.Escape(pattern.Substring(cursor, match.Index - cursor)))
            let slotName = match.Groups[1].Value
            if slotName == "agent id" {
                let _ = builder.Append("(?<agentId>[^\"\\r\\n]+)")
            } else {
                let _ = builder.Append("[^\\r\\n]+?")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(pattern.Substring(cursor)))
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
