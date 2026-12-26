package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import Galaxy.Base.Tokens
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading

internal data class ProviderKey(Id string, Kind ProviderKind)

internal sealed class ProviderInstance(id string, config ProviderConfiguration, sessionModel string? = nil,
                                       named bool = true) {
    shared {
        internal func Single(config ProviderConfiguration, sessionModel string? = nil) ProviderInstance ->
            ProviderInstance(config.Type, config, sessionModel, named: false)
    }

    internal let Key ProviderKey = ProviderKey(id, config.Binding.Kind)
    internal let Configuration ProviderConfiguration = config
    internal let SessionModel string? = sessionModel
    internal let Named bool = named

    internal func ResolveBaseUrl() Uri -> Uri(config.BaseUrl)

    internal func ResolveHeaders(target Uri, extras IEnumerable[FetchHeader], defaults []FetchHeader,
                                 wire []FetchHeader, requestId string) []FetchHeader ->
        config.BuildHeaders(target, extras, defaults, wire, requestId)

    internal func CatalogModel(ordering int32, catalog ModelCatalog, admission NetworkAdmission?) CataloguedProviderModel? ->
        if let model = SessionModel ?? config.DeclaredModelId {
            config.CatalogModel(Key.Id, model, ordering, Named, catalog, admission)
        }
        else { nil }
}

internal sealed class ProviderRegistry : IDisposable {
    internal let TokenCounts SessionTokenCounts = SessionTokenCounts()
    private let instances Dictionary[ProviderKey, ProviderInstance] = Dictionary[ProviderKey, ProviderInstance]()
    private let ordered ImmutableArray[ProviderInstance]
    private let namedProviders HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let catalog ModelCatalog?
    private let admission NetworkAdmission?
    private var disposed int32

    internal init(providers IEnumerable[ProviderInstance], admission NetworkAdmission? = nil, catalog ModelCatalog? = nil) {
        this.admission = admission
        this.catalog = catalog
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

    internal func FindProviderType(id string) string? {
        var type string? = nil
        for provider in ordered {
            if provider.Key.Id != id { continue }
            let candidate = provider.Configuration.Type
            if type != nil && type != candidate { return nil }
            type = candidate
        }
        return type
    }

    internal func ListModels(includeHidden bool = false) ImmutableArray[CataloguedProviderModel] ->
        CollectModels(picker: true, includeHidden: includeHidden)

    internal func UnreachableProviders() ImmutableArray[string] {
        let result = ImmutableArray.CreateBuilder[string]()
        for provider in ordered {
            if admission?.RefusedHost(provider.ResolveBaseUrl()) != nil { result.Add(provider.Key.Id) }
        }
        return result.ToImmutable()
    }

    private func CollectModels(picker bool, includeHidden bool = false) ImmutableArray[CataloguedProviderModel] {
        ObjectDisposedException.ThrowIf(Volatile.Read(in disposed) != 0, this)
        let models = ImmutableArray.CreateBuilder[CataloguedProviderModel]()
        for i in 0 ... ordered.Length {
            if let model = ordered[i].CatalogModel(i, catalog ?? ModelCatalog.BuiltIn, admission) {
                if !picker || (!model.SubagentOnly && !model.Excluded && (includeHidden || model.Entry.ModelPickerEnabled != false)) {
                    models.Add(model)
                }
            }
        }
        return models.ToImmutable()
    }

    internal func ResolveModel(id string) CataloguedProviderModel? {
        let model = ModelCatalogSynthesis.Select(CollectModels(picker: false), id, namedProviders, catalog ?? ModelCatalog.BuiltIn)
        return if model != nil && model.Executable && !model.SubagentOnly { model } else { nil }
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 { return }
        for provider in instances.Values { provider.Configuration.Dispose() }
    }
}
