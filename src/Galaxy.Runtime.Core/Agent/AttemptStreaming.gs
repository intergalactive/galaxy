package Galaxy.Runtime.Core

import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading.Tasks

internal sealed class RunStreamProgress {
    private var bytes int64

    internal func Add(size int64) int64 {
        bytes += Math.Min(size, int64.MaxValue - bytes)
        return bytes
    }
}

internal sealed class AttemptStreaming(writer SessionEventCore.RunWriter, progress RunStreamProgress,
                                       agentId string?, parentToolCallId string?) {
    private let messages List[string] = List[string]()
    private let reasoning Dictionary[int32, string] = Dictionary[int32, string]()

    internal func MessageId(index int32) string? -> if index < messages.Count { messages[index] } else { nil }

    internal func ReasoningId(index int32) string? ->
        if reasoning.TryGetValue(index, out let id) { id } else { nil }

    internal async func PublishAsync(chunk StreamingChunk) ValueTask {
        let visible = if chunk.SyntheticSeparator { chunk.Content?.Substring(2) } else { chunk.Content }
        let content = if chunk.DisplayReasoning { nil } else { visible }
        let thought = if chunk.DisplayReasoning { visible } else { chunk.ReasoningContent }
        if chunk.MessageStart == true || (messages.Count == 0 && !string.IsNullOrEmpty(content)) {
            let id = Guid.NewGuid().ToString("N")
            messages.Add(id)
            await EmitAsync(AssistantMessageStartEventBuilder(id).WithPhase(chunk.Phase)).ConfigureAwait(false)
        }
        if let text = content {
            if text != "" {
                let builder = AssistantMessageDeltaEventBuilder(messages[messages.Count - 1], text)
                    .WithParentToolCallId(parentToolCallId)
                await EmitAsync(builder).ConfigureAwait(false)
            }
        }
        if let text = thought {
            if text != "" {
                let index = Math.Max(0, messages.Count - 1)
                let id = if reasoning.TryGetValue(index, out let known) { known } else {
                    let created = Guid.NewGuid().ToString("N")
                    reasoning.Add(index, created)
                    created
                }
                await EmitAsync(AssistantReasoningDeltaEventBuilder(id, text)).ConfigureAwait(false)
            }
        }
        for delta in chunk.ToolCallDeltas {
            let builder = AssistantToolCallDeltaEventBuilder(delta.ToolCallId, delta.InputDelta)
                .WithToolName(delta.ToolName).WithToolType(delta.ToolType)
            await EmitAsync(builder).ConfigureAwait(false)
        }
        if chunk.Size > 0L {
            await EmitAsync(AssistantStreamingDeltaEventBuilder(progress.Add(chunk.Size))).ConfigureAwait(false)
        }
    }

    private func EmitAsync(builder SessionEventBuilder) Task[RecordedSessionEvent?] ->
        writer.EmitAsync(EventEmission(builder.EventType, builder.BuildRawData(), true, agentId))

    shared {
        internal func ReasoningEvent(assistant JsonElement, content string, streamedId string?) EventEmission {
            let id = streamedId ?? EventEmissionFields.Text(assistant, "reasoningOpaque") ?? Guid.NewGuid().ToString("N")
            let builder = AssistantReasoningEventBuilder(id, content)
                .WithTurnId(EventEmissionFields.Text(assistant, "turnId"))
                .WithApiCallId(EventEmissionFields.Text(assistant, "apiCallId"))
                .WithModel(EventEmissionFields.Text(assistant, "model"))
            return EventEmission(builder.EventType, builder.BuildRawData(), true)
        }
    }
}
