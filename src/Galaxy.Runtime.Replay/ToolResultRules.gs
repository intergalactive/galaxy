package Galaxy.Runtime.Replay

import System
import System.Collections.Generic
import System.Text
import System.Text.Json.Nodes
import System.Text.RegularExpressions

internal class LargeOutputSpillPathRule : IReplayNormalizationRule {
    public prop Id string -> "S4.01"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-large-output-spill-path"
    public prop Order int32 -> 37

    private const spillMarker string = "-galaxy-tool-output-"

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(nil, text -> {
            if !text.Contains(spillMarker, StringComparison.Ordinal) {
                return text
            }
            let path = CatalogRecognizers.MatchLargeOutputPath(text)
            if !path.Success {
                return NormalizeSpillText(text, false, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory)
            }
            return NormalizeSpillText(text.Substring(0, path.Index), false, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory) +
                NormalizeSpillText(path.Value, true, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory) +
                NormalizeSpillText(text.Substring(path.Index + path.Length), false, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory)
        }, decodeNestedJson: true)
    }

    private func NormalizeSpillText(text string, knownPath bool, windowsPathFlavor bool, windowsWorkdir bool) string {
        if !text.Contains(spillMarker, StringComparison.Ordinal) {
            return text
        }
        let output = StringBuilder(text.Length)
        var cursor = 0
        while cursor < text.Length {
            let markerIdx = text.IndexOf(spillMarker, cursor, StringComparison.Ordinal)
            if markerIdx < 0 {
                let _ = output.Append(text, cursor, text.Length - cursor)
                break
            }
            var digitsStart = markerIdx
            while digitsStart > cursor && char.IsAsciiDigit(text[digitsStart - 1]) {
                digitsStart -= 1
            }
            if digitsStart == markerIdx ||
               (digitsStart > 0 && (char.IsAsciiLetterOrDigit(text[digitsStart - 1]) || text[digitsStart - 1] == '_')) {
                let _ = output.Append(text, cursor, markerIdx + spillMarker.Length - cursor)
                cursor = markerIdx + spillMarker.Length
                continue
            }
            let suffixStart = markerIdx + spillMarker.Length
            var endIdx = suffixStart
            while endIdx < text.Length && IsSuffixChar(text[endIdx]) {
                endIdx += 1
            }
            while endIdx > suffixStart && text[endIdx - 1] == '.' {
                endIdx -= 1
            }
            if endIdx == suffixStart {
                let _ = output.Append(text, cursor, suffixStart - cursor)
                cursor = suffixStart
                continue
            }
            if TryMatchTempDirAnchor(text, digitsStart, out let anchorIdx, out let hasBackslashSeparator) && anchorIdx >= cursor {
                let quote = ReplayPathTokens.QuoteBefore(text, 1)
                var pathStart = if knownPath {
                    if quote != '\0' && text.EndsWith(quote) { 1 } else { 0 }
                } else { ReplayPathTokens.FindPathStart(text, anchorIdx, endIdx, cursor, exactEnd: true) }
                if pathStart < cursor {
                    pathStart = cursor
                }
                if (pathStart > 0 && text[pathStart - 1] == '<') ||
                   (hasBackslashSeparator && !ReplayPathTokens.InferWindowsPathFlavor(
                       text.Substring(pathStart, digitsStart - pathStart), windowsPathFlavor, windowsWorkdir, hasBackslashSeparator)) {
                    let _ = output.Append(text, cursor, endIdx - cursor)
                    cursor = endIdx
                    continue
                }
                let _ = output.Append(text, cursor, pathStart - cursor)
                let _ = output.Append(ReplayPlaceholders.SpillFilePath)
                cursor = endIdx
            } else {
                let _ = output.Append(text, cursor, digitsStart - cursor)
                let _ = output.Append(ReplayPlaceholders.SpillFileName)
                cursor = endIdx
            }
        }
        return output.ToString()
    }

    private func IsSuffixChar(c char) bool -> char.IsAsciiLetterOrDigit(c) || c == '_' || c == '-' || c == '.'

    private func TryMatchTempDirAnchor(text string, digitsStart int32, out anchorIdx int32, out hasBackslashSeparator bool) bool {
        // Check for "[\\/]session-state[\\/]temp[\\/]" directly preceding digitsStart.
        hasBackslashSeparator = false
        if digitsStart < 20 {
            anchorIdx = -1
            return false
        }
        let sep3 = text[digitsStart - 1]
        if sep3 != '/' && sep3 != '\\' {
            anchorIdx = -1
            return false
        }
        let tempStart = digitsStart - 5
        if string.CompareOrdinal(text, tempStart, "temp", 0, 4) != 0 {
            anchorIdx = -1
            return false
        }
        let sep2 = text[tempStart - 1]
        if sep2 != '/' && sep2 != '\\' {
            anchorIdx = -1
            return false
        }
        let ssStart = tempStart - 14
        if ssStart < 1 || string.CompareOrdinal(text, ssStart, "session-state", 0, 13) != 0 {
            anchorIdx = -1
            return false
        }
        let sep1 = text[ssStart - 1]
        if sep1 != '/' && sep1 != '\\' {
            anchorIdx = -1
            return false
        }
        anchorIdx = ssStart - 1
        hasBackslashSeparator = sep1 == '\\' || sep2 == '\\' || sep3 == '\\'
        return true
    }
}

internal class InterruptedToolResultRule : IReplayNormalizationRule {
    public prop Id string -> "S4.02"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-interrupted-forms"
    public prop Order int32 -> 38

    public func Apply(state ReplayNormalizationState) {
        if state.IsNormalizedReplay {
            return
        }
        let canonical = CatalogRecognizers.InterruptedToolText()
        for msg in state.OriginalToolInterruptions {
            state.TransformMessageTextParts(msg, _ -> canonical, soleText: true)
        }
    }
}

internal class UnknownToolListSuffixRule : IReplayNormalizationRule {
    public prop Id string -> "S4.03"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-unknown-tool-list-stripped"
    public prop Order int32 -> 39

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(nil, text -> CatalogRecognizers.NormalizeUnknownToolError(text))
    }
}

internal class BackgroundAgentStartSentenceRule : IReplayNormalizationRule {
    public prop Id string -> "S4.04"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-background-agent-start-sentence"
    public prop Order int32 -> 40

    public func Apply(state ReplayNormalizationState) {
        if state.IsNormalizedReplay {
            return
        }
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                let (tool, rawTool) = state.ResolveToolNames(msg)
                if tool != "task" && rawTool != "task" {
                    continue
                }
                let callId = ReplayJson.GetStringOrEmpty(msg, "tool_call_id")
                let configuredName = if state.TaskConfiguredNameByCallId.TryGetValue(callId, out let cfg) { cfg } else { nil }
                state.TransformMessageTextParts(msg, text -> {
                    if CatalogRecognizers.TryNormalizeBackgroundStart(text,
                        rawId -> state.MapBackgroundAgentId(rawId, configuredName), out let normalized) {
                        return normalized
                    }
                    return text
                })
            }
        }
    }
}

internal class GhAuthRequiredHelpRule : IReplayNormalizationRule {
    public prop Id string -> "S4.05"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-gh-auth-required"
    public prop Order int32 -> 41

    private let actionsForm Regex = Regex(
        "(?:gh:\\s*)?To use GitHub CLI in a GitHub Actions workflow,\\s*set the GH_TOKEN environment variable\\.?(?:\\s*Example:\\s*env:\\s*GH_TOKEN:\\s*\\$\\{\\{\\s*github\\.token\\s*\\}\\})?",
        RegexOptions.CultureInvariant
    )
    private let localGetStartedForm Regex = Regex(
        "To get started with GitHub CLI,\\s*please run:\\s*gh auth login(?:\\r?\\nAlternatively,\\s*populate the GH_TOKEN environment variable with a GitHub API authentication token\\.)?",
        RegexOptions.CultureInvariant
    )
    private let localNotLoggedInForm Regex = Regex(
        "You are not logged into any GitHub hosts\\.\\s*(?:To log in,\\s*run:\\s*gh auth login|Run gh auth login to authenticate\\.)",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(nil, text -> {
            var result = actionsForm.Replace(text, m -> ReplayPlaceholders.GhAuthRequired)
            result = localGetStartedForm.Replace(result, m -> ReplayPlaceholders.GhAuthRequired)
            result = localNotLoggedInForm.Replace(result, m -> ReplayPlaceholders.GhAuthRequired)
            return result
        })
    }
}

internal class ClearedToolResultPathRule : IReplayNormalizationRule {
    public prop Id string -> "S4.06"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-cleared-result-path"
    public prop Order int32 -> 42

    private let clearedBlock Regex = Regex(
        "<cleared_tool_result\\b[^>]*>[\\s\\S]*?</cleared_tool_result>",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    )
    private const clearedMarker string = "cleared-results"

    public func Apply(state ReplayNormalizationState) {
        let sessionPattern = state.SessionDirectoryPattern
        let canonicalSession = state.CanonicalSessionDirectory
        let aliasedSession = ReplayJson.ReplaceDirectoryInText(canonicalSession, state.WorkingDirectoryPattern,
            state.CanonicalWorkingDirectory, ReplayPlaceholders.Workdir, state.WindowsWorkingDirectory)
        let aliasedPattern = if aliasedSession == canonicalSession ||
            !aliasedSession.StartsWith(ReplayPlaceholders.Workdir, StringComparison.Ordinal) { nil } else {
            let tail = Regex.Escape(aliasedSession.Substring(ReplayPlaceholders.Workdir.Length))
            Regex(ReplayPathTokens.leftBoundary + Regex.Escape(ReplayPlaceholders.Workdir) +
                (if state.WindowsSessionDirectory { "(?i:$tail)" } else { tail }), RegexOptions.CultureInvariant)
        }
        let normalizeFreeText Func[string, string] = text -> {
            let withSession = ReplayJson.ReplaceDirectoryInText(text, sessionPattern, canonicalSession, "/session-state",
                state.WindowsSessionDirectory)
            let withAlias = ReplayJson.ReplaceDirectoryInText(withSession, aliasedPattern, aliasedSession, "/session-state", false)
            return NormalizeClearedPathsLinear(withAlias, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory)
        }
        state.TransformToolTexts(nil, text -> {
            if !text.Contains("<cleared_tool_result", StringComparison.Ordinal) {
                return text
            }
            return clearedBlock.Replace(text, block -> {
                let inner = block.Value
                let path = CatalogRecognizers.MatchClearedOutputPath(inner)
                if !path.Success {
                    return normalizeFreeText(inner)
                }
                let normalizedPath = TryReplaceSessionInPath(path.Value, sessionPattern, state.WindowsSessionDirectory) ??
                    TryReplaceSessionInPath(path.Value, aliasedPattern, state.WindowsSessionDirectory) ??
                    NormalizeClearedPathsLinear(path.Value, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory, knownPath: true)
                return normalizeFreeText(inner.Substring(0, path.Index)) + normalizedPath +
                    normalizeFreeText(inner.Substring(path.Index + path.Length))
            })
        }, decodeNestedJson: true)
    }

    private func TryReplaceSessionInPath(path string, pattern Regex?, windows bool) string? {
        if pattern == nil {
            return nil
        }
        let quote = ReplayPathTokens.QuoteBefore(path, 1)
        let quoted = quote != '\0' && path.EndsWith(quote)
        let start = if quoted { 1 } else { 0 }
        let end = if quoted { path.Length - 1 } else { path.Length }
        let match = pattern.Match(path, start)
        let tailStart = match.Index + match.Length
        if !match.Success || match.Index != start || tailStart > end ||
           (tailStart < end && !ReplayPathTokens.IsSeparator(path[tailStart], windows) &&
            !ReplayPathTokens.IsSeparator(path[tailStart - 1], windows)) {
            return nil
        }
        let tail = path.Substring(tailStart, end - tailStart)
        let normalizedTail = if windows { tail.Replace('\\', '/') } else { tail }
        let separator = if normalizedTail.Length > 0 && !normalizedTail.StartsWith('/') { "/" } else { "" }
        return path.Substring(0, start) + "/session-state" + separator + normalizedTail + path.Substring(end)
    }

    private func NormalizeClearedPathsLinear(text string, windowsPathFlavor bool, windowsWorkdir bool, knownPath bool = false) string {
        if !text.Contains(clearedMarker, StringComparison.Ordinal) {
            return text
        }
        let output = StringBuilder(text.Length)
        var cursor = 0
        while cursor < text.Length {
            let markerIdx = text.IndexOf(clearedMarker, cursor, StringComparison.Ordinal)
            if markerIdx < 0 {
                let _ = output.Append(text, cursor, text.Length - cursor)
                break
            }
            let afterMarker = markerIdx + clearedMarker.Length
            if markerIdx < 1 || afterMarker >= text.Length ||
               (text[markerIdx - 1] != '/' && text[markerIdx - 1] != '\\') ||
               (text[afterMarker] != '/' && text[afterMarker] != '\\') {
                let _ = output.Append(text, cursor, afterMarker - cursor)
                cursor = afterMarker
                continue
            }
            // Scan backward over "<sep>session-state<sep><sessionId><sep>" before cleared-results.
            let idEnd = markerIdx - 1
            var idStart = idEnd
            while idStart > cursor && !ReplayPathTokens.IsSeparator(text[idStart - 1], true) && !ReplayPathTokens.IsHardDelimiter(text[idStart - 1]) {
                idStart -= 1
            }
            if idStart == idEnd || idStart < 15 ||
               (text[idStart - 1] != '/' && text[idStart - 1] != '\\') ||
               string.CompareOrdinal(text, idStart - 14, "session-state", 0, 13) != 0 ||
               (text[idStart - 15] != '/' && text[idStart - 15] != '\\') {
                let _ = output.Append(text, cursor, afterMarker - cursor)
                cursor = afterMarker
                continue
            }
            let anchorIdx = idStart - 15
            let quote = ReplayPathTokens.QuoteBefore(text, 1)
            let quotedSlot = knownPath && quote != '\0' && text.EndsWith(quote)
            var pathStart = if knownPath {
                if quotedSlot { 1 } else { 0 }
            } else { ReplayPathTokens.FindPathStart(text, anchorIdx, afterMarker + 1, cursor) }
            if pathStart < cursor {
                pathStart = cursor
            }
            if pathStart > 0 && text[pathStart - 1] == '<' {
                let _ = output.Append(text, cursor, afterMarker - cursor)
                cursor = afterMarker
                continue
            }
            let fileEnd = if knownPath {
                if quotedSlot { text.Length - 1 } else { text.Length }
            } else { ReplayPathTokens.ScanEnd(text, pathStart, afterMarker + 1) }
            if knownPath && fileEnd <= afterMarker + 1 {
                let _ = output.Append(text, cursor, afterMarker + 1 - cursor)
                cursor = afterMarker + 1
                continue
            }
            let prefix = text.Substring(pathStart, afterMarker + 1 - pathStart)
            let hasBackslashSeparator = text[anchorIdx] == '\\' || text[idStart - 1] == '\\' ||
                text[idEnd] == '\\' || text[afterMarker] == '\\'
            let windows = ReplayPathTokens.InferWindowsPathFlavor(prefix, windowsPathFlavor, windowsWorkdir, hasBackslashSeparator)
            if !windows && hasBackslashSeparator {
                let _ = output.Append(text, cursor, afterMarker + 1 - cursor)
                cursor = afterMarker + 1
                continue
            }
            let rawFileName = text.Substring(afterMarker + 1, fileEnd - (afterMarker + 1))
            let fileName = if windows { rawFileName.Replace('\\', '/') } else { rawFileName }
            let _ = output.Append(text, cursor, pathStart - cursor)
            let _ = output.Append(ReplayPlaceholders.ClearedResultsPath).Append(fileName)
            cursor = fileEnd
        }
        return output.ToString()
    }
}

internal class ShellExitCodeMarkerRule : IReplayNormalizationRule {
    public prop Id string -> "S4.07"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "shell-completed-exit-code"
    public prop Order int32 -> 43

    private let exitMarker Regex = Regex(
        "<shellId:\\s*[^\\s>]+\\s+completed with exit code\\s+(-?[0-9]+)>",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(ReplayPlaceholders.Shell, text ->
            exitMarker.Replace(text, m -> "<exited with exit code ${m.Groups[1].Value}>"))
    }
}

internal class ShellBackgroundStartedMarkerRule : IReplayNormalizationRule {
    public prop Id string -> "S4.08"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "shell-background-started"
    public prop Order int32 -> 44

    private let startedMarker Regex = Regex(
        "<command started in background with shellId:\\s*[0-9]+>",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(ReplayPlaceholders.Shell, text ->
            startedMarker.Replace(text, m -> "<command started in background with shellId: " + ReplayPlaceholders.ShellId + ">"))
    }
}

internal class ShellOversizedOutputRule : IReplayNormalizationRule {
    public prop Id string -> "S4.09"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "shell-oversized-output"
    public prop Order int32 -> 45

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(ReplayPlaceholders.Shell, text -> {
            if CatalogRecognizers.IsLargeOutputSpill(text, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory) {
                return ReplayPlaceholders.ShellLargeOutputConfigResult
            }
            return text
        })
    }
}

internal class ReadShellOversizedOutputRule : IReplayNormalizationRule {
    public prop Id string -> "S4.10"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "read-shell-oversized-output"
    public prop Order int32 -> 46

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(ReplayPlaceholders.ReadShell, text -> {
            if CatalogRecognizers.IsLargeOutputSpill(text, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory) {
                return ReplayPlaceholders.AsyncLargeShellResult
            }
            return text
        })
    }
}

internal shared class ReadAgentStatusHeader {
    private const idPrefix string = "agent_id: "
    private const typeDelimiter string = ", agent_type: "
    // The free-text description precedes the final ordered counter fields and may itself contain field-like text.
    private let statusFields Regex = Regex(
        "\\A(?<type>[^,\\r\\n]+), status: (?<status>idle|completed|running|failed|cancelled)" +
        "(?<description>, description: [^\\r\\n]*), elapsed: [0-9]+(?:\\.[0-9]+)?s, total_turns: [0-9]+" +
        "(?:, model: (?<model>[^,\\s\"']+))?(?<running>(?:, current_intent: \"(?:[^\"\\\\]|\\\\.)*\")?(?:, tool_calls_completed: [0-9]+)?)" +
        "(?<duration>, duration: [0-9]+(?:\\.[0-9]+)?s)?" +
        "(?<suffix>(?:[ .(][^\"\\r\\n]*)?)\\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    )

    internal func MatchFields(header string, out fieldParses int32) (string, string, Match?) {
        fieldParses = 0
        let start = if header.StartsWith('\ufeff') { 1 } else { 0 }
        let line = header.Substring(start)
        let heading = CatalogRecognizers.MatchReadAgentStatusHeading(line)
        if !heading.Success || line.Length - heading.Length < idPrefix.Length ||
           string.CompareOrdinal(line, heading.Length, idPrefix, 0, idPrefix.Length) != 0 {
            return ("", "", nil)
        }
        let idStart = heading.Length + idPrefix.Length
        let delimiter = line.IndexOf(typeDelimiter, idStart, StringComparison.Ordinal)
        if delimiter <= idStart {
            return ("", "", nil)
        }
        let id = line.Substring(idStart, delimiter - idStart)
        if string.IsNullOrWhiteSpace(id) || id.Contains('\r') || id.Contains('\n') {
            return ("", "", nil)
        }
        fieldParses = 1
        let fields = statusFields.Match(line.Substring(delimiter + typeDelimiter.Length))
        return (header.Substring(0, start + heading.Length), id, fields)
    }

    internal func FirstLineLength(text string) int32 {
        let newline = text.IndexOf('\n')
        let end = if newline >= 0 { newline } else { text.Length }
        return if end > 0 && text[end - 1] == '\r' { end - 1 } else { end }
    }

    internal func IdFromResult(text string) string? {
        let lineLength = FirstLineLength(text)
        let (_, id, fields) = MatchFields(text.Substring(0, lineLength), out _)
        return if fields != nil && fields.Success && !string.IsNullOrWhiteSpace(fields.Groups["type"].Value) &&
            !MessageBlockHelper.IntersectsMemory(MessageBlockHelper.MemoryRanges(text), 0, lineLength) {
            id.Trim()
        } else { nil }
    }
}

internal class ReadAgentStatusCanonicalizationRule : IReplayNormalizationRule {
    public prop Id string -> "S4.11"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "read-agent-canonical-status"
    public prop Order int32 -> 47

    private let turnSeparator Regex = Regex("(?m)^\\[Turn [0-9]+\\](?:\\r?\\n|\\z)", RegexOptions.CultureInvariant)

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                let (normalizedName, rawName) = state.ResolveToolNames(msg)
                if normalizedName == "read_agent" || rawName == "read_agent" {
                    state.TransformReadAgentHeader(msg, text -> NormalizeReadAgentOutput(text, state))
                }
            }
        }
    }

    private func NormalizeReadAgentOutput(text string, state ReplayNormalizationState) string {
        let lineLength = ReadAgentStatusHeader.FirstLineLength(text)
        let header = text.Substring(0, lineLength)
        let body = text.Substring(lineLength)
        let (heading, id, fields) = ReadAgentStatusHeader.MatchFields(header, out _)
        if fields == nil || !fields.Success {
            return text
        }
        let memories = MessageBlockHelper.MemoryRanges(text)
        if MessageBlockHelper.IntersectsMemory(memories, 0, lineLength) {
            return text
        }
        let status = fields.Groups["status"].Value
        let bom = if heading.StartsWith('\ufeff') { "\ufeff" } else { "" }
        let model = fields.Groups["model"]
        // A terminal period immediately after a model belongs to the catalog sentence, not the model name.
        let suffix = if model.Success && model.Length > 1 && model.Index + model.Length == fields.Length && model.Value.EndsWith('.') {
            "."
        } else { fields.Groups["suffix"].Value }
        let normalizedHeader = bom + CatalogRecognizers.NormalizeReadAgentStatusHeading(heading.Substring(bom.Length)) +
            "agent_id: " + state.ResolveReadAgentId(id) +
            ", agent_type: " + fields.Groups["type"].Value + ", status: " +
            (if status == "idle" { "completed" } else { status }) +
            fields.Groups["description"].Value + ", elapsed: 0s, total_turns: 0" +
            fields.Groups["running"].Value + (if fields.Groups["duration"].Success { ", duration: 0s" } else { "" }) +
            CatalogRecognizers.NormalizeReadAgentStatusSuffix(suffix)
        let normalizedBody = turnSeparator.Replace(body, match ->
            if MessageBlockHelper.IntersectsMemory(memories, lineLength + match.Index, lineLength + match.Index + match.Length) {
                match.Value
            } else { "" })
        return (normalizedHeader + normalizedBody).Trim()
    }
}

internal class TestFixtureToolOutputRule : IReplayNormalizationRule {
    public prop Id string -> "S4.12"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "test-fixture-tool-outputs"
    public prop Order int32 -> 48

    private let largeOutputToolName Regex = Regex(
        "^(?:test_|get_|generate_)?large_output(?:_config|_tool)?$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    )
    private let invalidMcpImageToolName Regex = Regex(
        "^(?:test_|get_)?(?:invalid_mcp_image|mcp_invalid_image|invalid_image)$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                let (normalizedTool, rawTool) = state.ResolveToolNames(msg)
                let tool = normalizedTool ?? rawTool ?? ""
                if largeOutputToolName.IsMatch(tool) {
                    state.TransformMessageTextParts(msg, text ->
                        if CatalogRecognizers.IsLargeOutputSpill(text, state.Options.WindowsPathFlavor, state.WindowsWorkingDirectory) {
                            ReplayPlaceholders.LargeOutputConfigResult
                        } else { text })
                } else if invalidMcpImageToolName.IsMatch(tool) {
                    state.TransformMessageTextParts(msg, text ->
                        if text == "Invalid MCP image payload" { ReplayPlaceholders.InvalidMcpImageResult } else { text },
                        soleText: true)
                }
            }
        }
    }
}

internal class PerTestExtraNormalizersRule : IReplayNormalizationRule {
    public prop Id string -> "S4.13"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "per-test-extra-normalizers"
    public prop Order int32 -> 49

    public func Apply(state ReplayNormalizationState) {
        if state.Options.ExtraToolNormalizers.Count == 0 {
            return
        }
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                let (normalizedTool, rawTool) = state.ResolveToolNames(msg)
                for extra in state.Options.ExtraToolNormalizers {
                    if !extra.MatchesTool(normalizedTool, rawTool) {
                        continue
                    }
                    if extra.DecodeJsonStringValues {
                        state.TransformMessageTextParts(msg, text -> extra.Apply(text))
                    } else if msg.TryGetPropertyValue("content", out let content) && content != nil {
                        if ReplayJson.TryGetString(content, out let text) {
                            let updated = extra.Apply(text)
                            if updated != text {
                                msg["content"] = JsonValue.Create(updated)
                            }
                        } else {
                            let json = ReplayJson.WriteCompact(content)
                            let updated = extra.Apply(json)
                            if updated != json {
                                msg["content"] = if ReplayJson.TryParseJsonContainer(updated, out let parsed) { parsed } else {
                                    JsonValue.Create(updated)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
