package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json

internal data class ModelCatalogEntry(
    Id string, Name string, Vendor string? = nil, Preview bool? = nil,
    Capabilities ModelCatalogCapabilities? = nil,
    SupportedEndpoints ImmutableArray[string] = default(ImmutableArray[string]),
    ModelPickerEnabled bool? = nil, Policy ModelCatalogProviderPolicy? = nil, Billing ModelCatalogBilling? = nil,
    Prices ModelCatalogPrices? = nil, Metadata JsonElement = default(JsonElement), Tier string? = nil,
    ModelProviderId string? = nil, ModelProviderOrdering int32? = nil,
    SupportedContextTiers ImmutableArray[string] = default(ImmutableArray[string]),
    StaticLongContextPromptTokens int64? = nil, CatalogLongContextPromptTokens int64? = nil,
    ConfiguredLongContextPromptTokens int64? = nil)

internal data class ModelCatalogCapabilities(
    Family string? = nil, Supports ModelCatalogSupports? = nil, Limits ModelCatalogLimits? = nil)

internal data class ModelCatalogSupports(
    Streaming bool? = nil, ToolCalls bool? = nil, Vision bool? = nil, AdaptiveThinking AdaptiveThinking? = nil,
    ReasoningEffort ImmutableArray[string] = default(ImmutableArray[string]))

internal data class ModelCatalogLimits(
    MaxContextWindowTokens int64? = nil, MaxPromptTokens int64? = nil, MaxOutputTokens int64? = nil,
    ServedContextWindowTokens int64? = nil, ServedWindowSource string? = nil, Vision ModelCatalogVision? = nil,
    LongContextPromptTokens int64? = nil)

internal data class ModelCatalogVision(
    SupportedMediaTypes ImmutableArray[string] = default(ImmutableArray[string]),
    MaxPromptImages int64? = nil, MaxPromptImageSize int64? = nil)

internal data class ModelCatalogProviderPolicy(State string?, Terms string?)
internal data class ModelCatalogBilling(Multiplier float64?, RestrictedTo ImmutableArray[string])
internal data class ModelCatalogPrices(Input float64, Output float64, CacheRead float64?, CacheWrite float64?, CacheWrite1h float64?)

internal data class CataloguedProviderModel(
    NativeId string, Identity ModelIdentity, Entry ModelCatalogEntry, Profile string,
    UnavailableReason string? = nil, SubagentOnly bool = false, Excluded bool = false,
    ContextProfile string? = nil, SystemMessage JsonElement = default(JsonElement)) {
    internal prop Executable bool -> UnavailableReason == nil
    internal prop PromptLimit int64 -> Entry.Capabilities?.Limits?.MaxPromptTokens ?? 128000L
}

internal shared class ModelCatalogSynthesis {
    internal func Select(models IEnumerable[CataloguedProviderModel], id string,
                         namedProviders IReadOnlySet[string], catalog ModelCatalog) CataloguedProviderModel? {
        let separator = id.IndexOf('/')
        let providerId = if separator > 0 { id.Substring(0, separator) } else { nil }
        let explicit = providerId != nil && namedProviders.Contains(providerId)
        let nativeId = if explicit { id.Substring(separator + 1) } else { id }
        let canonicalId = catalog.CanonicalSelectionId(nativeId)
        var best CataloguedProviderModel? = nil
        for model in models {
            if explicit && (model.Entry.ModelProviderId != providerId ||
                model.Entry.Id != providerId + "/" + model.NativeId) { continue }
            if model.NativeId != nativeId && catalog.CanonicalSelectionId(model.NativeId) != canonicalId { continue }
            if explicit {
                if model.NativeId == nativeId { return model }
                if best == nil { best = model }
                continue
            }
            let ordering = model.Entry.ModelProviderOrdering ?? int32.MaxValue
            let bestOrdering = best?.Entry.ModelProviderOrdering ?? int32.MaxValue
            if best == nil || ordering < bestOrdering ||
                (ordering == bestOrdering && model.Entry.ModelProviderId != nil &&
                 model.Entry.ModelProviderId == best.Entry.ModelProviderId && model.NativeId == nativeId && best.NativeId != nativeId) {
                best = model
            }
        }
        return best
    }

    internal func Create(model ModelIdentity, nativeId string, providerId string?, ordering int32?,
                         providerType string, hostedVendor CatalogVendor, origin ProviderOrigin, subagentOnly bool,
                         name string? = nil, configuredLimits ModelCatalogLimits? = nil,
                         declaredCapabilities JsonElement = default(JsonElement), tier string? = nil,
                         prices ModelCatalogPrices? = nil, metadata JsonElement = default(JsonElement),
                         planUsage bool = false, modelFamily string? = nil, sourceCatalog ModelCatalog? = nil,
                         unavailableReason string? = nil, contextProfile string? = nil,
                         systemMessage JsonElement = default(JsonElement),
                         namedLimits ModelCatalogLimits? = nil) CataloguedProviderModel {
        let catalog = sourceCatalog ?? ModelCatalog.BuiltIn
        let (row, match) = catalog.FindBehaviorMatch(model.BehaviorId, providerType)
        let policies = ModelPolicyCatalog.BuiltIn
        let policy = policies.Resolve(model.BehaviorId, providerType, hostedVendor, modelFamily)
        let supports = if let known = row { policies.Build(known.Id).Supports } else { nil }
        let adaptive = AdaptiveDefault(model.BehaviorId, row, match)
        let declared = ModelCatalogEntryReader.ReadCapabilities(declaredCapabilities, adaptive)
        let declaredSupports = declared?.Supports
        let declaredLimits = namedLimits ?? declared?.Limits
        let staticLimits = row?.Limits
        let visionLimits = declaredLimits?.Vision
        let effectiveLimits = ModelCatalogLimits(
            configuredLimits?.MaxContextWindowTokens ?? declaredLimits?.MaxContextWindowTokens ?? Wide(staticLimits?.Context) ?? 200000L,
            configuredLimits?.MaxPromptTokens ?? declaredLimits?.MaxPromptTokens ?? Wide(staticLimits?.Prompt),
            configuredLimits?.MaxOutputTokens ?? declaredLimits?.MaxOutputTokens ?? Wide(staticLimits?.Output),
            declaredLimits?.ServedContextWindowTokens, declaredLimits?.ServedWindowSource,
            ModelCatalogVision(visionLimits?.SupportedMediaTypes ?? default(ImmutableArray[string]),
                visionLimits?.MaxPromptImages ?? (if providerType is ProviderType.Google or ProviderType.GoogleVertex {
                    3600L
                } else { 50L }), visionLimits?.MaxPromptImageSize),
            (namedLimits ?? configuredLimits)?.LongContextPromptTokens)
        let rowEfforts = row?.Efforts
        let fallbackEfforts = if rowEfforts != nil && rowEfforts.Kind != CatalogEffortKind.Vendor {
            rowEfforts.Levels
        } else if origin.Class == ProviderOriginClass.Local {
            ImmutableArray[CatalogEffort].Empty
        } else { catalog.VendorEfforts(model.BehaviorId, providerType, hostedVendor, CatalogVendor.Unknown).Levels }
        let efforts = declaredSupports?.ReasoningEffort ?? default(ImmutableArray[string])
        let effectiveSupports = ModelCatalogSupports(
            declaredSupports?.Streaming ?? ReadBool(supports, "streaming"),
            declaredSupports?.ToolCalls ?? ReadBool(supports, "tool_calls"),
            declaredSupports?.Vision ?? ReadBool(supports, "vision") ?? false,
            declaredSupports?.AdaptiveThinking ?? adaptive,
            if efforts.IsDefaultOrEmpty { ReasoningPolicy.Names(fallbackEfforts) } else { efforts })
        let vendor = row?.Line ?? CatalogVendor.Unknown
        let excluded = catalog.InList(CatalogList.Excluded, model.BehaviorId, row)
        let hidden = subagentOnly || excluded || catalog.InList(CatalogList.Hidden, model.BehaviorId, row)
        let entry = ModelCatalogEntry(model.SelectionId, name ?? nativeId,
            VendorName(if vendor == CatalogVendor.Unknown { catalog.InferVendor(row?.Id ?? model.BehaviorId) } else { vendor }),
            Capabilities: ModelCatalogCapabilities(declared?.Family, effectiveSupports, effectiveLimits),
            SupportedEndpoints: row?.Endpoints ?? default(ImmutableArray[string]),
            ModelPickerEnabled: if hidden { false } else { nil },
            Prices: if planUsage || providerType == ProviderType.GitHubCopilot { nil } else { prices },
            Metadata: if metadata.ValueKind == JsonValueKind.Object { metadata.Clone() } else { default(JsonElement) },
            Tier: tier ?? (if let known = row { known.Tier }
                           else if origin.Class == ProviderOriginClass.Local { ModelTier.Small }
                           else { nil }),
            ModelProviderId: providerId, ModelProviderOrdering: ordering,
            StaticLongContextPromptTokens: staticLimits?.LongContextPromptTokens,
            ConfiguredLongContextPromptTokens: (namedLimits ?? configuredLimits)?.LongContextPromptTokens)
        return CataloguedProviderModel(nativeId, model, entry, policy.Policy.Profile, unavailableReason, subagentOnly, excluded,
            contextProfile, systemMessage)
    }

    internal func AdaptiveDefault(behaviorId string, row CatalogRow?, match ModelCatalog.MatchKind) AdaptiveThinking {
        let id = if match == ModelCatalog.MatchKind.OllamaTag { row!!.Id } else { behaviorId }
        return AnthropicThinkingPolicy.Resolve(id, default(JsonElement), ModelUpdateEncoding.None, nil).Adaptive
    }

    private func Wide(value int32?) int64? -> if let number = value { int64(number) } else { nil }

    private func ReadBool(supports IReadOnlyDictionary[string, JsonElement]?, key string) bool? {
        if supports == nil || !supports.TryGetValue(key, out let value) { return nil }
        return switch value.ValueKind {
            case JsonValueKind.True: true
            case JsonValueKind.False: false
            default: nil
        }
    }

    private func VendorName(vendor CatalogVendor) string? -> switch vendor {
        case CatalogVendor.Unknown: nil
        case CatalogVendor.XAi: "xAI"
        case CatalogVendor.MoonshotAi: "Moonshot AI"
        default: vendor.ToString()
    }
}
