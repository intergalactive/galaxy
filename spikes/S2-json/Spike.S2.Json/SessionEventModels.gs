package Spike.S2.Json

import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Serialization

// Hand-written G# partial DTOs shaped as P01's schema code generator will emit.
// Every wire DTO is a partial class registered on SpikeJsonContext for gsgen
// System.Text.Json.SourceGeneration metadata emission (zero runtime reflection).

public partial class SessionStartData {
    @JsonPropertyName("sessionId")
    public prop SessionId string

    @JsonPropertyName("version")
    public prop Version int32

    @JsonPropertyName("producer")
    public prop Producer string

    @JsonPropertyName("copilotVersion")
    public prop CopilotVersion string

    @JsonPropertyName("startTime")
    public prop StartTime string

    @JsonPropertyName("selectedModel")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop SelectedModel string?

    public init() {
        SessionId = ""
        Version = 0
        Producer = ""
        CopilotVersion = ""
        StartTime = ""
        SelectedModel = nil
    }
}

public partial class AttachmentItem {
    @JsonPropertyName("type")
    public prop Type string

    @JsonPropertyName("path")
    public prop Path string

    @JsonPropertyName("displayName")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop DisplayName string?

    public init() {
        Type = ""
        Path = ""
        DisplayName = nil
    }
}

public partial class UserMessageData {
    @JsonPropertyName("content")
    public prop Content string

    @JsonPropertyName("transformedContent")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop TransformedContent string?

    @JsonPropertyName("source")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Source string?

    @JsonPropertyName("attachments")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Attachments List[AttachmentItem]?

    public init() {
        Content = ""
        TransformedContent = nil
        Source = nil
        Attachments = nil
    }
}

public partial class ToolRequestItem {
    @JsonPropertyName("toolCallId")
    public prop ToolCallId string

    @JsonPropertyName("name")
    public prop Name string

    // Use JsonElement (default = JsonValueKind.Undefined) with WhenWritingDefault so
    // an explicit "arguments":null (JsonValueKind.Null) round-trips as "arguments":null
    // while an omitted "arguments" property stays omitted.
    @JsonPropertyName("arguments")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)
    public prop Arguments JsonElement

    public init() {
        ToolCallId = ""
        Name = ""
        Arguments = default(JsonElement)
    }
}

public partial class AssistantMessageData {
    @JsonPropertyName("messageId")
    public prop MessageId string

    @JsonPropertyName("content")
    public prop Content string

    @JsonPropertyName("toolRequests")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop ToolRequests List[ToolRequestItem]?

    @JsonPropertyName("parentToolCallId")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop ParentToolCallId string?

    public init() {
        MessageId = ""
        Content = ""
        ToolRequests = nil
        ParentToolCallId = nil
    }
}

public partial class ToolResultPayload {
    @JsonPropertyName("content")
    public prop Content string

    @JsonPropertyName("detailedContent")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop DetailedContent string?

    public init() {
        Content = ""
        DetailedContent = nil
    }
}

public partial class ToolErrorPayload {
    @JsonPropertyName("message")
    public prop Message string

    @JsonPropertyName("code")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Code string?

    public init() {
        Message = ""
        Code = nil
    }
}

public partial class ToolExecutionCompleteData {
    @JsonPropertyName("toolCallId")
    public prop ToolCallId string

    @JsonPropertyName("success")
    public prop Success bool

    @JsonPropertyName("result")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Result ToolResultPayload?

    @JsonPropertyName("error")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Error ToolErrorPayload?

    public init() {
        ToolCallId = ""
        Success = false
        Result = nil
        Error = nil
    }
}

// Wire envelope carrying the 03 §4.1 common fields with raw JsonElement data.
// Because STJ native @JsonPolymorphic drops the unrecognized type discriminator
// (and throws if a base class declares a 'type' property), P01's generator uses
// this source-generated envelope DTO plus a switch dispatcher.
public partial class SessionEventEnvelope {
    @JsonPropertyName("id")
    public prop Id string

    @JsonPropertyName("timestamp")
    public prop Timestamp string

    @JsonPropertyName("parentId")
    public prop ParentId string?

    @JsonPropertyName("type")
    public prop Type string

    @JsonPropertyName("data")
    public prop Data JsonElement

    @JsonPropertyName("ephemeral")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Ephemeral bool?

    @JsonPropertyName("agentId")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop AgentId string?

    public init() {
        Id = ""
        Timestamp = ""
        ParentId = nil
        Type = ""
        Data = default(JsonElement)
        Ephemeral = nil
        AgentId = nil
    }
}

// Closed G# discriminated event hierarchy enabling exhaustive switch without default.
public sealed class SessionEvent {
    public prop Id string
    public prop Timestamp string
    public prop ParentId string?
    public prop Type string
    public prop Ephemeral bool?
    public prop AgentId string?

    internal init(
        id string,
        timestamp string,
        parentId string?,
        type string,
        ephemeral bool?,
        agentId string?
    ) {
        Id = id
        Timestamp = timestamp
        ParentId = parentId
        Type = type
        Ephemeral = ephemeral
        AgentId = agentId
    }
}

public class SessionStartEvent : SessionEvent {
    public prop Data SessionStartData

    public init(envelope SessionEventEnvelope, data SessionStartData) : base(
        envelope.Id,
        envelope.Timestamp,
        envelope.ParentId,
        "session.start",
        envelope.Ephemeral,
        envelope.AgentId
    ) {
        Data = data
    }
}

public class UserMessageEvent : SessionEvent {
    public prop Data UserMessageData

    public init(envelope SessionEventEnvelope, data UserMessageData) : base(
        envelope.Id,
        envelope.Timestamp,
        envelope.ParentId,
        "user.message",
        envelope.Ephemeral,
        envelope.AgentId
    ) {
        Data = data
    }
}

public class AssistantMessageEvent : SessionEvent {
    public prop Data AssistantMessageData

    public init(envelope SessionEventEnvelope, data AssistantMessageData) : base(
        envelope.Id,
        envelope.Timestamp,
        envelope.ParentId,
        "assistant.message",
        envelope.Ephemeral,
        envelope.AgentId
    ) {
        Data = data
    }
}

public class ToolExecutionCompleteEvent : SessionEvent {
    public prop Data ToolExecutionCompleteData

    public init(envelope SessionEventEnvelope, data ToolExecutionCompleteData) : base(
        envelope.Id,
        envelope.Timestamp,
        envelope.ParentId,
        "tool.execution_complete",
        envelope.Ephemeral,
        envelope.AgentId
    ) {
        Data = data
    }
}

public class UnknownSessionEvent : SessionEvent {
    public prop RawData JsonElement

    public init(envelope SessionEventEnvelope, rawData JsonElement) : base(
        envelope.Id,
        envelope.Timestamp,
        envelope.ParentId,
        envelope.Type,
        envelope.Ephemeral,
        envelope.AgentId
    ) {
        RawData = rawData
    }
}

public class InvalidRpcParamsException : Exception {
    public init(message string) : base(message) { }
    public init(message string, inner Exception) : base(message, inner) { }
}

// Generated-style envelope + switch codec (zero reflection, gsgen JsonTypeInfo only).
public shared class SessionEventCodec {
    public func Deserialize(utf8Json ReadOnlySpan[uint8]) SessionEvent {
        try {
            let envelope = JsonSerializer.Deserialize(utf8Json, SpikeJsonContext.EventContext.SessionEventEnvelope)
            if envelope == nil {
                throw InvalidRpcParamsException("Session event JSON deserialized to null.")
            }
            return DispatchEnvelope(envelope)
        } catch (ex InvalidRpcParamsException) {
            rethrow
        } catch (ex JsonException) {
            throw InvalidRpcParamsException("Invalid session event parameter payload: ${ex.Message}", ex)
        }
    }

    public func Deserialize(json string) SessionEvent {
        try {
            let envelope = JsonSerializer.Deserialize(json, SpikeJsonContext.EventContext.SessionEventEnvelope)
            if envelope == nil {
                throw InvalidRpcParamsException("Session event JSON deserialized to null.")
            }
            return DispatchEnvelope(envelope)
        } catch (ex InvalidRpcParamsException) {
            rethrow
        } catch (ex JsonException) {
            throw InvalidRpcParamsException("Invalid session event parameter payload: ${ex.Message}", ex)
        }
    }

    private func DispatchEnvelope(envelope SessionEventEnvelope) SessionEvent {
        if string.IsNullOrEmpty(envelope.Type) {
            throw InvalidRpcParamsException("Missing or empty 'type' discriminator on session event.")
        }
        if envelope.Data.ValueKind == JsonValueKind.Undefined {
            throw InvalidRpcParamsException("Missing required 'data' property on session event '${envelope.Type}'.")
        }

        switch envelope.Type {
            case "session.start" {
                let data = DeserializeTypedData(envelope.Data, SpikeJsonContext.EventContext.SessionStartData, "session.start")
                return SessionStartEvent(envelope, data)
            }
            case "user.message" {
                let data = DeserializeTypedData(envelope.Data, SpikeJsonContext.EventContext.UserMessageData, "user.message")
                return UserMessageEvent(envelope, data)
            }
            case "assistant.message" {
                let data = DeserializeTypedData(envelope.Data, SpikeJsonContext.EventContext.AssistantMessageData, "assistant.message")
                return AssistantMessageEvent(envelope, data)
            }
            case "tool.execution_complete" {
                let data = DeserializeTypedData(envelope.Data, SpikeJsonContext.EventContext.ToolExecutionCompleteData, "tool.execution_complete")
                return ToolExecutionCompleteEvent(envelope, data)
            }
            default {
                return UnknownSessionEvent(envelope, envelope.Data.Clone())
            }
        }
    }

    private func DeserializeTypedData[TData](
        rawData JsonElement,
        typeInfo System.Text.Json.Serialization.Metadata.JsonTypeInfo[TData],
        eventType string
    ) TData {
        if rawData.ValueKind != JsonValueKind.Object {
            throw InvalidRpcParamsException("Expected JSON object 'data' for '$eventType' event, got ${rawData.ValueKind}.")
        }
        let rawUtf8 = System.Text.Encoding.UTF8.GetBytes(rawData.GetRawText())
        let parsed = JsonSerializer.Deserialize(ReadOnlySpan[uint8](rawUtf8), typeInfo)
        if parsed == nil {
            throw InvalidRpcParamsException("Missing or null 'data' for '$eventType' event.")
        }
        return parsed!!
    }

    public func SerializeToUtf8Bytes(evt SessionEvent) []uint8 {
        let dataElement = switch evt {
            case startEvt is SessionStartEvent: JsonSerializer.SerializeToElement(startEvt.Data, SpikeJsonContext.EventContext.SessionStartData)
            case userEvt is UserMessageEvent: JsonSerializer.SerializeToElement(userEvt.Data, SpikeJsonContext.EventContext.UserMessageData)
            case assistantEvt is AssistantMessageEvent: JsonSerializer.SerializeToElement(assistantEvt.Data, SpikeJsonContext.EventContext.AssistantMessageData)
            case toolEvt is ToolExecutionCompleteEvent: JsonSerializer.SerializeToElement(toolEvt.Data, SpikeJsonContext.EventContext.ToolExecutionCompleteData)
            case unknownEvt is UnknownSessionEvent: unknownEvt.RawData
        }

        let envelope = SessionEventEnvelope{
            Id: evt.Id,
            Timestamp: evt.Timestamp,
            ParentId: evt.ParentId,
            Type: evt.Type,
            Data: dataElement,
            Ephemeral: evt.Ephemeral,
            AgentId: evt.AgentId
        }
        return JsonSerializer.SerializeToUtf8Bytes(envelope, SpikeJsonContext.EventContext.SessionEventEnvelope)
    }
}
