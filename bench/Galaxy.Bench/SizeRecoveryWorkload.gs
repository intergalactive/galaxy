package Galaxy.Bench

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Text.Json

internal sealed class SizeRecoveryWorkload : IDisposable {
    shared {
        internal const Id string = "oversized_request_recovery"
        internal const AllocatedId string = "oversized_request_recovery.allocated_bytes"
        internal const ColdId string = "oversized_request_recovery.cold_start"
        internal const WorkerCommand string = "size-recovery-worker"
        private const Limit int32 = 192 * 1024
    }

    private let fetch EngineFetch
    private let providers ProviderRegistry
    private let request JsonElement
    private let key ProviderKey = ProviderKey("bench", ProviderKind.Anthropic)

    internal init() {
        let image = String('A', 128 * 1024)
        let part = "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$image\"}}"
        request = JsonElement.Parse("{\"model\":\"claude-sonnet-4-5\",\"messages\":[" +
            "{\"role\":\"user\",\"content\":[$part,$part]}," +
            "{\"role\":\"assistant\",\"content\":\"Reviewed\"}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Compare with this image.\"},$part]}]}")
        let config = ProviderConfig{Type: ProviderConfigType("anthropic"),
            BaseUrl: "https://api.anthropic.com", ApiKey: "benchmark-placeholder",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")}
        providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id,
            ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), _ -> {}))})
        fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
    }

    internal func Run() {
        using let turn = fetch.CreateProviderTurn(providers, key, "bench/claude-sonnet-4-5", "claude-sonnet-4-5",
            "claude-sonnet-4-5", nil, _ -> AnthropicConverter(_ -> throw NotSupportedException()))
        let attempt = turn.PrepareAttempt(turn.PrepareHistory(request, nil))
        let recovery = RequestSizeRecovery.PreSend(SizeRecoveryState(RequestHistoryShape()), Limit,
            attempt.BodyLength, false, attempt.HasBinaryParts, false, (shape RequestHistoryShape) -> {
                var removable = 0
                var removed = 0
                let prepared = turn.PrepareHistory(request, nil, nil, sizeShape: shape,
                    onBinaryRemoval: (count int32) -> { removed = count },
                    inspectRemovableBinaries: (count int32) -> { removable = count })
                return SizeRecoveryCandidate(turn.PrepareAttempt(prepared).BodyLength, removable, removed)
            }) ?? throw InvalidOperationException("Size benchmark did not recover an oversized body.")
        let recovered = turn.PrepareAttempt(turn.PrepareHistory(request, nil, nil, sizeShape: recovery.State.Shape))
        if recovered.BodyLength > Limit || !recovered.HasBinaryParts {
            throw InvalidOperationException("Size benchmark lost its current image or exceeded its byte limit.")
        }
    }

    public func Dispose() {
        fetch.Dispose()
        providers.Dispose()
    }
}
