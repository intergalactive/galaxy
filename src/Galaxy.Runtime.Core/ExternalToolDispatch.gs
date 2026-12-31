package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Shared
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class ExternalToolDispatch {
    internal async func InvokeTurnToolAsync(route LiveSession, surface SessionToolSurface?, input TurnToolCall,
                                          writer SessionEventCore.RunWriter, agentId string?, token CancellationToken,
                                          context TurnAttemptContext? = nil)
        Task[TurnToolEffect] {
        token.ThrowIfCancellationRequested()
        let name = input.Name ?? ""
        if surface == nil {
            return TurnToolEffect(OfferedToolRoutes.Unavailable(name, []string{}), TurnToolResult.Failure, Dispatched: false)
        }
        if context != nil && name == "view" &&
           surface.Tools.Any(tool -> tool.Name == name && tool.Source == SessionToolSource.Builtin) {
            return await route.InvokeViewAsync(context, input, token).ConfigureAwait(false)
        }
        let kind = ShellOptions.PlatformShell
        let family = BuiltinToolPlan.ShellName(kind == ShellKind.PowerShell)
        if ShellTools.Handles(name, family) &&
           surface.Tools.Any(tool -> tool.Name == name && tool.Source == SessionToolSource.Builtin) {
            let shell = ShellTools(route.Services.Shells, () -> route.WorkingDirectory.Cwd, route.Scope.Engine.Clock, kind)
            return await shell.InvokeAsync(input, agentId, token).ConfigureAwait(false)
        }
        if RipgrepTools.Handles(name) &&
           surface.Tools.Any(tool -> tool.Name == name && tool.Source == SessionToolSource.Builtin) {
            guard let cwd = route.WorkingDirectory.Cwd else {
                return TurnToolEffect("No working directory is available for search.", TurnToolResult.Failure)
            }
            let engine = route.Scope.Engine
            let workspace = if route.WorkingDirectory.Workspace.TryGet(out let active) { active } else { nil }
            guard let authorize = route.Permissions.SearchReadAuthorizer else { return RipgrepTools.Denied() }
            let descriptor = workspace?.TargetForPath(cwd) ?? ExecutionTargetDescriptor.Local
            if descriptor.Kind != "local" {
                return TurnToolEffect("Search requires a local execution target.", TurnToolResult.Failure)
            }
            let target = engine.Execution.Bind(ExecutionPlacement.Workspace, descriptor)
            let search = RipgrepTools((_ string) -> target.Files(), target.SpawnAsync,
                () -> RipgrepTools.ResolveExecutable(engine.RipgrepDirectory, engine.LaunchConfiguration.BundledBinaryRoot != nil,
                    engine.Knobs.ReadExact("PATH")),
                engine.Clock, authorize, Path.GetTempPath(), ShellResolver.ProbeEnvironment(engine.Knobs),
                (path string) -> workspace == nil || workspace.TargetForPath(path).Kind == "local")
            return await search.InvokeAsync(input, cwd, token).ConfigureAwait(false)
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
        return await RoundTripAsync(route, claim, call, token).ConfigureAwait(false)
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
                // Without a tool phase, the round trip's model-facing text is recorded as the call's failure.
                let effect = await RoundTripAsync(route, claim, call, token).ConfigureAwait(false)
                error = if let answer = effect.Answer { AnswerText(answer) } else { effect.Text }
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

    private let logTarget string = "Galaxy.Runtime.Core.ExternalTools"

    private func RoundTripAsync(route LiveSession, claim ExternalToolClaim, call ToolCall,
                                token CancellationToken) Task[TurnToolEffect] {
        var started ExternalToolStartResult?
        try {
            started = route.Scope.Engine.Process.SessionHost.DispatchExternalToolAtCallStart(claim, call)
        } catch (error Exception) {
            return Task.FromResult(HandlerFailure(route, claim.Tool.Name, call, error))
        }
        if let settled = started {
            return Task.FromResult(TurnToolEffect(settled.Error, TurnToolResult.Failure, Dispatched: settled.Dispatched))
        }
        // Sibling calls of one tool phase share the turn's lock owner; each waiter publishes as its own owner.
        using let independent = LockOwnerScope.ResetForIndependentWork()
        return AwaitAnswerAsync(route, claim, call, token)
    }

    private async func AwaitAnswerAsync(route LiveSession, claim ExternalToolClaim, call ToolCall,
                                        token CancellationToken) Task[TurnToolEffect] {
        let (opened, extensionOwner) = OpenRequest(route, claim, call, token)
        guard let plan = opened?.Plan else { return Refused() }
        let published = await PublishRequestAsync(route, plan, token, claim.Reply).ConfigureAwait(false)
        route.PendingRequests.ExternalToolRequestedForTest?.Invoke(plan.RequestId)
        let response = opened!!.Response
        if !await AnsweredBeforeStopAsync(response, token).ConfigureAwait(false) &&
           await CancelWaitAsync(route, plan.RequestId, published).ConfigureAwait(false) {
            return TurnToolEffect(InterfaceStrings.Format("S08-009"), TurnToolResult.Failure)
        }
        // An answer, an owner-gone rejection or an abort drain settled the request first.
        let completion = await response.ConfigureAwait(false)
        // An abort drain publishes the completion of the requests that it settles.
        if published && completion.CancellationReason != InterfaceStrings.Format(StringKeys.S05_033) {
            await PublishCompletedAsync(route, plan.RequestId).ConfigureAwait(false)
        }
        if let answer = completion.Answer { return FromAnswer(route, answer) }
        let ownerGone = completion.CancellationReason == ExternalToolPendingRequest.OwnerGoneReason
        return TurnToolEffect(InterfaceStrings.Format(if ownerGone && extensionOwner { "S08-011" } else { "S08-009" }),
            TurnToolResult.Failure)
    }

    private func OpenRequest(route LiveSession, claim ExternalToolClaim, call ToolCall,
                             token CancellationToken) (PendingRequestOpening?, bool) {
        let engine = route.Scope.Engine
        let payload = RequestPayload(route, claim.Tool.Name, call)
        lock engine.SessionGate {
            if !IsAdmittedLocked(route, claim, token) { return (nil, false) }
            let extensionOwner = claim.Owner.FindAttachmentLocked(route.Scope)?.EventRecipient.IsExtension == true
            let opening = route.PendingRequests.Store.Open(ExternalToolPendingRequest.Kind.Name, call.Id, payload,
                hasDirectResponder: true,
                responder: PendingRequestResponder(claim.Owner.ConnectionId, claim.Owner.ExternalToolOwnerId))
            return (opening, extensionOwner)
        }
    }

    private async func PublishRequestAsync(route LiveSession, plan PendingRequestPlan, token CancellationToken,
                                          reply ExternalToolReplyGate?) Task[bool] {
        try {
            let _ = await route.PublishPendingRequestAsync(ExternalToolPendingRequest.Kind.Name, plan, token, reply).ConfigureAwait(false)
            return true
        } catch (Exception) {
            // An earlier answer or cancellation already settled the request; a failed publication cancelled it.
            return false
        }
    }

    private async func AnsweredBeforeStopAsync(response Task[PendingRequestCompletion], token CancellationToken) Task[bool] {
        if response.IsCompleted { return true }
        let stopped = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let registration = token.Register(() -> { let _ = stopped.TrySetResult() })
        let first = await Task.WhenAny(response, stopped.Task).ConfigureAwait(false)
        return Object.ReferenceEquals(first, response)
    }

    // Reports whether this waiter settled the request; otherwise its settler's completion stands.
    private async func CancelWaitAsync(route LiveSession, requestId Guid, published bool) Task[bool] {
        let claimed = await route.PendingRequests.Store.CancelAsync(ExternalToolPendingRequest.Kind.Name, requestId,
            InterfaceStrings.Format("S08-009")).ConfigureAwait(false)
        if claimed && published { await PublishCompletedAsync(route, requestId).ConfigureAwait(false) }
        return claimed
    }

    private func IsAdmittedLocked(route LiveSession, claim ExternalToolClaim, token CancellationToken) bool {
        let session = route.Scope
        return Admits(session.Route, route, session.PendingRequests,
            live: Object.ReferenceEquals(session.Route, route) && session.Engine.IsSessionLiveLocked(session),
            stopping: token.IsCancellationRequested || session.CallerCancellation.IsCancellationRequested,
            ownerLive: claim.Owner.IsExternalToolOwnerLiveLocked &&
                (claim.Owner.IsDirect || claim.Owner.FindAttachmentLocked(session) != nil))
    }

    // Admission needs the session's current generation and pending store, a live lifecycle and a live owner.
    internal func Admits(current LiveSession?, route LiveSession, currentStore PendingRequestStore, live bool,
                         stopping bool, ownerLive bool) bool ->
        Object.ReferenceEquals(current, route) && Object.ReferenceEquals(route.PendingRequests.Store, currentStore) &&
            live && !stopping && ownerLive

    private func Refused() TurnToolEffect -> TurnToolEffect(InterfaceStrings.Format(StringKeys.S08_179), TurnToolResult.Failure)

    private async func PublishCompletedAsync(route LiveSession, requestId Guid) Task {
        let builder = ExternalToolCompletedEventBuilder(requestId.ToString())
        try {
            let _ = await route.Events.TryEmitAsync(route.Key.Id,
                EventEmission(builder.EventType, builder.BuildRawData(), true), CancellationToken.None).ConfigureAwait(false)
        } catch (Exception) {
            // A closing session cannot record the completion; the request is already settled.
        }
    }

    private func FromAnswer(route LiveSession, answer JsonElement) TurnToolEffect {
        if answer.TryGetProperty("result", out let result) {
            return TurnToolEffect(AnswerText(result), TurnToolResult.Success, Answer: result.Clone())
        }
        let message = if answer.TryGetProperty("error", out let error) { ReadString(error) } else { "" }
        let engine = route.Scope.Engine
        engine.Process.Logging.Write(RuntimeLogLevel.Warn, logTarget, "External tool answered with an error: $message",
            clock: engine.Clock)
        let sentinel = InterfaceStrings.Format("S08-011")
        return TurnToolEffect(if message == sentinel { sentinel } else { InterfaceStrings.Format("S08-010") },
            TurnToolResult.Failure)
    }

    private func AnswerText(result JsonElement) string {
        if result.ValueKind == JsonValueKind.String { return ReadString(result) }
        if result.ValueKind == JsonValueKind.Object && result.TryGetProperty("textResultForLlm", out let text) &&
           text.ValueKind == JsonValueKind.String {
            return ReadString(text)
        }
        return ""
    }

    private func ReadString(value JsonElement) string {
        if value.ValueKind != JsonValueKind.String { return "" }
        try {
            return value.GetString() ?? ""
        } catch (InvalidOperationException) {
            // A lone surrogate cannot become model-facing text.
            return ""
        }
    }

    private func HandlerFailure(route LiveSession, name string, call ToolCall, error Exception) TurnToolEffect {
        let json = ArgumentsJson(call)
        let text = InterfaceStrings.Format(StringKeys.S08_012, 0, []StringSlot{
            StringSlot("tool", name), StringSlot("json", json), StringSlot("message value", error.Message)
        })
        let log = InterfaceStrings.Format(StringKeys.S08_012, 1, []StringSlot{StringSlot("tool", name), StringSlot("json", json)})
        let engine = route.Scope.Engine
        engine.Process.Logging.Write(RuntimeLogLevel.Warn, logTarget, text, clock: engine.Clock)
        return TurnToolEffect(text, TurnToolResult.Failure, SessionLog: log)
    }

    private func ArgumentsJson(call ToolCall) string {
        if call.Input is FunctionInput input {
            try {
                // Valid arguments keep their original spelling; parsing only validates them.
                using let document = JsonDocument.Parse(input.Arguments, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
                return input.Arguments.Trim()
            } catch (JsonException) { }
            return JsonString(input.Arguments)
        }
        return JsonString((call.Input as CustomInput)?.Input ?? "")
    }

    private func JsonString(value string) string {
        let buffer = ArrayBufferWriter[uint8]()
        {
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStringValue(value)
        }
        return Encoding.UTF8.GetString(buffer.WrittenSpan)
    }

    private func RequestPayload(route LiveSession, name string, call ToolCall) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        {
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
            writer.WriteStartObject()
            writer.WriteString("sessionId", route.Scope.PublicId)
            writer.WriteString("toolName", name)
            writer.WritePropertyName("arguments")
            writer.WriteRawValue(ArgumentsJson(call), skipInputValidation: false)
            if let cwd = route.WorkingDirectory.Cwd { writer.WriteString("workingDirectory", cwd) }
            writer.WriteEndObject()
        }
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 4})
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
