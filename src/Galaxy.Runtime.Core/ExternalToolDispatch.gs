package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Providers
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
            var error string? = nil
            lock route.Scope.Engine.SessionGate {
                let prior = offered.Tools.FirstOrDefault(tool -> tool.Name == call.Input.Name)
                if prior != nil && prior.Source == SessionToolSource.Custom {
                    let claimed = route.Tools.ClaimExternalLocked(prior.Name, prior.ExternalOwnerId)
                    error = if claimed == nil { "External tool '${prior.Name}' is no longer available" }
                        else { "External tool '${prior.Name}' has no available handler." }
                }
            }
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
}
