package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading

internal data class ProviderKey(Id string, Kind ProviderKind)

internal sealed class ProviderInstance(id string, config ProviderConfiguration) {
    internal let Key ProviderKey = ProviderKey(id, config.Binding.Kind)
    internal let Configuration ProviderConfiguration = config

    internal func ResolveBaseUrl() Uri -> Uri(config.BaseUrl)

    internal func ResolveHeaders(target Uri, extras IEnumerable[FetchHeader], defaults []FetchHeader,
                                 wire []FetchHeader, requestId string) []FetchHeader ->
        config.BuildHeaders(target, extras, defaults, wire, requestId)

    internal func AvailableModels() ImmutableArray[CatalogRow] {
        let vendor = switch Key.Kind {
            case ProviderKind.OpenAi when config.BaseUrl == ProviderConfiguration.OpenAiBaseUrl: CatalogVendor.OpenAI
            case ProviderKind.Anthropic when config.BaseUrl == ProviderConfiguration.AnthropicBaseUrl: CatalogVendor.Anthropic
            default: CatalogVendor.Unknown
        }
        let rows = ImmutableArray.CreateBuilder[CatalogRow]()
        if vendor == CatalogVendor.Unknown { return rows.ToImmutable() }
        let catalog = ModelCatalog.BuiltIn
        for id in catalog.Lists[CatalogList.Supported] {
            let row = catalog.Rows[id]
            if row.Line == vendor { rows.Add(row) }
        }
        return rows.ToImmutable()
    }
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
