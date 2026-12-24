package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import Galaxy.Base.Tokens
import System
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading

internal data class ProviderKey(Id string, Kind ProviderKind)

internal sealed class ProviderInstance(id string, config ProviderConfiguration, sessionModel string? = nil,
                                       named bool = true) {
    internal let Key ProviderKey = ProviderKey(id, config.Binding.Kind)
    internal let Configuration ProviderConfiguration = config
    internal let SessionModel string? = sessionModel
    internal let Named bool = named

    internal func ResolveBaseUrl() Uri -> Uri(config.BaseUrl)

    internal func ResolveHeaders(target Uri, extras IEnumerable[FetchHeader], defaults []FetchHeader,
                                 wire []FetchHeader, requestId string) []FetchHeader ->
        config.BuildHeaders(target, extras, defaults, wire, requestId)

    internal func AvailableModels() ImmutableArray[string] ->
        if let model = config.DeclaredModelId { ImmutableArray.Create(model) } else { ImmutableArray[string].Empty }

    internal func CatalogModel(ordering int32) CataloguedProviderModel? ->
        if let model = SessionModel ?? config.DeclaredModelId { config.CatalogModel(Key.Id, model, ordering, Named) }
        else { nil }
}

internal sealed class ProviderRegistry : IDisposable {
    internal let TokenCounts SessionTokenCounts = SessionTokenCounts()
    private let instances Dictionary[ProviderKey, ProviderInstance] = Dictionary[ProviderKey, ProviderInstance]()
    private let ordered ImmutableArray[ProviderInstance]
    private let namedProviders HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private var disposed int32

    internal init(providers IEnumerable[ProviderInstance]) {
        ordered = ImmutableArray.CreateRange(providers)
        for provider in ordered {
            instances.Add(provider.Key, provider)
            if provider.Named { namedProviders.Add(provider.Key.Id) }
        }
    }

    internal func Resolve(key ProviderKey) ProviderInstance {
        ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
        if instances.TryGetValue(key, out let provider) { return provider }
        throw ProviderHttpConfigurationException("The selected provider is not registered in this session.")
    }

    internal func ListModels() ImmutableArray[CataloguedProviderModel] {
        ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
        let models = ImmutableArray.CreateBuilder[CataloguedProviderModel]()
        for i in 0 ... ordered.Length {
            if let model = ordered[i].CatalogModel(i) { models.Add(model) }
        }
        return models.ToImmutable()
    }

    internal func ResolveModel(id string) CataloguedProviderModel? ->
        ModelCatalogSynthesis.Select(ListModels(), id, namedProviders)

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 { return }
        for provider in instances.Values { provider.Configuration.Dispose() }
    }
}
