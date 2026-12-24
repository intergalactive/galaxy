package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Configuration
import Galaxy.Runtime.Core
import System
import System.Collections.Immutable

internal data class ModelSelectionResult(Identity ModelIdentity?, Source string, Step int32, DiscoveredMayBeStale bool = false) {
    internal prop Model string? -> Identity?.SelectionId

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
                          persistedModel string? = nil, singleProvider ProviderConfiguration? = nil,
                          configModel string? = nil, defaultModel ModelIdentity? = nil,
                          firstProviderConfigured ImmutableArray[ModelIdentity] = default(ImmutableArray[ModelIdentity]),
                          firstProviderDiscovered ImmutableArray[ModelIdentity] = default(ImmutableArray[ModelIdentity])) ModelSelectionResult {
        if !hasProvider { return ModelSelectionResult(nil, "none", 0) }
        let clientModel = NonBlank(sessionModel)
        if let requested = clientModel ?? NonBlank(persistedModel) {
            if let matched = singleProvider?.MatchDeclaredModel(requested, catalog) {
                return Choose(Identity(catalog, matched, singleProvider), "provider_config", 1)
            }
            return Choose(Identity(catalog, requested, singleProvider), if clientModel == nil { "session" } else { "client" }, 1)
        }
        if let declared = NonBlank(singleProvider?.DeclaredModelId) {
            return Choose(Identity(catalog, declared, singleProvider), "provider_config", 2)
        }
        if let saved = NonBlank(configModel) {
            return Choose(Identity(catalog, saved, singleProvider), "config", 3)
        }
        if defaultModel != nil && !IsRouter(defaultModel) {
            return Choose(defaultModel, "default", 4)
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
        return ModelSelectionResult(nil, "none", 6)
    }

    private func NonBlank(id string?) string? -> if string.IsNullOrWhiteSpace(id) { nil } else { id }

    private func Identity(catalog ModelCatalog, id string, provider ProviderConfiguration?) ModelIdentity {
        if provider == nil { return ModelIdentity(id, id, id) }
        let behavior = catalog.ConfiguredBehaviorId(id, provider.DeclaredModelId, provider.Type)
        return provider.PlanModel(id, behavior, id)
    }

    private func IsRouter(model ModelIdentity) bool -> IsRouterId(model.SelectionId) || IsRouterId(model.WireModel)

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
