package Galaxy.Runtime.Replay

import Galaxy.Base.Replay
import System
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.Json.Nodes
import System.Text.RegularExpressions

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Runtime.Replay.Tests")

internal shared class MessageBlockHelper {
    private let memoryOpening Regex = Regex("<memories(?:\\s[^<>]*)?>", RegexOptions.CultureInvariant)
    private let memoryClosing string = "</memories>"

    internal func UserMemoryRanges(parts List[UserPartState]) List[(int32, int32)] {
        let visibleText = StringBuilder()
        for part in parts {
            if (part.Text.Contains("<memories", StringComparison.Ordinal) ||
                part.Text.Contains(memoryClosing, StringComparison.Ordinal)) && ReplayJson.IsJsonContainer(part.Text) {
                let _ = visibleText.Append(' ', part.Text.Length)
            } else {
                let _ = visibleText.Append(part.Text)
            }
            let _ = visibleText.Append('\n')
        }
        return MemoryRanges(visibleText.ToString())
    }

    internal func MemoryRanges(text string) List[(int32, int32)] {
        let ranges = List[(int32, int32)]()
        var cursor = 0
        while cursor < text.Length {
            let opening = memoryOpening.Match(text, cursor)
            if !opening.Success {
                break
            }
            let closing = text.IndexOf(memoryClosing, opening.Index + opening.Length, StringComparison.Ordinal)
            if closing < 0 {
                break
            }
            cursor = closing + memoryClosing.Length
            ranges.Add((opening.Index, cursor))
        }
        return ranges
    }

    internal func IntersectsMemory(ranges List[(int32, int32)], start int32, end int32) bool {
        var low = 0
        var high = ranges.Count
        while low < high {
            let mid = low + (high - low) / 2
            if ranges[mid].Item2 <= start {
                low = mid + 1
            } else {
                high = mid
            }
        }
        return low < ranges.Count && ranges[low].Item1 < end
    }

    internal func OutsideMemories(text string, transform Func[string, string]) string {
        let (updated, _) = OutsideMemories(text, transform, MemoryRanges(text), 0, 0)
        return updated
    }

    internal func OutsideMemories(text string, transform Func[string, string], ranges List[(int32, int32)], offset int32, first int32) (string, int32) {
        let limit = offset + text.Length
        var index = first
        while index < ranges.Count && ranges[index].Item2 <= offset {
            index += 1
        }
        if index == ranges.Count || ranges[index].Item1 >= limit {
            return (transform(text), index)
        }
        let output = StringBuilder(text.Length)
        var cursor = offset
        while index < ranges.Count && ranges[index].Item1 < limit {
            let (start, end) = ranges[index]
            if start > cursor {
                let _ = output.Append(transform(text.Substring(cursor - offset, start - cursor)))
            }
            let protectedStart = Math.Max(cursor, start)
            cursor = Math.Min(end, limit)
            let _ = output.Append(text, protectedStart - offset, cursor - protectedStart)
            if end > limit {
                break
            }
            index += 1
        }
        if cursor < limit {
            let _ = output.Append(transform(text.Substring(cursor - offset)))
        }
        return (output.ToString(), index)
    }

    internal func StripXmlBlock(text string, tagName string) string -> StripXmlBlock(text, tagName, out _)

    internal func StripXmlBlock(text string, tagName string, out scannedPositions int32,
                                edits List[(int32, int32)]? = nil, offset int32 = 0) string {
        let opening = "<" + tagName
        let closingPrefix = "</" + tagName
        let closing = closingPrefix + ">"
        let matched = List[(int32, int32)]()
        var search = 0
        scannedPositions = 0
        while search < text.Length {
            let start = text.IndexOf('<', search)
            if start < 0 {
                scannedPositions += text.Length - search
                break
            }
            scannedPositions += start + 1 - search
            search = start + 1
            let boundary = start + opening.Length
            if boundary >= text.Length || (text[boundary] != '>' && !char.IsWhiteSpace(text[boundary])) ||
               !MatchesAt(text, start, opening) {
                continue
            }
            var next = boundary
            let valid = ScanTagOpening(text, ref next)
            scannedPositions += next - search
            search = next
            if !valid {
                continue
            }
            // Scan the body only once. A tag-like prefix makes the whole span ineligible,
            // including any apparent inner notice before the first exact closing tag.
            var ambiguous = false
            while search < text.Length {
                let marker = text.IndexOf('<', search)
                if marker < 0 {
                    scannedPositions += text.Length - search
                    search = text.Length
                    break
                }
                if MatchesAt(text, marker, closing) {
                    let end = marker + closing.Length
                    if !ambiguous {
                        matched.Add((start, end))
                    }
                    scannedPositions += end - search
                    search = end
                    break
                }
                ambiguous = ambiguous || StartsWithIgnoringCase(text, marker, opening) ||
                    StartsWithIgnoringCase(text, marker, closingPrefix)
                scannedPositions += marker + 1 - search
                search = marker + 1
            }
        }
        if matched.Count == 0 {
            return text
        }
        let output = StringBuilder(text.Length)
        var retained = 0
        for (start, end) in matched {
            let _ = output.Append(text, retained, start - retained)
            retained = end
            if output.Length > 0 && output[output.Length - 1] == '\n' {
                let firstBreak = LineBreakLength(text, retained)
                retained += firstBreak
                var previous = output.Length - 2
                if previous >= 0 && output[previous] == '\r' {
                    previous -= 1
                }
                if firstBreak > 0 && previous >= 0 && output[previous] == '\n' {
                    let secondBreak = LineBreakLength(text, retained)
                    retained += secondBreak
                }
            }
            if edits != nil {
                edits.Add((offset + start, offset + retained))
            }
        }
        return output.Append(text, retained, text.Length - retained).ToString()
    }

    internal func ScanTagOpening(text string, ref cursor int32) bool {
        while cursor < text.Length {
            if text[cursor] == '>' {
                cursor += 1
                return true
            }
            if !char.IsWhiteSpace(text[cursor]) {
                return false
            }
            while cursor < text.Length && char.IsWhiteSpace(text[cursor]) {
                cursor += 1
            }
            if cursor == text.Length || text[cursor] == '>' {
                continue
            }
            if !IsNoticeNameStart(text[cursor]) {
                return false
            }
            cursor += 1
            while cursor < text.Length {
                let c = text[cursor]
                if !IsNoticeNameStart(c) && !char.IsDigit(c) && c != '-' && c != '.' {
                    break
                }
                cursor += 1
            }
            if cursor == text.Length || text[cursor] != '=' {
                return false
            }
            cursor += 1
            if cursor == text.Length || (text[cursor] != '"' && text[cursor] != '\'') {
                return false
            }
            let quoteEnd = text.IndexOf(text[cursor], cursor + 1)
            cursor = if quoteEnd < 0 { text.Length } else { quoteEnd + 1 }
        }
        return false
    }

    private func IsNoticeNameStart(c char) bool -> char.IsLetter(c) || c == '_' || c == ':'

    internal func MatchesAt(text string, start int32, value string) bool ->
        text.Length - start >= value.Length && string.CompareOrdinal(text, start, value, 0, value.Length) == 0

    internal func StartsWithIgnoringCase(text string, start int32, prefix string) bool ->
        text.Length - start >= prefix.Length &&
        string.Compare(text, start, prefix, 0, prefix.Length, StringComparison.OrdinalIgnoreCase) == 0

    private func LineBreakLength(text string, index int32) int32 {
        if index < text.Length && text[index] == '\n' {
            return 1
        }
        return if index + 1 < text.Length && text[index] == '\r' && text[index + 1] == '\n' { 2 } else { 0 }
    }

    internal func StripMultipartNotices(parts List[UserPartState], tagName string) List[UserPartState]? {
        let joined = string.Join("\n", parts.Select(part -> part.Text))
        let memories = UserMemoryRanges(parts)
        let boundaries = List[(int32, int32)](memories)
        var offset = 0
        let jsonParts = HashSet[UserPartState]()
        for part in parts {
            let isJson = ReplayJson.IsJsonContainer(part.Text)
            if isJson || part.IsImage {
                boundaries.Add((offset, offset + part.Text.Length))
                if isJson && !IntersectsMemory(memories, offset, offset + part.Text.Length) {
                    let _ = jsonParts.Add(part)
                }
            }
            offset += part.Text.Length + 1
        }
        boundaries.Sort((a, b) -> a.Item1.CompareTo(b.Item1))
        let edits = List[(int32, int32)]()
        var cursor = 0
        for boundary in boundaries {
            let (start, end) = boundary
            if start > cursor {
                let _ = StripXmlBlock(joined.Substring(cursor, start - cursor), tagName, out _, edits, cursor)
            }
            cursor = Math.Max(cursor, end)
        }
        if cursor < joined.Length {
            let _ = StripXmlBlock(joined.Substring(cursor), tagName, out _, edits, cursor)
        }
        var changed = edits.Count > 0
        let updated = List[UserPartState]()
        offset = 0
        var editIndex = 0
        var mergePrevious = false
        for part in parts {
            let end = offset + part.Text.Length
            let output = StringBuilder(part.Text.Length)
            cursor = offset
            while editIndex < edits.Count && edits[editIndex].Item2 <= offset {
                editIndex += 1
            }
            while editIndex < edits.Count && edits[editIndex].Item1 < end {
                let (start, stop) = edits[editIndex]
                if start > cursor {
                    let _ = output.Append(joined, cursor, start - cursor)
                }
                cursor = Math.Min(stop, end)
                if stop > end {
                    break
                }
                editIndex += 1
            }
            let _ = output.Append(joined, cursor, end - cursor)
            var text = output.ToString()
            if jsonParts.Contains(part) {
                text = ReplayJson.TransformStringValues(text, value ->
                    OutsideMemories(value, segment -> StripXmlBlock(segment, tagName)))
                changed = changed || text != part.Text
            }
            if mergePrevious {
                updated[updated.Count - 1].Text += text
            } else {
                updated.Add(UserPartState(text, part.IsImage))
            }
            mergePrevious = editIndex < edits.Count && edits[editIndex].Item1 <= end && edits[editIndex].Item2 > end
            offset = end + 1
        }
        return if changed { updated } else { nil }
    }
}

internal class SystemMessagePlaceholderRule : IReplayNormalizationRule {
    public prop Id string -> "S2.01"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "system-message-placeholder"
    public prop Order int32 -> 7

    public func Apply(state ReplayNormalizationState) {
        for i in 0 ... state.Messages.Count {
            if state.Messages[i] is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "system" {
                let canonical = JsonObject()
                canonical["role"] = JsonValue.Create("system")
                canonical["content"] = JsonValue.Create(ReplayPlaceholders.System)
                state.Messages[i] = canonical
            }
        }
    }
}

internal class UserContentPartsRule : IReplayNormalizationRule {
    public prop Id string -> "S2.02"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "user-content-parts"
    public prop Order int32 -> 8

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "user" {
                if msg.TryGetPropertyValue("content", out let content) && content is JsonArray partsArray {
                    let parts = List[UserPartState]()
                    for element in partsArray {
                        if element is JsonObject partObj {
                            let partType = ReplayJson.GetStringOrEmpty(partObj, "type")
                            if partType == "image_url" || partType == "image" {
                                parts.Add(UserPartState(ReplayPlaceholders.Image, true))
                            } else if partObj.TryGetPropertyValue("text", out let textNode) &&
                                      ReplayJson.TryGetString(textNode, out let text) {
                                parts.Add(UserPartState(text, false))
                            } else {
                                parts.Add(UserPartState(ReplayJson.WriteSortedCompact(partObj), false))
                            }
                        } else if ReplayJson.TryGetString(element, out let rawText) {
                            parts.Add(UserPartState(rawText, false))
                        }
                    }
                    state.UserParts[msg] = parts
                    msg["content"] = JsonValue.Create(string.Join("\n", parts.Select(p -> p.Text)))
                }
            }
        }
    }
}

internal class StripCurrentDatetimeRule : IReplayNormalizationRule {
    public prop Id string -> "S2.03"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "strip-current-datetime"
    public prop Order int32 -> 9

    public func Apply(state ReplayNormalizationState) {
        state.StripUserNotices("current_datetime")
    }
}

internal class StripReminderRule : IReplayNormalizationRule {
    public prop Id string -> "S2.04"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "strip-reminder"
    public prop Order int32 -> 10

    public func Apply(state ReplayNormalizationState) {
        state.StripUserNotices("reminder")
    }
}

internal class StripSystemReminderRule : IReplayNormalizationRule {
    public prop Id string -> "S2.05"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "strip-system-reminder"
    public prop Order int32 -> 11

    public func Apply(state ReplayNormalizationState) {
        state.StripUserNotices("system_reminder")
    }
}

internal class StripAgentInstructionsRule : IReplayNormalizationRule {
    public prop Id string -> "S2.06"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "strip-agent-instructions"
    public prop Order int32 -> 12

    public func Apply(state ReplayNormalizationState) {
        state.StripUserNotices("agent_instructions")
    }
}

internal class StripModeChangedNoticeRule : IReplayNormalizationRule {
    public prop Id string -> "S2.07"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "strip-mode-changed-notice"
    public prop Order int32 -> 13

    public func Apply(state ReplayNormalizationState) {
        state.StripUserNotices("mode_changed_notice")
    }
}

internal class StripGithubStatusRule : IReplayNormalizationRule {
    public prop Id string -> "S2.08"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "strip-github-status"
    public prop Order int32 -> 14

    public func Apply(state ReplayNormalizationState) {
        state.StripUserNotices("github_status")
    }
}

internal class StripLeadingPlanMarkerRule : IReplayNormalizationRule {
    public prop Id string -> "S2.09"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "strip-leading-plan-marker"
    public prop Order int32 -> 15

    private let planPrefix Regex = Regex("^\\s*\\[\\[PLAN\\]\\]\\s*", RegexOptions.CultureInvariant)

    public func Apply(state ReplayNormalizationState) {
        if state.IsNormalizedReplay {
            return
        }
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "user" {
                if state.UserParts.TryGetValue(msg, out let parts) {
                    var changed = false
                    for part in parts {
                        if part.IsImage {
                            break
                        }
                        if string.IsNullOrWhiteSpace(part.Text) {
                            continue
                        }
                        let updated = planPrefix.Replace(part.Text, "")
                        if updated != part.Text {
                            part.Text = updated
                            let _ = state.UserMessageHadRemovals.Add(msg)
                            changed = true
                        }
                        break
                    }
                    if changed {
                        msg["content"] = JsonValue.Create(string.Join("\n", parts.Select(p -> p.Text)))
                    }
                    continue
                }
                if msg.TryGetPropertyValue("content", out let node) && ReplayJson.TryGetString(node, out let text) {
                    let updated = planPrefix.Replace(text, "")
                    if updated != text {
                        msg["content"] = JsonValue.Create(updated)
                        let _ = state.UserMessageHadRemovals.Add(msg)
                    }
                }
            }
        }
    }
}

internal class MemoriesBlockPreservationRule : IReplayNormalizationRule {
    public prop Id string -> "S2.10"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "memories-block-exact-and-ignore-metadata"
    public prop Order int32 -> 16

    public func Apply(state ReplayNormalizationState) {
        // Memory lines inside <memories>...</memories> stay verbatim; only memory-id metadata is ignored.
        for item in state.Messages {
            if item is JsonObject msg {
                RemoveMemoryIds(msg)
                if msg["metadata"] is JsonObject metadata && metadata.Count > 0 {
                    RemoveMemoryIds(metadata)
                    if metadata.Count == 0 {
                        let _ = msg.Remove("metadata")
                    }
                }
            }
        }
    }

    private func RemoveMemoryIds(obj JsonObject) {
        let _ = obj.Remove("memoryIds")
        let _ = obj.Remove("memory_ids")
        let _ = obj.Remove("memorySnapshotId")
    }
}

internal class NativeCompactionPayloadDigestRule : IReplayNormalizationRule {
    public prop Id string -> "S2.11"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "native-compaction-payload-digest"
    public prop Order int32 -> 17

    private let canonicalDigest Regex = Regex("\\Asha256:[0-9a-f]{64}\\z", RegexOptions.CultureInvariant)

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg && msg.TryGetPropertyValue("__galaxyNativeCompaction", out let payload) && payload != nil {
                if ReplayJson.TryGetString(payload, out let digest) && canonicalDigest.IsMatch(digest) {
                    continue
                }
                msg["__galaxyNativeCompaction"] = JsonValue.Create(ReplayJson.Sha256Digest(payload))
            }
        }
    }
}

internal class CompactionPromptRule : IReplayNormalizationRule {
    public prop Id string -> "S2.12"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "compaction-prompt-placeholder"
    public prop Order int32 -> 18

    public func Apply(state ReplayNormalizationState) {
        let opening = CatalogRecognizers.CompactionOpeningPrefix()
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "user" &&
               ReplayJson.GetStringOrEmpty(msg, "content").TrimStart().StartsWith(opening, StringComparison.Ordinal) {
                msg["content"] = JsonValue.Create(ReplayPlaceholders.CompactionPrompt)
                let _ = state.UserParts.Remove(msg)
            }
        }
    }
}

internal class BackgroundAgentNotificationRule : IReplayNormalizationRule {
    public prop Id string -> "S2.13"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "background-agent-notification-state"
    public prop Order int32 -> 19

    public func Apply(state ReplayNormalizationState) {
        state.TransformUserTexts(text -> CatalogRecognizers.NormalizeAgentNotifications(text), false)
    }
}

internal shared class SkillContextBlocks {
    private const opening string = "<skill-context"
    private const closing string = "</skill-context>"

    internal func Rewrite(text string, transform Func[string, string, string]) string {
        var output StringBuilder? = nil
        var retained = 0
        var cursor = 0
        var openingStart = -1
        var bodyStart = 0
        while cursor < text.Length {
            let marker = text.IndexOf('<', cursor)
            if marker < 0 {
                break
            }
            cursor = marker + 1
            if openingStart >= 0 && MessageBlockHelper.MatchesAt(text, marker, closing) {
                if output == nil {
                    output = StringBuilder(text.Length)
                }
                let updated = transform(text.Substring(openingStart, bodyStart - openingStart),
                    text.Substring(bodyStart, marker - bodyStart))
                let _ = output.Append(text, retained, openingStart - retained).Append(updated).Append(closing)
                cursor = marker + closing.Length
                retained = cursor
                openingStart = -1
            } else if MessageBlockHelper.StartsWithIgnoringCase(text, marker, opening) {
                // A new opener invalidates the previous candidate; it can still start a flat block.
                openingStart = -1
                let boundary = marker + opening.Length
                if boundary < text.Length && (text[boundary] == '>' || char.IsWhiteSpace(text[boundary])) &&
                   MessageBlockHelper.MatchesAt(text, marker, opening) {
                    cursor = boundary
                    if MessageBlockHelper.ScanTagOpening(text, ref cursor) {
                        openingStart = marker
                        bodyStart = cursor
                    }
                }
            }
        }
        return if output == nil { text } else { output.Append(text, retained, text.Length - retained).ToString() }
    }
}

internal class SkillContextFrontmatterRule : IReplayNormalizationRule {
    public prop Id string -> "S2.14"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "skill-context-strip-frontmatter"
    public prop Order int32 -> 20

    private let frontmatter Regex = Regex(
        "(\\A\\s*Base directory for this skill:[^\\r\\n]*\\r?\\n)(?:\\r?\\n)?---\\r?\\n[\\s\\S]*?(?<=\\n)---\\r?\\n",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        if state.IsNormalizedReplay {
            return
        }
        state.TransformUserTexts(text -> SkillContextBlocks.Rewrite(text, (header, body) ->
            header + frontmatter.Replace(body, fm -> fm.Groups[1].Value)), false, joinPlainParts: true)
    }
}

internal class SkillContextAdditionalFilesSortRule : IReplayNormalizationRule {
    public prop Id string -> "S2.15"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "skill-context-sort-additional-files"
    public prop Order int32 -> 21

    private let additionalFiles Regex = Regex(
        "(?<=\\n)(Additional skill files available if needed:\\r?\\n)((?:[ \\t]*- [^\\r\\n]+(?:\\r?\\n|\\z))+)",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        state.TransformUserTexts(text -> SkillContextBlocks.Rewrite(text, (tag, body) -> tag + additionalFiles.Replace(body, section -> {
            let header = section.Groups[1].Value
            let rawLines = section.Groups[2].Value
            let hadTrailingNewline = rawLines.EndsWith('\n')
            let lines = rawLines.Replace("\r\n", "\n").Split('\n').Where(l -> l.Length > 0).ToList()
            lines.Sort((a, b) -> {
                let normalizedOrder = StringComparer.Ordinal.Compare(a.Replace('\\', '/'), b.Replace('\\', '/'))
                return if normalizedOrder == 0 { StringComparer.Ordinal.Compare(a, b) } else { normalizedOrder }
            })
            let joined = string.Join("\n", lines)
            return if hadTrailingNewline { header + joined + "\n" } else { header + joined }
        })), false, joinPlainParts: true)
    }
}

internal class McpSkillContextAliasRule : IReplayNormalizationRule {
    public prop Id string -> "S2.16"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "mcp-skill-context-alias"
    public prop Order int32 -> 22

    private let attributes Regex = Regex(
        "\\s+(?<key>[^\\s=<>/]+)\\s*=\\s*(?:\"(?<value>[^\"]*)\"|'(?<value>[^']*)')",
        RegexOptions.CultureInvariant
    )
    private let resourceUri Regex = Regex(
        "\\A(?<scheme>[A-Za-z][A-Za-z0-9+.-]*://)(?<authority>[^/?#]*)(?<path>[^?#]*)(?<tail>[?#].*)?\\z",
        RegexOptions.CultureInvariant
    )
    private let contentHashSegment Regex = Regex(
        "(?<=[:/_-]|^)(?:sha256:[0-9a-fA-F]{6,}|(?=[0-9a-fA-F]*[0-9])[0-9a-fA-F]{8,})(?=$|[:/_.-])",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        state.CompleteMcpSkillAliases = () -> NormalizeRetainedContent(state)
    }

    private func NormalizeRetainedContent(state ReplayNormalizationState) {
        // The built-ins have discarded previews and envelope metadata and put parallel results in call order.
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "user" {
                    NormalizeUserMessage(state, msg)
                } else if role == "tool" && !state.HasStoredToolText {
                    NormalizeToolMessage(state, msg)
                }
            }
        }
    }

    private func NormalizeUserMessage(state ReplayNormalizationState, msg JsonObject) {
        let discover Action[JsonNode?] = node -> DiscoverMcpAliases(state, node)
        state.TransformUserMessageTexts(msg, text -> NormalizeMcpBlocks(state, text), false, discover, true)
    }

    private func NormalizeToolMessage(state ReplayNormalizationState, msg JsonObject) {
        let content = msg["content"]
        let (updated, _) = NormalizeMcpResult(state, content)
        if !object.ReferenceEquals(content, updated) {
            msg["content"] = updated
        }
    }

    private func NormalizeMcpResult(state ReplayNormalizationState, node JsonNode?) (JsonNode?, bool) {
        var changed = false
        if node is JsonArray arr {
            for idx in 0 ... arr.Count {
                let prior = arr[idx]
                let (updated, itemChanged) = NormalizeMcpResult(state, prior)
                if !object.ReferenceEquals(prior, updated) {
                    arr[idx] = updated
                }
                changed = changed || itemChanged
            }
        } else if node is JsonObject obj {
            let kind = ReplayJson.GetStringOrEmpty(obj, "type")
            if ReplayJson.IsOpaqueToolPart(kind) {
                return (node, false)
            }
            let keys = if kind == "text" { []string{"text"} } else {
                obj.Select(pair -> pair.Key).OrderBy(key -> key, StringComparer.Ordinal).ToArray()
            }
            for key in keys {
                let prior = obj[key]
                let (updated, fieldChanged) = NormalizeMcpResult(state, prior)
                if !object.ReferenceEquals(prior, updated) {
                    obj[key] = updated
                }
                changed = changed || fieldChanged
            }
        } else if ReplayJson.TryGetString(node, out let text) {
            let updated = ReplayJson.TransformOrderedToolStrings(text, value ->
                MessageBlockHelper.OutsideMemories(value, segment -> NormalizeMcpBlocks(state, segment)))
            if updated != text {
                return (JsonValue.Create(updated), true)
            }
        }
        return (node, changed)
    }

    private func DiscoverMcpAliases(state ReplayNormalizationState, node JsonNode?) {
        // Allocate aliases in canonical key order without changing the source text's JSON layout.
        let _ = ReplayJson.TransformNodeStringValues(ReplayJson.CanonicalizeSorted(node), value ->
            MessageBlockHelper.OutsideMemories(value, segment -> NormalizeMcpBlocks(state, segment)))
    }

    private func NormalizeMcpBlocks(state ReplayNormalizationState, text string) string {
        return SkillContextBlocks.Rewrite(text, (header, body) -> NormalizeHeader(state, header) + body)
    }

    private func NormalizeHeader(state ReplayNormalizationState, header string) string {
        let fields = Dictionary[string, string](StringComparer.Ordinal)
        for attribute in attributes.Matches(header) {
            let _ = fields.TryAdd(attribute.Groups["key"].Value, attribute.Groups["value"].Value)
        }
        if !fields.TryGetValue("source", out let source) || source != "mcp" {
            return header
        }
        let server = if fields.TryGetValue("server-id", out let id) { id } else { "" }
        let serverAlias = if server.Length > 0 { state.MapMcpServerId(server) } else { "" }
        let name = if fields.TryGetValue("name", out let rawName) { rawName } else { "" }
        let hashes = Dictionary[string, string](StringComparer.Ordinal)
        for hash in contentHashSegment.Matches(name) {
            if !hashes.ContainsKey(hash.Value) {
                hashes.Add(hash.Value, state.MapMcpSkillHash(hash.Value))
            }
        }
        let root = if fields.TryGetValue("root-uri", out let rootUri) { rootUri } else { "" }
        let (rootPath, aliasedRootPath) = ResolveSkillRoot(root, server, hashes)
        return attributes.Replace(header, attribute -> {
            let value = attribute.Groups["value"]
            let updated = switch attribute.Groups["key"].Value {
                case "server-id": serverAlias
                case "manifest": if value.Length > 0 { state.MapMcpManifest(value.Value) } else { value.Value }
                case "name": ReplaceSkillHashes(value.Value, hashes)
                case "uri" or "root-uri": NormalizeResourceUri(value.Value, server, serverAlias, rootPath, aliasedRootPath)
                default: value.Value
            }
            let offset = value.Index - attribute.Index
            return attribute.Value.Substring(0, offset) + updated + attribute.Value.Substring(offset + value.Length)
        })
    }

    private func ReplaceSkillHashes(value string, hashes Dictionary[string, string]) string {
        return contentHashSegment.Replace(value, hash ->
            if hashes.TryGetValue(hash.Value, out let alias) { alias } else { hash.Value })
    }

    private func IsServerUri(uri Match, server string) bool ->
        uri.Success && server.Length > 0 && uri.Groups["scheme"].Value.Equals("mcp://", StringComparison.OrdinalIgnoreCase) &&
        uri.Groups["authority"].Value == server

    private func ResolveSkillRoot(value string, server string, hashes Dictionary[string, string]) (string, string) {
        let root = resourceUri.Match(value)
        if !IsServerUri(root, server) {
            return ("", "")
        }
        let spelling = root.Groups["path"].Value
        if HasDotSegments(spelling) {
            return ("", "")
        }
        let path = if spelling.EndsWith('/') { spelling } else { spelling + "/" }
        if hashes.Count == 0 || path.Length <= 1 {
            return (path, path)
        }
        let start = path.LastIndexOf('/', path.Length - 2) + 1
        let directory = path.Substring(start, path.Length - start - 1)
        return (path, path.Substring(0, start) + ReplaceSkillHashes(directory, hashes) + "/")
    }

    private func NormalizeResourceUri(value string, server string, alias string, rootPath string, aliasedRootPath string) string {
        let uri = resourceUri.Match(value)
        if !IsServerUri(uri, server) {
            return value
        }
        // The declared root identifies the skill directory; matching descendants are resource names.
        let path = uri.Groups["path"].Value
        if rootPath.Length == 0 || HasDotSegments(path) {
            return value
        }
        if path == rootPath.TrimEnd('/') {
            return uri.Groups["scheme"].Value + alias + aliasedRootPath.TrimEnd('/') + uri.Groups["tail"].Value
        }
        if !path.StartsWith(rootPath, StringComparison.Ordinal) {
            return value
        }
        return uri.Groups["scheme"].Value + alias + aliasedRootPath + path.Substring(rootPath.Length) + uri.Groups["tail"].Value
    }

    private func HasDotSegments(path string) bool {
        for segment in path.Split('/') {
            let decoded = segment.Replace("%2e", ".", StringComparison.OrdinalIgnoreCase)
            if decoded == "." || decoded == ".." {
                return true
            }
        }
        return false
    }
}

internal class UserWhitespaceAndEmptyDropRule : IReplayNormalizationRule {
    public prop Id string -> "S2.17"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "user-trim-and-drop-empty"
    public prop Order int32 -> 23

    public func Apply(state ReplayNormalizationState) {
        let kept = JsonArray()
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "user" {
                if state.WillDropEmptyUserMessage(msg) {
                    let _ = state.UserParts.Remove(msg)
                    continue
                }
                if state.UserParts.TryGetValue(msg, out let parts) {
                    let rendered = List[UserPartState]()
                    let ranges = MessageBlockHelper.UserMemoryRanges(parts)
                    var offset = 0
                    var rangeIndex = 0
                    for part in parts {
                        let end = offset + part.Text.Length
                        while rangeIndex < ranges.Count && ranges[rangeIndex].Item2 <= offset {
                            rangeIndex += 1
                        }
                        let keepStart = rangeIndex < ranges.Count && ranges[rangeIndex].Item1 <= offset
                        while rangeIndex < ranges.Count && ranges[rangeIndex].Item2 < end {
                            rangeIndex += 1
                        }
                        let keepEnd = rangeIndex < ranges.Count && ranges[rangeIndex].Item1 < end
                        var trimmedPart = part.Text
                        if !part.IsImage && !keepStart {
                            trimmedPart = trimmedPart.TrimStart()
                        }
                        if !part.IsImage && !keepEnd {
                            trimmedPart = trimmedPart.TrimEnd()
                        }
                        if trimmedPart.Length > 0 || keepStart {
                            rendered.Add(UserPartState(trimmedPart, part.IsImage))
                        }
                        offset = end + 1
                    }
                    let joined = string.Join("\n", rendered.Select(part -> part.Text)).Trim()
                    state.UserParts[msg] = rendered
                    msg["content"] = JsonValue.Create(joined)
                    kept.Add(state.CloneMessage(msg))
                    continue
                }
                if msg.TryGetPropertyValue("content", out let node) && ReplayJson.TryGetString(node, out let text) {
                    let trimmed = text.Trim()
                    msg["content"] = JsonValue.Create(trimmed)
                }
                kept.Add(state.CloneMessage(msg))
                continue
            }
            kept.Add(state.CloneMessage(item))
        }
        state.Messages = kept
    }
}

internal shared class ToolJsonEnvelope {
    internal func TryGetPayload(obj JsonObject, out payload JsonNode?) bool {
        if ReplayJson.GetStringOrEmpty(obj, "resultType") == "success" &&
           obj.TryGetPropertyValue("textResultForLlm", out payload) {
            // An envelope around interruption text is not a whole-result interruption.
            return !ReplayJson.TryGetString(payload, out let text) || !CatalogRecognizers.IsInterruption(text)
        }
        payload = nil
        return false
    }
}

internal class ToolJsonEnvelopeRule : IReplayNormalizationRule {
    public prop Id string -> "S2.18"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "tool-json-envelope-and-sort"
    public prop Order int32 -> 24

    public func Apply(state ReplayNormalizationState) {
        if state.IsNormalizedReplay {
            return
        }
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                if !msg.TryGetPropertyValue("content", out let content) || content == nil {
                    continue
                }
                if ReplayJson.TryGetString(content, out let text) {
                    if let normalized = NormalizeToolJsonText(text) {
                        msg["content"] = normalized
                    }
                } else if content is JsonObject obj {
                    if TryUnwrapSuccessEnvelope(obj, out let unwrapped) {
                        msg["content"] = JsonValue.Create(unwrapped)
                    } else {
                        msg["content"] = ReplayJson.CanonicalizeSorted(obj)
                    }
                } else if content is JsonArray parts {
                    let canonical = ReplayJson.CanonicalizeSorted(parts)
                    if canonical is JsonArray sortedParts {
                        for idx in 0 ... sortedParts.Count {
                            let part = sortedParts[idx]
                            if ReplayJson.TryGetString(part, out let bareText) {
                                if let normalized = NormalizeToolJsonText(bareText) {
                                    sortedParts[idx] = normalized
                                }
                            } else if part is JsonObject partObj &&
                                      ReplayJson.GetStringOrEmpty(partObj, "type") == "text" &&
                                      ReplayJson.TryGetString(partObj["text"], out let partText) {
                                if let normalized = NormalizeToolJsonText(partText) {
                                    partObj["text"] = normalized
                                }
                            }
                        }
                        msg["content"] = sortedParts
                    }
                }
            }
        }
    }

    private func NormalizeToolJsonText(text string) JsonNode? {
        if !ReplayJson.TryParseJsonContainer(text, out let parsed) || parsed == nil {
            return nil
        }
        if parsed is JsonObject obj && TryUnwrapSuccessEnvelope(obj, out let unwrapped) {
            return JsonValue.Create(unwrapped)
        }
        return JsonValue.Create(ReplayJson.WriteSortedCompact(parsed))
    }

    private func TryUnwrapSuccessEnvelope(obj JsonObject, out value string) bool {
        if ToolJsonEnvelope.TryGetPayload(obj, out let inner) {
            if ReplayJson.TryGetString(inner, out let innerText) {
                value = if ReplayJson.TryParseJsonContainer(innerText, out let parsed) { ReplayJson.WriteSortedCompact(parsed) } else { innerText }
                return true
            }
            value = ReplayJson.WriteSortedCompact(inner)
            return true
        }
        value = ""
        return false
    }
}

internal class ToolNonJsonTrimRule : IReplayNormalizationRule {
    public prop Id string -> "S2.19"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "tool-non-json-trim"
    public prop Order int32 -> 25

    public func Apply(state ReplayNormalizationState) {
        // The first pass has not yet recorded tool-call names, even for replay inputs.
        let rawCallNames = Dictionary[string, (string, string)](StringComparer.Ordinal)
        if state.ToolNameByCallId.Count == 0 {
            for item in state.Messages {
                if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "assistant" &&
                   msg["tool_calls"] is JsonArray calls {
                    for call in calls {
                        if call is JsonObject obj {
                            let id = ReplayJson.GetStringOrEmpty(obj, "id")
                            let name = state.ExtractToolCallName(obj)
                            if id.Length > 0 && name.Length > 0 {
                                let first = if rawCallNames.TryGetValue(id, out let names) { names.Item1 } else { name }
                                rawCallNames[id] = (first, name)
                            }
                        }
                    }
                }
            }
        }
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                let (normalized, raw) = state.ResolveToolNames(msg)
                let callId = ReplayJson.GetStringOrEmpty(msg, "tool_call_id")
                let readAgent = if rawCallNames.TryGetValue(callId, out let names) {
                    names.Item1 == "read_agent" || names.Item2 == "read_agent"
                } else { normalized == "read_agent" || raw == "read_agent" }
                state.TransformMessageTextParts(msg, text -> TrimToolText(text, readAgent), decodeJson: false)
            }
        }
    }

    private func TrimToolText(text string, readAgent bool) string {
        if ReplayJson.TryParseJsonContainer(text, out _) {
            return text
        }
        let trimmed = text.Trim()
        // Trimming must not manufacture anchored protocol text.
        if trimmed != text && (CatalogRecognizers.IsInterruption(trimmed) ||
            (readAgent && char.IsWhiteSpace(text[0]) && ReadAgentStatusHeader.IdFromResult(trimmed) != nil)) {
            return text
        }
        return trimmed
    }
}

internal class ConsecutiveToolRunOrderRule : IReplayNormalizationRule {
    public prop Id string -> "S2.20"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "tool-run-sort-by-call-order"
    public prop Order int32 -> 26

    public func Apply(state ReplayNormalizationState) {
        let messages = List[JsonNode?]()
        for item in state.Messages {
            messages.Add(state.CloneMessage(item))
        }
        var lastCallOrder = Dictionary[string, int32](StringComparer.Ordinal)
        var i = 0
        while i < messages.Count {
            if messages[i] is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "assistant" {
                    lastCallOrder = ReadCallOrder(msg)
                    i += 1
                    continue
                }
                if role == "tool" {
                    let runStart = i
                    while i < messages.Count &&
                          messages[i] is JsonObject candidate &&
                          ReplayJson.GetStringOrEmpty(candidate, "role") == "tool" {
                        i += 1
                    }
                    let runLength = i - runStart
                    if runLength > 1 && lastCallOrder.Count > 0 {
                        let indexed = List[(int32, int32, JsonNode?)]()
                        for offset in 0 ... runLength {
                            let node = messages[runStart + offset]
                            var callRank = int32.MaxValue
                            if node is JsonObject toolObj {
                                let id = ReplayJson.GetStringOrEmpty(toolObj, "tool_call_id")
                                if lastCallOrder.TryGetValue(id, out let rank) {
                                    callRank = rank
                                }
                            }
                            indexed.Add((callRank, offset, node))
                        }
                        indexed.Sort((a, b) -> {
                            let byRank = a.Item1.CompareTo(b.Item1)
                            return if byRank != 0 { byRank } else { a.Item2.CompareTo(b.Item2) }
                        })
                        for offset in 0 ... runLength {
                            messages[runStart + offset] = indexed[offset].Item3
                        }
                    }
                    continue
                }
            }
            i += 1
        }
        let rebuilt = JsonArray()
        for item in messages {
            rebuilt.Add(item)
        }
        state.Messages = rebuilt
    }

    private func ReadCallOrder(assistantMsg JsonObject) Dictionary[string, int32] {
        let order = Dictionary[string, int32](StringComparer.Ordinal)
        if assistantMsg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
            for idx in 0 ... calls.Count {
                if calls[idx] is JsonObject callObj {
                    let id = ReplayJson.GetStringOrEmpty(callObj, "id")
                    if id.Length > 0 && !order.ContainsKey(id) {
                        order[id] = idx
                    }
                }
            }
        }
        return order
    }
}

internal class ToolCallIdNormalizationRule : IReplayNormalizationRule {
    public prop Id string -> "S2.21"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "tool-call-ids-sequential"
    public prop Order int32 -> 27

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "assistant" && msg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj {
                            let rawId = ReplayJson.GetStringOrEmpty(callObj, "id")
                            if rawId.Length > 0 {
                                let mappedId = state.MapToolCallId(rawId)
                                callObj["id"] = JsonValue.Create(mappedId)
                                let toolName = state.ExtractToolCallName(callObj)
                                state.RecordToolCallNames(mappedId, toolName)
                                if toolName == "task" {
                                    let configured = ExtractTaskConfiguredName(callObj)
                                    if configured.Length > 0 {
                                        state.TaskConfiguredNameByCallId[mappedId] = configured
                                    }
                                }
                            }
                        }
                    }
                } else if role == "tool" {
                    let rawId = ReplayJson.GetStringOrEmpty(msg, "tool_call_id")
                    if rawId.Length > 0 {
                        let mappedId = state.MapToolCallId(rawId)
                        msg["tool_call_id"] = JsonValue.Create(mappedId)
                    }
                }
            }
        }
    }

    private func ExtractTaskConfiguredName(callObj JsonObject) string {
        if callObj.TryGetPropertyValue("function", out let fnNode) && fnNode is JsonObject fnObj {
            let argsText = ReplayJson.GetStringOrEmpty(fnObj, "arguments")
            if argsText.Length > 0 && ReplayJson.TryParseJson(argsText, out let parsed) && parsed is JsonObject argsObj {
                return ReplayJson.GetStringOrEmpty(argsObj, "name").Trim()
            }
        }
        return ""
    }
}

internal class ToolCallArgumentsCompactRule : IReplayNormalizationRule {
    public prop Id string -> "S2.22"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "tool-call-arguments-compact"
    public prop Order int32 -> 28

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "assistant" {
                if msg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj &&
                           callObj.TryGetPropertyValue("function", out let fnNode) &&
                           fnNode is JsonObject fnObj {
                            if !fnObj.TryGetPropertyValue("arguments", out let argsNode) || argsNode == nil {
                                fnObj["arguments"] = JsonValue.Create("{}")
                                continue
                            }
                            if ReplayJson.TryGetString(argsNode, out let rawArgs) {
                                let trimmed = rawArgs.Trim()
                                if trimmed.Length == 0 {
                                    fnObj["arguments"] = JsonValue.Create("{}")
                                } else if ReplayJson.TryParseJson(trimmed, out let parsed) && parsed != nil {
                                    // Preserve original JSON property order per 19 §2.
                                    fnObj["arguments"] = JsonValue.Create(ReplayJson.WriteCompact(parsed))
                                } else {
                                    fnObj["arguments"] = JsonValue.Create(trimmed)
                                }
                            } else {
                                fnObj["arguments"] = JsonValue.Create(ReplayJson.WriteCompact(argsNode))
                            }
                        }
                    }
                }
            }
        }
    }
}

internal class AssistantReasoningIgnoreRule : IReplayNormalizationRule {
    public prop Id string -> "S2.23"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "assistant-reasoning-ignored"
    public prop Order int32 -> 29

    private let ignoredFields []string = []string{
        "reasoning_text", "reasoning_content", "reasoning_opaque", "reasoningBlocks",
        "reasoning", "thinking", "thinking_blocks", "reasoning_details",
        "providerId", "phase", "responses_message_status", "encrypted_content",
        "cache_control"
    }

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            // Runtime-only fields never reach the model, so they never decide a match on any message.
            if item is JsonObject message {
                for key in RuntimeMessageFields.Names {
                    let _ = message.Remove(key)
                }
            }
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "assistant" {
                for key in ignoredFields {
                    let _ = msg.Remove(key)
                }
                if msg.TryGetPropertyValue("content", out let content) && content is JsonArray blocks {
                    let filtered = JsonArray()
                    var removedThinking = false
                    for block in blocks {
                        if block is JsonObject blockObj {
                            let kind = ReplayJson.GetStringOrEmpty(blockObj, "type")
                            if kind == "thinking" || kind == "redacted_thinking" {
                                removedThinking = true
                                continue
                            }
                        }
                        filtered.Add(ReplayJson.Clone(block))
                    }
                    if removedThinking {
                        msg["content"] = filtered
                    }
                }
            }
        }
    }
}

internal class AssistantContentExactRule : IReplayNormalizationRule {
    public prop Id string -> "S2.24"
    public prop Section ReplayRuleSection -> ReplayRuleSection.MessageLevel
    public prop Name string -> "assistant-content-exact"
    public prop Order int32 -> 30

    public func Apply(state ReplayNormalizationState) {
        // Assistant visible content is compared verbatim; strip only runtime-only message annotations.
        for item in state.Messages {
            if item is JsonObject msg {
                let _ = msg.Remove("truncatorLatestUserPrompt")
                let _ = msg.Remove("cache_control")
            }
        }
    }
}
