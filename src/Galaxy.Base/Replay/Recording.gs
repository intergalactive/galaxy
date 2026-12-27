package Galaxy.Base.Replay

import System.Collections.Immutable
import System
import System.Linq
import System.Text.Json

internal data class Recording(Format int32, RuntimeVersion string, Models ImmutableArray[ModelEntry],
                              Conversations ImmutableArray[Conversation])

internal data class ModelEntry(Provider string?, Id string, Limits ModelLimits?)
internal data class ModelLimits(ContextWindow int64?, MaxPromptTokens int64?, MaxOutputTokens int64?, ServedWindow int64?)
internal data class Conversation(Messages ImmutableArray[RecordedMessage], ResponseFormat JsonElement?,
                                 Error ErrorReply?, Hold bool)
internal enum RecordedRole { System, User, Assistant, Tool }
internal enum RecordedFinishReason { Stop, Length, ToolCalls }
internal data struct RelocatedImageOrigin(ResultIndex int32, ImageIndex int32)
internal data class RecordedMessage(Role RecordedRole, Content string, ToolCalls ImmutableArray[RecordedToolCall],
                                    ToolCallId string?, Reasoning string?, FinishReason RecordedFinishReason,
                                    Usage RecordedUsage?, Stamps RecordedStamps?, RelocatedImage RelocatedImageOrigin?,
                                    ToolInterrupted bool?, SourceImageCount int32? = nil)
internal enum RecordedToolCallKind { Function, Custom }
internal data class RecordedToolCall(Id string, Name string, Kind RecordedToolCallKind, Payload string)
internal data class RecordedUsage(InputTokens int64, OutputTokens int64, CacheReadTokens int64, CacheWriteTokens int64,
                                  ReasoningTokens int64, CostUsd float64?)
internal data class RecordedStamps(System string?, Tools string?, Injected string?, Options string?,
                                   Model string?, Origin string?, Wire string?)
internal data class ErrorReply(Status int32, Code string?, Message string, RetryAfter float64?)

internal sealed class RecordingIndex(recording Recording) {
    internal let Recording Recording = recording
    internal let ModelsById ImmutableDictionary[string, ImmutableArray[ModelEntry]] =
        recording.Models.GroupBy(model -> model.Id, StringComparer.Ordinal).ToImmutableDictionary(
            group -> group.Key, group -> group.ToImmutableArray(), StringComparer.Ordinal)
}
