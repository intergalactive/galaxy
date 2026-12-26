package Galaxy.Runtime.Core

import Galaxy.Base.Network
import Galaxy.Base.Tokens
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Globalization
import System.IO
import System.Net.Http
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class TurnAttemptContext(TurnId string, Config TurnLoopConfig, Continuation ContinuationState, Phase string,
                                       Conversation SessionEventCore.RunConversation? = nil, HoistedInlineIndices ([]int32)? = nil,
                                       CallId string? = nil, PreparedPrompt PreparedPromptContext? = nil,
                                       BoundModel ModelIdentity? = nil) {
    internal prop AllowInlineSystem bool -> HoistedInlineIndices == nil
}
internal data class ModelAttemptResult(Outcome AttemptOutcome, Continuation ContinuationState,
                                       Usage ProviderReportedUsage? = nil, ProviderSubInference bool = false)

internal interface IModelClient {
    func AttemptAsync(context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                      httpToken CancellationToken, dispatch RequestWriteMarker) Task[ModelAttemptResult];
}

internal interface IProviderStreamReader {
    func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                   onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult];
}

internal sealed class ProviderModelClient(openTurn Func[TurnAttemptContext, ProviderTurn],
                                          request Func[TurnAttemptContext, JsonElement],
                                          reader IProviderStreamReader) : IModelClient {
    internal convenience init(fetch EngineFetch, providers ProviderRegistry,
                              createConverter Func[string, IProviderConverter?],
                              request Func[TurnAttemptContext, JsonElement], reader IProviderStreamReader) {
        init((context TurnAttemptContext) -> fetch.CreateProviderTurn(providers, context.BoundModel ??
            throw ProviderHttpConfigurationException("The run has no bound model."), createConverter), request, reader)
    }

    public async func AttemptAsync(context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                                   httpToken CancellationToken, dispatch RequestWriteMarker? = nil) Task[ModelAttemptResult] {
        try {
            httpToken.ThrowIfCancellationRequested()
            using let turn = openTurn(context)
            if context.BoundModel != nil && context.BoundModel != turn.Model {
                throw ProviderHttpConfigurationException("The provider turn does not match the run's bound model.")
            }
            let canonicalRequest = turn.PrepareHistory(request(context), context.Conversation)
            let attempt = turn.PrepareAttempt(canonicalRequest, allowInlineSystem: context.AllowInlineSystem, logicalCallId: context.CallId)
            let warmup = O200kTokenizer.WarmUp()
            await warmup.ConfigureAwait(false)
            let count = turn.EstimateTokens(canonicalRequest).BaseCount
            let pending = SendAsync(turn, attempt, count, context, onChunk, httpToken, dispatch)
            return await pending.ConfigureAwait(false)
        } catch (error ProviderHttpConfigurationException) {
            return Failure(context, TransportFailure.Classify(error.Message, configuration: true))
        } catch (error MissingToolCallIdException) {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("missing_tool_call_id", error.Message), context.Continuation)
        } catch (error SseLimitException) {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("incomplete_stream", error.Message), context.Continuation)
        } catch (error HttpRequestException) {
            return NetworkFailure(context, error, "Provider HTTP request failed.")
        } catch (error IOException) {
            return NetworkFailure(context, error, "Provider HTTP response read failed.")
        } catch (TimeoutException) {
            return Failure(context, TransportFailure.Classify("Provider HTTP request timed out.", timeout: true))
        } catch (OperationCanceledException) {
            if httpToken.IsCancellationRequested { rethrow }
            let abort = WireError(nil, nil, nil, transport: TransportFailure.Classify("", cancelled: true))
            return ModelAttemptResult(AttemptOutcome.UserAbort(abort.Category, abort.Message), context.Continuation)
        }
    }

    private async func SendAsync(turn ProviderTurn, attempt ProviderAttempt, count TokenCount, context TurnAttemptContext,
                                onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken,
                                dispatch RequestWriteMarker?) Task[ModelAttemptResult] {
        let pendingResponse = attempt.OpenAsync(httpToken, dispatch: dispatch)
        using let response = await pendingResponse.ConfigureAwait(false)
        if response.Status < 200 || response.Status >= 300 {
            let pendingError = response.ReadWireErrorAsync(httpToken)
            let error = await pendingError.ConfigureAwait(false)
            // A repeated rejection can still refer to the indexes of the original inline request.
            let indices = context.HoistedInlineIndices ?? attempt.InlineSystemIndices
            let placement = if AnthropicRequest.RejectsInlineSystem(error, indices) { indices } else { nil }
            let status = response.Status.ToString(CultureInfo.InvariantCulture)
            let payload = JsonElement.Parse("{\"status\":$status}")
            return ModelAttemptResult(AttemptOutcome.ApiError(error.Category, payload, nil, nil, false, false, false,
                error.RequestId ?? attempt.Metadata.RequestId, error.Message, wire: error, rejectedInlineIndices: placement),
                context.Continuation)
        }
        let pendingResult = reader.ReadAsync(attempt.Metadata, response, context, onChunk, httpToken)
        let result = await pendingResult.ConfigureAwait(false)
        turn.ObserveUsage(count, result.Usage, result.ProviderSubInference)
        return result
    }

    private func NetworkFailure(context TurnAttemptContext, error Exception, fallback string) ModelAttemptResult ->
        Failure(context, error.Data[typeof(TransportFailure)] as TransportFailure ?? TransportFailure.Classify(fallback))

    private func Failure(context TurnAttemptContext, error TransportFailure) ModelAttemptResult {
        if error.Kind == TransportFailureKind.TlsVersionUnsupported {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError(TlsVersionUnsupportedException.ErrorCode,
                error.Message, transport: error), context.Continuation)
        }
        if error.Kind == TransportFailureKind.Configuration {
            return ModelAttemptResult(AttemptOutcome.NonRetryableError("configuration_failure", error.Message), context.Continuation)
        }
        let category = if error.Kind == TransportFailureKind.Timeout { "connection_timeout" } else { "connection" }
        let reason = if error.ConnectStage { "connect-stage" } else { "streaming_error" }
        return ModelAttemptResult(AttemptOutcome.NonApiRetry(category, 1, reason, error.Message), context.Continuation)
    }
}
