package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Providers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

internal shared class ExternalToolDispatch {
    internal func RejectRemoved(route LiveSession, context TurnAttemptContext, result ModelAttemptResult) ModelAttemptResult {
        let response = result.Response
        let ready = result.Outcome as AttemptOutcome.ToolCallsReady
        let offered = context.PreparedPrompt?.Surface
        if ready == nil || response == nil || offered == nil { return result }
        let runnable = List[ToolCall]()
        let failures = List[CanonicalMessage](response.ToolFailures)
        lock route.Scope.Engine.SessionGate {
            for call in response.RunnableTools {
                let prior = offered.Tools.FirstOrDefault(tool -> tool.Name == call.Input.Name)
                if prior != nil && prior.Source == SessionToolSource.Custom &&
                    route.Tools.ResolveExternalLocked(prior.Name) == nil {
                    // S08-008; the dispatch catalog registers this string in the per-call dispatch slice.
                    let text = "External tool '${prior.Name}' is no longer available"
                    failures.Add(CanonicalMessage(MessageRole.Tool, TextContent(text), ToolCallId: call.Id, PairedCall: call))
                } else { runnable.Add(call) }
            }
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
