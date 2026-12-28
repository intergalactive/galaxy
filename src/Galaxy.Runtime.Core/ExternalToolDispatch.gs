package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Providers
import Galaxy.Shared
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

internal shared class ExternalToolDispatch {
    internal func SettleAtCallStart(route LiveSession, context TurnAttemptContext, result ModelAttemptResult) ModelAttemptResult {
        let response = result.Response
        let ready = result.Outcome as AttemptOutcome.ToolCallsReady
        let offered = context.PreparedPrompt?.Surface
        if ready == nil || response == nil || offered == nil { return result }
        let runnable = List[ToolCall]()
        let failures = List[CanonicalMessage](response.ToolFailures)
        for call in response.RunnableTools {
            let error = FailureAtCallStart(route, offered, call.Input.Name)
            if error != nil {
                failures.Add(CanonicalMessage(MessageRole.Tool, TextContent(error), ToolCallId: call.Id, PairedCall: call))
            } else { runnable.Add(call) }
        }
        if failures.Count == response.ToolFailures.Count { return result }
        let outcome AttemptOutcome = if runnable.Count == 0 { AttemptOutcome.ContinuationAdded(ready.ResultClass) }
            else { AttemptOutcome.ToolCallsReady(ready.ResultClass, ImmutableArray.CreateRange(runnable.Select(call -> call.Id)),
                       ready.AssistantMessageStart) }
        return result with { Outcome = outcome, Response = response with {
            RunnableTools = runnable.AsReadOnly(), ToolFailures = failures.AsReadOnly()
        }}
    }

    private func FailureAtCallStart(route LiveSession, offered SessionToolSurface, name string) string? {
        let prior = offered.Tools.FirstOrDefault(tool -> tool.Name == name)
        if !OfferedToolRoutes.IsOffered(inventoryKnown: true, listed: prior != nil) {
            return OfferedToolRoutes.Unavailable(name, offered.Tools.Where(tool -> Route(tool).HasValue).Select(tool -> tool.Name))
        }
        if prior == nil || Route(prior) != DispatchRoute.External { return nil }
        lock route.Scope.Engine.SessionGate {
            let claimed = route.Tools.ClaimExternalLocked(route, prior.Name, prior.ExternalOwnerId)
            return if claimed == nil {
                InterfaceStrings.Format("S08-008", []StringSlot{StringSlot("name value", prior.Name)})
            } else { "External tool '${prior.Name}' has no available handler." }
        }
    }

    private func Route(tool SessionTool) DispatchRoute? ->
        OfferedToolRoutes.Resolve(tool.Name, tool.Source == SessionToolSource.Custom, tool.OverridesBuiltin,
            tool.Source == SessionToolSource.Mcp)
}
