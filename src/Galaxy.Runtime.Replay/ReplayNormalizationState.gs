package Galaxy.Runtime.Replay

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json.Nodes
import System.Text.RegularExpressions

internal class UserPartState {
    internal var Text string
    internal let IsImage bool

    internal init(text string, isImage bool) {
        Text = text
        IsImage = isImage
    }
}

public class ReplayNormalizationState {
    internal let SourceBody JsonObject
    internal let Headers IReadOnlyDictionary[string, string]?
    internal let Endpoint string?
    public let Options ReplayNormalizationOptions
    internal var Messages JsonArray = JsonArray()
    internal var ResponseFormat JsonNode? = nil
    internal var HasResponseFormat bool = false

    internal let UserParts Dictionary[JsonObject, List[UserPartState]] = Dictionary[JsonObject, List[UserPartState]]()
    internal let UserMessageHadRemovals HashSet[JsonObject] = HashSet[JsonObject]()
    internal let ToolNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let RawToolNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let RawToolNameByMessage Dictionary[JsonObject, string] = Dictionary[JsonObject, string]()
    internal let TaskConfiguredNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let ToolCallIdMap Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let AgentIdMap Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let AllocatedAgentNames HashSet[string] = HashSet[string](StringComparer.Ordinal)
    internal let McpServerIdMap Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let McpSkillHashMap Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let McpManifestMap Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)

    internal let CanonicalWorkingDirectory string
    internal let CanonicalSessionDirectory string
    internal let WorkingDirectoryPattern Regex?
    internal let SessionDirectoryPattern Regex?
    internal let WindowsWorkingDirectory bool
    internal let WindowsSessionDirectory bool

    private var nextToolCallIndex int32 = 0
    private var nextBackgroundAgentIndex int32 = 0
    private var nextApiAgentIndex int32 = 0
    private var nextMcpServerIndex int32 = 0
    private var nextMcpSkillHashIndex int32 = 0
    private var nextMcpManifestIndex int32 = 0

    internal init(input ReplayRequestInput, options ReplayNormalizationOptions) {
        let cloned = ReplayJson.Clone(input.Body)
        SourceBody = if cloned is JsonObject obj { obj } else { JsonObject() }
        Headers = input.Headers
        Endpoint = input.Endpoint
        Options = options
        CanonicalWorkingDirectory = ReplayJson.NormalizeWorkingDirectoryPrefix(options.WorkingDirectory, options.WindowsPathFlavor)
        CanonicalSessionDirectory = ReplayJson.NormalizeWorkingDirectoryPrefix(options.SessionDirectory, options.WindowsPathFlavor)
        WindowsWorkingDirectory = ReplayJson.IsWindowsDirectory(CanonicalWorkingDirectory, options.WindowsPathFlavor) ||
            ReplayJson.IsWindowsDirectory(options.WorkingDirectory, options.WindowsPathFlavor)
        WindowsSessionDirectory = ReplayJson.IsWindowsDirectory(CanonicalSessionDirectory, options.WindowsPathFlavor) ||
            ReplayJson.IsWindowsDirectory(options.SessionDirectory, options.WindowsPathFlavor)
        WorkingDirectoryPattern = ReplayJson.BuildDirectoryPattern(options.WorkingDirectory, options.WindowsPathFlavor)
        SessionDirectoryPattern = ReplayJson.BuildDirectoryPattern(options.SessionDirectory, options.WindowsPathFlavor)
    }

    internal func TransformUserTexts(transform Func[string, string], markRemovalOnChange bool) {
        for item in Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "user" {
                TransformUserMessageTexts(msg, transform, markRemovalOnChange)
            }
        }
    }

    internal func StripUserNotices(tagName string) {
        for item in Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "user" {
                if UserParts.TryGetValue(msg, out let parts) {
                    let updated = MessageBlockHelper.StripMultipartNotices(parts, tagName)
                    if updated != nil {
                        UserParts[msg] = updated
                        SetUserText(msg, string.Join("\n", updated.Select(part -> part.Text)), true)
                    }
                } else {
                    let text = ReplayJson.GetStringOrEmpty(msg, "content")
                    let flattened = RecoverUserParts(text)
                    if flattened == nil {
                        TransformUserMessageTexts(msg, value -> MessageBlockHelper.StripXmlBlock(value, tagName), true)
                    } else {
                        let updated = MessageBlockHelper.StripMultipartNotices(flattened, tagName)
                        if updated != nil {
                            SetUserText(msg, string.Join("\n", updated.Select(part -> part.Text)), true)
                        }
                    }
                }
            }
        }
    }

    internal func TransformUserMessageTexts(msg JsonObject, transform Func[string, string], markRemovalOnChange bool,
                                           discoverJson Action[JsonNode?]? = nil) {
        if UserParts.TryGetValue(msg, out let parts) {
            if TransformUserParts(parts, transform, discoverJson) {
                SetUserText(msg, string.Join("\n", parts.Select(p -> p.Text)), markRemovalOnChange)
            }
            return
        }
        if msg.TryGetPropertyValue("content", out let node) && ReplayJson.TryGetString(node, out let text) {
            let flattenedParts = RecoverUserParts(text)
            if flattenedParts != nil {
                if TransformUserParts(flattenedParts, transform, discoverJson) {
                    SetUserText(msg, string.Join("\n", flattenedParts.Select(p -> p.Text)), markRemovalOnChange)
                }
                return
            }
            let updated = TransformDecodedText(text, transform, discoverJson)
            if updated != text {
                SetUserText(msg, updated, markRemovalOnChange)
            }
        }
    }

    private func RecoverUserParts(text string) List[UserPartState]? {
        let blocks = ReplayJson.SplitUserContentBlocks(text)
        return blocks?.Select(block -> UserPartState(block, block.TrimEnd('\r', ' ', '\t') == ReplayPlaceholders.Image)).ToList()
    }

    private func TransformUserParts(parts List[UserPartState], transform Func[string, string], discoverJson Action[JsonNode?]?) bool {
        var changed = false
        let ranges = MessageBlockHelper.UserMemoryRanges(parts)
        var offset = 0
        var rangeIndex = 0
        for part in parts {
            let protectedJson = MessageBlockHelper.IntersectsMemory(ranges, offset, offset + part.Text.Length) &&
                ReplayJson.IsJsonContainer(part.Text)
            let updated = if part.IsImage || protectedJson { part.Text } else {
                ReplayJson.TransformStringValues(part.Text, value -> MessageBlockHelper.OutsideMemories(value, transform), text -> {
                    let (updatedPart, nextRange) = MessageBlockHelper.OutsideMemories(text, transform, ranges, offset, rangeIndex)
                    rangeIndex = nextRange
                    return updatedPart
                }, discoverJson)
            }
            offset += part.Text.Length + 1
            if updated != part.Text {
                part.Text = updated
                changed = true
            }
        }
        return changed
    }

    private func SetUserText(msg JsonObject, text string, markRemovalOnChange bool) {
        msg["content"] = JsonValue.Create(text)
        if markRemovalOnChange {
            let _ = UserMessageHadRemovals.Add(msg)
        }
    }

    private func TransformDecodedText(text string, transform Func[string, string], discoverJson Action[JsonNode?]? = nil) string ->
        ReplayJson.TransformStringValues(text, value -> MessageBlockHelper.OutsideMemories(value, transform), discoverJson: discoverJson)

    internal func CloneMessage(node JsonNode?) JsonNode? {
        let clone = ReplayJson.Clone(node)
        if node is JsonObject original && clone is JsonObject msg && UserParts.TryGetValue(original, out let parts) {
            UserParts[msg] = parts
            let _ = UserParts.Remove(original)
        }
        return clone
    }

    internal func ResolveToolNames(toolMsg JsonObject) (string?, string?) {
        let callId = ReplayJson.GetStringOrEmpty(toolMsg, "tool_call_id")
        var normalized string? = nil
        var raw string? = nil
        if callId.Length > 0 {
            if ToolNameByCallId.TryGetValue(callId, out let foundNorm) {
                normalized = foundNorm
            }
            if RawToolNameByCallId.TryGetValue(callId, out let foundRaw) {
                raw = foundRaw
            }
        }
        if raw == nil && RawToolNameByMessage.TryGetValue(toolMsg, out let originalName) {
            raw = originalName
        }
        let msgName = ReplayJson.GetStringOrEmpty(toolMsg, "name")
        if raw == nil && msgName.Length > 0 {
            raw = msgName
        }
        if normalized == nil && msgName.Length > 0 {
            normalized = CanonicalToolName(msgName)
        }
        return (normalized, raw)
    }

    internal func CanonicalToolName(name string) string {
        if name == "bash" || name == "powershell" {
            return ReplayPlaceholders.Shell
        }
        if name == "read_bash" || name == "read_powershell" {
            return ReplayPlaceholders.ReadShell
        }
        return name
    }

    internal func TransformMessageTextParts(msg JsonObject, transform Func[string, string], decodeJson bool = true, soleText bool = false) {
        if decodeJson && !soleText && ReplayJson.GetStringOrEmpty(msg, "role") == "user" &&
           (UserParts.ContainsKey(msg) || ReplayJson.TryGetString(msg["content"], out _)) {
            TransformUserMessageTexts(msg, transform, false)
            return
        }
        if !msg.TryGetPropertyValue("content", out let content) || content == nil {
            return
        }
        let apply Func[string, string] = text -> {
            if soleText && ReplayJson.TryParseJsonContainer(text, out _) {
                return text
            }
            return if decodeJson && !soleText { TransformDecodedText(text, transform) } else { transform(text) }
        }
        if ReplayJson.TryGetString(content, out let text) {
            let updated = apply(text)
            if updated != text {
                msg["content"] = JsonValue.Create(updated)
            }
            return
        }
        if content is JsonArray parts {
            if soleText && parts.Count != 1 {
                return
            }
            for idx in 0 ... parts.Count {
                let element = parts[idx]
                if element is JsonObject partObj {
                    let kind = ReplayJson.GetStringOrEmpty(partObj, "type")
                    if kind == "image_url" || kind == "image" || kind == "file" || kind == "tool_reference" ||
                       (soleText && kind != "text") {
                        continue
                    }
                    if partObj.TryGetPropertyValue("text", out let textNode) && ReplayJson.TryGetString(textNode, out let partText) {
                        let updated = apply(partText)
                        if updated != partText {
                            partObj["text"] = JsonValue.Create(updated)
                        }
                    }
                } else if ReplayJson.TryGetString(element, out let rawPart) {
                    let updated = apply(rawPart)
                    if updated != rawPart {
                        parts[idx] = JsonValue.Create(updated)
                    }
                } else if decodeJson && !soleText {
                    let _ = ReplayJson.TransformNodeStringValues(element, value -> MessageBlockHelper.OutsideMemories(value, transform))
                }
            }
        } else if decodeJson && !soleText {
            let _ = ReplayJson.TransformNodeStringValues(content, value -> MessageBlockHelper.OutsideMemories(value, transform))
        }
    }

    internal func TransformToolTexts(toolFilter string?, transform Func[string, string], decodeJson bool = true, soleText bool = false) {
        for item in Messages {
            if item is JsonObject msg {
                if ReplayJson.GetStringOrEmpty(msg, "role") != "tool" {
                    continue
                }
                if toolFilter != nil {
                    let (normalizedName, rawName) = ResolveToolNames(msg)
                    let expected = CanonicalToolName(toolFilter)
                    if normalizedName != expected && rawName != toolFilter {
                        continue
                    }
                }
                TransformMessageTextParts(msg, transform, decodeJson, soleText)
            }
        }
    }

    internal func MapToolCallId(rawId string) string {
        if ToolCallIdMap.TryGetValue(rawId, out let existing) {
            return existing
        }
        let mapped = "toolcall_$nextToolCallIndex"
        nextToolCallIndex += 1
        ToolCallIdMap[rawId] = mapped
        return mapped
    }

    internal func RecordToolCallNames(callId string, toolName string) {
        if string.IsNullOrEmpty(callId) || string.IsNullOrEmpty(toolName) {
            return
        }
        if !RawToolNameByCallId.ContainsKey(callId) {
            RawToolNameByCallId[callId] = toolName
        }
        ToolNameByCallId[callId] = toolName
    }

    internal func UpdateToolCallNormalizedName(callId string, normalizedName string) {
        if !string.IsNullOrEmpty(callId) && !string.IsNullOrEmpty(normalizedName) {
            ToolNameByCallId[callId] = normalizedName
        }
    }

    internal func IsAllocatedAgentName(candidate string) bool -> AllocatedAgentNames.Contains(candidate)

    internal func MatchCanonicalAgentField(text string, start int32, configuredName string?) string? {
        let value = text.Substring(start)
        var best string? = nil
        if configuredName != nil && value.StartsWith(configuredName, StringComparison.Ordinal) {
            var end = configuredName.Length
            if end + 1 < value.Length && value[end] == '-' && char.IsAsciiDigit(value[end + 1]) {
                end += 1
                while end < value.Length && char.IsAsciiDigit(value[end]) {
                    end += 1
                }
            }
            if IsAgentFieldBoundary(value, end) {
                best = value.Substring(0, end)
            }
        }
        for name in AllocatedAgentNames {
            if (best == nil || name.Length > best.Length) && value.StartsWith(name, StringComparison.Ordinal) &&
               IsAgentFieldBoundary(value, name.Length) {
                best = name
            }
        }
        return best
    }

    private func IsAgentFieldBoundary(value string, length int32) bool {
        var end = length
        while end < value.Length && (value[end] == ' ' || value[end] == '\t') {
            end += 1
        }
        return end == value.Length || value[end] == ',' || value[end] == ')' ||
            value[end] == '\r' || value[end] == '\n' ||
            (value[end] == '.' && (end + 1 == value.Length || char.IsWhiteSpace(value[end + 1])))
    }

    internal func MapBackgroundAgentId(rawId string, configuredName string?) string {
        if AgentIdMap.TryGetValue(rawId, out let existing) {
            return existing
        }
        if AllocatedAgentNames.Contains(rawId) {
            return rawId
        }
        var stable string = ""
        if !string.IsNullOrWhiteSpace(configuredName) {
            let baseName = configuredName.Trim()
            if AllocatedAgentNames.Add(baseName) {
                stable = baseName
            } else {
                var suffix = 1
                while !AllocatedAgentNames.Add("$baseName-$suffix") {
                    suffix += 1
                }
                stable = "$baseName-$suffix"
            }
        } else {
            while true {
                let candidate = if nextBackgroundAgentIndex == 0 { "background-agent" } else { "background-agent-$nextBackgroundAgentIndex" }
                nextBackgroundAgentIndex += 1
                if AllocatedAgentNames.Add(candidate) {
                    stable = candidate
                    break
                }
            }
        }
        AgentIdMap[rawId] = stable
        return stable
    }

    internal func MapApiAgentId(rawId string) string {
        if AgentIdMap.TryGetValue(rawId, out let existing) {
            return existing
        }
        if AllocatedAgentNames.Contains(rawId) {
            return rawId
        }
        var stable string = ""
        while true {
            let candidate = if nextApiAgentIndex == 0 { "api-agent" } else { "api-agent-$nextApiAgentIndex" }
            nextApiAgentIndex += 1
            if AllocatedAgentNames.Add(candidate) {
                stable = candidate
                break
            }
        }
        AgentIdMap[rawId] = stable
        return stable
    }

    internal func ApplyAgentIdReplacements(text string) string {
        if AgentIdMap.Count == 0 || string.IsNullOrEmpty(text) {
            return text
        }
        let aliases = AgentIdMap.Where(p -> p.Key.Length > 0 && p.Key != p.Value)
            .OrderByDescending(p -> p.Key.Length).Select(p -> Regex.Escape(p.Key)).ToArray()
        if aliases.Length == 0 {
            return text
        }
        let tokens = Regex("(?<![\\w-])(?:" + string.Join("|", aliases) + ")(?![\\w-])", RegexOptions.CultureInvariant)
        return tokens.Replace(text, match -> AgentIdMap[match.Value])
    }

    internal func MapMcpServerId(rawId string) string {
        if McpServerIdMap.TryGetValue(rawId, out let existing) {
            return existing
        }
        let mapped = "mcp-server-$nextMcpServerIndex"
        nextMcpServerIndex += 1
        McpServerIdMap[rawId] = mapped
        return mapped
    }

    internal func MapMcpSkillHash(rawHash string) string {
        if McpSkillHashMap.TryGetValue(rawHash, out let existing) {
            return existing
        }
        let mapped = "mcp-hash-$nextMcpSkillHashIndex"
        nextMcpSkillHashIndex += 1
        McpSkillHashMap[rawHash] = mapped
        return mapped
    }

    internal func MapMcpManifest(rawManifest string) string {
        if McpManifestMap.TryGetValue(rawManifest, out let existing) {
            return existing
        }
        let mapped = "mcp-manifest-$nextMcpManifestIndex"
        nextMcpManifestIndex += 1
        McpManifestMap[rawManifest] = mapped
        return mapped
    }

    internal func BuildNormalizedRequest() NormalizedReplayRequest {
        let mappings = ReplayNormalizationMappings(
            ToolCallIdMap,
            AgentIdMap,
            McpServerIdMap,
            McpSkillHashMap,
            McpManifestMap
        )
        return NormalizedReplayRequest(Messages, ResponseFormat, HasResponseFormat, mappings)
    }
}
