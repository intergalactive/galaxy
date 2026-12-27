package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Base.Tokens
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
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
                                       ReplayEnvironment ModelReplayEnvironment? = nil) {
    internal prop AllowInlineSystem bool -> HoistedInlineIndices == nil
}
internal data class ModelAttemptResult(Outcome AttemptOutcome, Continuation ContinuationState,
                                       Usage ProviderReportedUsage? = nil, ProviderSubInference bool = false,
                                       Response ModelCompletionResult? = nil)

internal data class ModelCompletionResult(Completion CanonicalCompletion, AssistantEvents IReadOnlyList[EventEmission],
                                          RunnableTools IReadOnlyList[ToolCall], ToolFailures IReadOnlyList[CanonicalMessage])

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

    public async func AttemptAsync(context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                                   httpToken CancellationToken) Task[ModelAttemptResult] {
        if let state = context.DispatchState { state.PreparingToDispatch = true }
        var openedTurn ProviderTurn? = nil
        try {
            CheckBeforeDispatch(context, httpToken)
            using let standalone = if context.ModelTurn == nil { ModelTurnScope() } else { nil }
            let observe = hooks?.Observe
            observe?.Invoke(ModelRequestStep.ResolveModel)
            let bound = context.BoundModel
            if requireBoundModel && bound == nil { throw ProviderHttpConfigurationException("The run has no bound model.") }
            observe?.Invoke(ModelRequestStep.PlanRoute)
            let turn = (context.ModelTurn ?? standalone!!).Get(context, openTurn)
            openedTurn = turn
            if bound != nil && bound != turn.Model {
                throw ProviderHttpConfigurationException("The provider turn does not match the run's bound model.")
            }
            observe?.Invoke(ModelRequestStep.PrepareHistory)
            let canonicalRequest = turn.PrepareHistory(request(context), context.Conversation, context.Reasoning,
                context.PreparedPrompt)
            let attempt = turn.PrepareAttempt(canonicalRequest, reasoning: context.Reasoning, allowInlineSystem: context.AllowInlineSystem,
                logicalCallId: context.CallId, observe: observe, interceptDispatch: turn.ReplayProxy != nil || hooks?.Dispatch != nil,
                turnOptions: context.Config, interactionType: ModelInteractionType.Classify(context.Phase, context.UserInitiated),
                dispatchState: context.DispatchState)
            let warmup = O200kTokenizer.WarmUp()
            await warmup.ConfigureAwait(false)
            let count = turn.EstimateTokens(attempt.CanonicalBody).BaseCount
            let pending = DispatchWithUsageAsync(turn, attempt, count, context, onChunk, httpToken)
            return await pending.ConfigureAwait(false)
        } catch (error ModelReplayFailure) {
            CheckFailureCancellation(context, httpToken)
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
            let abort = WireError(nil, nil, nil, transport: TransportFailure.Classify("", cancelled: true))
            return ModelAttemptResult(AttemptOutcome.UserAbort(abort.Category, abort.Message), context.Continuation)
        }
    }

    private async func DispatchWithUsageAsync(turn ProviderTurn, attempt ProviderAttempt, count TokenCount,
                                             context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                                             token CancellationToken) Task[ModelAttemptResult] {
        let observation = ModelUsageObservation(turn, attempt, context, onChunk)
        var result ModelAttemptResult? = nil
        try {
            let pending = SendAsync(turn, attempt, count, context, observation, token)
            let received = await pending.ConfigureAwait(false)
            result = received
            return received
        } finally {
            if let writer = context.UsageWriter {
                let delivery = writer.PublishUsageAsync(() -> observation.Build(result))
                await delivery.ConfigureAwait(false)
            }
        }
    }

    private async func SendAsync(turn ProviderTurn, attempt ProviderAttempt, count TokenCount, context TurnAttemptContext,
                                observation ModelUsageObservation, httpToken CancellationToken) Task[ModelAttemptResult] {
        CheckBeforeDispatch(context, httpToken)
        hooks?.Observe?.Invoke(ModelRequestStep.Dispatch)
        hooks?.Guard?.Invoke(attempt.CanonicalBody, attempt.BodyLength)
        CheckBeforeDispatch(context, httpToken)
        let pendingResponse = if let dispatch = hooks?.Dispatch {
            // Starting the hook ends preparation, but does not establish a provider write.
            context.DispatchState?.BeginDispatch(httpToken)
            dispatch(context, attempt, httpToken)
        } else if let replay = turn.ReplayProxy {
            context.DispatchState?.BeginDispatch(httpToken)
            replay.DispatchAsync(turn, attempt, context, httpToken)
        } else { attempt.OpenAsync(httpToken) }
        using let response = await pendingResponse.ConfigureAwait(false)
        observation.ObserveResponse(response)
        if response.Status < 200 || response.Status >= 300 {
            let pendingError = response.ReadWireErrorAsync(httpToken)
            let error = await pendingError.ConfigureAwait(false)
            // A repeated rejection can still refer to the indexes of the original inline request.
            let indices = context.HoistedInlineIndices ?? attempt.InlineSystemIndices
            let placement = if AnthropicRequest.RejectsInlineSystem(error, indices) { indices } else { nil }
            return ApiFailure(error, turn, attempt, context, response, placement)
        }
        hooks?.Observe?.Invoke(ModelRequestStep.ReduceAndNormalize)
        let pendingResult = if let custom = reader {
            custom.ReadAsync(attempt.Metadata, response, context, observation.ForwardChunk, httpToken)
        } else if turn.Route.ClientKind == ClientKind.Anthropic {
            ReadAnthropicAsync(turn, attempt, response, context, observation, httpToken)
        } else { throw ProviderHttpConfigurationException("No stream reader is available for the provider route.") }
        let result = await pendingResult.ConfigureAwait(false)
        turn.ObserveUsage(count, result.Usage, result.ProviderSubInference)
        return result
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
        using let parser = SseParser()
        let reducer = AnthropicStreamReducer(attempt.Metadata.CallId, turn.Policy.Reasoning.Anthropic, turn.Redaction)
        observation.Anthropic = reducer
        let onChunk Func[StreamingChunk, ValueTask] = observation.ForwardChunk
        let pending = response.ReadWireAsync(parser, frame -> PublishChunksAsync(reducer, frame, onChunk), token,
            () -> reducer.IsStopped)
        let wire = await pending.ConfigureAwait(false)
        if let error = wire.Error { return ApiFailure(error, turn, attempt, context, response) }
        token.ThrowIfCancellationRequested()
        if !reducer.IsStopped {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("incomplete_stream",
                "Anthropic stream produced no assistant message: missing message_stop."), context.Continuation)
        }
        let completion = FinishResponse(reducer)
        hooks?.Observe?.Invoke(ModelRequestStep.PostProcess)
        return CompleteResponse(completion, context, attempt.Metadata.CallId)
    }

    shared {
        internal func CompleteResponse(completion AnthropicStreamResult, context TurnAttemptContext,
                                       callId string) ModelAttemptResult {
            let processed = CompletionPostProcessing.ResolveResponse(completion)
            let ids = ImmutableArray.CreateBuilder[string]()
            for call in processed.RunnableTools { ids.Add(call.Id) }
            let outcome AttemptOutcome = if ids.Count != 0 {
                AttemptOutcome.ToolCallsReady(nil, ids.ToImmutable(), context.Conversation?.MessageCount ?? 0)
            } else if processed.ToolFailures.Count != 0 { AttemptOutcome.ContinuationAdded(nil) }
            else { AttemptOutcome.ResponseEmitted(nil) }
            let events = AnthropicResponse.AssistantEvents(completion, processed, context.TurnId,
                context.Origin?.InteractionId, callId)
            let result = ModelCompletionResult(processed.Completion, events, processed.RunnableTools, processed.ToolFailures)
            return ModelAttemptResult(outcome, context.Continuation, result.Completion.ProviderReportedUsage, Response: result)
        }
    }

    private async func PublishChunksAsync(reducer AnthropicStreamReducer, frame SseEvent,
                                         onChunk Func[StreamingChunk, ValueTask]) ValueTask {
        let chunks = ReduceFrame(reducer, frame)
        for chunk in chunks {
            let delivery = onChunk(chunk)
            await delivery.ConfigureAwait(false)
        }
    }

    private func ReduceFrame(reducer AnthropicStreamReducer, frame SseEvent) IReadOnlyList[StreamingChunk] {
        try { return reducer.Push(frame) }
        catch (error Exception) when (IsInvalidProviderData(error)) {
            throw InvalidProviderStreamException()
        }
    }

    private func FinishResponse(reducer AnthropicStreamReducer) AnthropicStreamResult {
        try { return reducer.Finish() }
        catch (error Exception) when (IsInvalidProviderData(error)) {
            throw InvalidProviderStreamException()
        }
    }

    private func IsInvalidProviderData(error Exception) bool ->
        error is not MissingToolCallIdException && (error is JsonException || error is InvalidOperationException ||
            error is FormatException || error is KeyNotFoundException)

    private sealed class InvalidProviderStreamException : Exception("Anthropic stream returned an invalid event.") {}

    private func ApiFailure(error WireError, turn ProviderTurn, attempt ProviderAttempt, context TurnAttemptContext,
                            response ProviderHttpResponse,
                            placement ([]int32)? = nil) ModelAttemptResult {
        let sanitize Func[string, string] = text -> response.SanitizeError(text, turn.ErrorRedaction)
        let failure = ProviderErrors.Classify(error, turn.Kind, turn.BaseUrl, turn.Model.WireModel, clock ?? TimeProvider.System,
            sanitize)
        let fields = Dictionary[string, JsonElement](StringComparer.Ordinal)
        if let effectiveStatus = failure.Status { fields.Add("status", JsonElement.Parse(effectiveStatus.ToString(CultureInfo.InvariantCulture))) }
        fields.Add("message", EventEmissionFields.StringValue(ProviderErrors.Display(error, sanitize)))
        if let code = failure.Code { fields.Add("code", EventEmissionFields.StringValue(code)) }
        if let details = error.Error { fields.Add("error", details) }
        let payload = EventEmissionFields.Payload(fields)
        let requestId = SafeRequestId(error.RequestId ?? attempt.Metadata.RequestId)
        return ModelAttemptResult(AttemptOutcome.ApiError(failure.Class, payload, nil, nil, false, false, false,
            if requestId == nil { nil } else { sanitize(requestId) }, failure.Message, wire: error, rejectedInlineIndices: placement,
            providerFailure: failure, responseStatus: response.Status),
            context.Continuation)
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
