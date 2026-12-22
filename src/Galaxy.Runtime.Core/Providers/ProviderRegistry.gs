package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading

internal data class ProviderKey(Id string, Kind ProviderKind)

internal sealed class ProviderInstance(id string, config ProviderConfiguration, sessionModel string? = nil) {
    internal let Key ProviderKey = ProviderKey(id, config.Binding.Kind)
    internal let Configuration ProviderConfiguration = config
    internal let SessionModel string? = sessionModel

    internal func ResolveBaseUrl() Uri -> Uri(config.BaseUrl)

    internal func ResolveHeaders(target Uri, extras IEnumerable[FetchHeader], defaults []FetchHeader,
                                 wire []FetchHeader, requestId string) []FetchHeader ->
        config.BuildHeaders(target, extras, defaults, wire, requestId)

    internal func AvailableModels() ImmutableArray[string] ->
        if let model = config.DeclaredModelId { ImmutableArray.Create(model) } else { ImmutableArray[string].Empty }
}

internal sealed class ProviderRegistry : IDisposable {
    private let instances Dictionary[ProviderKey, ProviderInstance] = Dictionary[ProviderKey, ProviderInstance]()
    private var disposed int32

    internal init(providers IEnumerable[ProviderInstance]) {
        for provider in providers { instances.Add(provider.Key, provider) }
    }

    internal func Resolve(key ProviderKey) ProviderInstance {
        ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
        if instances.TryGetValue(key, out let provider) { return provider }
        throw ProviderHttpConfigurationException("The selected provider is not registered in this session.")
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 { return }
        for provider in instances.Values { provider.Configuration.Dispose() }
    }
}
