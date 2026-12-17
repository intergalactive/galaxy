package Spike.S2.Json

import System.Text.Encodings.Web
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
public partial class SpikeJsonContext : JsonSerializerContext {
    shared {
        private let _eventContext SpikeJsonContext = CreateEventContext()

        public prop EventContext SpikeJsonContext -> _eventContext

        private func CreateEventContext() SpikeJsonContext {
            let options = JsonSerializerOptions()
            options.AllowOutOfOrderMetadataProperties = true
            options.PropertyNameCaseInsensitive = false
            options.WriteIndented = false
            options.Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
            options.Converters.Add(LoneSurrogateSafeStringConverter())
            options.Converters.Add(LoneSurrogateSafeJsonElementConverter())
            return SpikeJsonContext(options)
        }
    }
}
