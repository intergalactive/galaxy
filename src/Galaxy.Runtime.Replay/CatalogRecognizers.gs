package Galaxy.Runtime.Replay

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Text
import System.Text.Json
import System.Text.RegularExpressions

internal shared class CatalogRecognizers {
    private let slotToken Regex = Regex("<([^<>\\r\\n]+)>", RegexOptions.CultureInvariant)
    private let compactionPrefix string = BuildCompactionOpeningPrefix()
    private let unknownToolWithList Regex = BuildUnknownToolWithListMatcher()
    private let completedNotification Regex = BuildAgentNotificationMatcher(StringKeys.S11_027, 0)
    private let failedNotification Regex = BuildAgentNotificationMatcher(StringKeys.S11_027, 1)
    private let idleNotification Regex = BuildAgentNotificationMatcher(StringKeys.S11_028, 0)
    private let sessionAborted string = InterfaceStrings.Format(StringKeys.S05_033)
    private let interruptionText string = InterfaceStrings.Format(StringKeys.S18_019)
    private let literalInterruptions HashSet[string] = BuildLiteralInterruptions()
    private let handlerAborted (Regex, string) = BuildHandlerAbortedMatcher()
    private let backgroundStart Regex = BuildBackgroundStartMatcher(StringKeys.S18_029)
    private let subagentBackgroundStart Regex = BuildBackgroundStartMatcher(StringKeys.S11_006)
    private let largeOutputHeader Regex = BuildLargeOutputHeaderMatcher()
    private let clearedOutputNotice Regex = BuildInlineSlotMatcher(StringKeys.S18_061, 0, "path", "(?<path>[^\\r\\n]+?)")
    private let readAgentIdlePrefix string = ExtractPrefixBeforeSlot(StringKeys.SX_045, 4, "<status_text>")
    private let readAgentCompletedPrefix string = ExtractPrefixBeforeSlot(StringKeys.SX_045, 6, "<status_text>")
    private let readAgentQueuedNote Regex = BuildInlineSlotMatcher(StringKeys.SX_045, 5, "n", "[0-9]+")
    private let readAgentHeading Regex = BuildReadAgentHeadingMatcher()

    internal func InterruptedToolText() string -> interruptionText

    internal func CompactionOpeningPrefix() string -> compactionPrefix

    internal func IsInterruption(text string) bool {
        if literalInterruptions.Contains(text) {
            return true
        }
        let (prefix, suffix) = handlerAborted
        let match = prefix.Match(text)
        let argumentEnd = text.Length - suffix.Length
        if !match.Success || argumentEnd <= match.Length || !text.EndsWith(suffix, StringComparison.Ordinal) {
            return false
        }
        try {
            using let _ = JsonDocument.Parse(text.AsMemory(match.Length, argumentEnd - match.Length))
            return true
        } catch (JsonException) {
            return false
        }
    }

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

    internal func MatchReadAgentStatusHeading(line string) Match -> readAgentHeading.Match(line)

    internal func NormalizeReadAgentStatusHeading(heading string) string ->
        if heading == readAgentIdlePrefix { readAgentCompletedPrefix } else { heading }

    internal func NormalizeReadAgentStatusSuffix(suffix string) string ->
        readAgentQueuedNote.Replace(suffix, "")

    private func BuildReadAgentHeadingMatcher() Regex {
        let headings = List[string]()
        for variant in []int32{2, 3, 4, 6, 8} {
            let prefix = ExtractPrefixBeforeSlot(StringKeys.SX_045, variant, "<status_text>")
            headings.Add(Regex.Escape(prefix)
                .Replace("<timeout>", "[0-9]+", StringComparison.Ordinal)
                .Replace("<label>", "(?:failed|cancelled)", StringComparison.Ordinal))
        }
        return Regex("\\A(?:" + string.Join("|", headings) + ")", RegexOptions.CultureInvariant)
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

    internal func IsLargeOutputSpill(text string, windowsPathFlavor bool, windowsWorkdir bool) bool {
        let captured = MatchLargeOutputPath(text)
        if !captured.Success {
            return false
        }
        let path = captured.Value
        let quote = ReplayPathTokens.QuoteBefore(path, 1)
        if quote != '\0' && !path.EndsWith(quote) {
            return false
        }
        let start = if quote == '\0' { 0 } else { 1 }
        let end = path.Length - start
        // Destructive output rules run after S4.01 has produced this exact basename.
        let name = ReplayPlaceholders.SpillFileName
        let nameStart = end - name.Length
        if nameStart < start || string.CompareOrdinal(path, nameStart, name, 0, name.Length) != 0 {
            return false
        }
        return nameStart == start || path[nameStart - 1] == '/' ||
            (path[nameStart - 1] == '\\' && ReplayPathTokens.InferWindowsPathFlavor(
                path.Substring(start, end - start), windowsPathFlavor, windowsWorkdir))
    }

    internal func MatchLargeOutputPath(text string) Group -> largeOutputHeader.Match(text).Groups["path"]

    internal func MatchClearedOutputPath(text string) Group -> clearedOutputNotice.Match(text).Groups["path"]

    private func BuildLiteralInterruptions() HashSet[string] {
        let values = HashSet[string](InterfaceStrings.Resolve(StringKeys.S05_006).Texts, StringComparer.Ordinal)
        let _ = values.Add(interruptionText)
        let _ = values.Add(sessionAborted)
        let _ = values.Add(InterfaceStrings.Format(StringKeys.S08_164))
        return values
    }

    private func BuildHandlerAbortedMatcher() (Regex, string) {
        let template = InterfaceStrings.Format(StringKeys.S08_012, 0, []StringSlot{
            StringSlot("tool", "{TOOL}"), StringSlot("json", "{JSON}"), StringSlot("message value", sessionAborted)
        })
        let marker = template.IndexOf("{JSON}", StringComparison.Ordinal)
        let prefix = Regex.Escape(template.Substring(0, marker))
            .Replace(Regex.Escape("{TOOL}"), "[^`\\r\\n]+", StringComparison.Ordinal)
        return (Regex("\\A" + prefix, RegexOptions.CultureInvariant), template.Substring(marker + "{JSON}".Length))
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
        let toolName = "[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*"
        let pattern = InterfaceStrings.Resolve(StringKeys.S08_001).Pattern
        let builder = StringBuilder("\\A")
        var cursor = 0
        for match in slotToken.Matches(pattern) {
            let _ = builder.Append(Regex.Escape(pattern.Substring(cursor, match.Index - cursor)))
            let name = match.Groups[1].Value
            if name == "name" {
                let _ = builder.Append("(?<tool>[^'\\r\\n]+)")
            } else {
                let _ = builder.Append("(?:").Append(toolName).Append("(?:, ").Append(toolName).Append(")*)?")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(pattern.Substring(cursor))).Append("\\z")
        return Regex(builder.ToString(), RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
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
            } else if slotName == "path" {
                let _ = builder.Append("(?<path>[^\\r\\n]+)")
            } else {
                let _ = builder.Append("[^\\r\\n]+")
            }
            cursor = match.Index + match.Length
        }
        let _ = builder.Append(Regex.Escape(firstLine.Substring(cursor))).Append("(?=\\r?\\n|\\z)")
        return Regex(builder.ToString(), RegexOptions.CultureInvariant)
    }
}
