package Galaxy.Runtime

import Galaxy.Runtime.Core
import Galaxy.Runtime.Tools
import Galaxy.Base.Protocol
import Galaxy.Base.Tools
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class RuntimeTurnToolPhaseFactory : ITurnToolPhaseFactory {
    public prop FeatureId string -> "turn-tool-phase"
    public func Create(clock TimeProvider) ITurnToolPhase -> RuntimeTurnToolPhase(clock)
}

internal sealed class RuntimeTurnToolPhase(clock TimeProvider) : ITurnToolPhase {
    private let sequencer ToolPhaseSequencer = ToolPhaseSequencer(clock)

    public async func RunAsync(batch TurnToolBatch, token CancellationToken) Task[TurnToolOutcome] {
        let identities = Dictionary[ToolCall, TurnToolCall](ReferenceEqualityComparer.Instance)
        let precomputed = List[ToolExecutionEnvelope]()
        let failures = List[(int32, ToolExecutionEnvelope)]()
        let executable = List[ToolCall]()
        let order = [batch.Calls.Count]int
        let precomputedCount = batch.Calls.Count(call -> call.PrecomputedFailure != nil)
        for index in 0 ... batch.Calls.Count {
            let call = batch.Calls[index]
            let input ToolInput = if call.Custom { CustomInput(call.Name, call.Input) }
                else { FunctionInput(call.Name, call.Input) }
            let original = ToolCall(call.Id, input, if let caller = call.Caller { ProgramCaller(caller) } else { nil })
            identities.Add(original, call)
            if let failure = call.PrecomputedFailure {
                failures.Add((index, ToolExecutionEnvelope(0, original, ToolResult(failure, ToolResultType.Failure))))
            } else {
                order[index] = precomputedCount + executable.Count
                executable.Add(original)
            }
        }
        for (index, failure) in failures.OrderBy(item -> batch.Calls[item.Item1].PrecomputedOrder ?? int32.MaxValue) {
            order[index] = precomputed.Count
            precomputed.Add(failure)
        }
        let tools = batch.Tools.Select(tool -> ToolMetadata.FromRuntimeSurface(tool.Name, switch tool.Source {
            case "external": ToolSource.External
            case "mcp": ToolSource.Mcp
            default: ToolSource.Builtin
        }, tool.Definition, tool.Terminal, tool.OverridesBuiltin, tool.InputSchema)).ToArray()
        let callbacks = ToolResultPostProcessing(batch.TurnId, batch.CallId, batch.Model, batch.InteractionId,
            ToolResultImagePolicy(batch.Vision), _ -> {}, _ -> {}, occurrence: call -> identities[call].Occurrence,
            publishAsync: publication -> batch.Publish(publication.Message.Message, publication.Receipt.Data),
            canonicalCalls: true)
        let phase = ToolPhaseBatch(precomputed, executable, ToolDispatchInventory(tools, nil, nil),
            order, batch.Claude, batch.Flags, Validate: (original ToolCall, request ToolDispatchRequest) -> {
                guard let validate = batch.Validate else { return nil }
                if let args = request.Arguments {
                    return validate(AsDispatchCall(identities[original], request), args)
                }
                if original.Input is FunctionInput function {
                    return validate(identities[original], JsonElement.Parse(function.Arguments,
                        JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}))
                }
                return nil
            })
        let pending = sequencer.InvokeAsync(phase, SessionToolInvoker(HostOwnsEffects()), HostBackend(batch, clock), token, callbacks)
        let outcome = await pending.ConfigureAwait(false)
        let messages = List[TurnToolInjection]()
        for execution in outcome.Executions {
            if execution.ToolResult.NewMessages is JsonElement entries && entries.ValueKind == JsonValueKind.Array {
                for entry in entries.EnumerateArray() { messages.Add(TurnToolInjection(execution.OriginalCall.Id, entry)) }
            }
        }
        let effective = List[TurnToolCall](batch.Calls.Count)
        for index in 0 ... outcome.EffectiveToolCalls.Count {
            let call = outcome.EffectiveToolCalls[index]
            let custom = call.Input as CustomInput
            effective.Add(batch.Calls[index] with { Id = call.Id, Name = call.Input.Name, Caller = call.Caller?.CallerId,
                Input = custom?.Input ?? (call.Input as FunctionInput)?.Arguments ?? "", Custom = custom != nil })
        }
        return TurnToolOutcome(outcome.UserHalted, outcome.ResponseEmitted, effective.AsReadOnly(), messages.AsReadOnly())
    }

    private sealed class HostOwnsEffects : IToolPermissionGate {
        // The owning host callback controls admission. This adapter does not authorize or perform effects.
        public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision -> ToolPermissionDecision.Approve()
    }

    private sealed class HostBackend(batch TurnToolBatch, clock TimeProvider) : IToolDispatchBackend, IToolMutationPaths {
        // Built-in file mutation is not registered at this boundary.
        public func CanonicalWritePaths(request ToolDispatchRequest) IReadOnlyList[string] -> Array.Empty[string]()

        public func PreparePermission(request ToolDispatchRequest) ToolPermissionRequest ->
            CustomToolPermissionRequest(request.Call.Input.Name ?? "", "", request.Arguments)

        public async func DispatchAsync(request ToolDispatchRequest, token CancellationToken) Task[ToolBackendResult] {
            let started = clock.GetTimestamp()
            let call = AsDispatchCall(TurnToolCall(request.Call.Id, nil, "", false, request.Call.Caller?.CallerId, nil), request)
            let effect = await batch.Invoke(call, token).ConfigureAwait(false)
            let kind = switch effect.ResultType {
                case TurnToolResult.Success: ToolResultType.Success
                case TurnToolResult.Rejected: ToolResultType.Rejected
                case TurnToolResult.Denied: ToolResultType.Denied
                case TurnToolResult.Timeout: ToolResultType.Timeout
                default: ToolResultType.Failure
            }
            let result = if let answer = effect.Answer { ToolResultNormalization.Read(answer) }
                else { ToolResult(effect.Text, kind, SessionLog: effect.SessionLog, NewMessages: effect.NewMessages) }
            return ToolBackendResult(int64(clock.GetElapsedTime(started).TotalMilliseconds), result, Dispatched: effect.Dispatched)
        }
    }

    shared {
        private func AsDispatchCall(original TurnToolCall, request ToolDispatchRequest) TurnToolCall ->
            original with { Name = request.Call.Input.Name, Custom = request.Freeform != nil,
                Input = request.Freeform ?? request.Arguments?.GetRawText() ?? "{}" }
    }
}
