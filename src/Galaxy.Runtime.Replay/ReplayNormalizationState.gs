package Galaxy.Runtime.Replay

import Galaxy.Base.Replay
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
    internal var IsNormalizedReplay bool = false
    internal let HasStoredToolText bool
    internal let ReplayToolInterruptions IReadOnlySet[int32]?
    internal let OriginalToolInterruptions HashSet[JsonObject] = HashSet[JsonObject]()
    internal let ReplayRelocatedImages IReadOnlyDictionary[int32, RelocatedImageOrigin]?
    internal let OriginalRelocatedImages Dictionary[JsonObject, RelocatedImageOrigin] = Dictionary[JsonObject, RelocatedImageOrigin]()
    internal let ReplaySourceImageCounts IReadOnlyDictionary[int32, int32]?
    internal let OriginalSourceImageCounts Dictionary[JsonObject, int32] = Dictionary[JsonObject, int32]()
    internal var CompleteMcpSkillAliases Action? = nil
    public let Options ReplayNormalizationOptions
    internal var Messages JsonArray = JsonArray()
    internal var ResponseFormat JsonNode? = nil
    internal var HasResponseFormat bool = false

    internal let UserParts Dictionary[JsonObject, List[UserPartState]] = Dictionary[JsonObject, List[UserPartState]]()
    internal let UserMessageHadRemovals HashSet[JsonObject] = HashSet[JsonObject]()
    internal let ToolNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let RawToolNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let RawToolNameByMessage Dictionary[JsonObject, string] = Dictionary[JsonObject, string]()
    private let readAgentHeaderIndices Dictionary[JsonObject, int32] = Dictionary[JsonObject, int32]()
    internal let TaskConfiguredNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let ToolCallIdMap Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let AgentIdMap Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private var agentIdMatcher Regex? = nil
    private var agentIdMatcherDirty bool = false
    private let readAgentFieldDelimiter Regex = Regex(",\\s+\\w+:|status:", RegexOptions.CultureInvariant |
        RegexOptions.IgnoreCase | RegexOptions.NonBacktracking)
    private let allocatedAgentNames HashSet[string] = HashSet[string](StringComparer.Ordinal)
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

    internal init(input ReplayRequestInput, options ReplayNormalizationOptions, hasStoredToolText bool = false) {
        SourceBody = input.CopyBody()
        Headers = input.Headers
        Endpoint = input.Endpoint
        IsNormalizedReplay = input.IsNormalizedReplay
        HasStoredToolText = hasStoredToolText
        ReplayToolInterruptions = input.ToolInterruptions
        ReplayRelocatedImages = input.RelocatedImages
        ReplaySourceImageCounts = input.SourceImageCounts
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

    internal func TransformUserTexts(transform Func[string, string], markRemovalOnChange bool, joinPlainParts bool = false) {
        for item in Messages {
            if item is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "user" {
                TransformUserMessageTexts(msg, transform, markRemovalOnChange, joinPlainParts: joinPlainParts)
            }
        }
    }

    internal func WillDropEmptyUserMessage(msg JsonObject) bool {
        if !UserMessageHadRemovals.Contains(msg) || ReplayJson.GetStringOrEmpty(msg, "role") != "user" {
            return false
        }
        if UserParts.TryGetValue(msg, out let parts) {
            return parts.All(part -> !part.IsImage && string.IsNullOrWhiteSpace(part.Text))
        }
        return ReplayJson.TryGetString(msg["content"], out let text) && string.IsNullOrWhiteSpace(text)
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
                                           discoverJson Action[JsonNode?]? = nil, joinPlainParts bool = false,
                                           decodeNestedJson bool = false) {
        if UserParts.TryGetValue(msg, out let parts) {
            let segments = if joinPlainParts { JoinPlainUserParts(parts) } else { parts }
            if TransformUserParts(segments, transform, discoverJson, decodeNestedJson) {
                UserParts[msg] = segments
                SetUserText(msg, string.Join("\n", segments.Select(p -> p.Text)), markRemovalOnChange)
            }
            return
        }
        if msg.TryGetPropertyValue("content", out let node) && ReplayJson.TryGetString(node, out let text) {
            let flattenedParts = RecoverUserParts(text)
            if flattenedParts != nil {
                if TransformUserParts(flattenedParts, transform, discoverJson, decodeNestedJson) {
                    SetUserText(msg, string.Join("\n", flattenedParts.Select(p -> p.Text)), markRemovalOnChange)
                }
                return
            }
            let updated = TransformDecodedText(text, transform, discoverJson, decodeNestedJson)
            if updated != text {
                SetUserText(msg, updated, markRemovalOnChange)
            }
        }
    }

    private func JoinPlainUserParts(parts List[UserPartState]) List[UserPartState] {
        let segments = List[UserPartState]()
        let plain = List[string]()
        for part in parts {
            let isImage = part.IsImage || IsImageLine(part.Text)
            if isImage || ReplayJson.IsJsonContainer(part.Text) {
                FlushPlainUserParts(plain, segments)
                segments.Add(UserPartState(part.Text, isImage))
            } else {
                plain.Add(part.Text)
            }
        }
        FlushPlainUserParts(plain, segments)
        return segments
    }

    private func FlushPlainUserParts(plain List[string], segments List[UserPartState]) {
        if plain.Count > 0 {
            segments.Add(UserPartState(string.Join("\n", plain), false))
            plain.Clear()
        }
    }

    private func RecoverUserParts(text string) List[UserPartState]? {
        let blocks = ReplayJson.SplitUserContentBlocks(text)
        return blocks?.Select(block -> UserPartState(block, IsImageLine(block))).ToList()
    }

    private func IsImageLine(text string) bool -> text.TrimEnd('\r', ' ', '\t') == ReplayPlaceholders.Image

    private func TransformUserParts(parts List[UserPartState], transform Func[string, string],
                                    discoverJson Action[JsonNode?]?, decodeNestedJson bool) bool {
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
                }, discoverJson, decodeNestedJson)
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

    private func TransformDecodedText(text string, transform Func[string, string], discoverJson Action[JsonNode?]? = nil,
                                      decodeNestedJson bool = false) string ->
        ReplayJson.TransformStringValues(text, value -> MessageBlockHelper.OutsideMemories(value, transform),
            discoverJson: discoverJson, decodeNestedJson: decodeNestedJson)

    internal func CloneMessage(node JsonNode?) JsonNode? {
        let clone = ReplayJson.Clone(node)
        if node is JsonObject original && clone is JsonObject msg {
            if UserParts.TryGetValue(original, out let parts) {
                UserParts[msg] = parts
                let _ = UserParts.Remove(original)
            }
            if OriginalToolInterruptions.Remove(original) {
                let _ = OriginalToolInterruptions.Add(msg)
            }
            if OriginalRelocatedImages.Remove(original, out let origin) {
                OriginalRelocatedImages[msg] = origin
            }
            if OriginalSourceImageCounts.Remove(original, out let count) { OriginalSourceImageCounts[msg] = count }
            if RawToolNameByMessage.Remove(original, out let rawToolName) {
                RawToolNameByMessage[msg] = rawToolName
            }
            if readAgentHeaderIndices.Remove(original, out let headerIndex) {
                readAgentHeaderIndices[msg] = headerIndex
            }
        }
        return clone
    }

    internal func BeginContentReplay() {
        IsNormalizedReplay = true
        // Recover user part boundaries from the same flattened content a replay input carries.
        UserParts.Clear()
        UserMessageHadRemovals.Clear()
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

    internal func ExtractToolCallName(callObj JsonObject) string {
        if callObj["function"] is JsonObject fnObj {
            let name = ReplayJson.GetStringOrEmpty(fnObj, "name")
            if name.Length > 0 {
                return name
            }
        }
        return if callObj["custom"] is JsonObject customObj { ReplayJson.GetStringOrEmpty(customObj, "name") } else { "" }
    }

    internal func TransformMessageTextParts(msg JsonObject, transform Func[string, string], decodeJson bool = true,
                                           soleText bool = false, decodeNestedJson bool = false) {
        // Callbacks can deliberately introduce literals after environment normalization.
        if HasStoredToolText && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" { return }
        if decodeJson && !soleText && ReplayJson.GetStringOrEmpty(msg, "role") == "user" &&
           (UserParts.ContainsKey(msg) || ReplayJson.TryGetString(msg["content"], out _)) {
            TransformUserMessageTexts(msg, transform, false, decodeNestedJson: decodeNestedJson)
            return
        }
        if !msg.TryGetPropertyValue("content", out let content) || content == nil {
            return
        }
        let apply Func[string, string] = text -> {
            if soleText && ReplayJson.TryParseJsonContainer(text, out _) {
                return text
            }
            return if decodeJson && !soleText { TransformDecodedText(text, transform, decodeNestedJson: decodeNestedJson) } else { transform(text) }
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
                    let _ = ReplayJson.TransformNodeStringValues(element, value ->
                        if decodeNestedJson { apply(value) } else { MessageBlockHelper.OutsideMemories(value, transform) })
                }
            }
        } else if decodeJson && !soleText {
            let _ = ReplayJson.TransformNodeStringValues(content, value ->
                if decodeNestedJson { apply(value) } else { MessageBlockHelper.OutsideMemories(value, transform) })
        }
    }

    internal func TransformToolTexts(toolFilter string?, transform Func[string, string], decodeJson bool = true,
                                    soleText bool = false, decodeNestedJson bool = false) {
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
                TransformMessageTextParts(msg, transform, decodeJson, soleText, decodeNestedJson)
            }
        }
    }

    internal func LocateReadAgentHeader(msg JsonObject, register Action[string]? = nil) int32 {
        if readAgentHeaderIndices.TryGetValue(msg, out let knownIndex) {
            return knownIndex
        }
        let content = msg["content"]
        var headerIndex = -1
        if content is JsonArray parts {
            for index in 0 ... parts.Count {
                if ReplayJson.TryGetString(ReadAgentTextPart(parts[index]), out let text) {
                    if let id = ReadAgentStatusHeader.IdFromResult(text) {
                        register?.Invoke(id)
                        headerIndex = index
                        break
                    }
                }
            }
        } else if ReplayJson.TryGetString(content, out let text) {
            if let id = ReadAgentStatusHeader.IdFromResult(text) {
                register?.Invoke(id)
                headerIndex = 0
            }
        }
        readAgentHeaderIndices[msg] = headerIndex
        return headerIndex
    }

    internal func TransformReadAgentHeader(msg JsonObject, transform Func[string, string]) {
        let headerIndex = LocateReadAgentHeader(msg)
        if headerIndex < 0 {
            return
        }
        let content = msg["content"]
        let part = if content is JsonArray parts {
            if headerIndex < parts.Count { parts[headerIndex] } else { nil }
        } else { content }
        let node = if content is JsonArray { ReadAgentTextPart(part) } else { part }
        if ReplayJson.TryGetString(node, out let text) {
            let updated = transform(text)
            if updated != text {
                if content is JsonArray parts {
                    if part is JsonObject textPart {
                        textPart["text"] = JsonValue.Create(updated)
                    } else {
                        parts[headerIndex] = JsonValue.Create(updated)
                    }
                } else {
                    msg["content"] = JsonValue.Create(updated)
                }
            }
        }
    }

    private func ReadAgentTextPart(node JsonNode?) JsonNode? ->
        if node is JsonObject part && ReplayJson.GetStringOrEmpty(part, "type") == "text" { part["text"] } else { node }

    internal func ResolveReadAgentId(id string) string {
        let rawId = id.Trim()
        if IsNormalizedReplay || !AgentIdMap.TryGetValue(rawId, out let alias) {
            return id
        }
        for c in alias {
            if char.IsControl(c) || c == '\u2028' || c == '\u2029' {
                return id
            }
        }
        if readAgentFieldDelimiter.IsMatch(alias) {
            return id
        }
        let leading = id.Length - id.TrimStart().Length
        return id.Substring(0, leading) + alias + id.Substring(leading + rawId.Length)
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

    internal func MapBackgroundAgentId(rawId string, configuredName string?) string {
        if AgentIdMap.TryGetValue(rawId, out let existing) {
            return existing
        }
        var stable string = ""
        if !string.IsNullOrWhiteSpace(configuredName) {
            let baseName = configuredName.Trim()
            if allocatedAgentNames.Add(baseName) {
                stable = baseName
            } else {
                var suffix = 1
                while !allocatedAgentNames.Add("$baseName-$suffix") {
                    suffix += 1
                }
                stable = "$baseName-$suffix"
            }
        } else {
            while true {
                let candidate = if nextBackgroundAgentIndex == 0 { "background-agent" } else { "background-agent-$nextBackgroundAgentIndex" }
                nextBackgroundAgentIndex += 1
                if allocatedAgentNames.Add(candidate) {
                    stable = candidate
                    break
                }
            }
        }
        AddAgentIdMapping(rawId, stable)
        return stable
    }

    internal func MapApiAgentId(rawId string) string {
        if AgentIdMap.TryGetValue(rawId, out let existing) {
            return existing
        }
        var stable string = ""
        while true {
            let candidate = if nextApiAgentIndex == 0 { "api-agent" } else { "api-agent-$nextApiAgentIndex" }
            nextApiAgentIndex += 1
            if allocatedAgentNames.Add(candidate) {
                stable = candidate
                break
            }
        }
        AddAgentIdMapping(rawId, stable)
        return stable
    }

    private func AddAgentIdMapping(rawId string, stable string) {
        AgentIdMap[rawId] = stable
        agentIdMatcherDirty = true
    }

    private func CompileAgentIdMatcher() Regex? {
        let aliases = AgentIdMap.Where(p -> p.Key.Length > 0 && p.Key != p.Value)
            .OrderByDescending(p -> p.Key.Length).Select(p -> Regex.Escape(p.Key)).ToArray()
        return if aliases.Length == 0 { nil } else {
            Regex("(?<![\\w-])(?:" + string.Join("|", aliases) + ")(?![\\w-])", RegexOptions.CultureInvariant)
        }
    }

    internal func ApplyAgentIdReplacements(text string) string {
        if string.IsNullOrEmpty(text) {
            return text
        }
        if agentIdMatcherDirty {
            agentIdMatcher = CompileAgentIdMatcher()
            agentIdMatcherDirty = false
        }
        return agentIdMatcher?.Replace(text, match -> AgentIdMap[match.Value]) ?? text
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
        let interruptions = HashSet[int32]()
        let relocatedImages = Dictionary[int32, RelocatedImageOrigin]()
        let sourceCounts = Dictionary[int32, int32]()
        for i in 0 ... Messages.Count {
            if Messages[i] is JsonObject msg {
                if OriginalToolInterruptions.Contains(msg) { let _ = interruptions.Add(i) }
                if OriginalRelocatedImages.TryGetValue(msg, out let origin) { relocatedImages.Add(i, origin) }
                if OriginalSourceImageCounts.TryGetValue(msg, out let count) { sourceCounts.Add(i, count) }
            }
        }
        return NormalizedReplayRequest(Messages, ResponseFormat, HasResponseFormat, mappings, interruptions, relocatedImages, sourceCounts)
    }
}
