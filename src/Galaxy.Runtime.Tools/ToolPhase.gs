package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import System
import System.Collections.Generic

public data class PlannedToolCall(Call ToolCall, HasDuplicateId bool, InvalidInput ToolResult?)

public data class ToolPhaseResult(Executions IReadOnlyList[ToolExecutionEnvelope], ShouldContinue bool)

public shared class SessionToolPlanning {
    public func PrepareCalls(calls IReadOnlyList[ToolCall]) IReadOnlyList[PlannedToolCall] {
        let ids = HashSet[string](StringComparer.Ordinal)
        let duplicates = HashSet[string](StringComparer.Ordinal)
        for call in calls {
            if !ids.Add(call.Id) { let _ = duplicates.Add(call.Id) }
        }
        let prepared = List[PlannedToolCall](calls.Count)
        for call in calls {
            let failure = if string.IsNullOrWhiteSpace(call.Input.Name) {
                MissingName()
            } else { nil }
            prepared.Add(PlannedToolCall(call, duplicates.Contains(call.Id), failure))
        }
        return prepared.AsReadOnly()
    }

    internal func MissingName() ToolResult ->
        ToolResult("Invalid input: " + InterfaceStrings.Format("SX-027"), ToolResultType.Failure)
}

public shared class ToolPhaseSequencer {
    public func Invoke(calls IReadOnlyList[ToolCall], invoker Func[PlannedToolCall, ToolExecutionEnvelope]) ToolPhaseResult {
        let results = List[ToolExecutionEnvelope](calls.Count)
        var shouldContinue = true
        for call in SessionToolPlanning.PrepareCalls(calls) {
            let execution = if let invalid = call.InvalidInput { ToolExecutionEnvelope(0, call.Call, invalid) }
                            else { invoker(call) }
            results.Add(execution)
            if execution.ToolResult.ResultType == ToolResultType.Rejected { shouldContinue = false }
        }
        return ToolPhaseResult(results.AsReadOnly(), shouldContinue)
    }
}
