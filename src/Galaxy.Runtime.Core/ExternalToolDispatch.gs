package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Shared
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class ExternalToolDispatch {
    internal async func InvokeTurnToolAsync(route LiveSession, surface SessionToolSurface?, input TurnToolCall,
                                          writer SessionEventCore.RunWriter, agentId string?, token CancellationToken)
        Task[TurnToolEffect] {
        token.ThrowIfCancellationRequested()
        let name = input.Name ?? ""
        if surface == nil {
            return TurnToolEffect(OfferedToolRoutes.Unavailable(name, []string{}), TurnToolResult.Failure, Dispatched: false)
        }
        let (claim, failure) = ClaimAtCallStart(route, surface, name)
        if claim == nil {
            return TurnToolEffect(failure ?? "Tool '$name' has no available handler.", TurnToolResult.Failure, Dispatched: false)
        }
        let arguments ToolInput = if input.Custom { CustomInput(name, input.Input) } else { FunctionInput(name, input.Input) }
        let call = ToolCall(input.Id, arguments, if let caller = input.Caller { ProgramCaller(caller) } else { nil })
        if let event = ReportedIntent(call, agentId) {
            await writer.EmitCompletionAsync(event, token).ConfigureAwait(false)
        }
        let result = route.Scope.Engine.Process.SessionHost.DispatchExternalToolAtCallStart(claim, call)
        return TurnToolEffect(result.Error, TurnToolResult.Failure, Dispatched: result.Dispatched)
    }

    internal async func SettleAtCallStartAsync(route LiveSession, context TurnAttemptContext, result ModelAttemptResult,
                                               writer SessionEventCore.RunWriter, agentId string?,
                                               token CancellationToken) Task[ModelAttemptResult] {
        let response = result.Response
        let ready = result.Outcome as AttemptOutcome.ToolCallsReady
        let offered = context.PreparedPrompt?.Surface
        if ready == nil || response == nil || offered == nil { return result }
        let runnable = List[ToolCall]()
        let failures = List[CanonicalMessage](response.ToolFailures)
        for call in response.RunnableTools {
            token.ThrowIfCancellationRequested()
            let (claim, failure) = ClaimAtCallStart(route, offered, call.Input.Name)
            var error = failure
            if claim != nil {
                if let event = ReportedIntent(call, agentId) {
                    await writer.EmitCompletionAsync(event, token).ConfigureAwait(false)
                }
                // P03.89 takes the claimed registration through the external round trip.
                error = route.Scope.Engine.Process.SessionHost.DispatchExternalToolAtCallStart(claim, call).Error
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

    private func ClaimAtCallStart(route LiveSession, offered SessionToolSurface, name string) (ExternalToolClaim?, string?) {
        let prior = offered.Tools.FirstOrDefault(tool -> tool.Name == name)
        if !OfferedToolRoutes.IsOffered(inventoryKnown: true, listed: prior != nil) {
            return (nil, OfferedToolRoutes.Unavailable(name, offered.Tools.Where(tool -> Route(tool).HasValue).Select(tool -> tool.Name)))
        }
        if prior == nil || Route(prior) != DispatchRoute.External { return (nil, nil) }
        lock route.Scope.Engine.SessionGate {
            let claimed = route.Tools.ClaimExternalLocked(route, prior.Name, prior.ExternalOwnerId)
            return if claimed == nil {
                (nil, InterfaceStrings.Format("S08-008", []StringSlot{StringSlot("name value", prior.Name)}))
            } else { (claimed, nil) }
        }
    }

    private func ReportedIntent(call ToolCall, agentId string?) EventEmission? {
        if call.Input is not FunctionInput input || input.Name != "report_intent" { return nil }
        try {
            let args = ToolArgumentJson.Parse(input.Arguments)
            if let intent = ProjectionField.Text(args, "intent") {
                let builder = AssistantIntentEventBuilder(intent)
                return EventEmission(builder.EventType, builder.BuildRawData(), AgentId: agentId)
            }
        } catch (JsonException) { }
        return nil
    }

    private func Route(tool SessionTool) DispatchRoute? ->
        OfferedToolRoutes.Resolve(tool.Name, tool.Source == SessionToolSource.Custom, tool.OverridesBuiltin,
            tool.Source == SessionToolSource.Mcp)
}
