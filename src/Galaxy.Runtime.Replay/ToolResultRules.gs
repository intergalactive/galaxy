package Galaxy.Runtime.Replay

import System
import System.Collections.Generic
import System.Text.Json.Nodes
import System.Text.RegularExpressions

internal class LargeOutputSpillPathRule : IReplayNormalizationRule {
    public prop Id string -> "S4.01"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-large-output-spill-path"
    public prop Order int32 -> 37

    private let spillPath Regex = Regex(
        "(?:[A-Za-z]:)?(?:\\$\\{workdir\\}|[^\\s\"'`<>()\\[\\]{},;])*[\\\\/]session-state[\\\\/]temp[\\\\/][0-9]+-galaxy-tool-output-[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*",
        RegexOptions.CultureInvariant
    )
    private let spillName Regex = Regex(
        "\\b[0-9]+-galaxy-tool-output-[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts(nil, text -> {
            var result = spillPath.Replace(text, m -> ReplayPlaceholders.SpillFilePath)
            result = spillName.Replace(result, m -> ReplayPlaceholders.SpillFileName)
            return result
        })
    }
}

internal class InterruptedToolResultRule : IReplayNormalizationRule {
    public prop Id string -> "S4.02"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "tool-interrupted-forms"
    public prop Order int32 -> 38

    private let sessionAborted Regex = Regex(
        "^(?:(?:error:\\s*)?(?:the\\s+)?(?:session|request|operation)\\s+(?:was\\s+)?aborted\\.?)$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    )
    private let failedDueToAbort Regex = Regex(
        "^(?:<error>)?failed to execute\\b[\\s\\S]*?\\bdue to error:[\\s\\S]*?\\bsession aborted\\.?(?:</error>)?$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    )
    private let shellReconfiguring Regex = Regex(
        "^(?:error:\\s*)?[^\\r\\n]{0,120}\\b(?:shell\\s+context\\b[^\\r\\n]{0,80}\\breconfigur(?:ing|ed)|reconfigur(?:ing|ed)\\b[^\\r\\n]{0,80}\\bshell\\s+context)\\b[^\\r\\n]{0,120}$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    )
    private let unknownAttachedShell Regex = Regex(
        "^(?:error:\\s*)?(?:shellid:\\s*\\S+\\s+not\\s+found(?:\\s+or\\s+was\\s+never\\s+created\\.?(?:\\s+please\\s+supply\\s+a\\s+valid\\s+shell\\s+id\\.?)?)?|(?:unknown|invalid)\\s+(?:attached[- ])?shell\\s+(?:handle|id)\\b[^\\r\\n]{0,120}|no\\s+(?:attached[- ])?shell\\s+(?:handle|session)\\s+(?:found\\s+)?(?:for|with)\\b[^\\r\\n]{0,120})$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        let canonical = CatalogRecognizers.InterruptedToolText()
        state.TransformToolTexts(nil, text -> {
            let trimmed = text.Trim()
            if trimmed == canonical ||
               sessionAborted.IsMatch(trimmed) ||
               failedDueToAbort.IsMatch(trimmed) ||
               shellReconfiguring.IsMatch(trimmed) ||
               unknownAttachedShell.IsMatch(trimmed) {
                return canonical
            }
            return text
        })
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

    private let startSentence Regex = Regex(
        "^(?<lead>Agent started in background with agent_id:\\s*)(?<id>[^\\s.]+)(?<close>\\.\\s+You'll be notified when it completes\\.[^\\r\\n]*?until notified\\.)[\\s\\S]*$",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                if msg.TryGetPropertyValue("content", out let content) && ReplayJson.TryGetString(content, out let text) {
                    let match = startSentence.Match(text)
                    if !match.Success {
                        continue
                    }
                    let rawId = match.Groups["id"].Value
                    let callId = ReplayJson.GetStringOrEmpty(msg, "tool_call_id")
                    let configuredName = if state.TaskConfiguredNameByCallId.TryGetValue(callId, out let cfg) { cfg } else { nil }
                    let stableId = if state.IsAllocatedAgentName(rawId) {
                        rawId
                    } else {
                        state.MapBackgroundAgentId(rawId, configuredName)
                    }
                    let updated = match.Groups["lead"].Value + stableId + match.Groups["close"].Value
                    if updated != text {
                        msg["content"] = JsonValue.Create(updated)
                    }
                }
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
        RegexOptions.CultureInvariant
    )
    private let sessionStateClearedPath Regex = Regex(
        "(?:[A-Za-z]:)?(?:\\$\\{workdir\\}|[^\\s\"'`<>()\\[\\]{},;])*[\\\\/]session-state[\\\\/][^\\\\/\\s;<>]+[\\\\/]cleared-results[\\\\/](?<file>[^\\s;<>\"']+)",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        let sessionPattern = state.SessionDirectoryPattern
        state.TransformToolTexts(nil, text -> {
            if !text.Contains("<cleared_tool_result", StringComparison.Ordinal) {
                return text
            }
            return clearedBlock.Replace(text, block -> {
                var inner = block.Value
                if sessionPattern != nil {
                    inner = ReplayJson.ReplaceDirectoryInText(inner, sessionPattern, "/session-state")
                }
                inner = sessionStateClearedPath.Replace(inner, m ->
                    "/session-state/cleared-results/" + m.Groups["file"].Value.Replace('\\', '/'))
                return inner
            })
        })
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
            if CatalogRecognizers.IsLargeOutputSpill(text) {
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
            if CatalogRecognizers.IsLargeOutputSpill(text) {
                return ReplayPlaceholders.AsyncLargeShellResult
            }
            return text
        })
    }
}

internal class ReadAgentStatusCanonicalizationRule : IReplayNormalizationRule {
    public prop Id string -> "S4.11"
    public prop Section ReplayRuleSection -> ReplayRuleSection.ToolResults
    public prop Name string -> "read-agent-canonical-status"
    public prop Order int32 -> 47

    private let idleHeading Regex = Regex("^Agent is idle \\(waiting for messages\\)\\.", RegexOptions.CultureInvariant)
    private let idleStatus Regex = Regex("\\bstatus:\\s*idle\\b", RegexOptions.CultureInvariant)
    private let modelSegment Regex = Regex(",\\s*model:\\s*[^,\\r\\n]+|\\bmodel:\\s*[^,\\r\\n]+(?:,\\s*)?", RegexOptions.CultureInvariant)
    private let totalTurns Regex = Regex("\\btotal_turns:\\s*[0-9]+", RegexOptions.CultureInvariant)
    private let elapsed Regex = Regex("\\belapsed:\\s*[0-9]+(?:\\.[0-9]+)?s", RegexOptions.CultureInvariant)
    private let duration Regex = Regex("\\bduration:\\s*[0-9]+(?:\\.[0-9]+)?s", RegexOptions.CultureInvariant)
    private let turnSeparator Regex = Regex("(?m)^\\[Turn [0-9]+\\]\\r?\\n?", RegexOptions.CultureInvariant)

    public func Apply(state ReplayNormalizationState) {
        state.TransformToolTexts("read_agent", text -> {
            var result = idleHeading.Replace(text, "Agent completed.")
            result = idleStatus.Replace(result, "status: completed")
            result = modelSegment.Replace(result, "")
            result = totalTurns.Replace(result, "total_turns: 0")
            result = elapsed.Replace(result, "elapsed: 0s")
            result = duration.Replace(result, "duration: 0s")
            result = turnSeparator.Replace(result, "")
            return result.Trim()
        })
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
    private let invalidMcpImageContent Regex = Regex(
        "(?i)\\b(?:invalid\\s+mcp\\s+image|invalid\\s+image\\s+data\\s+from\\s+mcp|failed\\s+to\\s+(?:decode|process|parse)\\s+mcp\\s+image)\\b",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" {
                if !msg.TryGetPropertyValue("content", out let content) || !ReplayJson.TryGetString(content, out let text) {
                    continue
                }
                let (normalizedTool, rawTool) = state.ResolveToolNames(msg)
                let tool = normalizedTool ?? rawTool ?? ""
                if largeOutputToolName.IsMatch(tool) && CatalogRecognizers.IsLargeOutputSpill(text) {
                    msg["content"] = JsonValue.Create(ReplayPlaceholders.LargeOutputConfigResult)
                } else if invalidMcpImageToolName.IsMatch(tool) || invalidMcpImageContent.IsMatch(text) {
                    msg["content"] = JsonValue.Create(ReplayPlaceholders.InvalidMcpImageResult)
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
                if !msg.TryGetPropertyValue("content", out let content) || !ReplayJson.TryGetString(content, out let text) {
                    continue
                }
                let (normalizedTool, rawTool) = state.ResolveToolNames(msg)
                var current = text
                for extra in state.Options.ExtraToolNormalizers {
                    if extra.MatchesTool(normalizedTool, rawTool) {
                        current = extra.Apply(current)
                    }
                }
                if current != text {
                    msg["content"] = JsonValue.Create(current)
                }
            }
        }
    }
}
