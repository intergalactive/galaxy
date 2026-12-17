package Galaxy.Runtime.Replay

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json.Nodes
import System.Text.RegularExpressions

internal class WorkingDirectoryNormalizationRule : IReplayNormalizationRule {
    public prop Id string -> "S3.01"
    public prop Section ReplayRuleSection -> ReplayRuleSection.EnvironmentValues
    public prop Name string -> "working-directory-normalization"
    public prop Order int32 -> 31

    private let deferredPathArgKeys HashSet[string] = HashSet[string](
        []string{"path", "paths", "file_path", "filePath", "cwd", "directory"},
        StringComparer.Ordinal
    )

    public func Apply(state ReplayNormalizationState) {
        if state.WorkingDirectoryPattern == nil {
            return
        }
        let pattern = state.WorkingDirectoryPattern
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "system" {
                    continue
                }
                if msg.TryGetPropertyValue("content", out let content) && ReplayJson.TryGetString(content, out let text) {
                    let updated = ReplaceWorkdirText(text, pattern)
                    if updated != text {
                        msg["content"] = JsonValue.Create(updated)
                    }
                }
                if role == "assistant" && msg.TryGetPropertyValue("tool_calls", out let callsNode) && callsNode is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj {
                            if callObj.TryGetPropertyValue("function", out let fnNode) && fnNode is JsonObject fnObj {
                                let toolName = ReplayJson.GetStringOrEmpty(fnObj, "name")
                                if toolName == "apply_patch" {
                                    continue
                                }
                                let argsText = ReplayJson.GetStringOrEmpty(fnObj, "arguments")
                                if argsText.Length > 0 && ReplayJson.TryParseJson(argsText, out let parsed) && parsed is JsonObject argsObj {
                                    if NormalizeNonPathArgs(argsObj, pattern) {
                                        fnObj["arguments"] = JsonValue.Create(ReplayJson.WriteCompact(argsObj))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func ReplaceWorkdirText(text string, pattern Regex) string {
        if ReplayJson.TryParseJsonContainer(text, out let parsed) && parsed != nil {
            if ReplayJson.TransformStringsInJson(parsed, s -> ReplayJson.ReplaceDirectoryInText(s, pattern, ReplayPlaceholders.Workdir)) {
                return ReplayJson.WriteSortedCompact(parsed)
            }
            return text
        }
        return ReplayJson.ReplaceDirectoryInText(text, pattern, ReplayPlaceholders.Workdir)
    }

    private func NormalizeNonPathArgs(obj JsonObject, pattern Regex) bool {
        var changed = false
        let keys = List[string]()
        for pair in obj {
            keys.Add(pair.Key)
        }
        for key in keys {
            if deferredPathArgKeys.Contains(key) {
                continue
            }
            let current = obj[key]
            if ReplayJson.TryGetString(current, out let str) {
                let updated = ReplayJson.ReplaceDirectoryInText(str, pattern, ReplayPlaceholders.Workdir)
                if updated != str {
                    obj[key] = JsonValue.Create(updated)
                    changed = true
                }
            } else if current is JsonObject nestedObj {
                if NormalizeNonPathArgs(nestedObj, pattern) {
                    changed = true
                }
            } else if current is JsonArray nestedArr {
                for idx in 0 ... nestedArr.Count {
                    if ReplayJson.TryGetString(nestedArr[idx], out let elem) {
                        let updated = ReplayJson.ReplaceDirectoryInText(elem, pattern, ReplayPlaceholders.Workdir)
                        if updated != elem {
                            nestedArr[idx] = JsonValue.Create(updated)
                            changed = true
                        }
                    } else if nestedArr[idx] is JsonObject elemObj {
                        if NormalizeNonPathArgs(elemObj, pattern) {
                            changed = true
                        }
                    }
                }
            }
        }
        return changed
    }
}

internal class RelativeWindowsPathRule : IReplayNormalizationRule {
    public prop Id string -> "S3.02"
    public prop Section ReplayRuleSection -> ReplayRuleSection.EnvironmentValues
    public prop Name string -> "relative-windows-paths"
    public prop Order int32 -> 32

    // Match relative Windows path tokens while avoiding single escape sequences like \n or \t.
    private let multiSegmentPath Regex = Regex(
        "(?<![A-Za-z0-9_:\\\\])(?:\\.{1,2}|[A-Za-z0-9_.-]+)(?:\\\\[A-Za-z0-9_.-]+){2,}",
        RegexOptions.CultureInvariant
    )
    private let dotRelativePath Regex = Regex(
        "(?<![A-Za-z0-9_:\\\\])\\.{1,2}\\\\[A-Za-z0-9_.-]+(?:\\\\[A-Za-z0-9_.-]+)*",
        RegexOptions.CultureInvariant
    )
    private let singleSlashWithExtension Regex = Regex(
        "(?<![A-Za-z0-9_:\\\\])[A-Za-z0-9_.-]+\\\\[A-Za-z0-9_-]+\\.[A-Za-z0-9_]+",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "system" {
                    continue
                }
                if msg.TryGetPropertyValue("content", out let content) && ReplayJson.TryGetString(content, out let text) {
                    let updated = NormalizeText(text)
                    if updated != text {
                        msg["content"] = JsonValue.Create(updated)
                    }
                }
            }
        }
    }

    private func NormalizeText(text string) string {
        if !text.Contains('\\') {
            return text
        }
        if ReplayJson.TryParseJsonContainer(text, out let parsed) && parsed != nil {
            if ReplayJson.TransformStringsInJson(parsed, s -> ReplaceRelativePaths(s)) {
                return ReplayJson.WriteSortedCompact(parsed)
            }
            return text
        }
        return ReplaceRelativePaths(text)
    }

    private func ReplaceRelativePaths(text string) string {
        if !text.Contains('\\') {
            return text
        }
        var result = multiSegmentPath.Replace(text, m -> m.Value.Replace('\\', '/'))
        result = dotRelativePath.Replace(result, m -> m.Value.Replace('\\', '/'))
        result = singleSlashWithExtension.Replace(result, m -> m.Value.Replace('\\', '/'))
        return result
    }
}

internal class ShellToolNameRule : IReplayNormalizationRule {
    public prop Id string -> "S3.03"
    public prop Section ReplayRuleSection -> ReplayRuleSection.EnvironmentValues
    public prop Name string -> "shell-tool-name"
    public prop Order int32 -> 33

    private let xmlToolAttr Regex = Regex("(\\btool=\")(?:bash|powershell)(\")", RegexOptions.CultureInvariant)
    private let singleQuotedTool Regex = Regex("(\\bTool ')(?:bash|powershell)(')", RegexOptions.CultureInvariant)
    private let doubleQuotedTool Regex = Regex("(\\bTool \")(?:bash|powershell)(\")", RegexOptions.CultureInvariant)
    private let backtickedTool Regex = Regex("(`)(?:bash|powershell)(` tool\\b)", RegexOptions.CultureInvariant)

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "assistant" && msg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj {
                            let callId = ReplayJson.GetStringOrEmpty(callObj, "id")
                            if callObj.TryGetPropertyValue("function", out let fnNode) && fnNode is JsonObject fnObj {
                                let name = ReplayJson.GetStringOrEmpty(fnObj, "name")
                                if name == "bash" || name == "powershell" {
                                    fnObj["name"] = JsonValue.Create(ReplayPlaceholders.Shell)
                                    state.UpdateToolCallNormalizedName(callId, ReplayPlaceholders.Shell)
                                }
                            }
                            if callObj.TryGetPropertyValue("custom", out let customNode) && customNode is JsonObject customObj {
                                let name = ReplayJson.GetStringOrEmpty(customObj, "name")
                                if name == "bash" || name == "powershell" {
                                    customObj["name"] = JsonValue.Create(ReplayPlaceholders.Shell)
                                    state.UpdateToolCallNormalizedName(callId, ReplayPlaceholders.Shell)
                                }
                            }
                        }
                    }
                } else if role == "tool" {
                    let name = ReplayJson.GetStringOrEmpty(msg, "name")
                    if name == "bash" || name == "powershell" {
                        msg["name"] = JsonValue.Create(ReplayPlaceholders.Shell)
                    }
                }
                if role != "system" && msg.TryGetPropertyValue("content", out let content) &&
                   ReplayJson.TryGetString(content, out let text) {
                    var updated = xmlToolAttr.Replace(text, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                    updated = singleQuotedTool.Replace(updated, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                    updated = doubleQuotedTool.Replace(updated, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                    updated = backtickedTool.Replace(updated, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                    if updated != text {
                        msg["content"] = JsonValue.Create(updated)
                    }
                }
            }
        }
    }
}

internal class ReadShellToolNameRule : IReplayNormalizationRule {
    public prop Id string -> "S3.04"
    public prop Section ReplayRuleSection -> ReplayRuleSection.EnvironmentValues
    public prop Name string -> "read-shell-tool-name"
    public prop Order int32 -> 34

    private let readShellWord Regex = Regex("\\b(?:read_bash|read_powershell)\\b", RegexOptions.CultureInvariant)

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "assistant" && msg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj {
                            let callId = ReplayJson.GetStringOrEmpty(callObj, "id")
                            if callObj.TryGetPropertyValue("function", out let fnNode) && fnNode is JsonObject fnObj {
                                let name = ReplayJson.GetStringOrEmpty(fnObj, "name")
                                if name == "read_bash" || name == "read_powershell" {
                                    fnObj["name"] = JsonValue.Create(ReplayPlaceholders.ReadShell)
                                    state.UpdateToolCallNormalizedName(callId, ReplayPlaceholders.ReadShell)
                                }
                            }
                            if callObj.TryGetPropertyValue("custom", out let customNode) && customNode is JsonObject customObj {
                                let name = ReplayJson.GetStringOrEmpty(customObj, "name")
                                if name == "read_bash" || name == "read_powershell" {
                                    customObj["name"] = JsonValue.Create(ReplayPlaceholders.ReadShell)
                                    state.UpdateToolCallNormalizedName(callId, ReplayPlaceholders.ReadShell)
                                }
                            }
                        }
                    }
                } else if role == "tool" {
                    let name = ReplayJson.GetStringOrEmpty(msg, "name")
                    if name == "read_bash" || name == "read_powershell" {
                        msg["name"] = JsonValue.Create(ReplayPlaceholders.ReadShell)
                    }
                }
                if role != "system" && msg.TryGetPropertyValue("content", out let content) &&
                   ReplayJson.TryGetString(content, out let text) {
                    let updated = readShellWord.Replace(text, m -> ReplayPlaceholders.ReadShell)
                    if updated != text {
                        msg["content"] = JsonValue.Create(updated)
                    }
                }
            }
        }
    }
}

internal class BackgroundAgentIdRule : IReplayNormalizationRule {
    public prop Id string -> "S3.05"
    public prop Section ReplayRuleSection -> ReplayRuleSection.EnvironmentValues
    public prop Name string -> "background-agent-ids"
    public prop Order int32 -> 35

    private let agentIdToken Regex = Regex("\\bagent_id:\\s*([^\\s,).\"']+)", RegexOptions.CultureInvariant)
    private let quotedAgentId Regex = Regex("\\bagent_id\\s+\"([^\"]+)\"", RegexOptions.CultureInvariant)

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "assistant" && msg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj &&
                           callObj.TryGetPropertyValue("function", out let fnNode) &&
                           fnNode is JsonObject fnObj {
                            let name = ReplayJson.GetStringOrEmpty(fnObj, "name")
                            let callId = ReplayJson.GetStringOrEmpty(callObj, "id")
                            if name == "task" && callId.Length > 0 && !state.TaskConfiguredNameByCallId.ContainsKey(callId) {
                                let argsText = ReplayJson.GetStringOrEmpty(fnObj, "arguments")
                                if argsText.Length > 0 && ReplayJson.TryParseJson(argsText, out let parsed) && parsed is JsonObject argsObj {
                                    let configured = ReplayJson.GetStringOrEmpty(argsObj, "name").Trim()
                                    if configured.Length > 0 {
                                        state.TaskConfiguredNameByCallId[callId] = configured
                                    }
                                }
                            } else if name == "read_agent" || name == "write_agent" {
                                NormalizeAgentToolArguments(state, fnObj)
                            }
                        }
                    }
                } else if role == "tool" {
                    let (normalizedTool, rawTool) = state.ResolveToolNames(msg)
                    let callId = ReplayJson.GetStringOrEmpty(msg, "tool_call_id")
                    if msg.TryGetPropertyValue("content", out let content) && ReplayJson.TryGetString(content, out let text) {
                        var updated = text
                        if normalizedTool == "task" || rawTool == "task" {
                            let configuredName = if state.TaskConfiguredNameByCallId.TryGetValue(callId, out let cfg) { cfg } else { nil }
                            RegisterIdsFromText(updated, rawId -> {
                                let _ = state.MapBackgroundAgentId(rawId, configuredName)
                            })
                        } else if normalizedTool == "read_agent" || rawTool == "read_agent" ||
                                  normalizedTool == "write_agent" || rawTool == "write_agent" {
                            RegisterIdsFromText(updated, rawId -> {
                                let _ = state.MapApiAgentId(rawId)
                            })
                        }
                        updated = state.ApplyAgentIdReplacements(updated)
                        if updated != text {
                            msg["content"] = JsonValue.Create(updated)
                        }
                    }
                } else if role == "user" {
                    if msg.TryGetPropertyValue("content", out let content) && ReplayJson.TryGetString(content, out let text) {
                        for tailId in CatalogRecognizers.ExtractNotificationTailAgentIds(text) {
                            if !state.AgentIdMap.ContainsKey(tailId) && !state.IsAllocatedAgentName(tailId) {
                                // Only rewrite tail IDs already known to belong to an agent in this conversation.
                                continue
                            }
                        }
                        let updated = state.ApplyAgentIdReplacements(text)
                        if updated != text {
                            msg["content"] = JsonValue.Create(updated)
                        }
                    }
                }
            }
        }
    }

    private func RegisterIdsFromText(text string, register Action[string]) {
        for m in agentIdToken.Matches(text) {
            register(m.Groups[1].Value)
        }
        for m in quotedAgentId.Matches(text) {
            register(m.Groups[1].Value)
        }
        if ReplayJson.TryParseJsonContainer(text, out let parsed) && parsed is JsonObject obj {
            let jsonId = ReplayJson.GetStringOrEmpty(obj, "agent_id")
            if jsonId.Length > 0 {
                register(jsonId)
            }
        }
    }

    private func NormalizeAgentToolArguments(state ReplayNormalizationState, fnObj JsonObject) {
        let argsText = ReplayJson.GetStringOrEmpty(fnObj, "arguments")
        if argsText.Length == 0 || !ReplayJson.TryParseJson(argsText, out let parsed) {
            return
        }
        if parsed is JsonObject argsObj {
            var changed = false
            if argsObj.TryGetPropertyValue("agent_id", out let idNode) && ReplayJson.TryGetString(idNode, out let rawId) && rawId.Length > 0 {
                let stable = state.MapApiAgentId(rawId)
                if stable != rawId {
                    argsObj["agent_id"] = JsonValue.Create(stable)
                    changed = true
                }
            }
            if argsObj.TryGetPropertyValue("agent_ids", out let idsNode) && idsNode is JsonArray idArr {
                for idx in 0 ... idArr.Count {
                    if ReplayJson.TryGetString(idArr[idx], out let rawId) && rawId.Length > 0 {
                        let stable = state.MapApiAgentId(rawId)
                        if stable != rawId {
                            idArr[idx] = JsonValue.Create(stable)
                            changed = true
                        }
                    }
                }
            }
            if changed {
                fnObj["arguments"] = JsonValue.Create(ReplayJson.WriteCompact(argsObj))
            }
        }
    }
}

internal class PatchAndPathArgumentsRule : IReplayNormalizationRule {
    public prop Id string -> "S3.06"
    public prop Section ReplayRuleSection -> ReplayRuleSection.EnvironmentValues
    public prop Name string -> "patch-and-path-arguments"
    public prop Order int32 -> 36

    private let pathArgKeys HashSet[string] = HashSet[string](
        []string{"path", "paths", "file_path", "filePath", "cwd", "directory"},
        StringComparer.Ordinal
    )
    private let patchHeader Regex = Regex(
        "(?m)^(\\*\\*\\* (?:Add File|Update File|Delete File|Move to): )([^\\r\\n]+)$",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        let workdir = state.Options.WorkingDirectory
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "assistant" {
                if msg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj {
                            NormalizeToolCall(callObj, workdir)
                        }
                    }
                }
            }
        }
    }

    private func NormalizeToolCall(callObj JsonObject, workdir string) {
        if callObj.TryGetPropertyValue("custom", out let customNode) && customNode is JsonObject customObj {
            if ReplayJson.GetStringOrEmpty(customObj, "name") == "apply_patch" &&
               customObj.TryGetPropertyValue("input", out let inputNode) &&
               ReplayJson.TryGetString(inputNode, out let rawPatch) {
                let updated = NormalizePatchHeaders(rawPatch, workdir)
                if updated != rawPatch {
                    customObj["input"] = JsonValue.Create(updated)
                }
            }
        }
        if callObj.TryGetPropertyValue("function", out let fnNode) && fnNode is JsonObject fnObj {
            let name = ReplayJson.GetStringOrEmpty(fnObj, "name")
            let argsText = ReplayJson.GetStringOrEmpty(fnObj, "arguments")
            if argsText.Length == 0 || !ReplayJson.TryParseJson(argsText, out let parsed) {
                return
            }
            if parsed is JsonObject argsObj {
                var changed = NormalizePathProperties(argsObj, workdir)
                if name == "apply_patch" {
                    for key in []string{"input", "patch"} {
                        if argsObj.TryGetPropertyValue(key, out let patchNode) && ReplayJson.TryGetString(patchNode, out let rawPatch) {
                            let updated = NormalizePatchHeaders(rawPatch, workdir)
                            if updated != rawPatch {
                                argsObj[key] = JsonValue.Create(updated)
                                changed = true
                            }
                        }
                    }
                }
                if changed {
                    fnObj["arguments"] = JsonValue.Create(ReplayJson.WriteCompact(argsObj))
                }
            }
        }
    }

    private func NormalizePatchHeaders(patchText string, workdir string) string {
        return patchHeader.Replace(patchText, m ->
            m.Groups[1].Value + ReplayJson.NormalizePathValue(m.Groups[2].Value, workdir))
    }

    private func NormalizePathProperties(obj JsonObject, workdir string) bool {
        var changed = false
        let keys = List[string]()
        for pair in obj {
            keys.Add(pair.Key)
        }
        for key in keys {
            let current = obj[key]
            if pathArgKeys.Contains(key) {
                if ReplayJson.TryGetString(current, out let pathValue) {
                    let updated = ReplayJson.NormalizePathValue(pathValue, workdir)
                    if updated != pathValue {
                        obj[key] = JsonValue.Create(updated)
                        changed = true
                    }
                } else if current is JsonArray pathArray {
                    for idx in 0 ... pathArray.Count {
                        if ReplayJson.TryGetString(pathArray[idx], out let elem) {
                            let updated = ReplayJson.NormalizePathValue(elem, workdir)
                            if updated != elem {
                                pathArray[idx] = JsonValue.Create(updated)
                                changed = true
                            }
                        }
                    }
                }
            } else if current is JsonObject nestedObj {
                if NormalizePathProperties(nestedObj, workdir) {
                    changed = true
                }
            } else if current is JsonArray nestedArr {
                for idx in 0 ... nestedArr.Count {
                    if nestedArr[idx] is JsonObject elemObj {
                        if NormalizePathProperties(elemObj, workdir) {
                            changed = true
                        }
                    }
                }
            }
        }
        return changed
    }
}
