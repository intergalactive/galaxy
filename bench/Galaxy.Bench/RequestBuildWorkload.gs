package Galaxy.Bench

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Text
import System.Text.Json

internal sealed class RequestBuildWorkload : IDisposable {
    shared {
        internal const Id string = "request_build"
        internal const AllocatedId string = "request_build.allocated_bytes"
        internal const ColdId string = "request_build.cold_start"
        internal const WorkerCommand string = "request-build-worker"
    }

    private let fetch EngineFetch
    private let providers ProviderRegistry
    private let request JsonElement
    private let key ProviderKey = ProviderKey("bench", ProviderKind.Anthropic)

    internal init() {
        let json = StringBuilder("{\"model\":\"claude-sonnet-4-5\",\"messages\":[{\"role\":\"system\",\"content\":\"Review the example project.\"}")
        for i in 0 ... 32 {
            let _ = json.Append(",{\"role\":\"user\",\"content\":\"Inspect configuration ${i}.\"}," +
                "{\"role\":\"assistant\",\"content\":\"Configuration ${i} is valid.\"}")
        }
        let _ = json.Append("],\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"inspect\"," +
            "\"description\":\"Inspect a configuration file.\",\"parameters\":{\"type\":\"object\",\"properties\":" +
            "{\"path\":{\"type\":\"string\"}},\"required\":[\"path\"]}}}]}")
        request = JsonElement.Parse(json.ToString())
        let config = ProviderConfig{Type: ProviderConfigType("anthropic"),
            BaseUrl: "https://api.anthropic.com", ApiKey: "benchmark-placeholder"}
        providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id,
            ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), _ -> {}))})
        fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
    }

    internal func Run() {
        using let turn = fetch.CreateProviderTurn(providers, key, "bench/claude-sonnet-4-5", "claude-sonnet-4-5",
            "claude-sonnet-4-5", nil, _ -> AnthropicConverter(_ -> throw NotSupportedException()))
        let prepared = turn.PrepareHistory(request, nil)
        let attempt = turn.PrepareAttempt(prepared)
        if attempt.BodyLength == 0 { throw InvalidOperationException("Request benchmark did not build a body.") }
    }

    public func Dispose() {
        fetch.Dispose()
        providers.Dispose()
    }
}
