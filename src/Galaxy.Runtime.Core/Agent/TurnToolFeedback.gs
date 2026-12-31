package Galaxy.Runtime.Core

import Galaxy.Contracts
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Prompts
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class TurnToolFeedback {
    internal func IsClaude(model string?) bool ->
        model?.StartsWith("claude-", StringComparison.OrdinalIgnoreCase) == true

    internal func Calls(response ModelCompletionResult, committed IReadOnlySet[string]) IReadOnlyList[TurnToolCall] {
        let occurrences = response.CallOccurrences()
        let failures = Dictionary[ToolCall, int32](ReferenceEqualityComparer.Instance)
        let unbound = Dictionary[(string?, string?), Queue[int32]]()
        for index in 0 ... response.ToolFailures.Count {
            let failure = response.ToolFailures[index]
            if let paired = failure.PairedCall { let _ = failures.TryAdd(paired, index) }
            else {
                let key = (failure.ToolCallId, failure.Caller?.CallerId)
                if unbound.TryGetValue(key, out let queue) { queue.Enqueue(index) }
                else {
                    let created = Queue[int32]()
                    created.Enqueue(index)
                    unbound.Add(key, created)
                }
            }
        }
        let runnable = HashSet[ToolCall](response.RunnableTools, ReferenceEqualityComparer.Instance)
        let calls = List[TurnToolCall]()
        for choice in response.Completion.Choices {
            if let issued = choice.Message.ToolCalls {
                for call in issued {
                    if call.ExecutionSuppressed { continue }
                    var failure = call.PrecomputedFailure
                    var order int32? = nil
                    if failures.TryGetValue(call, out let exact) { order = exact }
                    else if !runnable.Contains(call) && unbound.TryGetValue((call.Id, call.Caller?.CallerId), out let queue) &&
                        queue.TryDequeue(out let fallback) { order = fallback }
                    if let index = order {
                        failure = (response.ToolFailures[index].Content as TextContent)?.Value ?? failure
                    }
                    guard let occurrence = occurrences.GetValueOrDefault(call) else { continue }
                    if !committed.Contains(occurrence) { continue }
                    let custom = call.Input as CustomInput
                    let raw = custom?.Input ?? (call.Input as FunctionInput)?.Arguments ?? ""
                    calls.Add(TurnToolCall(call.Id, call.Input.Name, raw, custom != nil, call.Caller?.CallerId,
                        occurrence, failure, order))
                }
            }
        }
        return calls.AsReadOnly()
    }

    internal func Build(context TurnAttemptContext, response ModelCompletionResult, committed IReadOnlySet[string],
                        invoke Func[TurnToolCall, CancellationToken, Task[TurnToolEffect]],
                        publish Func[JsonElement, JsonElement, Task]) TurnToolBatch {
        let definitions = List[TurnToolDefinition]()
        let prepared = context.PreparedPrompt
        let advertised = Dictionary[string, JsonElement](StringComparer.Ordinal)
        if response.AdvertisedTools is JsonElement wire && wire.ValueKind == JsonValueKind.Array {
            for entry in wire.EnumerateArray() {
                if let name = ProjectionField.Text(entry, "name") {
                    let schema = ProjectionField.Member(entry, "input_schema")
                    if schema.ValueKind == JsonValueKind.Object { let _ = advertised.TryAdd(name, schema) }
                }
            }
        }
        if let surface = prepared?.Surface {
            for tool in surface.Tools {
                let source = switch tool.Source {
                    case SessionToolSource.Custom: "external"
                    case SessionToolSource.Mcp: "mcp"
                    default: "builtin"
                }
                let terminal = ProjectionField.Flag(tool.ExternalMetadata ?? tool.Definition, "isTerminal") == true
                let raw = ProjectionField.Member(tool.ExternalMetadata ?? default(JsonElement), "parameters")
                let schema = if raw.ValueKind == JsonValueKind.Object && ProjectionField.Text(raw, "type") == "string" { raw }
                    else if advertised.TryGetValue(tool.Name, out let offered) { offered }
                    else { ProjectionField.Member(ProjectionField.Member(tool.Definition, "function"), "parameters") }
                definitions.Add(TurnToolDefinition(tool.Name, source, tool.Definition, tool.OverridesBuiltin, terminal,
                    if schema.ValueKind == JsonValueKind.Object { schema } else { nil }))
            }
        }
        let claude = IsClaude(context.BoundModel?.BehaviorId)
        let validate Func[TurnToolCall, JsonElement, string?]? =
            if claude && context.FlagSnapshot?.IsEnabled("TOOL_CALL_REPAIR") == true &&
                response.AdvertisedTools is JsonElement tools {
                (call TurnToolCall, args JsonElement) -> {
                    let input = ToolCall(call.Id, FunctionInput(call.Name ?? "", call.Input))
                    let checked = ToolArguments.CheckOffered(CheckedToolCall(ToolArgumentStatus.Ready, input, Arguments: args),
                        tools, prepared?.BuiltinToolNames)
                    return (checked.Failure?.Content as TextContent)?.Value
                }
            } else { nil }
        return TurnToolBatch(Calls(response, committed), definitions.AsReadOnly(), context.TurnId, context.CallId,
            response.Completion.Model, context.Origin?.InteractionId, claude, context.FlagSnapshot?.Values,
            context.ToolVision, validate, invoke, publish)
    }

    internal async func RecordInjectionsAsync(outcome TurnToolOutcome, context TurnAttemptContext,
                                             writer SessionEventCore.RunWriter, token CancellationToken) Task {
        for emission in Injections(outcome, context) {
            let pending Task = writer.EmitCompletionAsync(emission, token)
            await pending.ConfigureAwait(false)
        }
    }

    internal async func RecordInterruptionAsync(calls IReadOnlyList[TurnToolCall], elapsed int64,
                                                context TurnAttemptContext, writer SessionEventCore.RunWriter) Task {
        let payload = InterruptionPayload(calls, elapsed, context.TurnId)
        let _ = await writer.EmitAsync(EventEmission("agent.interrupted", payload,
            true, context.Origin?.AgentId)).ConfigureAwait(false)
    }

    private func InterruptionPayload(calls IReadOnlyList[TurnToolCall], elapsed int64, turn string) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(buffer)
        json.WriteStartObject()
        json.WriteString("activity", "tool_call")
        json.WriteNumber("elapsedMs", elapsed)
        json.WriteString("turn", turn)
        json.WriteStartArray("toolCallIds")
        for call in calls { json.WriteStringValue(call.Id) }
        json.WriteEndArray()
        json.WriteStartArray("toolNames")
        for call in calls { json.WriteStringValue(call.Name ?? "") }
        json.WriteEndArray()
        json.WriteEndObject()
        json.Flush()
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    private func Injections(outcome TurnToolOutcome, context TurnAttemptContext) IReadOnlyList[EventEmission] {
        let emissions = List[EventEmission]()
        for injected in outcome.NewMessages {
            if injected.Message.ValueKind != JsonValueKind.Object { continue }
            guard let text = ProjectionField.Text(injected.Message, "content") else { continue }
            guard let source = ProjectionField.Text(injected.Message, "source") else { continue }
            // Skill delivery owns its separate receipt.
            if source.StartsWith("skill-", StringComparison.Ordinal) &&
                text.StartsWith(ModelVisibleTags.Start(ModelVisibleTags.SkillContext), StringComparison.Ordinal) { continue }
            let fields = Dictionary[string, JsonElement]{
                ["kind"] = EventEmissionFields.StringValue("toolMessage"),
                ["role"] = EventEmissionFields.StringValue("user"),
                ["content"] = EventEmissionFields.StringValue(text),
                ["source"] = EventEmissionFields.StringValue(source),
                ["toolCallId"] = EventEmissionFields.StringValue(injected.CallId)
            }
            if let id = context.Origin?.InteractionId { fields["interactionId"] = EventEmissionFields.StringValue(id) }
            emissions.Add(EventEmission("session.context_message", EventEmissionFields.Payload(fields),
                AgentId: context.Origin?.AgentId))
        }
        return emissions
    }
}
