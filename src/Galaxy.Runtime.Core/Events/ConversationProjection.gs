package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text
import System.Text.Json

internal data class ConversationSelection(Model string?, ProviderId string?, ReasoningEffort string?,
                                          ReasoningEffortModel string?, ReasoningEffortManaged bool?,
                                          ReasoningSummary string?, ContextTier JsonElement?, ContextTierManaged bool?)

internal data class SystemContextSlot(Role string, Name string?)
internal data class SystemContextMessage(Message CanonicalMessage, InteractionId string?, Metadata JsonElement?)
internal data class OriginalUserMessage(Content string, MessageId string?, Source string?)
internal data class AssistantToolPhase(ApiCallId string, Scope ReplayToolScope)
internal data class ConversationTurnOutput(TurnId string?, Occurrence object, HasText bool = false, MessageCount int32 = 0,
                                          InteractionId string? = nil, ToolPhases ImmutableDictionary[AssistantToolPhase, object]? = nil,
                                          AbortResponse AbortResponse? = nil) {
    internal prop Scope ReplayToolScope -> ReplayToolScope(TurnId, InteractionId)
}
internal data class ProjectionCheckpoint(MessageCount int32, LastMessage CanonicalMessage?)

internal data class ConversationProjection(
    ChatMessages ImmutableList[CanonicalMessage],
    SystemContextMessages ImmutableDictionary[SystemContextSlot, SystemContextMessage],
    OriginalUserMessages ImmutableList[OriginalUserMessage],
    AutoApprovalHumanUserMessages ImmutableList[OriginalUserMessage],
    InvokedSkills ImmutableHashSet[string],
    DurableOpenCanvases ImmutableDictionary[string, JsonElement],
    ToolSearchActivations ImmutableHashSet[string],
    PermissionRecovery ImmutableDictionary[string, JsonElement],
    PendingToolCalls ImmutableDictionary[ToolPairKey, PendingToolMatches],
    CompactionCheckpoints ImmutableDictionary[string, ProjectionCheckpoint],
    PendingClearedToolIds ImmutableHashSet[string],
    BinaryAssets ImmutableDictionary[string, JsonElement],
    UserRequestedCommands ImmutableDictionary[string, string],
    RunAgentModes ImmutableDictionary[string, string],
    Selection ConversationSelection? = nil,
    TurnOutput ConversationTurnOutput? = nil,
    PermissionRecoveryRunState JsonElement? = nil,
    RejectedTools ReplayToolIntake? = nil,
    UserBoundary int64 = 0,
    LastOriginatingMessageId string? = nil,
    LastUserInteractionId string? = nil,
    AbortStarts ImmutableList[AbortToolStart]? = nil,
    AbortDeferredResults ImmutableList[JsonElement]? = nil,
    AbortUserAnchor CanonicalMessage? = nil,
    AbortPending bool = false,
    AbortDropped int32 = 0,
    AbortRepairs ImmutableDictionary[string, PendingToolCall]? = nil
) {
    internal prop RequestRun object? { get; init; }

    internal func Attribute(message CanonicalMessage, slot RequestSlot? = nil) CanonicalMessage ->
        if RequestRun == nil { message } else { message with { RequestRun = RequestRun, Slot = slot ?? RequestSlot.E } }

    shared {
        internal let Empty ConversationProjection = ConversationProjection(
            ImmutableList[CanonicalMessage].Empty,
            ImmutableDictionary[SystemContextSlot, SystemContextMessage].Empty,
            ImmutableList[OriginalUserMessage].Empty,
            ImmutableList[OriginalUserMessage].Empty,
            ImmutableHashSet[string].Empty,
            ImmutableDictionary[string, JsonElement].Empty,
            ImmutableHashSet[string].Empty,
            ImmutableDictionary[string, JsonElement].Empty,
            ImmutableDictionary[ToolPairKey, PendingToolMatches].Empty,
            ImmutableDictionary[string, ProjectionCheckpoint].Empty,
            ImmutableHashSet[string].Empty,
            ImmutableDictionary[string, JsonElement].Empty,
            ImmutableDictionary[string, string].Empty,
            ImmutableDictionary[string, string].Empty)
    }

    internal func WriteChatMessages(writer Utf8JsonWriter) {
        writer.WriteStartArray()
        for message in ChatMessages { CanonicalMessageJson.Write(writer, message) }
        writer.WriteEndArray()
    }
}

internal class ConversationReducer {
    shared {
        internal func Replay(events IEnumerable[SessionEventEnvelope]) ConversationProjection {
            var state = ConversationProjection.Empty
            for envelope in events { state = Apply(state, envelope, replay: true) }
            return state
        }

        internal func ReplayDurable(records IEnumerable[RecordReadResult]) ConversationProjection {
            var state = ConversationProjection.Empty
            for classified in records {
                if let envelope = classified.Envelope {
                    state = Apply(state, envelope, replay: true, validated: true)
                } else if let rejected = classified.RejectedTools { state = RejectTools(state, rejected) }
            }
            return state
        }

        private func RejectTools(state ConversationProjection, rejected RejectedAssistantTools) ConversationProjection {
            if rejected.Candidates.Count == 0 && rejected.Suppressed.Count == 0 { return state }
            let correlation = rejected.Scope.Within(state.TurnOutput?.Scope)
            var pending = state.PendingToolCalls
            for key in rejected.Suppressed { pending = ToolCompletionMatching.Suppress(pending, key, correlation) }
            let rejections = if rejected.Candidates.Count == 0 { state.RejectedTools } else {
                let intake = state.RejectedTools ?? ReplayToolIntake.Empty
                intake.Reject(rejected.Candidates, correlation)
            }
            return state with { PendingToolCalls = pending, RejectedTools = rejections }
        }

        internal func Apply(state ConversationProjection, envelope SessionEventEnvelope,
                            rejectRenderedAttachments bool = false, replay bool = false, validated bool = false,
                            userSlot RequestSlot? = nil) ConversationProjection {
            if envelope.Ephemeral == true { return state }
            let data = envelope.Data
            if envelope.Type == "session.binary_asset" {
                if let id = ProjectionField.Text(data, "assetId") {
                    if id != "" && ProjectionField.Text(data, "data") != nil {
                        return state with { BinaryAssets = state.BinaryAssets.SetItem(id, data.Clone()) }
                    }
                }
                return state
            }
            if envelope.Type == "session.permission_recovery" {
                if let id = ProjectionField.Text(data, "episodeId") {
                    if id != "" {
                        return state with {
                            PermissionRecovery = state.PermissionRecovery.SetItem(id, data.Clone()),
                            PermissionRecoveryRunState = ProjectionField.Get(data, "runState") ?? state.PermissionRecoveryRunState
                        }
                    }
                }
                return state
            }
            if !string.IsNullOrEmpty(envelope.AgentId) { return state }
            return switch envelope.Type {
                case "session.start": state with { Selection = ConversationSelection(
                    ProjectionField.Text(data, "selectedModel"), ProjectionField.Text(data, "providerId"),
                    ProjectionField.Text(data, "reasoningEffort"), ProjectionField.Text(data, "reasoningEffortModel"),
                    ProjectionField.Flag(data, "reasoningEffortManaged"), ProjectionField.Text(data, "reasoningSummary"),
                    ProjectionField.Get(data, "contextTier"), ProjectionField.Flag(data, "contextTierManaged")) }
                case "session.model_change" when ProjectionField.Flag(data, "reasoningInvalidated") == true:
                    state with { ChatMessages = state.ChatMessages.ConvertAll(message ->
                        if message.ReasoningBlocks != nil || message.ReasoningOpaque != nil || message.EncryptedContent != nil {
                            message with { ReasoningBlocks = nil, ReasoningOpaque = nil, EncryptedContent = nil }
                        } else { message }) }
                case "session.run_started": state with { LastOriginatingMessageId = ProjectionField.Text(data, "originatingMessageId") }
                case "user.message": User(state, data, rejectRenderedAttachments, userSlot)
                case "session.context_message": ContextMessage(state, data)
                case "system.message": SystemContext(state, data)
                case "assistant.turn_start": {
                    let correlation = ReplayToolScope.Read(data)
                    let origin = state.LastOriginatingMessageId
                    let mode = ProjectionField.Text(data, "agentMode")
                    let modes = if origin != nil && mode != nil && !state.RunAgentModes.ContainsKey(origin) {
                        state.RunAgentModes.Add(origin, mode)
                    } else { state.RunAgentModes }
                    state with { TurnOutput = ConversationTurnOutput(correlation.TurnId, Object(), InteractionId: correlation.InteractionId),
                        RunAgentModes = modes, AbortPending = false, AbortRepairs = nil }
                }
                case "assistant.turn_end" when state.TurnOutput != nil &&
                    state.TurnOutput.TurnId == ReplayToolScope.Read(data).TurnId:
                    state with { TurnOutput = nil, AbortRepairs = nil }
                case "assistant.message": Assistant(state, data, replay && !validated)
                case "tool.execution_start": ConversationAbortRepair.Start(state, envelope)
                case "tool.execution_complete": CompleteTool(state, data)
                case "abort" when ProjectionField.Text(data, "reason") is ("user_initiated" or "user_abort"):
                    Abort(state)
                case "session.run_settled" when state.AbortPending || state.AbortDropped != 0:
                    state with { AbortPending = false, AbortDropped = 0, AbortRepairs = nil }
                case "session.resume" when replay && ProjectionField.Flag(data, "sessionWasActive") != true &&
                    ProjectionField.Flag(data, "continuePendingWork") != true:
                    state with { ChatMessages = ModelConversation.RepairToolPairs(state.ChatMessages, replayPlaceholders: true).Messages }
                case "session.info":
                    if let baseline = ReadReasoningBaseline(data) {
                        state with { ChatMessages = state.ChatMessages.Add(state.Attribute(CanonicalMessage(
                            MessageRole.ResponsesReasoningBoundary, ResponsesReasoning: baseline))) }
                    } else { state }
                case "session.holder_registered" or "attention.opened" or "attention.closed" or
                     "github.watch_started" or "github.checks_reported" or "github.review_reported" or "github.watch_ended": state
                default: state
            }
        }

        private func ContextMessage(state ConversationProjection, data JsonElement) ConversationProjection {
            guard let role = ProjectionField.Text(data, "role") else { return state }
            if role != MessageRole.User && role != MessageRole.Assistant { return state }
            guard let text = ProjectionField.Text(data, "content") else { return state }
            guard let source = ProjectionField.Text(data, "source") else { return state }
            var chat = state.ChatMessages
            if ProjectionField.Flag(data, "replacesLastAssistant") == true && chat.Count > 0 {
                let last = chat[chat.Count - 1]
                if last.Role == MessageRole.Assistant && (last.ToolCalls?.Count ?? 0) == 0 {
                    var start = chat.Count - 1
                    let call = last.ApiCallId
                    if !string.IsNullOrEmpty(call) {
                        while start > 0 {
                            let previous = chat[start - 1]
                            if previous.Role != MessageRole.Assistant || previous.ApiCallId != call ||
                                (previous.ToolCalls?.Count ?? 0) != 0 { break }
                            start--
                        }
                    }
                    chat = chat.RemoveRange(start, chat.Count - start)
                }
            }
            return state with { ChatMessages = chat.Add(state.Attribute(
                CanonicalMessage(role, TextContent(text), Source: MessageSource(source)))) }
        }

        private func User(state ConversationProjection, data JsonElement, rejectRenderedAttachments bool,
                          slot RequestSlot?) ConversationProjection {
            guard let display = ProjectionField.Text(data, "content") else { return state }
            let text = ProjectionField.Text(data, "transformedContent") ?? display
            let sourceField = ProjectionField.Member(data, "source")
            let decodedSource = ContractValidation.ReadString(sourceField)
            let human = sourceField.ValueKind == JsonValueKind.Undefined || IsHumanSource(decodedSource)
            let source = decodedSource ?? ProjectionField.DecodeString(sourceField) ?? ""
            let attribution = if source.StartsWith("skill-", StringComparison.Ordinal) {
                MessageSource("skill", source.Substring(6))
            } else if source == "memory" { MessageSource("memory") }
              else if source.StartsWith("agent-", StringComparison.Ordinal) { MessageSource("agent", source.Substring(6)) }
              else if source.StartsWith("automation-", StringComparison.Ordinal) { MessageSource("automation", source.Substring(11)) }
              else { nil }
            let message = CanonicalMessage(MessageRole.User, ConversationAttachments.Compose(state.BinaryAssets, data, text, rejectRenderedAttachments),
                ResponsesReasoning: ReadReasoningBaseline(data), Source: attribution)
            let entry = OriginalUserMessage(display, ProjectionField.Text(data, "messageId"), if source == "" { nil } else { source })
            let original = !string.IsNullOrWhiteSpace(display) && (human ||
                source.StartsWith("agent-", StringComparison.Ordinal) || source.StartsWith("automation-", StringComparison.Ordinal))
            let attributed = state.Attribute(message, slot)
            return state with {
                ChatMessages = state.ChatMessages.Add(attributed),
                AbortUserAnchor = attributed, AbortStarts = nil, AbortDeferredResults = nil, AbortDropped = 0,
                AbortPending = false, AbortRepairs = nil,
                LastUserInteractionId = ProjectionField.Text(data, "interactionId") ?? state.LastUserInteractionId,
                UserBoundary = state.UserBoundary + (if ModelConversation.HasContent(message.Content) { 1 } else { 0 }),
                OriginalUserMessages = if original { state.OriginalUserMessages.Add(entry) } else { state.OriginalUserMessages },
                AutoApprovalHumanUserMessages = if original && human {
                    state.AutoApprovalHumanUserMessages.Add(entry)
                } else { state.AutoApprovalHumanUserMessages }
            }
        }

        private func ReadReasoningBaseline(data JsonElement) ResponsesReasoningBaseline? {
            let reasoning = ProjectionField.Member(data, "responsesReasoning")
            return if let model = ProjectionField.Text(reasoning, "model") {
                ResponsesReasoningBaseline(model, ProjectionField.Text(reasoning, "initialEffort") ?? "",
                    ProjectionField.Text(reasoning, "effort") ?? "")
            } else { nil }
        }

        private func IsHumanSource(source string?) bool ->
            source != nil && (source == "user" || source.StartsWith("command-", StringComparison.Ordinal) ||
                source.StartsWith("schedule-", StringComparison.Ordinal))

        private func SystemContext(state ConversationProjection, data JsonElement) ConversationProjection {
            let role = ProjectionField.Text(data, "role")
            if role != MessageRole.System && role != MessageRole.Developer { return state }
            guard let text = ProjectionField.Text(data, "content") else { return state }
            let name = ProjectionField.Text(data, "name")
            let blocks = ProjectionField.Items(data, "contentBlocks")
            let content MessageContent = if blocks.Count > 0 {
                let selected = ImmutableList.CreateBuilder[SystemBlock]()
                for block in blocks {
                    if ProjectionField.Member(block, "content").ValueKind == JsonValueKind.String {
                        selected.Add(SystemBlock.FromJson(block))
                    }
                }
                if selected.Count > 0 { SegmentedSystemContent(selected.ToImmutable()) } else { TextContent(text) }
            } else { TextContent(text) }
            let message = SystemContextMessage(CanonicalMessage(role!!, content, Name: name),
                ProjectionField.Text(data, "interactionId"), ProjectionField.Get(data, "metadata"))
            return state with { SystemContextMessages = state.SystemContextMessages.SetItem(SystemContextSlot(role!!, name), message) }
        }

        private func Assistant(state ConversationProjection, data JsonElement, replayUnchecked bool) ConversationProjection {
            let turn = state.TurnOutput
            let interrupted = ProjectionField.Flag(data, "interrupted") == true
            let requests = ProjectionField.Items(data, "toolRequests")
            if replayUnchecked && RejectedAssistantTools.Read(data, requests, requireInvalidId: true) is RejectedAssistantTools rejected {
                return RejectTools(state, rejected)
            }
            guard let rawText = ProjectionField.Text(data, "content") else { return state }
            let correlation = ReplayToolScope.Read(data).Within(turn?.Scope)
            var text = if interrupted { rawText.TrimEnd() } else { rawText }
            let calls = ImmutableList.CreateBuilder[ToolCall]()
            var index = state.PendingToolCalls
            var hasFailure = false
            let occurrence = if turn != nil && !correlation.ConflictsWith(turn.Scope) { turn.Occurrence } else { nil }
            var phases = turn?.ToolPhases
            if !interrupted {
                let metadata = ProjectionField.Items(data, "toolRequestMetadata")
                let messageId = ProjectionField.Text(data, "messageId")
                var phase = if requests.Count > 1 { Object() } else { nil }
                let apiCall = ProjectionField.Text(data, "apiCallId")
                let chunkIndex = ProjectionField.Int(data, "chunkIndex") ?? -1
                let chunkCount = ProjectionField.Int(data, "chunkCount") ?? 0
                if requests.Count != 0 && occurrence != nil && !string.IsNullOrEmpty(apiCall) &&
                    chunkCount > 1 && chunkIndex >= 0 && chunkIndex < chunkCount {
                    let key = AssistantToolPhase(apiCall, correlation)
                    let known = phases ?? ImmutableDictionary[AssistantToolPhase, object].Empty
                    if known.TryGetValue(key, out let existing) { phase = existing }
                    else {
                        phase = phase ?? Object()
                        phases = known.Add(key, phase)
                    }
                }
                for request in requests {
                    let id = ProjectionField.Text(request, "toolCallId")
                    if string.IsNullOrEmpty(id) {
                        throw JsonException("Assistant tool call requires a non-empty ID.")
                    }
                    let details = if calls.Count < metadata.Count { metadata[calls.Count] } else { default(JsonElement) }
                    let call = ReadCall(request, details, id)
                    let callOccurrence = if messageId == nil { nil } else { ToolCompletionMatching.Occurrence(messageId, calls.Count) }
                    calls.Add(call)
                    hasFailure = hasFailure || call.PrecomputedFailure != nil
                    index = ToolCompletionMatching.Issue(index, call, correlation.TurnId, correlation.InteractionId, phase, occurrence,
                        state.UserBoundary, callOccurrence)
                }
                if text == "" && calls.Count == 0 && ProjectionField.Text(data, "finishReason") == "content_filter" {
                    let refusal = ProjectionField.Text(data, "refusal")
                    text = if string.IsNullOrEmpty(refusal) { InterfaceStrings.Format(StringKeys.S18_057) } else { refusal }
                }
            }
            let content MessageContent = if text == "" { NullContent() } else { TextContent(text) }
            let rawBlocks = ProjectionField.Member(data, "reasoningBlocks")
            let reasoning = if let provider = ProjectionField.Text(rawBlocks, "provider") {
                ReasoningEnvelope(provider, ProjectionField.Items(rawBlocks, "blocks"),
                    if ProjectionField.Member(rawBlocks, "orderedBlocks").ValueKind == JsonValueKind.Array {
                        ProjectionField.Items(rawBlocks, "orderedBlocks")
                    } else { nil }, rawBlocks.Clone())
            } else { nil }
            let rawTools = ProjectionField.Member(data, "serverTools")
            let tools = if let provider = ProjectionField.Text(rawTools, "provider") {
                ServerToolsEnvelope(provider, ProjectionField.Text(rawTools, "model") ?? "",
                    ProjectionField.OptionalItems(rawTools, "items"), ProjectionField.OptionalItems(rawTools, "rawContentBlocks"))
            } else { nil }
            let message = CanonicalMessage(MessageRole.Assistant, content,
                ToolCalls: if calls.Count == 0 { nil } else { calls.ToImmutable() },
                ReasoningText: ProjectionField.Text(data, "reasoningText"),
                ReasoningOpaque: ProjectionField.Text(data, "reasoningOpaque"),
                Refusal: ProjectionField.Text(data, "refusal"),
                ReasoningBlocks: reasoning, ServerTools: tools,
                ApiCallId: ProjectionField.Text(data, "apiCallId"), ProviderId: ProjectionField.Text(data, "providerId"),
                Phase: ProjectionField.Text(data, "phase"), EncryptedContent: ProjectionField.Text(data, "encryptedContent"),
                ReasoningWireField: ProjectionField.Text(data, "reasoningWireField"), Citations: ProjectionField.Get(data, "citations"),
                OutputTokens: ProjectionField.Int(data, "outputTokens"),
                GalaxyInterruptedSeparator: if interrupted { rawText.Substring(text.Length) } else { nil })
            let nextTurn = if turn == nil || occurrence == nil { turn } else {
                let response = if message.ApiCallId == nil { nil } else {
                    let prefix = if turn.AbortResponse?.ApiCallId == message.ApiCallId { turn.AbortResponse?.Content ?? "" } else { "" }
                    AbortResponse(message.ApiCallId, prefix + text)
                }
                turn with { HasText = turn.HasText || text != "", MessageCount = turn.MessageCount + 1,
                    ToolPhases = phases, AbortResponse = response }
            }
            let chat = state.ChatMessages.Add(state.Attribute(message))
            return state with {
                ChatMessages = if hasFailure { ModelConversation.RepairToolPairs(chat, synthesize: false).Messages } else { chat },
                PendingToolCalls = index, TurnOutput = nextTurn
            }
        }

        private func ReadCall(request JsonElement, metadata JsonElement, id string) ToolCall {
            let rawName = ProjectionField.Text(request, "name")
            let name = if string.IsNullOrEmpty(rawName) { "invalid_tool_call" } else { rawName }
            let kind = ProjectionField.Text(request, "type")
            let custom = kind == "custom" || (kind == nil && id.StartsWith("custom_", StringComparison.Ordinal))
            let arguments = ProjectionField.Member(request, "arguments")
            let truncated = ProjectionField.Flag(metadata, "argumentsTruncated") == true
            let missing = string.IsNullOrEmpty(rawName)
            let originalArguments = ProjectionField.Text(metadata, "rawArguments")
            let customText = if custom { ProjectionField.DecodeString(arguments) } else { nil }
            if custom && arguments.ValueKind != JsonValueKind.Undefined && customText == nil && !missing && !truncated {
                throw JsonException("Custom tool arguments must be a string.")
            }
            let raw = if arguments.ValueKind == JsonValueKind.Undefined { if custom { "" } else { "{}" } }
                else { customText ?? ProjectionField.Compact(arguments) }
            let failure = if missing {
                let original = originalArguments ?? customText ??
                    (if arguments.ValueKind == JsonValueKind.Undefined { raw } else { arguments.GetRawText() })
                ToolArguments.MissingNameFailure(original)
            } else if truncated {
                InterfaceStrings.Format(StringKeys.S18_021, []StringSlot{StringSlot("tool name", name)})
            } else if !custom && arguments.ValueKind == JsonValueKind.Null && originalArguments != nil {
                // A failed function input retains diagnostics, not the cleared input used for native replay.
                let detail = ProjectionField.Text(metadata, "argumentError") ?? "Expected a JSON object"
                ToolArguments.AnthropicInputFailure(originalArguments, detail)
            } else { nil }
            let input ToolInput = if custom { CustomInput(name, if failure != nil { "" } else { raw }) }
                else { FunctionInput(name, if failure != nil { "{}" } else { raw }) }
            let callerData = ProjectionField.Member(request, "caller")
            let caller = if let callerId = ProjectionField.Text(callerData, "callerId") { ProgramCaller(callerId) } else { nil }
            return ToolCall(id, input, caller, PrecomputedFailure: failure, MissingName: missing,
                ExecutionSuppressed: ProjectionField.Flag(metadata, "executionSuppressed") == true)
        }

        private func CompleteTool(state ConversationProjection, data JsonElement) ConversationProjection {
            if ProjectionField.Text(data, "programToolCallId") != nil { return state }
            guard let id = ProjectionField.Text(data, "toolCallId") else { return state }
            if ProjectionField.Flag(data, "isUserRequested") == true {
                let content = ToolResultProjection.RenderUserShell(data, state.UserRequestedCommands.GetValueOrDefault(id))
                return state with { ChatMessages = state.ChatMessages.Add(state.Attribute(CanonicalMessage(MessageRole.User, content))),
                    UserBoundary = state.UserBoundary + 1,
                    UserRequestedCommands = state.UserRequestedCommands.Remove(id) }
            }
            if state.AbortPending {
                return ConversationAbortRepair.Complete(state, data, id) ?? CountDiscardedCompletion(state)
            }
            let callerData = ProjectionField.Member(data, "responses_caller")
            var caller ProgramCaller? = nil
            if callerData.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null) {
                guard let callerId = ProjectionField.Text(callerData, "callerId") else { return state }
                if ProjectionField.Text(callerData, "type") != "program" { return state }
                caller = ProgramCaller(callerId)
            }
            let key = ToolPairKey(id, caller?.CallerId)
            if state.PendingToolCalls.TryGetValue(key, out let pending) {
                let correlation = ReplayToolScope.Read(data)
                let rejected = state.RejectedTools
                if rejected?.CanAccept(key, correlation) == false { return CountDiscardedCompletion(state) }
                let result = state.Attribute(CanonicalMessage(MessageRole.Tool, ToolResultProjection.Render(data),
                    ToolCallId: id, Caller: caller))
                let (remaining, assigned, _, _) = ToolCompletionMatching.Complete(pending, result,
                    correlation.TurnId, ProjectionField.Flag(data, "success") == true, state.ChatMessages,
                    correlation.InteractionId, strict: rejected?.HasRejected(key) == true, userBoundary: state.UserBoundary,
                    occurrence: ProjectionField.Text(data, "toolCallOccurrence"))
                if object.ReferenceEquals(remaining, pending) { return UnmatchedTool(state, id, caller, data) }
                let history = ModelConversation.RepairToolPairs(assigned, synthesize: false).Messages
                let index = if remaining.Groups.IsEmpty && remaining.SuppressedTurns.IsEmpty { state.PendingToolCalls.Remove(key) }
                    else { state.PendingToolCalls.SetItem(key, remaining) }
                return state with { ChatMessages = history, PendingToolCalls = index }
            }
            return UnmatchedTool(state, id, caller, data)
        }

        private func UnmatchedTool(state ConversationProjection, id string, caller ProgramCaller?, data JsonElement)
                                   ConversationProjection {
            if caller == nil && state.AbortStarts?.Exists(start -> start.Call.Id == id) == true {
                let deferred = state.AbortDeferredResults ?? ImmutableList[JsonElement].Empty
                return state with { AbortDeferredResults = deferred.Add(data.Clone()) }
            }
            return CountDiscardedCompletion(state)
        }

        private func Abort(state ConversationProjection) ConversationProjection {
            var repaired = ConversationAbortRepair.Recover(state) with { AbortPending = false, AbortDeferredResults = nil }
            if let deferred = state.AbortDeferredResults {
                for result in deferred { repaired = CompleteTool(repaired, result) }
            }
            return ConversationAbortRepair.Pair(repaired) with { AbortPending = true }
        }

        private func CountDiscardedCompletion(state ConversationProjection) ConversationProjection ->
            if state.TurnOutput == nil && !state.AbortPending && state.AbortStarts == nil { state }
            else { state with { AbortDropped = state.AbortDropped + 1 } }
    }
}

internal class ProjectionField {
    shared {
        internal func Member(value JsonElement, name string) JsonElement {
            if value.ValueKind != JsonValueKind.Object { return default }
            try {
                return if value.TryGetProperty(name, out let field) { field } else { default }
            } catch (InvalidOperationException) {
                // A prefix-matching opaque sibling can abort the built-in lookup.
                // Search individually and retain the last match, as TryGetProperty does.
                var found = default(JsonElement)
                for member in value.EnumerateObject() {
                    try {
                        if member.NameEquals(name) { found = member.Value }
                    } catch (InvalidOperationException) { }
                }
                return found
            }
        }

        internal func Get(value JsonElement, name string) JsonElement? {
            let member = Member(value, name)
            return if member.ValueKind == JsonValueKind.Undefined { nil } else { member.Clone() }
        }

        internal func Text(value JsonElement, name string) string? -> DecodeString(Member(value, name))

        internal func DecodeString(member JsonElement) string? {
            if member.ValueKind != JsonValueKind.String { return nil }
            try { return member.GetString() }
            catch (InvalidOperationException) {
                return JsonElement.Parse(ContractWire.SanitizeLoneSurrogates(member.GetRawText())).GetString()
            }
        }

        internal func Flag(value JsonElement, name string) bool? ->
            switch Member(value, name).ValueKind {
                case JsonValueKind.True: true
                case JsonValueKind.False: false
                default: nil
            }

        internal func Int(value JsonElement, name string) int32? {
            let member = Member(value, name)
            return if member.ValueKind == JsonValueKind.Number && member.TryGetInt32(out let number) { number } else { nil }
        }

        internal func OptionalItems(value JsonElement, name string) IReadOnlyList[JsonElement]? {
            let member = Member(value, name)
            if member.ValueKind != JsonValueKind.Array { return nil }
            let items = ImmutableList.CreateBuilder[JsonElement]()
            for item in member.EnumerateArray() { items.Add(item.Clone()) }
            return items.ToImmutable()
        }

        internal func Items(value JsonElement, name string) IReadOnlyList[JsonElement] ->
            OptionalItems(value, name) ?? ImmutableList[JsonElement].Empty

        internal func Compact(value JsonElement) string {
            // Strip only insignificant whitespace from already parsed JSON, without decoding strings.
            let raw = value.GetRawText()
            let compact = StringBuilder(raw.Length)
            var quoted = false
            var escaped = false
            for c in raw {
                if quoted {
                    if escaped { escaped = false }
                    else if c == '\\' { escaped = true }
                    else if c == '"' { quoted = false }
                } else {
                    if c is ' ' or '\t' or '\r' or '\n' { continue }
                    if c == '"' { quoted = true }
                }
                let _ = compact.Append(c)
            }
            return compact.ToString()
        }
    }
}
