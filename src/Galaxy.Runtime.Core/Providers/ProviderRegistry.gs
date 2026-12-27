package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import Galaxy.Base.Tokens
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading

internal data class ProviderKey(Id string, Kind ProviderKind)

internal sealed class ProviderInstance(id string, config ProviderConfiguration, sessionModel string? = nil,
                                       named bool = true, rows ImmutableArray[NamedModelRow] = default(ImmutableArray[NamedModelRow]),
                                       usesModelTransport bool? = nil) {
    shared {
        internal func Single(config ProviderConfiguration, sessionModel string? = nil) ProviderInstance ->
            ProviderInstance(config.Type, config, sessionModel, named: false)
    }

    internal let Key ProviderKey = ProviderKey(id, config.Binding.Kind)
    internal let Configuration ProviderConfiguration = config
    internal let SessionModel string? = sessionModel
    internal let Named bool = named
    private let transportOverride bool? = usesModelTransport
    internal prop UsesModelTransport bool -> transportOverride ?? Configuration.Binding.UsesModelTransport
    internal let Rows ImmutableArray[NamedModelRow] = rows

    internal func ResolveBaseUrl() Uri -> Uri(config.BaseUrl)

    internal func ResolveHeaders(target Uri, extras IEnumerable[FetchHeader], defaults []FetchHeader,
                                 wire []FetchHeader, requestId string, messagesWire bool, interactionType string?) []FetchHeader ->
        config.BuildHeaders(target, extras, defaults, wire, requestId, messagesWire, interactionType)

    internal func CatalogModel(ordering int32, catalog ModelCatalog, admission NetworkAdmission?) CataloguedProviderModel? ->
        if let model = SessionModel ?? config.DeclaredModelId {
            config.CatalogModel(Key.Id, model, ordering, Named, catalog, admission)
        }
        else { nil }

    internal func CatalogRow(row NamedModelRow, ordering int32, catalog ModelCatalog,
                             admission NetworkAdmission?) CataloguedProviderModel ->
        config.CatalogNamedModel(Key, row, ordering, catalog, admission)

    internal func FindRow(selection ModelIdentity) NamedModelRow? {
        if !Rows.IsDefaultOrEmpty {
            let selected = selection.CatalogSelectionId ?? selection.SelectionId
            for row in Rows {
                if selected == id + "/" + row.Id { return row }
            }
        }
        return nil
    }
}

internal sealed class ProviderRegistry : IDisposable {
    internal let TokenCounts SessionTokenCounts = SessionTokenCounts()
    internal let RejectedThinkingBindings ConcurrentDictionary[(ProviderKey, string), bool] =
        ConcurrentDictionary[(ProviderKey, string), bool]()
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

    internal prop HasProviders bool -> !ordered.IsEmpty

    internal func SelectInitial(sessionModel string?, configModel string?) ModelSelectionResult {
        let models = CollectModels(picker: false)
        let first = ImmutableArray.CreateBuilder[ModelIdentity]()
        var credential = false
        for provider in ordered { credential = credential || provider.Configuration.HasCredential }
        for model in models {
            if model.Entry.ModelProviderOrdering == 0 && model.Executable && !model.SubagentOnly && !model.Excluded {
                first.Add(model.Identity)
            }
        }
        return ModelSelection.Resolve(catalog ?? ModelCatalog.BuiltIn, HasProviders, sessionModel: sessionModel,
            configModel: configModel, availableModels: models, firstProviderConfigured: first.ToImmutable(),
            hasUsableCredential: credential, namedRegistry: this)
    }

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
            let provider = ordered[i]
            let actualCatalog = catalog ?? ModelCatalog.BuiltIn
            if !provider.Rows.IsDefaultOrEmpty {
                for row in provider.Rows {
                    let model = provider.CatalogRow(row, i, actualCatalog, admission)
                    if Visible(model, picker, includeHidden) { models.Add(model) }
                }
            } else if let model = provider.CatalogModel(i, actualCatalog, admission) {
                if Visible(model, picker, includeHidden) { models.Add(model) }
            }
        }
        return models.ToImmutable()
    }

    internal func ResolveModel(id string) CataloguedProviderModel? {
        let model = FindModel(CollectModels(picker: false), id)
        return if model != nil && model.Executable && !model.SubagentOnly { model } else { nil }
    }

    internal func FindModel(models ImmutableArray[CataloguedProviderModel], id string) CataloguedProviderModel? ->
        ModelCatalogSynthesis.Select(models, id, namedProviders, catalog ?? ModelCatalog.BuiltIn)

    internal func BindModel(selected ModelIdentity) ModelIdentity {
        let matched = if selected.Provider == nil { ResolveModel(selected.SelectionId) } else { nil }
        return if matched == nil { selected } else {
            matched.Identity with { SelectionId = selected.SelectionId, CatalogSelectionId = matched.Entry.Id }
        }
    }

    internal func BindRunModel(selected ModelIdentity?, requested string?) ModelIdentity? {
        if requested == nil || (requested == selected?.SelectionId && selected?.Provider != nil) {
            return if selected != nil { BindModel(selected) } else { nil }
        }
        let model = FindModel(CollectModels(picker: false), requested)
        // An explicit run may bind an offline offering so the shared admission gate can refuse it.
        // Automatic selection and ordinary resolution still require an executable offering.
        return if model != nil && !model.SubagentOnly && (model.Executable || model.UnavailableReason == "offline") {
            model.Identity with { SelectionId = requested, CatalogSelectionId = model.Entry.Id }
        } else if requested == selected?.SelectionId { selected } else { ModelIdentity(requested, requested, requested) }
    }

    internal func BoundCatalogModel(selection ModelIdentity) CataloguedProviderModel? {
        guard let key = selection.Provider else { return nil }
        let provider = Resolve(key)
        return CatalogModel(provider, provider.FindRow(selection))
    }

    internal func CatalogEntry(provider ProviderInstance, selection ModelIdentity, row NamedModelRow?) ModelCatalogEntry? {
        let entry = CatalogModel(provider, row)?.Entry
        return if entry?.Id == (selection.CatalogSelectionId ?? selection.SelectionId) { entry } else { nil }
    }

    private func CatalogModel(provider ProviderInstance, row NamedModelRow?) CataloguedProviderModel? {
        let actualCatalog = catalog ?? ModelCatalog.BuiltIn
        return if row != nil { provider.CatalogRow(row, 0, actualCatalog, admission) }
               else if provider.Rows.IsDefaultOrEmpty { provider.CatalogModel(0, actualCatalog, admission) }
               else { nil }
    }

    private func Visible(model CataloguedProviderModel, picker bool, includeHidden bool) bool ->
        !picker || (!model.SubagentOnly && !model.Excluded && (includeHidden || model.Entry.ModelPickerEnabled != false))

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 { return }
        for provider in instances.Values { provider.Configuration.Dispose() }
    }
}
