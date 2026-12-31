package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Base.Tokens
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
import System.Linq
import System.Net.Http
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class TurnAttemptContext(TurnId string, Config TurnLoopConfig, Continuation ContinuationState, Phase string,
                                       Conversation SessionEventCore.RunConversation? = nil, HoistedInlineIndices ([]int32)? = nil,
                                       CallId string? = nil, PreparedPrompt PreparedPromptContext? = nil,
                                       BoundModel ModelIdentity? = nil, ModelTurn ModelTurnScope? = nil,
                                       DispatchState ModelDispatchState? = nil, Reasoning ProviderReasoningOptions? = nil,
                                       Origin ModelCallOrigin? = nil, UserInitiated bool = true,
                                       UsageWriter SessionEventCore.RunWriter? = nil, FlagSnapshot FeatureFlagSnapshot? = nil,
                                       StreamProgress RunStreamProgress? = nil, Streaming AttemptStreaming? = nil,
                                       OmitHistoricalBinaries bool = false, ReportHistoricalBinaryRemoval bool = false,
                                       SizeRecovery SizeRecoveryState? = nil, ReportSizeBinaryRemoval int32 = 0,
                                       ReplayEnvironment ModelReplayEnvironment? = nil, ConnectionPolicy ModelConnectionPolicy? = nil,
                                       UploadStage int32 = 0, RepeatUpload ProviderAttempt? = nil,
                                       FreshConnection bool = false, AllowCredentialRefresh bool = false,
                                       ToolVision bool = false, ToolsExecuteInPhase bool = false,
                                       FinalizeTools Func[TurnAttemptContext, CancellationToken, Task]? = nil,
                                       DrainImmediate Func[TurnAttemptContext, CancellationToken, Task]? = nil,
                                       ReplayDecision ReplayDecisionTag? = nil) {
    internal prop AllowInlineSystem bool -> HoistedInlineIndices == nil
}
internal data class ModelAttemptResult(Outcome AttemptOutcome, Continuation ContinuationState,
                                       Usage ProviderReportedUsage? = nil, ProviderSubInference bool = false,
                                       Response ModelCompletionResult? = nil)

internal data class ModelCompletionResult(Completion CanonicalCompletion, AssistantEvents IReadOnlyList[EventEmission],
                                          RunnableTools IReadOnlyList[ToolCall], ToolFailures IReadOnlyList[CanonicalMessage],
                                          HasSplitReasoning bool = false, HasSplitServerOutput bool = false,
                                          AdvertisedTools JsonElement? = nil) {
    internal prop HasReasoning bool -> HasSplitReasoning || CompletionPostProcessing.HasReasoning(Completion.Choices[0].Message)
    internal prop HasServerOutput bool -> HasSplitServerOutput || CompletionPostProcessing.HasServerOutput(Completion.Choices[0].Message)

    internal func CallOccurrences() Dictionary[ToolCall, string] {
        let calls = List[ToolCall]()
        for choice in Completion.Choices {
            if let tools = choice.Message.ToolCalls { calls.AddRange(tools) }
        }
        let occurrences = Dictionary[ToolCall, string](ReferenceEqualityComparer.Instance)
        var offset = 0
        for assistant in AssistantEvents {
            let id = EventEmissionFields.Text(assistant.Data, "messageId")
            let requests = ProjectionField.Items(assistant.Data, "toolRequests")
            for index in 0 ... requests.Count {
                if offset >= calls.Count { return occurrences }
                if id != nil { occurrences[calls[offset]] = ToolCompletionMatching.Occurrence(id, index) }
                offset++
            }
        }
        return occurrences
    }
}

internal interface IModelClient {
    func AttemptAsync(context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                      httpToken CancellationToken) Task[ModelAttemptResult];
}

internal interface IProviderStreamReader {
    func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                   onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult];
}

internal sealed class ProviderModelClient(openTurn Func[TurnAttemptContext, ProviderTurn],
                                          request Func[TurnAttemptContext, JsonElement],
                                          reader IProviderStreamReader? = nil,
                                          hooks ModelRequestHooks? = nil, requireBoundModel bool = false,
                                          clock TimeProvider? = nil) : IModelClient {
    internal convenience init(fetch EngineFetch, providers ProviderRegistry,
                              createConverter Func[string, IProviderConverter?],
                              request Func[TurnAttemptContext, JsonElement], reader IProviderStreamReader? = nil,
                              hooks ModelRequestHooks? = nil) {
        init((context TurnAttemptContext) -> fetch.CreateProviderTurn(providers, context.BoundModel ??
            throw ProviderHttpConfigurationException("The run has no bound model."), createConverter,
            context.FlagSnapshot), request, reader, hooks, true, fetch.Clock)
    }

    internal func EndsWithFinalReply(context TurnAttemptContext) bool {
        try {
            using let turn = openTurn(context)
            return turn.EndsWithFinalReply(request(context), context)
        } catch (ProviderHttpConfigurationException) {
            // Dispatch owns provider configuration failures, including malformed replay history.
            return false
        } catch (ModelReplayFailure) {
            return false
        } catch (MissingToolCallIdException) {
            return false
        }
    }

    public async func AttemptAsync(context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                                   httpToken CancellationToken) Task[ModelAttemptResult] {
        if let state = context.DispatchState { state.PreparingToDispatch = true }
        var openedTurn ProviderTurn? = nil
        try {
            CheckBeforeDispatch(context, httpToken)
            using let standalone = if context.ModelTurn == nil { ModelTurnScope() } else { nil }
            let observe = hooks?.Observe
            let pipeline = PreRequestPipeline(hooks)
            pipeline.Start()
            observe?.Invoke(ModelRequestStep.ResolveModel)
            let bound = context.BoundModel
            if requireBoundModel && bound == nil { throw ProviderHttpConfigurationException("The run has no bound model.") }
            observe?.Invoke(ModelRequestStep.PlanRoute)
            let turn = (context.ModelTurn ?? standalone!!).Get(context, openTurn)
            openedTurn = turn
            if bound != nil && bound != turn.Model {
                throw ProviderHttpConfigurationException("The provider turn does not match the run's bound model.")
            }
            if reader == nil && turn.Converter is ChatCompletionsConverter {
                throw ProviderHttpConfigurationException("No stream reader is available for the provider route.")
            }
            let effort = turn.ResolveEffort(context.Reasoning)
            CheckBeforeDispatch(context, httpToken)
            let refresh = pipeline.RefreshAsync(turn, httpToken)
            using let credential = await refresh.ConfigureAwait(false)
            CheckBeforeDispatch(context, httpToken)
            let prepared = context with { Reasoning = pipeline.UpdateEffort(context.Reasoning, effort) }
            observe?.Invoke(ModelRequestStep.PrepareHistory)
            let repeated = context.RepeatUpload
            if repeated == nil {
                let draining = pipeline.DrainImmediateAsync(prepared, httpToken)
                await draining.ConfigureAwait(false)
                CheckBeforeDispatch(context, httpToken)
            }
            let input = if repeated == nil { request(prepared) } else { repeated.Input }
            let messages = if repeated == nil {
                let source = turn.RequestMessages(input, prepared.Conversation, prepared.PreparedPrompt)
                let finalized = pipeline.FinalizeMessages(source ?? ImmutableList[CanonicalMessage].Empty)
                pipeline.Build(finalized)
                if source != nil || !finalized.IsEmpty { finalized } else { nil }
            } else { repeated.Messages }
            var removed = 0
            let reportRemoval Action[int32]? = if context.ReportHistoricalBinaryRemoval { count -> { removed = count } } else { nil }
            let sizeState = SizeState(context)
            let header = credential?.Header
            let attempt = repeated?.Repeat(context.DispatchState, header) ?? PrepareSizedAttempt(turn,
                input, messages, prepared, context.SizeRecovery?.Shape,
                reportRemoval, nil, header, observe)
            let probe Func[RequestHistoryShape, SizeRecoveryCandidate] = shape -> {
                var removable = 0
                var omitted = 0
                let candidate = PrepareSizedAttempt(turn, input, messages, prepared, shape,
                    count -> { omitted = count }, count -> { removable = count }, header)
                return SizeRecoveryCandidate(RequestBytes(candidate), removable, omitted, candidate.ImageParts)
            }
            let requestLimit = hooks?.RequestLimitBytes ?? ProviderSizeLimits.PreSendBytes(turn.Kind, turn.Route.ClientKind, attempt.Url)
            if repeated == nil && requestLimit != nil {
                let limit = requestLimit.Value
                if let recovery = RequestSizeRecovery.PreSend(sizeState, limit, RequestBytes(attempt),
                    turn.Route.ClientKind == ClientKind.Chat, attempt.HasBinaryParts, hooks?.ResizeImage != nil, shape -> {
                        CheckBeforeDispatch(context, httpToken)
                        return probe(shape)
                    }) {
                    CheckBeforeDispatch(context, httpToken)
                    let message = recovery.Notice!!
                    let payload = Dictionary[string, JsonElement](StringComparer.Ordinal)
                    payload.Add("message", EventEmissionFields.StringValue(message))
                    return ModelAttemptResult(AttemptOutcome.ApiError(RequestSizeRecovery.Reason,
                        EventEmissionFields.Payload(payload), RequestSizeRecovery.DelaySeconds, RequestSizeRecovery.Reason,
                        false, true, recovery.RemovedBinaries > 0, nil, message, sizeRecovery: recovery), context.Continuation)
                }
            }
            removed = Math.Max(0, removed - (context.SizeRecovery?.Shape.OmitBinaryCount ?? 0)) + context.ReportSizeBinaryRemoval
            if removed != 0 && context.UsageWriter is SessionEventCore.RunWriter writer {
                httpToken.ThrowIfCancellationRequested()
                let data = Dictionary[string, JsonElement](StringComparer.Ordinal)
                data.Add("turnId", EventEmissionFields.StringValue(context.TurnId))
                data.Add("count", JsonElement.Parse(removed.ToString(CultureInfo.InvariantCulture)))
                let publication = writer.EmitAsync(EventEmission("session.binary_removed",
                    EventEmissionFields.Payload(data), true, context.Origin?.AgentId))
                await publication.ConfigureAwait(false)
            }
            let warmup = O200kTokenizer.WarmUp()
            await warmup.ConfigureAwait(false)
            let estimate = turn.EstimateTokens(attempt.CanonicalBody)
            if let modelTurn = prepared.ModelTurn { modelTurn.InputTokenEstimate = estimate.Estimate }
            let pending = DispatchWithUsageAsync(turn, attempt, estimate.BaseCount, prepared, onChunk, httpToken, probe)
            return await pending.ConfigureAwait(false)
        } catch (error ModelReplayFailure) {
            CheckFailureCancellation(context, httpToken)
            error.RecordRefusal(context)
            return ModelAttemptResult(AttemptOutcome.NonRetryableError(ModelReplayFailure.ResultClass, error.Message,
                transport: TransportFailure(TransportFailureKind.Configuration, error.Message, nil, false)), context.Continuation)
        } catch (error ProviderHttpConfigurationException) {
            if context.DispatchState?.PreparingToDispatch == true { CheckBeforeDispatch(context, httpToken) }
            else { httpToken.ThrowIfCancellationRequested() }
            return Failure(context, TransportFailure.Classify(error.Message, configuration: true))
        } catch (error MissingToolCallIdException) {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("missing_tool_call_id", error.Message), context.Continuation)
        } catch (error SseLimitException) {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("incomplete_stream", error.Message), context.Continuation)
        } catch (error InvalidProviderStreamException) {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("incomplete_stream", error.Message), context.Continuation)
        } catch (error OfflineRequestRefusal) {
            guard let turn = openedTurn else { rethrow }
            CheckFailureCancellation(context, httpToken)
            let refusal = ProviderErrors.Offline(error.Target, turn.Model.SelectionId)
            return ModelAttemptResult(AttemptOutcome.NonRetryableError(refusal.Class, refusal.Message), context.Continuation)
        } catch (error HttpRequestException) {
            CheckFailureCancellation(context, httpToken)
            return NetworkFailure(context, openedTurn, error, "Provider HTTP request failed.")
        } catch (error IOException) {
            CheckFailureCancellation(context, httpToken)
            return NetworkFailure(context, openedTurn, error, "Provider HTTP response read failed.")
        } catch (TimeoutException) {
            CheckFailureCancellation(context, httpToken)
            return Failure(context, TransportFailure.Classify("Provider HTTP request timed out.", timeout: true), openedTurn)
        } catch (OperationCanceledException) {
            if httpToken.IsCancellationRequested { rethrow }
            if let state = context.DispatchState {
                if state.Source != TurnCancellationSource.None { rethrow }
            }
            return Failure(context, TransportFailure.Classify("", cancelled: true))
        }
    }

    private func PrepareSizedAttempt(turn ProviderTurn, input JsonElement, messages ImmutableList[CanonicalMessage]?,
                                     context TurnAttemptContext,
                                     shape RequestHistoryShape?, report Action[int32]?, inspect Action[int32]?,
                                     credential FetchHeader?,
                                     observe Action[ModelRequestStep]? = nil) ProviderAttempt {
        let canonical = turn.BuildHistory(input, messages, context.Reasoning,
            context.PreparedPrompt, context.OmitHistoricalBinaries, report, shape, hooks?.ResizeImage, inspect)
        let headers = context.Config.RequestHeaders?.Select(header -> FetchHeader(header.Key, header.Value))
        return turn.PrepareAttempt(canonical, extras: headers, reasoning: context.Reasoning, allowInlineSystem: context.AllowInlineSystem,
            logicalCallId: context.CallId, observe: observe, interceptDispatch: turn.ReplayProxy != nil || hooks?.Dispatch != nil,
            turnOptions: context.Config, interactionType: ModelInteractionType.Classify(context.Phase, context.UserInitiated),
            dispatchState: context.DispatchState, originalInput: input, freshConnection: context.FreshConnection || context.UploadStage != 0 ||
                context.ConnectionPolicy?.ChatReuseDisabled == true && turn.Route.ClientKind == ClientKind.Chat,
            refreshedCredential: credential, originalMessages: messages)
    }

    private func RequestBytes(attempt ProviderAttempt) int32 ->
        hooks?.MeasureRequestBytes?.Invoke(attempt) ?? attempt.BodyLength

    private func SizeState(context TurnAttemptContext) SizeRecoveryState {
        let state = context.SizeRecovery ?? SizeRecoveryState(RequestHistoryShape())
        return if context.OmitHistoricalBinaries {
            state with { Shape = state.Shape with { OmitBinaryCount = int32.MaxValue } }
        } else { state }
    }

    private async func DispatchWithUsageAsync(turn ProviderTurn, attempt ProviderAttempt, count TokenCount,
                                             context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                                             token CancellationToken,
                                             probe Func[RequestHistoryShape, SizeRecoveryCandidate]) Task[ModelAttemptResult] {
        let observation = ModelUsageObservation(turn, attempt, context, onChunk)
        var result ModelAttemptResult? = nil
        var dispatchFailed = true
        try {
            let pending = SendAsync(turn, attempt, count, context, observation, token, probe)
            let received = await pending.ConfigureAwait(false)
            result = received
            dispatchFailed = received.Response == nil
            return received
        } finally {
            await FinalizeDispatchAsync(context, observation, result, dispatchFailed).ConfigureAwait(false)
        }
    }

    private async func FinalizeDispatchAsync(context TurnAttemptContext, observation ModelUsageObservation,
                                             result ModelAttemptResult?, preserveFailure bool) Task {
        try {
            if let streaming = context.Streaming {
                await streaming.CompleteAsync().ConfigureAwait(false)
            }
        } catch (Exception) {
            // Delivery must not replace a dispatch failure already in flight.
            if !preserveFailure { rethrow }
        } finally {
            if let writer = context.UsageWriter {
                try {
                    let delivery = writer.PublishUsageAsync(() -> observation.Build(result))
                    await delivery.ConfigureAwait(false)
                } catch (Exception) {
                    if !preserveFailure { rethrow }
                }
            }
        }
    }

    private async func SendAsync(turn ProviderTurn, attempt ProviderAttempt, count TokenCount, context TurnAttemptContext,
                                observation ModelUsageObservation, httpToken CancellationToken,
                                probe Func[RequestHistoryShape, SizeRecoveryCandidate]) Task[ModelAttemptResult] {
        CheckBeforeDispatch(context, httpToken)
        hooks?.Guard?.Invoke(attempt.CanonicalBody, attempt.BodyLength)
        CheckBeforeDispatch(context, httpToken)
        let model = turn.Model.SelectionId
        if context.UsageWriter is SessionEventCore.RunWriter writer &&
            writer.ToolsChanged(model, attempt.ProjectedTools, context.PreparedPrompt?.ExternalToolUpdate) {
            let builder = SessionToolsUpdatedEventBuilder(model)
            let pending = writer.EmitAsync(EventEmission(builder.EventType, builder.BuildRawData(), true, context.Origin?.AgentId))
            await pending.ConfigureAwait(false)
        }
        hooks?.Observe?.Invoke(ModelRequestStep.Dispatch)
        CheckBeforeDispatch(context, httpToken)
        using let response = await OpenResponseAsync(turn, attempt, context, httpToken).ConfigureAwait(false)
        if response == nil { return UploadFailure(turn, attempt, context, probe) }
        if response.ResponseOrigin != nil { CheckBeforeDispatch(context, httpToken) }
        observation.ObserveResponse(response)
        if response.Status < 200 || response.Status >= 300 {
            if response.Status == 408 && turn.Route.ClientKind == ClientKind.Chat {
                if let policy = context.ConnectionPolicy { policy.ChatReuseDisabled = true }
            }
            let pendingError = response.ReadWireErrorAsync(httpToken)
            let error = await pendingError.ConfigureAwait(false)
            let rejectedBinding = response.ResponseOrigin == nil && turn.Route.ClientKind == ClientKind.Anthropic &&
                attempt.SentThinkingBinding && AnthropicRequest.RejectsThinkingBinding(error)
            if rejectedBinding { turn.RecordThinkingBindingRejection() }
            // A local server that rejects its thinking-off control is retried once with the next control,
            // through the same request-shape recovery as a rejected Anthropic thinking binding.
            let rejectedControl = response.ResponseOrigin == nil && turn.Route.ClientKind == ClientKind.Chat &&
                attempt.SentThinkingControl != ChatThinkingControl.None &&
                ChatThinkingControlSupport.Rejects(response.Status, error, attempt.SentThinkingControl)
            if rejectedControl { turn.RecordThinkingControlRejection(attempt.SentThinkingControl) }
            // A repeated rejection can still refer to the indexes of the original inline request.
            let indices = context.HoistedInlineIndices ?? attempt.InlineSystemIndices
            let placement = if turn.Route.ClientKind == ClientKind.Anthropic && AnthropicRequest.RejectsInlineSystem(error, indices) {
                indices
            } else { nil }
            let recovery = if response.ResponseOrigin == nil && !rejectedBinding && !rejectedControl && placement == nil &&
                RequestSizeRecovery.Supports(turn.Route.ClientKind) {
                if RequestSizeRecovery.IsCorruptImage(response.Status, error) {
                    RequestSizeRecovery.CorruptImages(SizeState(context), attempt.ImageParts, probe)
                } else {
                    RequestSizeRecovery.Reactive(SizeState(context),
                        RequestBytes(attempt), response.Status, attempt.HasBinaryParts, hooks?.ResizeImage != nil, probe)
                }
            } else { nil }
            let upload = response.ResponseOrigin == nil && RequestSizeRecovery.IsStructuredUploadTimeout(turn.Kind, response.Status, error)
            let failure = ClassifyApiFailure(error, turn, response)
            var refreshed = false
            if response.Status == 401 && response.ResponseOrigin == nil && context.AllowCredentialRefresh &&
                ApiRetryPolicy.AllowsCredentialRefresh(context.Config, failure, response.Metadata, clock ?? TimeProvider.System) {
                try {
                    CheckBeforeDispatch(context, httpToken)
                    refreshed = await turn.TryRefreshCredentialAsync(attempt.Url, response, httpToken).ConfigureAwait(false)
                } catch (OperationCanceledException) {
                    if let dispatch = context.DispatchState {
                        dispatch.CompletedApiFailure = BuildApiFailure(error, turn, attempt, response, failure)
                    }
                    rethrow
                }
            }
            return ModelAttemptResult(BuildApiFailure(error, turn, attempt, response, failure, placement, recovery,
                if upload { UploadRecovery(attempt, context, probe) } else { nil }, refreshed,
                rejectedBinding || rejectedControl), context.Continuation)
        }
        hooks?.Observe?.Invoke(ModelRequestStep.ReduceAndNormalize)
        var result ModelAttemptResult
        try {
            let pendingResult = if let custom = reader {
                custom.ReadAsync(attempt.Metadata, response, context, observation.ForwardChunk, httpToken)
            } else if turn.Route.ClientKind == ClientKind.Anthropic {
                ReadAnthropicAsync(turn, attempt, response, context, observation, httpToken)
            } else { throw ProviderHttpConfigurationException("No stream reader is available for the provider route.") }
            result = await pendingResult.ConfigureAwait(false)
        } catch (Exception) {
            MarkPartialResponse(response, context)
            rethrow
        }
        if result.Outcome is AttemptOutcome.NonApiRetry { MarkPartialResponse(response, context) }
        if response.ResponseOrigin == nil { turn.ObserveUsage(count, result.Usage, result.ProviderSubInference) }
        return result
    }

    private func MarkPartialResponse(response ProviderHttpResponse, context TurnAttemptContext) {
        // A truncated frame may have received bytes without producing a decoded chunk.
        if response.BodyStarted {
            if let state = context.DispatchState { state.OutputObserved = true }
        }
    }

    private async func OpenResponseAsync(turn ProviderTurn, attempt ProviderAttempt, context TurnAttemptContext,
                                         token CancellationToken) Task[ProviderHttpResponse?] {
        // After replay.finish, every model call fails with S16-001 in every replay mode.
        if turn.ReplayRun?.Finished == true { throw ModelReplayFailure.Miss() }
        try {
            let pending = if let dispatch = hooks?.Dispatch {
                // Starting the hook ends preparation, but does not establish a provider write.
                context.DispatchState?.BeginDispatch(token)
                dispatch(context, attempt, token)
            } else if let replay = turn.ReplayProxy {
                context.DispatchState?.BeginDispatch(token)
                replay.DispatchAsync(turn, attempt, context, token)
            } else { attempt.OpenAsync(token) }
            return await pending.ConfigureAwait(false)
        } catch (ProviderUploadTimeoutException) {
            CheckFailureCancellation(context, token)
            return nil
        }
    }

    private func UploadFailure(turn ProviderTurn, attempt ProviderAttempt, context TurnAttemptContext,
                               probe Func[RequestHistoryShape, SizeRecoveryCandidate]) ModelAttemptResult ->
        ModelAttemptResult(AttemptOutcome.NonApiRetry("connection_timeout", 1, "streaming_error",
            ProviderErrors.RewriteTransport(TransportFailure.Classify("Provider HTTP request upload timed out.",
                timeout: true), turn.BaseUrl), UploadRecovery(attempt, context, probe)), context.Continuation)

    private func UploadRecovery(attempt ProviderAttempt, context TurnAttemptContext,
                                probe Func[RequestHistoryShape, SizeRecoveryCandidate]) Func[UploadRetry?] ->
        () -> {
            if context.UploadStage == 0 { return UploadRetry(1, Repeat: attempt) }
            return RequestSizeRecovery.Upload(context.UploadStage, SizeState(context), RequestBytes(attempt), probe)
        }

    private func CheckBeforeDispatch(context TurnAttemptContext, token CancellationToken) {
        if let state = context.DispatchState { state.Check(token) }
        else { token.ThrowIfCancellationRequested() }
    }

    private func CheckFailureCancellation(context TurnAttemptContext, token CancellationToken) {
        if context.DispatchState?.PreparingToDispatch == true { CheckBeforeDispatch(context, token) }
        else { token.ThrowIfCancellationRequested() }
    }

    private async func ReadAnthropicAsync(turn ProviderTurn, attempt ProviderAttempt, response ProviderHttpResponse,
                                         context TurnAttemptContext, observation ModelUsageObservation,
                                         token CancellationToken) Task[ModelAttemptResult] {
        let reducer = AnthropicStreamReducer(attempt.Metadata.CallId, turn.Policy.Reasoning.Anthropic, turn.Redaction,
            attempt.ProjectedTools, context.PreparedPrompt?.BuiltinToolNames,
            deferSchemaValidation: context.ToolsExecuteInPhase && context.PreparedPrompt?.Tools != nil &&
                TurnToolFeedback.IsClaude(turn.Model.BehaviorId) && context.FlagSnapshot?.IsEnabled("TOOL_CALL_REPAIR") == true)
        observation.Anthropic = reducer
        let chunks = AnthropicChunks(response, reducer)
        try {
            await ReadChunksAsync(chunks, observation, token).ConfigureAwait(false)
            if let error = chunks.Error {
                return ModelAttemptResult(BuildApiFailure(error, turn, attempt, response,
                    ClassifyApiFailure(error, turn, response)), context.Continuation)
            }
            token.ThrowIfCancellationRequested()
            if !reducer.IsStopped {
                return ModelAttemptResult(AttemptOutcome.NonApiRetry("incomplete_stream", 1.0, "streaming_error",
                    "Anthropic stream produced no assistant message: missing message_stop.",
                    doneUnfinalizable: chunks.DoneReceived, endedAtFrameBoundary: chunks.EndedAtFrameBoundary),
                    context.Continuation)
            }
            let completion = FinishResponse(reducer)
            hooks?.Observe?.Invoke(ModelRequestStep.PostProcess)
            let completed = CompleteResponse(completion, context, attempt.Metadata.CallId)
            return completed with { Response = completed.Response!! with { AdvertisedTools = attempt.ProjectedTools } }
        } catch (error InvalidProviderStreamException) when (chunks.DoneReceived) {
            return ModelAttemptResult(AttemptOutcome.NonApiRetry("incomplete_stream", 1.0, "streaming_error",
                error.Message, doneUnfinalizable: true), context.Continuation)
        }
    }

    shared {
        internal func CompleteResponse(completion AnthropicStreamResult, context TurnAttemptContext,
                                       callId string) ModelAttemptResult {
            let processed = CompletionPostProcessing.ResolveResponse(completion)
            let choice = processed.Completion.Choices[0]
            if let calls = choice.Message.ToolCalls {
                for call in calls {
                    if string.IsNullOrEmpty(call.Id) { throw MissingToolCallIdException() }
                }
            }
            let ids = ImmutableArray.CreateBuilder[string]()
            for call in processed.RunnableTools { ids.Add(call.Id) }
            let outcome AttemptOutcome = if choice.Message.ToolCalls?.Count > 0 {
                AttemptOutcome.ToolCallsReady(nil, ids.ToImmutable(), context.Conversation?.MessageCount ?? 0)
            } else { AttemptOutcome.ResponseEmitted(nil) }
            let events = AnthropicResponse.AssistantEvents(completion, processed, context.TurnId,
                context.Origin?.InteractionId, callId, context.Streaming)
            var splitReasoning = false
            var splitServerOutput = false
            if completion.Completion.Choices.Count > 1 && choice.FinishReason != "content_filter" {
                for original in completion.Completion.Choices {
                    splitReasoning = splitReasoning || CompletionPostProcessing.HasReasoning(original.Message)
                    splitServerOutput = splitServerOutput || CompletionPostProcessing.HasServerOutput(original.Message)
                }
            }
            let result = ModelCompletionResult(processed.Completion, events, processed.RunnableTools, processed.ToolFailures,
                splitReasoning, splitServerOutput)
            return ModelAttemptResult(outcome, context.Continuation, result.Completion.ProviderReportedUsage, Response: result)
        }
    }

    private async func ReadChunksAsync(chunks IAsyncEnumerable[StreamingChunk], observation ModelUsageObservation,
                                      token CancellationToken) Task {
        let source = chunks.GetAsyncEnumerator(token)
        try {
            while await source.MoveNextAsync().ConfigureAwait(false) {
                await observation.ForwardChunk(source.Current).ConfigureAwait(false)
            }
        } finally {
            await source.DisposeAsync().ConfigureAwait(false)
        }
    }

    private func FinishResponse(reducer AnthropicStreamReducer) AnthropicStreamResult {
        try { return reducer.Finish() }
        catch (error Exception) when (AnthropicChunks.IsInvalidProviderStreamData(error)) {
            throw InvalidProviderStreamException()
        }
    }

    private func ClassifyApiFailure(error WireError, turn ProviderTurn, response ProviderHttpResponse) ProviderFailure ->
        ProviderErrors.Classify(error, turn.Kind, turn.BaseUrl, turn.Model.WireModel, clock ?? TimeProvider.System,
            text -> response.SanitizeError(text, turn.ErrorRedaction))

    private func BuildApiFailure(error WireError, turn ProviderTurn, attempt ProviderAttempt,
                                 response ProviderHttpResponse, failure ProviderFailure,
                                 placement ([]int32)? = nil, recovery SizeRecoveryDecision? = nil,
                                 upload Func[UploadRetry?]? = nil, refreshed bool = false,
                                 rejectedBinding bool = false) AttemptOutcome.ApiError {
        let sanitize Func[string, string] = text -> response.SanitizeError(text, turn.ErrorRedaction)
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        if let effectiveStatus = failure.Status { fields.Add("status", JsonElement.Parse(effectiveStatus.ToString(CultureInfo.InvariantCulture))) }
        fields.Add("message", EventEmissionFields.StringValue(ProviderErrors.Display(error, sanitize)))
        if let code = failure.Code { fields.Add("code", EventEmissionFields.StringValue(code)) }
        if let details = error.Error { fields.Add("error", details) }
        let payload = EventEmissionFields.Payload(fields)
        let requestId = SafeRequestId(error.RequestId ?? attempt.Metadata.RequestId)
        return AttemptOutcome.ApiError(failure.Class, payload,
            if recovery != nil { RequestSizeRecovery.DelaySeconds } else { nil },
            recovery?.Reason,
            refreshed, recovery != nil, (recovery?.RemovedBinaries ?? 0) > 0,
            if requestId == nil { nil } else { sanitize(requestId) }, failure.Message, wire: error, rejectedInlineIndices: placement,
            providerFailure: failure, responseStatus: response.Status,
            recognizedUploadTimeout: upload != nil, sizeRecovery: recovery, uploadRecovery: upload,
            rejectedThinkingBinding: rejectedBinding)
    }

    private func SafeRequestId(value string?) string? {
        if string.IsNullOrEmpty(value) || value.Length > 128 { return nil }
        for c in value {
            if !char.IsAsciiLetterOrDigit(c) && c != '-' && c != '_' && c != '.' { return nil }
        }
        return value
    }

    private func NetworkFailure(context TurnAttemptContext, turn ProviderTurn?, error Exception, fallback string) ModelAttemptResult ->
        Failure(context, error.Data[typeof(TransportFailure)] as TransportFailure ?? TransportFailure.Classify(fallback), turn)

    private func Failure(context TurnAttemptContext, error TransportFailure, turn ProviderTurn? = nil) ModelAttemptResult {
        if error.Kind == TransportFailureKind.Cancelled {
            let dispatched = context.DispatchState == nil || context.DispatchState.Written.IsDispatched ||
                context.DispatchState.ResponseOrigin != nil
            return ModelAttemptResult(AttemptOutcome.UserAbort(if dispatched { "user_abort" } else { nil },
                InterfaceStrings.Format(StringKeys.S05_006)), context.Continuation)
        }
        if error.Kind == TransportFailureKind.TlsVersionUnsupported {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError(TlsVersionUnsupportedException.ErrorCode,
                error.Message, transport: error), context.Continuation)
        }
        if error.Kind == TransportFailureKind.Configuration {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("configuration_failure", error.Message), context.Continuation)
        }
        let category = if error.Kind == TransportFailureKind.Timeout { "connection_timeout" } else { "connection" }
        let reason = if error.ConnectStage { "connect-stage" } else { "streaming_error" }
        let message = if turn == nil { error.Message } else { ProviderErrors.RewriteTransport(error, turn.BaseUrl) }
        return ModelAttemptResult(AttemptOutcome.NonApiRetry(category, 1, reason, message), context.Continuation)
    }
}
