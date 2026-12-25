package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Immutable

internal data class ModelSelectionResult(Identity ModelIdentity?, Source string, Step int32, DiscoveredMayBeStale bool = false,
                                         FailureId string? = nil) {
    internal prop Model string? -> Identity?.SelectionId

    internal func RequireIdentity() ModelIdentity ->
        Identity ?? throw ProviderHttpConfigurationException(InterfaceStrings.Format(FailureId ?? "SX-010"))

    internal func Report(write Action[RuntimeLogLevel, string]) {
        if Model == nil || Step < 3 || Step > 5 { return }
        write(RuntimeLogLevel.Info, "Selected model \"$Model\" at step $Step ($Source).")
        if DiscoveredMayBeStale {
            write(RuntimeLogLevel.Warn, "Discovered model \"$Model\" may be stale.")
        }
    }
}

internal shared class ModelSelection {
    internal func Resolve(catalog ModelCatalog, hasProvider bool, sessionModel string? = nil,
                          persistedModel string? = nil, singleProvider ProviderInstance? = nil,
                          configModel string? = nil, availableModels ImmutableArray[CataloguedProviderModel] = default(ImmutableArray[CataloguedProviderModel]),
                          firstProviderConfigured ImmutableArray[ModelIdentity] = default(ImmutableArray[ModelIdentity]),
                          firstProviderDiscovered ImmutableArray[ModelIdentity] = default(ImmutableArray[ModelIdentity]),
                          hasUsableCredential bool = false) ModelSelectionResult {
        if !hasProvider { return ModelSelectionResult(nil, "none", 0, FailureId: "SX-010") }
        let clientModel = NonBlank(sessionModel)
        if let requested = clientModel ?? NonBlank(persistedModel) {
            if let matched = singleProvider?.Configuration.MatchDeclaredModel(requested, catalog) {
                return Choose(Identity(catalog, matched, singleProvider), "provider_config", 1)
            }
            return Choose(Identity(catalog, requested, singleProvider), if clientModel == nil { "session" } else { "client" }, 1)
        }
        if let declared = NonBlank(singleProvider?.Configuration.DeclaredModelId) {
            return Choose(Identity(catalog, declared, singleProvider), "provider_config", 2)
        }
        if let saved = NonBlank(configModel) {
            return Choose(Identity(catalog, saved, singleProvider), "config", 3)
        }
        if let model = DefaultModel(catalog, availableModels) {
            return Choose(model, "default", 4)
        }
        if !firstProviderConfigured.IsDefault {
            for model in firstProviderConfigured {
                if !IsRouter(model) { return Choose(model, "provider_discovered", 5) }
            }
        }
        if !firstProviderDiscovered.IsDefault {
            for model in firstProviderDiscovered {
                if !IsRouter(model) {
                    return Choose(model, "provider_discovered", 5, stale: catalog.Find(model.BehaviorId) == nil)
                }
            }
        }
        let credential = hasUsableCredential || singleProvider?.Configuration.HasCredential == true
        return ModelSelectionResult(nil, "none", 6, FailureId: if credential { "SX-017" } else { "SX-010" })
    }

    private func DefaultModel(catalog ModelCatalog, availableModels ImmutableArray[CataloguedProviderModel]) ModelIdentity? {
        if availableModels.IsDefaultOrEmpty { return nil }
        for id in catalog.DefaultCandidates {
            for model in availableModels {
                if !model.Executable || model.SubagentOnly || model.Excluded || model.Entry.ModelPickerEnabled == false ||
                    IsRouter(model.Identity) { continue }
                let behavior = model.Identity.BehaviorId
                if behavior == id || catalog.FindClaudeAlias(behavior)?.Id == id {
                    return ModelIdentity(id, id, model.Identity.WireModel, model.Identity.Provider)
                }
            }
        }
        return nil
    }

    private func NonBlank(id string?) string? -> if string.IsNullOrWhiteSpace(id) { nil } else { id }

    private func Identity(catalog ModelCatalog, id string, provider ProviderInstance?) ModelIdentity {
        if provider == nil { return ModelIdentity(id, id, id) }
        let config = provider.Configuration
        let behavior = catalog.ConfiguredBehaviorId(id, config.DeclaredModelId, config.Type)
        return config.PlanModel(provider.Key.Id, id, behavior, id)
    }

    private func IsRouter(model ModelIdentity) bool ->
        IsRouterId(model.SelectionId) || IsRouterId(model.BehaviorId) || IsRouterId(model.WireModel)

    private func IsRouterId(id string) bool ->
        IsCopilotAuto(id) || id is "openrouter/auto" or "openrouter/auto-code" or "openrouter/auto-beta"

    private func IsCopilotAuto(id string) bool -> id is "auto" or "github-copilot/auto"

    private func Choose(model ModelIdentity, source string, step int32, stale bool = false) ModelSelectionResult {
        if IsCopilotAuto(model.SelectionId) || IsCopilotAuto(model.WireModel) {
            throw SessionProviderOptions.Invalid("The \"auto\" model is not supported in this build.")
        }
        return ModelSelectionResult(model, source, step, stale)
    }
}
