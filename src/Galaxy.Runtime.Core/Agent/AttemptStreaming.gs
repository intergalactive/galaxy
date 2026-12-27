package Galaxy.Runtime.Core

import Galaxy.Contracts
import Galaxy.Base.Redaction
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.IO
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
    private let buffers Dictionary[(string, string), DeltaBuffer] = Dictionary[(string, string), DeltaBuffer]()

    internal func MessageId(index int32) string? -> if index < messages.Count { messages[index] } else { nil }

    internal func ReasoningId(index int32) string? ->
        if reasoning.TryGetValue(index, out let id) { id } else { nil }

    internal async func PublishAsync(chunk StreamingChunk) ValueTask {
        if chunk.MessageStart == true || (messages.Count == 0 && chunk.CarriesOutput) {
            let id = Guid.NewGuid().ToString("N")
            messages.Add(id)
            await EmitAsync(AssistantMessageStartEventBuilder().WithMessageId(id).WithPhase(chunk.Phase)).ConfigureAwait(false)
        }
        if let text = chunk.Content {
            if text != "" {
                await WriteDeltaAsync("text", messages[messages.Count - 1], text).ConfigureAwait(false)
            }
        }
        if let text = chunk.ReasoningContent {
            if text != "" {
                let index = Math.Max(0, messages.Count - 1)
                let id = if reasoning.TryGetValue(index, out let known) { known } else {
                    let created = Guid.NewGuid().ToString("N")
                    reasoning.Add(index, created)
                    created
                }
                await WriteDeltaAsync("reasoning", id, text).ConfigureAwait(false)
            }
        }
        for delta in chunk.ToolCallDeltas {
            await WriteDeltaAsync("tool", delta.ToolCallId, delta.InputDelta, delta.ToolName, delta.ToolType).ConfigureAwait(false)
        }
        if chunk.Size > 0L {
            await EmitAsync(AssistantStreamingDeltaEventBuilder().WithTotalResponseSizeBytes(progress.Add(chunk.Size))).ConfigureAwait(false)
        }
    }

    internal async func CompleteAsync() ValueTask {
        for entry in buffers {
            let buffer = entry.Value
            buffer.Redactor.Complete()
            let pending = EmitDeltaAsync(entry.Key.Item1, entry.Key.Item2, buffer.Take(), buffer.Name, buffer.ToolType)
            await pending.ConfigureAwait(false)
        }
        buffers.Clear()
    }

    private func WriteDeltaAsync(kind string, id string, text string, name string? = nil, toolType string? = nil) ValueTask {
        if writer.Redaction is RedactionFilter filter {
            let key = (kind, id)
            if !buffers.TryGetValue(key, out var buffer) {
                buffer = DeltaBuffer(filter)
                buffers.Add(key, buffer)
            }
            buffer.Name = name ?? buffer.Name
            buffer.ToolType = toolType ?? buffer.ToolType
            buffer.Redactor.Write(text)
            let safe = buffer.Take()
            if safe == "" { return ValueTask.CompletedTask }
            let delivery = EmitDeltaAsync(kind, id, safe, buffer.Name, buffer.ToolType)
            buffer.Name = nil
            buffer.ToolType = nil
            return delivery
        }
        return EmitDeltaAsync(kind, id, text, name, toolType)
    }

    private async func EmitDeltaAsync(kind string, id string, text string, name string?, toolType string?) ValueTask {
        if text == "" { return }
        let builder SessionEventBuilder = switch kind {
            case "text": AssistantMessageDeltaEventBuilder().WithMessageId(id).WithDeltaContent(text)
                .WithParentToolCallId(parentToolCallId)
            case "reasoning": AssistantReasoningDeltaEventBuilder().WithReasoningId(id).WithDeltaContent(text)
            default: AssistantToolCallDeltaEventBuilder().WithToolCallId(id).WithInputDelta(text)
                .WithToolName(name).WithToolType(toolType)
        }
        await EmitAsync(builder).ConfigureAwait(false)
    }

    private func EmitAsync(builder SessionEventBuilder) Task[RecordedSessionEvent?] ->
        writer.EmitAsync(EventEmission(builder.EventType, builder.BuildRawData(), true, agentId))

    private sealed class DeltaBuffer {
        private let sink StringWriter = StringWriter()
        internal let Redactor StreamingRedactor
        internal var Name string?
        internal var ToolType string?

        internal init(filter RedactionFilter) {
            Redactor = StreamingRedactor(filter, sink, registeredOnly: true)
        }

        internal func Take() string {
            let buffer = sink.GetStringBuilder()
            let text = buffer.ToString()
            let _ = buffer.Clear()
            return text
        }
    }

    shared {
        internal func ReasoningEvent(assistant JsonElement, content string, streamedId string?) EventEmission {
            let id = streamedId ?? Guid.NewGuid().ToString("N")
            let builder = AssistantReasoningEventBuilder().WithReasoningId(id).WithContent(content)
                .WithTurnId(EventEmissionFields.Text(assistant, "turnId"))
                .WithApiCallId(EventEmissionFields.Text(assistant, "apiCallId"))
                .WithModel(EventEmissionFields.Text(assistant, "model"))
            return EventEmission(builder.EventType, builder.BuildRawData(), true)
        }
    }
}
