package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class AbortToolStart(Call ToolCall, Scope ReplayToolScope, Occurrence string)
internal data class AbortResponse(ApiCallId string, Content string)

internal shared class ConversationAbortRepair {
    private let CompletionCode string = "abort_repair"

    internal func Start(state ConversationProjection, envelope SessionEventEnvelope) ConversationProjection {
        let data = envelope.Data
        if ProjectionField.Text(data, "programToolCallId") != nil ||
            ProjectionField.Text(data, "parentToolCallId") != nil ||
            ProjectionField.Flag(data, "isUserRequested") == true { return state }
        guard let id = ProjectionField.Text(data, "toolCallId") else { return state }
        guard let name = ProjectionField.Text(data, "toolName") else { return state }
        if id == "" || name == "" { return state }
        let args = ProjectionField.Member(data, "arguments")
        let custom = args.ValueKind == JsonValueKind.String ||
            ProjectionField.Text(data, "type") == "custom" || id.StartsWith("custom_", StringComparison.Ordinal)
        let input ToolInput = if custom { CustomInput(name, ProjectionField.DecodeString(args) ?? "") }
            else { FunctionInput(name, if args.ValueKind == JsonValueKind.Object { ProjectionField.Compact(args) } else { "{}" }) }
        let start = AbortToolStart(ToolCall(id, input), ReplayToolScope.Read(data).Within(state.TurnOutput?.Scope),
            ToolCompletionMatching.Occurrence(envelope.Id, 0))
        return state with { AbortStarts = (state.AbortStarts ?? ImmutableList[AbortToolStart].Empty).Add(start) }
    }

    internal func Recover(state ConversationProjection) ConversationProjection {
        var chat = state.ChatMessages
        if let response = state.TurnOutput?.AbortResponse {
            var start = chat.Count
            var suffix = response.Content.AsSpan()
            while start > 0 {
                let message = chat[start - 1]
                if message.Role != MessageRole.Assistant || message.ApiCallId != response.ApiCallId ||
                    (message.ToolCalls?.Count ?? 0) != 0 { break }
                let text = (message.Content as TextContent)?.Value ?? ""
                if !suffix.EndsWith(text.AsSpan(), StringComparison.Ordinal) { break }
                suffix = suffix.Slice(0, suffix.Length - text.Length)
                start--
            }
            if start != chat.Count { chat = chat.RemoveRange(start, chat.Count - start) }
            chat = chat.ConvertAll(message ->
                if message.Role == MessageRole.Assistant && message.ApiCallId == response.ApiCallId &&
                    (message.ReasoningText != nil || message.ReasoningOpaque != nil || message.ReasoningBlocks != nil ||
                     message.EncryptedContent != nil || message.ReasoningWireField != nil) {
                    message with { ReasoningText = nil, ReasoningOpaque = nil, ReasoningBlocks = nil,
                        EncryptedContent = nil, ReasoningWireField = nil }
                } else { message })
        }

        var pending = state.PendingToolCalls
        if let starts = state.AbortStarts {
            let represented = Dictionary[(string, string), int32]()
            let boundary = if state.AbortUserAnchor == nil { -1 }
                else { chat.FindLastIndex(message -> object.ReferenceEquals(message, state.AbortUserAnchor)) }
            for i in (boundary + 1) ... chat.Count {
                if let calls = chat[i].ToolCalls {
                    for call in calls {
                        let key = (call.Id, call.Input.Name)
                        represented[key] = represented.GetValueOrDefault(key) + 1
                    }
                }
            }
            let recovered = ImmutableList.CreateBuilder[ToolCall]()
            let phase = Object()
            for start in starts {
                let call = start.Call
                let key = (call.Id, call.Input.Name)
                let count = represented.GetValueOrDefault(key)
                if count != 0 {
                    represented[key] = count - 1
                    continue
                }
                recovered.Add(call)
                pending = ToolCompletionMatching.Issue(pending, call, start.Scope.TurnId, start.Scope.InteractionId,
                    phase, state.TurnOutput?.Occurrence, state.UserBoundary, start.Occurrence)
            }
            if recovered.Count != 0 {
                chat = chat.Add(state.Attribute(CanonicalMessage(MessageRole.Assistant, NullContent(),
                    ToolCalls: recovered.ToImmutable())))
            }
        }
        return state with { ChatMessages = chat, PendingToolCalls = pending, AbortStarts = nil, AbortPending = true }
    }

    internal func Pair(state ConversationProjection) ConversationProjection {
        let pending = Dictionary[ToolCall, PendingToolCall](ReferenceEqualityComparer.Instance)
        for matches in state.PendingToolCalls.Values {
            for group in matches.Groups.Values {
                for call in group.Calls { pending[call.Call] = call }
            }
        }
        let history = state.ChatMessages.ConvertAll(message ->
            if message.ReplayPlaceholder { message with { ReplayPlaceholder = false } } else { message })
        let repair = ModelConversation.RepairToolPairs(history)
        let repairs = ImmutableDictionary.CreateBuilder[string, PendingToolCall](StringComparer.Ordinal)
        let paired = repair.Messages.ConvertAll(message -> {
            if message.Durability != MessageDurability.RequestOnly || !message.Synthetic { return message }
            if message.PairedCall != nil && pending.TryGetValue(message.PairedCall, out let call) &&
                call.Occurrence != nil {
                repairs[call.Occurrence] = call
            }
            return message with { Durability = MessageDurability.Durable }
        })
        return state with { ChatMessages = paired, PendingToolCalls = state.PendingToolCalls.Clear(),
            AbortRepairs = repairs.ToImmutable(), AbortDropped = state.AbortDropped + repair.Dropped }
    }

    internal func Complete(state ConversationProjection, data JsonElement, id string) ConversationProjection? {
        guard let occurrence = ProjectionField.Text(data, "toolCallOccurrence") else { return nil }
        guard let pending = state.AbortRepairs?.GetValueOrDefault(occurrence) else { return nil }
        if pending.Call.Id != id || ProjectionField.Flag(data, "success") != false ||
            ProjectionField.Text(ProjectionField.Member(data, "error"), "code") != CompletionCode { return nil }
        let messages = state.ChatMessages.ConvertAll(message ->
            if message.Synthetic && object.ReferenceEquals(message.PairedCall, pending.Call) {
                message with { Content = ToolResultProjection.Render(data), Synthetic = false }
            } else { message })
        return state with { ChatMessages = messages, AbortRepairs = state.AbortRepairs!!.Remove(occurrence) }
    }

    internal func Completions(state ConversationProjection, available IReadOnlySet[string]?,
                              offered SessionToolSurface?) IReadOnlyList[EventEmission] {
        let events = List[EventEmission]()
        guard let repairs = state.AbortRepairs else { return events }
        let pending = Dictionary[ToolCall, PendingToolCall](ReferenceEqualityComparer.Instance)
        for repair in repairs.Values { pending[repair.Call] = repair }
        for message in state.ChatMessages {
            if !message.Synthetic || message.PairedCall == nil ||
                !pending.TryGetValue(message.PairedCall, out let pendingCall) { continue }
            let call = pendingCall.Call
            // External registrations can be removed during a run. Built-ins and MCP names depend on the prompt snapshot.
            let offeredByRun = offered?.Tools.Any(tool -> tool.Name == call.Input.Name && tool.Source != SessionToolSource.Custom)
            let text = if offeredByRun != true && available?.Contains(call.Input.Name) == false {
                InterfaceStrings.Format(StringKeys.S05_001, []StringSlot{StringSlot("tool name", call.Input.Name)})
            } else { InterfaceStrings.Format(StringKeys.S18_019) }
            let completion = ToolExecutionCompleteEventBuilder(call.Id, false).WithTurnId(pendingCall.TurnId)
                .WithInteractionId(pendingCall.InteractionId).WithToolCallOccurrence(pendingCall.Occurrence)
                .WithError(ToolExecutionErrorBuilder(text).WithCode(CompletionCode))
            if let caller = call.Caller {
                completion.WithResponsesCaller(ToolExecutionCompleteDataResponsesCallerBuilder("program", caller.CallerId))
            }
            events.Add(EventEmission(completion.EventType, completion.BuildRawData()))
        }
        return events
    }
}
