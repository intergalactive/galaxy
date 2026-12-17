package Spike.S2.Json

import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Serialization

// Empirical probe for STJ native @JsonPolymorphic behavior in .NET 11 + gsgen.
// Tests two configurations:
//   1. NativePolyEventBase: @JsonPolymorphic(TypeDiscriminatorPropertyName="type",
//      IgnoreUnrecognizedTypeDiscriminators=true) with @JsonExtensionData and no 'type' property.
//   2. NativeCollidingBaseEvent: @JsonPolymorphic(TypeDiscriminatorPropertyName="type", ...)
//      with a declared @JsonPropertyName("type") property on the base class.

@JsonPolymorphic(TypeDiscriminatorPropertyName = "type", IgnoreUnrecognizedTypeDiscriminators = true)
@JsonDerivedType(typeof(NativeSessionStartEvent), "session.start")
@JsonDerivedType(typeof(NativeUserMessageEvent), "user.message")
@JsonDerivedType(typeof(NativeAssistantMessageEvent), "assistant.message")
@JsonDerivedType(typeof(NativeToolExecutionCompleteEvent), "tool.execution_complete")
public open partial class NativePolyEventBase {
    @JsonPropertyName("id")
    public prop Id string

    @JsonPropertyName("timestamp")
    public prop Timestamp string

    @JsonPropertyName("parentId")
    public prop ParentId string?

    @JsonPropertyName("ephemeral")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Ephemeral bool?

    @JsonPropertyName("agentId")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop AgentId string?

    @JsonExtensionData
    public prop ExtensionData Dictionary[string, JsonElement]?

    public init() {
        Id = ""
        Timestamp = ""
        ParentId = nil
        Ephemeral = nil
        AgentId = nil
        ExtensionData = nil
    }
}

public partial class NativeSessionStartEvent : NativePolyEventBase {
    @JsonPropertyName("data")
    public prop Data SessionStartData?

    public init() {
        Data = nil
    }
}

public partial class NativeUserMessageEvent : NativePolyEventBase {
    @JsonPropertyName("data")
    public prop Data UserMessageData?

    public init() {
        Data = nil
    }
}

public partial class NativeAssistantMessageEvent : NativePolyEventBase {
    @JsonPropertyName("data")
    public prop Data AssistantMessageData?

    public init() {
        Data = nil
    }
}

public partial class NativeToolExecutionCompleteEvent : NativePolyEventBase {
    @JsonPropertyName("data")
    public prop Data ToolExecutionCompleteData?

    public init() {
        Data = nil
    }
}

@JsonPolymorphic(TypeDiscriminatorPropertyName = "type", IgnoreUnrecognizedTypeDiscriminators = true)
@JsonDerivedType(typeof(NativeCollidingDerivedEvent), "session.start")
public open partial class NativeCollidingBaseEvent {
    @JsonPropertyName("id")
    public prop Id string

    @JsonPropertyName("type")
    public prop Type string

    public init() {
        Id = ""
        Type = ""
    }
}

public partial class NativeCollidingDerivedEvent : NativeCollidingBaseEvent {
    @JsonPropertyName("data")
    public prop Data SessionStartData?

    public init() {
        Data = nil
    }
}

public partial class NativePolymorphismProbeResult {
    @JsonPropertyName("knownRuntimeType")
    public prop KnownRuntimeType string

    @JsonPropertyName("knownOutOfOrderMatched")
    public prop KnownOutOfOrderMatched bool

    @JsonPropertyName("knownExtensionDataKeyCount")
    public prop KnownExtensionDataKeyCount int32

    @JsonPropertyName("unknownRuntimeType")
    public prop UnknownRuntimeType string

    @JsonPropertyName("unknownExtensionDataHasType")
    public prop UnknownExtensionDataHasType bool

    @JsonPropertyName("unknownExtensionDataHasData")
    public prop UnknownExtensionDataHasData bool

    @JsonPropertyName("unknownExtensionDataKeyCount")
    public prop UnknownExtensionDataKeyCount int32

    @JsonPropertyName("unknownReserializedHasType")
    public prop UnknownReserializedHasType bool

    @JsonPropertyName("unknownReserializedJson")
    public prop UnknownReserializedJson string

    @JsonPropertyName("collidingTypePropertyThrew")
    public prop CollidingTypePropertyThrew bool

    @JsonPropertyName("collidingExceptionType")
    public prop CollidingExceptionType string

    @JsonPropertyName("collidingExceptionMessage")
    public prop CollidingExceptionMessage string

    public init() {
        KnownRuntimeType = ""
        KnownOutOfOrderMatched = false
        KnownExtensionDataKeyCount = 0
        UnknownRuntimeType = ""
        UnknownExtensionDataHasType = false
        UnknownExtensionDataHasData = false
        UnknownExtensionDataKeyCount = 0
        UnknownReserializedHasType = false
        UnknownReserializedJson = ""
        CollidingTypePropertyThrew = false
        CollidingExceptionType = ""
        CollidingExceptionMessage = ""
    }
}

public shared class NativePolymorphismProbeRunner {
    public func Run(knownOutOfOrderJson string, unknownEventJson string) NativePolymorphismProbeResult {
        let result = NativePolymorphismProbeResult()

        let known = JsonSerializer.Deserialize(knownOutOfOrderJson, SpikeJsonContext.Default.NativePolyEventBase)
        result.KnownRuntimeType = known?.GetType().Name ?? "null"
        result.KnownOutOfOrderMatched = known is NativeSessionStartEvent
        result.KnownExtensionDataKeyCount = known?.ExtensionData?.Count ?? 0

        let unknown = JsonSerializer.Deserialize(unknownEventJson, SpikeJsonContext.Default.NativePolyEventBase)
        result.UnknownRuntimeType = unknown?.GetType().Name ?? "null"
        if unknown != nil {
            let ext = unknown.ExtensionData
            result.UnknownExtensionDataKeyCount = ext?.Count ?? 0
            result.UnknownExtensionDataHasType = ext != nil && ext.ContainsKey("type")
            result.UnknownExtensionDataHasData = ext != nil && ext.ContainsKey("data")

            let reserialized = JsonSerializer.Serialize(unknown, SpikeJsonContext.Default.NativePolyEventBase)
            result.UnknownReserializedJson = reserialized
            using let reDoc = JsonDocument.Parse(reserialized)
            result.UnknownReserializedHasType = reDoc.RootElement.TryGetProperty("type", out _)
        }

        try {
            let _ = JsonSerializer.Deserialize(unknownEventJson, SpikeJsonContext.Default.NativeCollidingBaseEvent)
            result.CollidingTypePropertyThrew = false
        } catch (ex Exception) {
            result.CollidingTypePropertyThrew = true
            result.CollidingExceptionType = ex.GetType().FullName ?? ex.GetType().Name
            result.CollidingExceptionMessage = ex.Message
        }

        return result
    }
}
