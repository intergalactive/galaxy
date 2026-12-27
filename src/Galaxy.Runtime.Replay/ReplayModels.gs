package Galaxy.Runtime.Replay

import Galaxy.Base.Replay
import System
import System.Collections.Frozen
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Linq
import System.Text.Json.Nodes

public enum ReplayRuleSection {
    RequestComparison,
    MessageLevel,
    EnvironmentValues,
    ToolResults
}

public interface IReplayNormalizationRule {
    prop Id string { get; }
    prop Section ReplayRuleSection { get; }
    prop Name string { get; }
    prop Order int32 { get; }
    func Apply(state ReplayNormalizationState);
}

public class ReplayToolResultNormalizer {
    public let Name string
    public let ToolName string?
    // Opt in to decoded string values instead of receiving the whole result.
    public let DecodeJsonStringValues bool
    private let transform Func[string, string]

    public init(name string, toolName string?, transform Func[string, string], decodeJsonStringValues bool = false) {
        ArgumentException.ThrowIfNullOrWhiteSpace(name)
        ArgumentNullException.ThrowIfNull(transform)
        Name = name
        ToolName = if string.IsNullOrWhiteSpace(toolName) { nil } else { toolName }
        DecodeJsonStringValues = decodeJsonStringValues
        this.transform = transform
    }

    public func MatchesTool(normalizedToolName string?, rawToolName string?) bool {
        if ToolName == nil {
            return true
        }
        return string.Equals(ToolName, normalizedToolName, StringComparison.Ordinal) ||
               string.Equals(ToolName, rawToolName, StringComparison.Ordinal)
    }

    public func Apply(content string) string -> transform(content)

    shared {
        public func ForAllTools(name string, transform Func[string, string], decodeJsonStringValues bool = false) ReplayToolResultNormalizer ->
            ReplayToolResultNormalizer(name, nil, transform, decodeJsonStringValues)

        public func ForTool(name string, toolName string, transform Func[string, string], decodeJsonStringValues bool = false) ReplayToolResultNormalizer {
            ArgumentException.ThrowIfNullOrWhiteSpace(toolName)
            return ReplayToolResultNormalizer(name, toolName, transform, decodeJsonStringValues)
        }
    }
}

public class ReplayNormalizationOptions {
    public let WorkingDirectory string
    public let SessionDirectory string
    public let ExtraToolNormalizers IReadOnlyList[ReplayToolResultNormalizer]
    public let WindowsPathFlavor bool

    public init(
        workingDirectory string = "",
        sessionDirectory string = "",
        extraToolNormalizers IEnumerable[ReplayToolResultNormalizer]? = nil,
        windowsPathFlavor bool = false
    ) {
        WorkingDirectory = workingDirectory ?? ""
        SessionDirectory = sessionDirectory ?? ""
        WindowsPathFlavor = windowsPathFlavor
        ExtraToolNormalizers = if extraToolNormalizers == nil {
            Array.AsReadOnly[ReplayToolResultNormalizer](Array.Empty[ReplayToolResultNormalizer]())
        } else {
            Array.AsReadOnly[ReplayToolResultNormalizer](extraToolNormalizers.ToArray())
        }
    }

    shared {
        public let Default ReplayNormalizationOptions = ReplayNormalizationOptions()
    }
}

public class ReplayRequestInput {
    private let body JsonObject
    // Raw inputs remain editable; normalized inputs keep their body and provenance together.
    public prop Body JsonObject -> if IsNormalizedReplay { CopyBody() } else { body }
    public let Headers IReadOnlyDictionary[string, string]?
    public let Endpoint string?
    internal prop IsNormalizedReplay bool -> ToolInterruptions != nil
    internal let ToolInterruptions FrozenSet[int32]? = nil
    internal let RelocatedImages IReadOnlyDictionary[int32, RelocatedImageOrigin]? = nil
    internal let SourceImageCounts IReadOnlyDictionary[int32, int32]? = nil

    public init(
        body JsonObject,
        headers IReadOnlyDictionary[string, string]? = nil,
        endpoint string? = nil
    ) {
        ArgumentNullException.ThrowIfNull(body)
        this.body = body
        Headers = headers
        Endpoint = endpoint
    }

    internal init(body JsonObject, toolInterruptions FrozenSet[int32]?,
                  relocatedImages IReadOnlyDictionary[int32, RelocatedImageOrigin]? = nil,
                  sourceImageCounts IReadOnlyDictionary[int32, int32]? = nil) {
        this.body = body
        ToolInterruptions = toolInterruptions
        RelocatedImages = relocatedImages
        SourceImageCounts = sourceImageCounts
    }

    internal func CopyBody() JsonObject -> body.DeepClone().AsObject()

    shared {
        public func Parse(
            requestJson string,
            headers IReadOnlyDictionary[string, string]? = nil,
            endpoint string? = nil
        ) ReplayRequestInput {
            ArgumentException.ThrowIfNullOrWhiteSpace(requestJson)
            if ReplayJson.TryParseJson(requestJson, out let node) && node is JsonObject obj {
                return ReplayRequestInput(obj, headers, endpoint)
            }
            throw ArgumentException("Canonical replay request body must be a JSON object.", "requestJson")
        }
    }
}

public class ReplayNormalizationMappings {
    public let ToolCallIds IReadOnlyDictionary[string, string]
    public let AgentIds IReadOnlyDictionary[string, string]
    public let McpServerIds IReadOnlyDictionary[string, string]
    public let McpSkillHashes IReadOnlyDictionary[string, string]
    public let McpManifests IReadOnlyDictionary[string, string]

    internal init(
        toolCallIds Dictionary[string, string],
        agentIds Dictionary[string, string],
        mcpServerIds Dictionary[string, string],
        mcpSkillHashes Dictionary[string, string],
        mcpManifests Dictionary[string, string]
    ) {
        ToolCallIds = ReadOnlyDictionary[string, string](Dictionary[string, string](toolCallIds, StringComparer.Ordinal))
        AgentIds = ReadOnlyDictionary[string, string](Dictionary[string, string](agentIds, StringComparer.Ordinal))
        McpServerIds = ReadOnlyDictionary[string, string](Dictionary[string, string](mcpServerIds, StringComparer.Ordinal))
        McpSkillHashes = ReadOnlyDictionary[string, string](Dictionary[string, string](mcpSkillHashes, StringComparer.Ordinal))
        McpManifests = ReadOnlyDictionary[string, string](Dictionary[string, string](mcpManifests, StringComparer.Ordinal))
    }
}

public class NormalizedReplayRequest {
    private let messages JsonArray
    private let responseFormat JsonNode?
    public prop Messages JsonArray -> messages.DeepClone().AsArray()
    public prop ResponseFormat JsonNode? -> ReplayJson.Clone(responseFormat)
    public let HasResponseFormat bool
    public let Mappings ReplayNormalizationMappings
    internal let ToolInterruptions FrozenSet[int32]
    internal let RelocatedImages FrozenDictionary[int32, RelocatedImageOrigin]
    internal let SourceImageCounts FrozenDictionary[int32, int32]

    internal init(messages JsonArray, responseFormat JsonNode?, hasResponseFormat bool, mappings ReplayNormalizationMappings,
                  toolInterruptions IReadOnlySet[int32], relocatedImages Dictionary[int32, RelocatedImageOrigin]? = nil,
                  sourceImageCounts Dictionary[int32, int32]? = nil) {
        this.messages = messages.DeepClone().AsArray()
        this.responseFormat = ReplayJson.Clone(responseFormat)
        HasResponseFormat = hasResponseFormat
        Mappings = mappings
        ToolInterruptions = toolInterruptions.ToFrozenSet()
        RelocatedImages = relocatedImages?.ToFrozenDictionary() ?? FrozenDictionary[int32, RelocatedImageOrigin].Empty
        SourceImageCounts = sourceImageCounts?.ToFrozenDictionary() ?? FrozenDictionary[int32, int32].Empty
    }

    public func ToJsonObject() JsonObject {
        let obj = JsonObject()
        obj["messages"] = Messages
        if HasResponseFormat {
            obj["response_format"] = ResponseFormat
        }
        return obj
    }

    public func ToJson() string -> ReplayJson.WriteCompact(ToJsonObject())

    // Normalization provenance is not serialized with the request body.
    public func ToReplayInput() ReplayRequestInput ->
        ReplayRequestInput(ToJsonObject(), ToolInterruptions, RelocatedImages, SourceImageCounts)
}
