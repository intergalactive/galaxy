package Galaxy.Runtime.Replay

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json.Nodes
import System.Text.RegularExpressions

internal class UserPartState {
    internal var Text string
    internal let IsImage bool
    internal var HadRemoval bool = false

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

    internal let UserParts Dictionary[JsonObject, List[UserPartState]] = Dictionary[JsonObject, List[UserPartState]]()
    internal let UserMessageHadRemovals HashSet[JsonObject] = HashSet[JsonObject]()
    internal let ToolNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal let RawToolNameByCallId Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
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
        CanonicalWorkingDirectory = ReplayJson.NormalizeWorkingDirectoryPrefix(options.WorkingDirectory)
        CanonicalSessionDirectory = ReplayJson.NormalizeWorkingDirectoryPrefix(options.SessionDirectory)
        WorkingDirectoryPattern = ReplayJson.BuildDirectoryPattern(options.WorkingDirectory, options.WindowsPathFlavor)
        SessionDirectoryPattern = ReplayJson.BuildDirectoryPattern(options.SessionDirectory, options.WindowsPathFlavor)
    }

    internal func TransformUserTexts(transform Func[string, string], markRemovalOnChange bool) {
        for item in Messages {
            if item is JsonObject msg {
                if ReplayJson.GetStringOrEmpty(msg, "role") != "user" {
                    continue
                }
                if UserParts.TryGetValue(msg, out let parts) {
                    var changed = false
                    for part in parts {
                        if part.IsImage {
                            continue
                        }
                        let updated = transform(part.Text)
                        if updated != part.Text {
                            part.Text = updated
                            if markRemovalOnChange {
                                part.HadRemoval = true
                                let _ = UserMessageHadRemovals.Add(msg)
                            }
                            changed = true
                        }
                    }
                    if changed {
                        msg["content"] = JsonValue.Create(string.Join("\n", parts.Select(p -> p.Text)))
                    }
                    continue
                }
                if msg.TryGetPropertyValue("content", out let node) && ReplayJson.TryGetString(node, out let text) {
                    let updated = transform(text)
                    if updated != text {
                        msg["content"] = JsonValue.Create(updated)
                        if markRemovalOnChange {
                            let _ = UserMessageHadRemovals.Add(msg)
                        }
                    }
                }
            }
        }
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

    internal func TransformMessageTextParts(msg JsonObject, transform Func[string, string]) {
        if !msg.TryGetPropertyValue("content", out let content) || content == nil {
            return
        }
        if ReplayJson.TryGetString(content, out let text) {
            let updated = transform(text)
            if updated != text {
                msg["content"] = JsonValue.Create(updated)
            }
            return
        }
        if content is JsonArray parts {
            for idx in 0 ... parts.Count {
                let element = parts[idx]
                if element is JsonObject partObj {
                    let kind = ReplayJson.GetStringOrEmpty(partObj, "type")
                    if kind == "image_url" || kind == "image" || kind == "file" || kind == "tool_reference" {
                        continue
                    }
                    if partObj.TryGetPropertyValue("text", out let textNode) && ReplayJson.TryGetString(textNode, out let partText) {
                        let updated = transform(partText)
                        if updated != partText {
                            partObj["text"] = JsonValue.Create(updated)
                        }
                    }
                } else if ReplayJson.TryGetString(element, out let rawPart) {
                    let updated = transform(rawPart)
                    if updated != rawPart {
                        parts[idx] = JsonValue.Create(updated)
                    }
                }
            }
        }
    }

    internal func TransformToolTexts(toolFilter string?, transform Func[string, string]) {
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
                TransformMessageTextParts(msg, transform)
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
        let ordered = AgentIdMap.OrderByDescending(p -> p.Key.Length).ToList()
        var result = text
        for pair in ordered {
            if pair.Key != pair.Value && result.Contains(pair.Key, StringComparison.Ordinal) {
                result = result.Replace(pair.Key, pair.Value, StringComparison.Ordinal)
            }
        }
        return result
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
        return NormalizedReplayRequest(Messages, ResponseFormat, mappings)
    }
}
