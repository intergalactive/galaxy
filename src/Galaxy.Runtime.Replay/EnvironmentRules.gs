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
        let canonical = state.CanonicalWorkingDirectory
        let normalizeText Func[string, string] = text ->
            ReplayJson.ReplaceDirectoryInText(text, pattern, canonical, ReplayPlaceholders.Workdir, state.WindowsWorkingDirectory)
        let normalizeArgumentText Func[string, string] = text ->
            ReplayJson.TransformStringValues(text, normalizeText, decodeNestedJson: true)
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "system" {
                    continue
                }
                state.TransformMessageTextParts(msg, normalizeText, decodeNestedJson: true)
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
                                    if NormalizeNonPathArgs(argsObj, normalizeArgumentText) {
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

    private func NormalizeNonPathArgs(obj JsonObject, normalizeText Func[string, string]) bool {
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
                let updated = normalizeText(str)
                if updated != str {
                    obj[key] = JsonValue.Create(updated)
                    changed = true
                }
            } else if current is JsonObject nestedObj {
                if NormalizeNonPathArgs(nestedObj, normalizeText) {
                    changed = true
                }
            } else if current is JsonArray nestedArr {
                changed = NormalizeNonPathArray(nestedArr, normalizeText) || changed
            }
        }

        return changed
    }

    private func NormalizeNonPathArray(arr JsonArray, normalizeText Func[string, string]) bool {
        var changed = false
        for idx in 0 ... arr.Count {
            let item = arr[idx]
            if ReplayJson.TryGetString(item, out let elem) {
                let updated = normalizeText(elem)
                if updated != elem {
                    arr[idx] = JsonValue.Create(updated)
                    changed = true
                }
            } else if item is JsonObject obj {
                changed = NormalizeNonPathArgs(obj, normalizeText) || changed
            } else if item is JsonArray nested {
                changed = NormalizeNonPathArray(nested, normalizeText) || changed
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
    private const quotedComponentChars string = ReplayPathTokens.nameCharacters + ".()@~+\\[\\]\\-"
    private const quotedComponentChar string = "[" + quotedComponentChars + "]"
    private const quotedComponent string = quotedComponentChar + "(?:[" + quotedComponentChars + " ]*" + quotedComponentChar + ")?"
    private const quotedSeparator string = "[\\\\/]"

    private let multiSegmentPath Regex = Regex(
        ReplayPathTokens.leftBoundary + "(?:\\.{1,2}|[" +
        ReplayPathTokens.nameCharacters + ".-]+)(?:\\\\[" + ReplayPathTokens.nameCharacters + ".-]+){2,}",
        RegexOptions.CultureInvariant
    )
    private let dotRelativePath Regex = Regex(
        ReplayPathTokens.leftBoundary + "\\.{1,2}\\\\[" +
        ReplayPathTokens.nameCharacters + ".-]+(?:\\\\[" + ReplayPathTokens.nameCharacters + ".-]+)*",
        RegexOptions.CultureInvariant
    )
    private let singleSlashWithExtension Regex = Regex(
        ReplayPathTokens.leftBoundary + "[" + ReplayPathTokens.nameCharacters +
        ".-]+\\\\[" + ReplayPathTokens.nameCharacters + "-]+\\.[" + ReplayPathTokens.nameCharacters + "]+",
        RegexOptions.CultureInvariant
    )
    private let quotedRelativePath Regex = Regex(
        "\\A(?:\\.{1,2}(?:" + quotedSeparator + quotedComponent + ")+|" +
        quotedComponent + "(?:" + quotedSeparator + quotedComponent + "){2,}|" +
        quotedComponent + "(?:" + quotedSeparator + quotedComponent + ")*" + quotedSeparator +
        quotedComponent + "\\.[" + ReplayPathTokens.nameCharacters + "]+)\\z",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        for item in state.Messages {
            if item is JsonObject msg {
                let role = ReplayJson.GetStringOrEmpty(msg, "role")
                if role == "system" {
                    continue
                }
                state.TransformMessageTextParts(msg, text -> ReplaceRelativePaths(text), decodeNestedJson: true)
            }
        }
    }

    private func ReplaceRelativePaths(text string) string {
        if !text.Contains('\\') {
            return text
        }
        return ReplayPathTokens.TransformQuotedTokens(text,
            path -> if !ReplayPathTokens.ContainsAbsolutePath(path) && quotedRelativePath.IsMatch(path) {
                path.Replace('\\', '/')
            } else { path },
            unquoted -> ReplayPathTokens.OutsideAbsolutePaths(unquoted, relative -> {
                var result = multiSegmentPath.Replace(relative, m -> m.Value.Replace('\\', '/'))
                result = dotRelativePath.Replace(result, m -> m.Value.Replace('\\', '/'))
                return singleSlashWithExtension.Replace(result, m -> m.Value.Replace('\\', '/'))
            }))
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
                        state.RawToolNameByMessage[msg] = name
                        msg["name"] = JsonValue.Create(ReplayPlaceholders.Shell)
                    }
                }
                if role != "system" {
                    state.TransformMessageTextParts(msg, text -> {
                        var updated = xmlToolAttr.Replace(text, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                        updated = singleQuotedTool.Replace(updated, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                        updated = doubleQuotedTool.Replace(updated, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                        updated = backtickedTool.Replace(updated, m -> m.Groups[1].Value + ReplayPlaceholders.Shell + m.Groups[2].Value)
                        return updated
                    })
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
                        state.RawToolNameByMessage[msg] = name
                        msg["name"] = JsonValue.Create(ReplayPlaceholders.ReadShell)
                    }
                }
                if role != "system" {
                    state.TransformMessageTextParts(msg, text -> readShellWord.Replace(text, m -> ReplayPlaceholders.ReadShell))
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
        if state.IsNormalizedReplay {
            return
        }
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
                    let isTask = normalizedTool == "task" || rawTool == "task"
                    let isReadAgent = normalizedTool == "read_agent" || rawTool == "read_agent"
                    let isAgentApi = isReadAgent ||
                        normalizedTool == "write_agent" || rawTool == "write_agent"
                    let configuredName = if state.TaskConfiguredNameByCallId.TryGetValue(callId, out let cfg) { cfg } else { nil }
                    let register Action[string] = rawId -> {
                        if isTask {
                            let _ = state.MapBackgroundAgentId(rawId, configuredName)
                        } else {
                            let _ = state.MapApiAgentId(rawId)
                        }
                    }
                    if isTask || isAgentApi {
                        RegisterStructuredResultIds(msg["content"], register)
                        if isReadAgent {
                            DiscoverReadAgentIds(state, msg, register)
                        } else {
                            state.TransformMessageTextParts(msg, text -> {
                                RegisterIdsFromText(text, register, isTask)
                                return text
                            })
                        }
                    }
                    state.TransformMessageTextParts(msg, text -> {
                        // S4.04 consumes the raw ID itself; do not make it resolve an alias as a raw ID.
                        if isTask && CatalogRecognizers.TryExtractBackgroundStartAgentId(text, out let startId) {
                            let _ = state.MapBackgroundAgentId(startId, configuredName)
                            return text
                        }
                        return state.ApplyAgentIdReplacements(text)
                    })
                }
            }
        }
    }

    private func DiscoverReadAgentIds(state ReplayNormalizationState, msg JsonObject, register Action[string]) {
        let headerIds = List[string]()
        let otherText = List[string]()
        state.TransformMessageTextParts(msg, text -> {
            let id = ReadAgentStatusHeader.IdFromResult(text)
            if id != nil {
                headerIds.Add(id)
            } else {
                otherText.Add(text)
            }
            return text
        })
        if headerIds.Count > 0 {
            for id in headerIds {
                register(id)
            }
        } else {
            for text in otherText {
                RegisterIdsFromText(text, register, false)
            }
        }
    }

    private func RegisterStructuredResultIds(content JsonNode?, register Action[string]) {
        if ReplayJson.TryGetString(content, out let text) {
            if ReplayJson.TryParseJsonContainer(text, out let parsed) {
                RegisterStructuredAgentIds(parsed, register)
            }
        } else if content is JsonObject obj {
            RegisterStructuredAgentIds(obj, register)
        } else if content is JsonArray parts {
            for part in parts {
                if part is JsonObject obj && ReplayJson.GetStringOrEmpty(obj, "type") == "text" {
                    RegisterStructuredResultIds(obj["text"], register)
                } else if ReplayJson.TryGetString(part, out _) {
                    RegisterStructuredResultIds(part, register)
                }
            }
        }
    }

    private func RegisterStructuredAgentIds(node JsonNode?, register Action[string]) {
        if node is JsonObject obj {
            let id = ReplayJson.GetStringOrEmpty(obj, "agent_id")
            if id.Length > 0 {
                register(id)
            }
            for pair in obj {
                RegisterStructuredAgentIds(pair.Value, register)
            }
        } else if node is JsonArray arr {
            for item in arr {
                RegisterStructuredAgentIds(item, register)
            }
        }
    }

    private func RegisterIdsFromText(text string, register Action[string], isTask bool) {
        if isTask && CatalogRecognizers.TryExtractBackgroundStartAgentId(text, out let startId) {
            register(startId)
            return
        }
        for m in agentIdToken.Matches(text) {
            register(m.Groups[1].Value)
        }
        for m in quotedAgentId.Matches(text) {
            register(m.Groups[1].Value)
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
        "(?m)^(\\*\\*\\* (?:Add File|Update File|Delete File|Move to): )([^\\r\\n]+)(?=\\r?$)",
        RegexOptions.CultureInvariant
    )

    public func Apply(state ReplayNormalizationState) {
        let options = state.Options
        let normalizePath Func[string, string] = path -> ReplayJson.NormalizePathValue(path, options.WorkingDirectory, options.WindowsPathFlavor)
        for item in state.Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "assistant" {
                if msg.TryGetPropertyValue("tool_calls", out let node) && node is JsonArray calls {
                    for callNode in calls {
                        if callNode is JsonObject callObj {
                            NormalizeToolCall(callObj, normalizePath)
                        }
                    }
                }
            }
        }
    }

    private func NormalizeToolCall(callObj JsonObject, normalizePath Func[string, string]) {
        if callObj.TryGetPropertyValue("custom", out let customNode) && customNode is JsonObject customObj {
            if ReplayJson.GetStringOrEmpty(customObj, "name") == "apply_patch" &&
               customObj.TryGetPropertyValue("input", out let inputNode) &&
               ReplayJson.TryGetString(inputNode, out let rawPatch) {
                let updated = NormalizePatchHeaders(rawPatch, normalizePath)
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
                var changed = NormalizePathProperties(argsObj, normalizePath)
                if name == "apply_patch" {
                    for key in []string{"input", "patch"} {
                        if argsObj.TryGetPropertyValue(key, out let patchNode) && ReplayJson.TryGetString(patchNode, out let rawPatch) {
                            let updated = NormalizePatchHeaders(rawPatch, normalizePath)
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

    private func NormalizePatchHeaders(patchText string, normalizePath Func[string, string]) string {
        return patchHeader.Replace(patchText, m ->
            m.Groups[1].Value + normalizePath(m.Groups[2].Value))
    }

    private func NormalizePathProperties(node JsonNode?, normalizePath Func[string, string]) bool {
        var changed = false
        if node is JsonArray arr {
            for item in arr {
                changed = NormalizePathProperties(item, normalizePath) || changed
            }
            return changed
        }
        if !(node is JsonObject obj) {
            return false
        }
        let keys = List[string]()
        for pair in obj {
            keys.Add(pair.Key)
        }
        for key in keys {
            let current = obj[key]
            if pathArgKeys.Contains(key) {
                if ReplayJson.TryGetString(current, out let pathValue) {
                    let updated = normalizePath(pathValue)
                    if updated != pathValue {
                        obj[key] = JsonValue.Create(updated)
                        changed = true
                    }
                } else if current is JsonArray pathArray {
                    changed = NormalizePathArray(pathArray, normalizePath) || changed
                }
            } else {
                changed = NormalizePathProperties(current, normalizePath) || changed
            }
        }
        return changed
    }

    private func NormalizePathArray(arr JsonArray, normalizePath Func[string, string]) bool {
        var changed = false
        for idx in 0 ... arr.Count {
            let item = arr[idx]
            if ReplayJson.TryGetString(item, out let path) {
                let updated = normalizePath(path)
                if updated != path {
                    arr[idx] = JsonValue.Create(updated)
                    changed = true
                }
            } else if item is JsonArray nested {
                changed = NormalizePathArray(nested, normalizePath) || changed
            } else {
                changed = NormalizePathProperties(item, normalizePath) || changed
            }
        }
        return changed
    }
}
