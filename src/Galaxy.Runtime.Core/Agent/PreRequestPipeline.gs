package Galaxy.Runtime.Core

import System
import System.Collections.Immutable
import System.Threading
import System.Threading.Tasks
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers

internal sealed class PreRequestPipeline(hooks ModelRequestHooks?) {
    private let observe Action[string]? = hooks?.ObserveStage

    internal func Start() { observe?.Invoke("0a") }

    internal func RefreshAsync(turn ProviderTurn, token CancellationToken) Task[AcquiredProviderCredential?] {
        observe?.Invoke("0b")
        return turn.RefreshCredentialAsync(token)
    }

    internal func UpdateEffort(requested ProviderReasoningOptions?, selected CatalogEffort?) ProviderReasoningOptions {
        observe?.Invoke("0c")
        let options = requested ?? ProviderReasoningOptions()
        return options with { EffectiveEffort = selected }
    }

    // Stage 5 records steering (F1) before history is read; the pending memory message (F2) has no producer yet.
    internal async func DrainImmediateAsync(context TurnAttemptContext, token CancellationToken) Task {
        observe?.Invoke("1")
        observe?.Invoke("2")
        observe?.Invoke("3")
        observe?.Invoke("4")
        observe?.Invoke("5")
        if let drain = context.DrainImmediate { await drain(context, token).ConfigureAwait(false) }
    }

    internal func FinalizeMessages(messages ImmutableList[CanonicalMessage]) ImmutableList[CanonicalMessage] {
        observe?.Invoke("6")
        observe?.Invoke("7")
        var finalized = OrderHintAndWarning(messages)
        if let cut = hooks?.FinalCut {
            for {
                let reduced = cut(finalized)
                if reduced == nil || object.ReferenceEquals(reduced, finalized) { break }
                finalized = OrderHintAndWarning(reduced)
            }
        }
        hooks?.ObserveFinalizedMessages?.Invoke(finalized)
        return finalized
    }

    internal func Build(messages ImmutableList[CanonicalMessage]) {
        observe?.Invoke("7a")
        observe?.Invoke("8")
        hooks?.ObserveBuildMessages?.Invoke(messages)
    }

    private func OrderHintAndWarning(messages ImmutableList[CanonicalMessage]) ImmutableList[CanonicalMessage] {
        let last = messages.Count - 1
        if last > 0 && messages[last].Slot == RequestSlot.G1 && messages[last - 1].Slot == RequestSlot.G2 {
            return messages.SetItem(last - 1, messages[last]).SetItem(last, messages[last - 1])
        }
        return messages
    }
}
