package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Providers
import System
import System.Globalization
import System.IO
import System.Net.Http
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class TurnAttemptContext(TurnId string, Config TurnLoopConfig, Continuation ContinuationState, Phase string)
internal data class ModelAttemptResult(Outcome AttemptOutcome, Continuation ContinuationState)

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
                                          reader IProviderStreamReader) : IModelClient {
    public async func AttemptAsync(context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                                   httpToken CancellationToken) Task[ModelAttemptResult] {
        try {
            using let turn = openTurn(context)
            let attempt = turn.PrepareAttempt(request(context))
            let pendingResponse = attempt.OpenAsync(httpToken)
            using let response = await pendingResponse.ConfigureAwait(false)
            if response.Status < 200 || response.Status >= 300 {
                let status = response.Status.ToString(CultureInfo.InvariantCulture)
                let payload = JsonElement.Parse("{\"status\":$status}")
                return ModelAttemptResult(AttemptOutcome.ApiError(nil, payload, nil, nil, false, false, false,
                    attempt.Metadata.RequestId, "Provider returned HTTP status $status."), context.Continuation)
            }
            let pendingResult = reader.ReadAsync(attempt.Metadata, response, context, onChunk, httpToken)
            let result = await pendingResult.ConfigureAwait(false)
            return result
        } catch (error ProviderHttpConfigurationException) {
            return Failure(context, error.Message)
        } catch (HttpRequestException) {
            return Failure(context, "Provider HTTP request failed.")
        } catch (IOException) {
            return Failure(context, "Provider HTTP response read failed.")
        } catch (TimeoutException) {
            return Failure(context, "Provider HTTP request timed out.")
        } catch (OperationCanceledException) {
            if httpToken.IsCancellationRequested { rethrow }
            return Failure(context, "Provider HTTP request was cancelled by the transport.")
        }
    }

    private func Failure(context TurnAttemptContext, message string) ModelAttemptResult ->
        ModelAttemptResult(AttemptOutcome.NonRetryableError(nil, message), context.Continuation)
}
