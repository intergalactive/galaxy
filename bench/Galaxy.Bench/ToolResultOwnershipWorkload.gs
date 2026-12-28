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
    private let publications List[ToolPhasePublication] = List[ToolPhasePublication](1)

    internal func Run() {
        publications.Clear()
        let processing = ToolResultPostProcessing("1", "request", "model", "interaction",
            ToolResultImagePolicy(false), publications.Add, _ -> {})
        let accepted = processing.PostProcessAsync(execution, CancellationToken.None).GetAwaiter().GetResult()
        let delivered = processing.Deliver(accepted)
        if delivered == nil || publications.Count != 1 ||
            publications[0].Receipt.Data.GetProperty("result").GetProperty("content").GetString() != execution.ToolResult.TextResultForLlm {
            throw InvalidOperationException("Tool ownership workload did not deliver its result.")
        }
    }
}
