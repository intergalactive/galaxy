package Spike.S2.Json

import System.Text.Json
import System.Text.Json.Serialization

@JsonSourceGenerationOptions(
    AllowOutOfOrderMetadataProperties = true,
    PropertyNameCaseInsensitive = false,
    WriteIndented = false
)
@JsonSerializable(typeof(NativePolyEventBase))
@JsonSerializable(typeof(NativeCollidingBaseEvent))
@JsonSerializable(typeof(NativePolymorphismProbeResult))
@JsonSerializable(typeof(SessionEventEnvelope))
@JsonSerializable(typeof(SessionStartData))
@JsonSerializable(typeof(UserMessageData))
@JsonSerializable(typeof(AssistantMessageData))
@JsonSerializable(typeof(ToolExecutionCompleteData))
public partial class SpikeJsonContext : JsonSerializerContext { }
