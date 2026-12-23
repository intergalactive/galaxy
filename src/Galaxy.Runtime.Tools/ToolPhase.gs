package Galaxy.Runtime.Tools

import Galaxy.Base.Strings
import System
import System.Collections.Generic

public data class PlannedToolCall(Call ToolCall, HasDuplicateId bool, InvalidInput ToolResult?)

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
                ToolResult(InterfaceStrings.Format("SX-027"), ToolResultType.Failure)
            } else { nil }
            prepared.Add(PlannedToolCall(call, duplicates.Contains(call.Id), failure))
        }
        return prepared.AsReadOnly()
    }
}

public shared class ToolPhaseSequencer {
    public func Invoke(calls IReadOnlyList[ToolCall], invoker Func[PlannedToolCall, ToolResult]) IReadOnlyList[ToolResult] {
        let results = List[ToolResult](calls.Count)
        for call in SessionToolPlanning.PrepareCalls(calls) {
            results.Add(call.InvalidInput ?? invoker(call))
        }
        return results.AsReadOnly()
    }
}
