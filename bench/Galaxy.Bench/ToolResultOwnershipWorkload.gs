package Galaxy.Bench

import Galaxy.Runtime.Tools
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading

internal sealed class ToolResultOwnershipWorkload {
    shared {
        internal const Id string = "post_tool_use_result_ownership"
        internal const AllocatedId string = "post_tool_use_result_ownership.allocated_bytes"
        internal const ColdId string = "post_tool_use_result_ownership.cold_start"
        internal const WorkerCommand string = "tool-result-ownership-worker"
    }

    private let execution ToolExecutionEnvelope = ToolExecutionEnvelope(1, ToolCall("call", FunctionInput("view", "{}")),
        ToolResult(String('x', 16384), ToolResultType.Success, "display output",
            Contents: JsonElement.Parse("[{\"type\":\"text\",\"text\":\"fixture\"}]"),
            StructuredContent: JsonElement.Parse("{\"fixture\":true}")))
    private let messages List[ToolPhaseMessage] = List[ToolPhaseMessage](1)
    private let events List[ToolPhaseEvent] = List[ToolPhaseEvent](1)

    internal func Run() {
        messages.Clear()
        events.Clear()
        let processing = ToolResultPostProcessing("1", "request", "model", "interaction",
            ToolResultImagePolicy(false), messages.Add, events.Add)
        let accepted = processing.PostProcessAsync(execution, CancellationToken.None).GetAwaiter().GetResult()
        let delivered = processing.Deliver(accepted)
        if delivered == nil || messages.Count != 1 || events.Count != 1 ||
            events[0].Data.GetProperty("result").GetProperty("content").GetString() != execution.ToolResult.TextResultForLlm {
            throw InvalidOperationException("Tool ownership workload did not deliver its result.")
        }
    }
}
