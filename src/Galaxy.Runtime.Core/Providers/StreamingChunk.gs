package Galaxy.Runtime.Core.Providers

import System.Collections.Generic
import System.Text

internal class StreamToolType {
    internal const Function string = "function"
    internal const Custom string = "custom"
}

internal data class ToolCallDelta(ToolCallId string, InputDelta string, ToolName string? = nil, ToolType string? = nil)

internal data class PendingToolScalar(High char, Name string?, Type string?)

internal class ServerToolProgressKind {
    internal const WebSearch string = "web_search"
}

internal class ServerToolProgressStatus {
    internal const InProgress string = "in_progress"
    internal const Searching string = "searching"
    internal const Completed string = "completed"
}

internal data class ServerToolProgress(OutputIndex int32, Kind string, Status string)

internal enum StreamOutput {
    Answer,
    Reasoning
}

internal data class StreamingChunk(
    StreamingId string,
    ToolCallDeltas IReadOnlyList[ToolCallDelta],
    Size int64,
    TokenEvent bool,
    CarriesOutput bool,
    Output StreamOutput,
    Content string?,
    ReasoningContent string?,
    MessageStart bool?,
    Phase string?,
    ChunkBoundary bool?,
    ServerToolProgress ServerToolProgress?,
    AdvisorStarted bool?,
    AdvisorCompleted bool?,
    DisplayReasoning bool = false,
    SyntheticSeparator bool = false
)

// Reducer-owned, one per stream. Whether the wire event counts as a token is
// supplied by the reducer: synthetic visible separators and hidden tokens differ.
internal class StreamingChunkBuilder(streamingId string) {
    private let countedToolNames HashSet[string] = HashSet[string](System.StringComparer.Ordinal)
    private let pendingTools Dictionary[string, PendingToolScalar] = Dictionary[string, PendingToolScalar](System.StringComparer.Ordinal)
    private var pendingContent char = '\0'
    private var pendingContentPhase string? = nil
    private var pendingReasoning char = '\0'
    private var pendingHiddenReasoning char = '\0'

    internal func Build(tokenEvent bool, content string? = nil, reasoningContent string? = nil,
                        toolCallDeltas IReadOnlyList[ToolCallDelta]? = nil,
                        phase string? = nil, chunkBoundary bool? = nil, serverToolProgress ServerToolProgress? = nil,
                        advisorStarted bool? = nil, advisorCompleted bool? = nil, hiddenReasoning string? = nil) StreamingChunk {
        let accepted = List[ToolCallDelta]()
        let visibleText = CompleteScalars(content, ref pendingContent)
        if !string.IsNullOrEmpty(content) {
            pendingContentPhase = if pendingContent == '\0' { nil } else { phase }
        }
        let visibleReasoning = CompleteScalars(reasoningContent, ref pendingReasoning)
        let hidden = CompleteScalars(hiddenReasoning, ref pendingHiddenReasoning)
        var size int64 = ByteCount(visibleText) + ByteCount(visibleReasoning) + ByteCount(hidden)
        if toolCallDeltas != nil {
            for delta in toolCallDeltas {
                if delta.ToolCallId == "" || delta.InputDelta == "" { continue }
                let pending = if pendingTools.Remove(delta.ToolCallId, out let previous) { previous } else { nil }
                var high = pending?.High ?? '\0'
                let input = CompleteScalars(delta.InputDelta, ref high)
                let carriedName = pending?.Name
                let name = if string.IsNullOrEmpty(carriedName) { delta.ToolName } else { carriedName }
                let toolType = pending?.Type ?? delta.ToolType
                if high != '\0' {
                    // A held-only delta has not yet exposed the tool's metadata.
                    pendingTools[delta.ToolCallId] = if input == nil {
                        PendingToolScalar(high, name, toolType)
                    } else { PendingToolScalar(high, nil, nil) }
                }
                if input == nil { continue }
                accepted.Add(if pending == nil && input == delta.InputDelta {
                    delta
                } else { delta with { InputDelta = input, ToolName = name, ToolType = toolType } })
                size += ByteCount(input)
                if !string.IsNullOrEmpty(name) && countedToolNames.Add(delta.ToolCallId) {
                    size += ByteCount(name)
                }
            }
        }
        let answer = !string.IsNullOrEmpty(visibleText) || accepted.Count > 0
        let observable = answer || !string.IsNullOrEmpty(visibleReasoning)
        return StreamingChunk(streamingId, accepted.AsReadOnly(), size, tokenEvent, observable,
            if answer { StreamOutput.Answer } else { StreamOutput.Reasoning },
            visibleText, visibleReasoning, nil, phase, chunkBoundary, serverToolProgress, advisorStarted, advisorCompleted)
    }

    // Forward these in order: the repair still belongs to the preceding message.
    internal func StartMessage(phase string? = nil, chunkBoundary bool? = nil) IReadOnlyList[StreamingChunk] {
        let text = TakeReplacement(ref pendingContent)
        let priorPhase = pendingContentPhase
        pendingContentPhase = nil
        let start = Build(false, phase: phase, chunkBoundary: chunkBoundary) with { MessageStart = true }
        if text == nil { return []StreamingChunk{start} }
        let tail = Build(false, content: text, phase: priorPhase)
        return []StreamingChunk{tail, start}
    }

    internal func Complete() StreamingChunk? {
        let text = TakeReplacement(ref pendingContent)
        let reasoning = TakeReplacement(ref pendingReasoning)
        let hidden = TakeReplacement(ref pendingHiddenReasoning)
        if text == nil && reasoning == nil && hidden == nil && pendingTools.Count == 0 { return nil }
        let tools = List[ToolCallDelta](pendingTools.Count)
        if pendingTools.Count > 0 {
            let ordered = SortedDictionary[string, PendingToolScalar](pendingTools, System.StringComparer.Ordinal)
            for entry in ordered {
                tools.Add(ToolCallDelta(entry.Key, Replacement, entry.Value.Name, entry.Value.Type))
            }
            pendingTools.Clear()
        }
        let phase = pendingContentPhase
        pendingContentPhase = nil
        return Build(false, content: text, reasoningContent: reasoning,
            hiddenReasoning: hidden, toolCallDeltas: tools, phase: phase)
    }

    shared {
        private const Replacement string = "\uFFFD"

        internal func TakeReplacement(ref pending char) string? {
            if pending == '\0' { return nil }
            pending = '\0'
            return Replacement
        }

        internal func CompleteScalars(text string?, ref pending char) string? {
            if text == nil || text.Length == 0 { return text }
            var value = if pending == '\0' { text } else { pending.ToString() + text }
            // Hold a terminal high surrogate until the next delta or a boundary.
            pending = '\0'
            if char.IsHighSurrogate(value[value.Length - 1]) {
                pending = value[value.Length - 1]
                value = value.Substring(0, value.Length - 1)
            }
            if value.Length == 0 { return nil }
            for var i = 0; i < value.Length; i++ {
                if !char.IsSurrogate(value[i]) { continue }
                if char.IsHighSurrogate(value[i]) && i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]) {
                    i++
                    continue
                }
                // Apply the same UTF-8 replacement to emitted text and its byte count.
                return Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(value))
            }
            return value
        }
    }

    private func ByteCount(text string?) int64 -> if text == nil { 0 } else { Encoding.UTF8.GetByteCount(text) }
}
