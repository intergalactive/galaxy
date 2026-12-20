package Galaxy.Runtime.Core.Providers

import System.Collections.Generic
import System.Text

internal class StreamToolType {
    internal const Function string = "function"
    internal const Custom string = "custom"
}

internal data class ToolCallDelta(ToolCallId string, InputDelta string, ToolName string? = nil, ToolType string? = nil)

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
    AdvisorCompleted bool?
)

// Reducer-owned, one per stream. Whether the wire event counts as a token is
// supplied by the reducer: synthetic visible separators and hidden tokens differ.
internal class StreamingChunkBuilder(streamingId string) {
    private let startedTools HashSet[string] = HashSet[string](System.StringComparer.Ordinal)

    internal func Build(tokenEvent bool, content string? = nil, reasoningContent string? = nil,
                        toolCallDeltas IReadOnlyList[ToolCallDelta]? = nil, messageStart bool? = nil,
                        phase string? = nil, chunkBoundary bool? = nil, serverToolProgress ServerToolProgress? = nil,
                        advisorStarted bool? = nil, advisorCompleted bool? = nil, hiddenReasoning string? = nil) StreamingChunk {
        let accepted = List[ToolCallDelta]()
        var size int64 = ByteCount(content) + ByteCount(reasoningContent) + ByteCount(hiddenReasoning)
        if toolCallDeltas != nil {
            for delta in toolCallDeltas {
                if delta.ToolCallId == "" || delta.InputDelta == "" { continue }
                accepted.Add(delta)
                size += ByteCount(delta.InputDelta)
                if startedTools.Add(delta.ToolCallId) {
                    size += ByteCount(delta.ToolName)
                }
            }
        }
        let answer = !string.IsNullOrEmpty(content) || accepted.Count > 0
        let observable = answer || !string.IsNullOrEmpty(reasoningContent)
        return StreamingChunk(streamingId, accepted.AsReadOnly(), size, tokenEvent, observable,
            if answer { StreamOutput.Answer } else { StreamOutput.Reasoning },
            content, reasoningContent, messageStart, phase, chunkBoundary, serverToolProgress, advisorStarted, advisorCompleted)
    }

    private func ByteCount(text string?) int64 -> if text == nil { 0 } else { Encoding.UTF8.GetByteCount(text) }
}
