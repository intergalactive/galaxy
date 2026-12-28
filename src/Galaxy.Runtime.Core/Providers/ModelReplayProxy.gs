package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Net
import System.Threading
import System.Threading.Tasks

internal data class ModelReplayEnvironment(WorkingDirectory string = "", SessionDirectory string = "",
                                           ShellToolName string = "bash", WindowsPathFlavor bool = false,
                                           Session ModelReplaySession? = nil)

internal sealed class ModelReplayFailure(message string) : Exception(message) {
    shared {
        internal const ResultClass string = "replay"

        internal func Miss() ModelReplayFailure -> ModelReplayFailure(InterfaceStrings.Format(StringKeys.S16_001))

        internal func UnsupportedProvider(name string) ModelReplayFailure {
            let kind = InterfaceStrings.Format(StringKeys.S16_002, 3, []StringSlot{StringSlot("name value", name)})
            return ModelReplayFailure(InterfaceStrings.Format(StringKeys.S16_002, []StringSlot{StringSlot("kind", kind)}))
        }
    }
}

internal sealed class ModelReplayProxy(dispatch Func[ModelReplayRequest, ModelReplayReply?]?) {
    internal func DispatchAsync(turn ProviderTurn, attempt ProviderAttempt, context TurnAttemptContext,
                                token CancellationToken) Task[ProviderHttpResponse] {
        token.ThrowIfCancellationRequested()
        let reply = dispatch?.Invoke(ModelReplayRequest(attempt, turn, context))
        token.ThrowIfCancellationRequested()
        if reply == nil { throw ModelReplayFailure.Miss() }
        if Object.ReferenceEquals(reply, ModelReplayReply.Hold) { return HoldAsync(token) }
        let headers = List[FetchHeader]()
        for field in reply.Headers {
            for value in field.Value { headers.Add(FetchHeader(field.Key, value)) }
        }
        return Task.FromResult(ProviderHttpResponse.FromWire(attempt.Url, HttpStatusCode(reply.Status),
            headers, reply.OpenBodyForTest?.Invoke() ?? MemoryStream(reply.Body, writable: false), responseOrigin: "replay"))
    }

    private async func HoldAsync(token CancellationToken) Task[ProviderHttpResponse] {
        await Task.Delay(Timeout.InfiniteTimeSpan, token).ConfigureAwait(false)
        throw OperationCanceledException(token)
    }
}
