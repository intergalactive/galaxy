package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json

internal data class AbortToolStart(Call ToolCall, Scope ReplayToolScope, Occurrence string)
internal data class AbortResponse(ApiCallId string, Content string)

internal shared class ConversationAbortRepair {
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

    internal func Apply(state ConversationProjection) ConversationProjection {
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
        let repair = ModelConversation.RepairToolPairs(chat, replayPlaceholders: true)
        return state with { ChatMessages = repair.Messages, PendingToolCalls = pending,
            AbortStarts = nil, AbortPending = true, AbortDropped = state.AbortDropped + repair.Dropped }
    }

    internal func Completions(state ConversationProjection, available IReadOnlySet[string]?) IReadOnlyList[EventEmission] {
        let pending = Dictionary[ToolCall, PendingToolCall](ReferenceEqualityComparer.Instance)
        for matches in state.PendingToolCalls.Values {
            for group in matches.Groups.Values {
                for call in group.Calls { pending[call.Call] = call }
            }
        }
        let events = List[EventEmission]()
        for message in state.ChatMessages {
            if !message.ReplayPlaceholder || message.PairedCall == nil ||
                !pending.TryGetValue(message.PairedCall, out let pendingCall) { continue }
            let call = pendingCall.Call
            let text = if available?.Contains(call.Input.Name) == false {
                InterfaceStrings.Format(StringKeys.S05_001, []StringSlot{StringSlot("tool name", call.Input.Name)})
            } else { InterfaceStrings.Format(StringKeys.S18_019) }
            let completion = ToolExecutionCompleteEventBuilder(call.Id, false).WithTurnId(pendingCall.TurnId)
                .WithInteractionId(pendingCall.InteractionId).WithToolCallOccurrence(pendingCall.Occurrence)
                .WithError(ToolExecutionErrorBuilder(text).WithCode("cancelled"))
            if let caller = call.Caller {
                completion.WithResponsesCaller(ToolExecutionCompleteDataResponsesCallerBuilder("program", caller.CallerId))
            }
            events.Add(EventEmission(completion.EventType, completion.BuildRawData()))
        }
        return events
    }
}
