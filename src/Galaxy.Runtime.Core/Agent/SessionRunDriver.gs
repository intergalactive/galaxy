package Galaxy.Runtime.Core

import Galaxy.Runtime.Core.Providers
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class SessionRunDriver(session LiveSession) : IRunDriver {
    shared {
        private let empty JsonElement = JsonElement.Parse("{}")

        internal func Converter(client string) IProviderConverter? ->
            if client == ClientKind.Anthropic {
                AnthropicConverter((_ JsonElement) ->
                    throw ProviderHttpConfigurationException("Expected an Anthropic streaming reply."))
            } else { nil }
    }

    private let model ProviderModelClient = ProviderModelClient(session.Scope.Engine.Fetch, session.Scope.Providers,
        Converter, _ -> empty, liveOptions: () -> {
            let citations = session.Settings.LiveOption("enableCitations")
            let tier = session.Model.InitialSelection?.ContextTier
            return LiveProviderOptions(session.Settings.LiveOption("modelCapabilities"),
                if citations.ValueKind is JsonValueKind.True or JsonValueKind.False { citations.GetBoolean() } else { nil },
                if tier?.ValueKind == JsonValueKind.String { tier.Value.GetString() } else { nil })
        })

    public async func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] {
        token.ThrowIfCancellationRequested()
        let cancellation = session.Scope.TurnCancellation
        if let before = session.QueueAndTurn.BeforeRunTokenForTest { await before().ConfigureAwait(false) }
        using let run = cancellation.TryBeginRun()
        if run == nil { return DrainStep.NotProcessed() }
        let kind = switch work.Item {
            case batch is FifoItem.Messages: if batch.IsContinuation { RunKind.Continuation } else { RunKind.Messages }
            case FifoItem.ResumePending: RunKind.ResumePending
            default: RunKind.Message
        }
        let result = await session.TurnDriver.RunAsync(TurnRunWork(session.Scope.TurnLoop, model, ContinuationState(),
            Input: work, Kind: kind), run).ConfigureAwait(false)
        return result.ToDrainStep()
    }
}
