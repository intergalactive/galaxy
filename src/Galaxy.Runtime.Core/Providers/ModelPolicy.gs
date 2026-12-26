package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text.Json

internal enum ModelPolicySlot { No, Public, Internal }
internal enum ModelUpdateEncoding { None, Anthropic, Responses }
internal data class ModelUpdates(Reasoning ModelUpdateEncoding, Tools ModelUpdateEncoding)
internal data class ModelPolicyRow(Profile string, LegacyProfile string?, SystemMessageOverride string?,
                                  Slot ModelPolicySlot, Advisor string?, RefusalFallbackOff string?,
                                  RefusalFallbackOn string?, Updates ModelUpdates, TuningSource string?)
internal data class ModelPolicy(
    Profile string, SystemMessageProfile string,
    Supports ImmutableDictionary[string, JsonElement],
    ClientOptions ImmutableDictionary[string, JsonElement],
    ToolConfigOverrides ImmutableDictionary[string, JsonElement],
    Efforts CatalogEffortSet, ReasoningPickerType string?, ShowReasoningHeaders bool) {

    internal prop MaxOutputTokens int32? ->
        if ClientOptions.TryGetValue("maxOutputTokens", out let value) { value.GetInt32() } else { nil }

    internal prop RefusalFallbackModel string? ->
        if ClientOptions.TryGetValue("refusalFallbackModel", out let value) { value.GetString() } else { nil }

    internal func WithoutNullClientOptions() ModelPolicy {
        var options = ClientOptions
        for key, value in ClientOptions {
            if value.ValueKind == JsonValueKind.Null { options = options.Remove(key) }
        }
        return this with { ClientOptions = options }
    }
}

internal data class ModelToolVariant(EditingToolsStyle string, GrepToolName string)
internal data class ModelPolicyOverlay(Supports ImmutableDictionary[string, JsonElement],
                                      ClientOptions ImmutableDictionary[string, JsonElement], ShowReasoningHeaders bool)
internal data class ModelOutputCap(Id string, AnySuffix bool, Tokens int32) {
    internal func Matches(id string) bool {
        if id == Id { return true }
        if id.Length <= Id.Length + 1 || !id.StartsWith(Id, StringComparison.Ordinal) || id[Id.Length] != '-' {
            return false
        }
        if AnySuffix { return true }
        if id.Length != Id.Length + 9 { return false }
        for i in Id.Length + 1 ... id.Length {
            if id[i] < '0' || id[i] > '9' { return false }
        }
        return true
    }
}

internal sealed class ModelPolicyCatalog(
    catalog ModelCatalog, profiles ImmutableDictionary[string, ModelPolicy],
    rows ImmutableDictionary[string, ModelPolicyRow],
    nativeAdvisorRanks ImmutableDictionary[string, int32],
    overlays ImmutableDictionary[string, ModelPolicyOverlay],
    caps ImmutableArray[ModelOutputCap], legacyCap int32, anthropicDefaultModel string, anthropicDefaultCap int32,
    requestDefaults ImmutableHashSet[string], toolDefaults ModelToolVariant) {

    shared {
        internal const RefusalFallbackFlag string = "CLAUDE_OPUS5_REFUSAL_FALLBACK"
        internal let BuiltIn ModelPolicyCatalog = Load()
        private let noUpdates ModelUpdates = ModelUpdates(ModelUpdateEncoding.None, ModelUpdateEncoding.None)

        private func Load() ModelPolicyCatalog {
            using let stream = typeof(ModelPolicyCatalog).Assembly.GetManifestResourceStream("Galaxy.Providers.model-policy")
                ?? throw InvalidOperationException("The built-in model policy resource is missing.")
            using let reader = StreamReader(stream)
            return ModelPolicyReader.Read(reader, ModelCatalog.BuiltIn)
        }
    }

    internal let Rows ImmutableDictionary[string, ModelPolicyRow] = rows
    internal let NativeAdvisorRanks ImmutableDictionary[string, int32] = nativeAdvisorRanks
    internal prop ProfileIds IEnumerable[string] -> profiles.Keys
    internal prop OverlayKeys IEnumerable[string] -> overlays.Keys

    internal func ResolveProfile(profile string) ModelPolicy -> profiles[profile].WithoutNullClientOptions()

    internal func UpdatesFor(id string) ModelUpdates ->
        ExactRow(id)?.Updates ?? noUpdates

    internal func ToolVariantFor(policy ModelPolicy) ModelToolVariant {
        let options = policy.ToolConfigOverrides
        let style = if options.TryGetValue("editingToolsStyle", out let editing) { editing.GetString() } else { nil }
        let grep = if options.TryGetValue("grepToolName", out let search) { search.GetString() } else { nil }
        return ModelToolVariant(style ?? toolDefaults.EditingToolsStyle,
            grep ?? (if style == "apply-patch" { "rg" } else { toolDefaults.GrepToolName }))
    }

    internal func Resolve(behaviorId string, providerType string, hostedVendor CatalogVendor, modelFamily string? = nil,
                          reportedVendor CatalogVendor = CatalogVendor.Unknown, flags FeatureFlagSnapshot? = nil,
                          toolConfigOverrides ImmutableDictionary[string, JsonElement]? = nil,
                          declaredCapabilities JsonElement = default(JsonElement),
                          localOrigin bool = false) ResolvedModelPolicy {
        let (found, match) = catalog.FindBehaviorMatch(behaviorId, providerType)
        let slot = ResolveSlot(behaviorId, found, providerType, hostedVendor, modelFamily, reportedVendor)
        let policy = if found != nil { BuildPolicy(behaviorId, found, match, flags, hostedVendor, false) }
                     else {
                         switch slot.Kind {
                             case ConfigurationSlotKind.ModelEntry: Build(slot.Key!!, flags)
                             case ConfigurationSlotKind.VendorDefault: VendorPolicy(slot.Vendor, flags) with {
                                 Efforts = catalog.VendorEfforts(behaviorId, providerType, hostedVendor, reportedVendor)
                             }
                             case ConfigurationSlotKind.Local: ResolveProfile("local")
                             default: ResolveProfile("default")
                         }
                     }
        let effective = if let overrides = toolConfigOverrides { policy with { ToolConfigOverrides = overrides } }
                        else if localOrigin { policy with { ToolConfigOverrides =
                            policy.ToolConfigOverrides.SetItems(profiles["local"].ToolConfigOverrides) } }
                        else { policy }
        let slotRow = if let key = slot.Key { ExactRow(key) } else { nil }
        let slotPolicy = if let key = slot.Key {
            if found == nil || key == found.Id { policy } else { Build(key, flags) }
        } else { nil }
        let exact = catalog.FindExact(behaviorId)
        let family = if let id = modelFamily { catalog.FindExact(id) } else { nil }
        let nativeId = exact?.Id ?? catalog.FindClaudeAlias(behaviorId)?.Id ?? behaviorId
        let thinking = AnthropicThinkingPolicy.Resolve(behaviorId,
            ReasoningPolicy.Capability(declaredCapabilities, "adaptive_thinking"), UpdatesFor(nativeId).Reasoning, flags)
        let inheritedFamily = found == nil && family != nil && slot.Key == family.Id
        return ResolvedModelPolicy(slot, effective, ModelClientCapabilities.Derive(
            behaviorId, slot, slotRow?.LegacyProfile, slotPolicy, effective, declaredCapabilities),
            ReasoningPolicy.Resolve(effective, exact, found, family, declaredCapabilities, thinking, inheritedFamily))
    }

    private func ResolveSlot(id string, found CatalogRow?, providerType string, hostedVendor CatalogVendor, modelFamily string?,
                             reportedVendor CatalogVendor) ConfigurationSlot {
        let exact = if found?.Id == id { found } else { nil }
        let nearest = if exact == nil { catalog.FindNearest(id) } else { nil }
        let explicit = exact ?? catalog.FindExactOrAlias(id)
        let claude = catalog.FindClaudeAlias(id)
        let legacy = explicit ?? claude ??
            (if providerType != ProviderType.OpenRouter { catalog.FindOllamaTag(id) } else { nil })
        if let key = DirectSlotKey(id, legacy, nearest == nil) {
            return Entry(key)
        }
        if let family = modelFamily {
            if let key = DirectSlotKey(family, catalog.FindExact(family), true) { return Entry(key) }
        }
        if let key = RowSlotKey(nearest) { return Entry(key) }
        if let key = RowSlotKey(claude) { return Entry(key) }

        if providerType is ProviderType.OpenRouter or ProviderType.GitHubCopilot {
            let catalogVendor = (explicit ?? nearest ?? claude)?.Line ?? CatalogVendor.Unknown
            let vendor = if providerType == ProviderType.GitHubCopilot { reportedVendor }
                         else if catalogVendor == CatalogVendor.Unknown { catalog.InferVendor(id) }
                         else { catalogVendor }
            if vendor != CatalogVendor.Unknown {
                return ConfigurationSlot(ConfigurationSlotKind.VendorDefault, Vendor: vendor)
            }
        } else {
            let vendor = catalog.InferVendor(id)
            if hostedVendor != CatalogVendor.Unknown && vendor == hostedVendor {
                return ConfigurationSlot(ConfigurationSlotKind.VendorDefault, Vendor: hostedVendor)
            }
            if hostedVendor == CatalogVendor.Unknown || (found == nil && vendor != CatalogVendor.Unknown) {
                return ConfigurationSlot(ConfigurationSlotKind.Local)
            }
        }
        return ConfigurationSlot(ConfigurationSlotKind.Default)
    }

    private func DirectSlotKey(id string, legacy CatalogRow?, allowLegacy bool) string? {
        if let row = ExactRow(id) {
            if row.Slot == ModelPolicySlot.Public || row.Slot == ModelPolicySlot.Internal { return id }
        }
        if allowLegacy && legacy != nil {
            if let row = ExactRow(legacy.Id) {
                if row.LegacyProfile != nil { return legacy.Id }
            }
        }
        return nil
    }

    private func RowSlotKey(row CatalogRow?) string? ->
        if let known = row { DirectSlotKey(known.Id, known, true) } else { nil }

    private func Entry(key string) ConfigurationSlot -> ConfigurationSlot(ConfigurationSlotKind.ModelEntry, key)

    private func VendorPolicy(vendor CatalogVendor, flags FeatureFlagSnapshot?) ModelPolicy -> switch vendor {
        case CatalogVendor.Anthropic: Build("claude-default", flags)
        case CatalogVendor.OpenAI: Build("gpt-6.1-sol", flags)
        case CatalogVendor.Google: ResolveProfile("gemini")
        case CatalogVendor.XAi: ResolveProfile("grok")
        case CatalogVendor.MoonshotAi: ResolveProfile("kimi")
        default: ResolveProfile("default")
    }

    internal func Build(key string, flags FeatureFlagSnapshot? = nil, hostedVendor CatalogVendor? = nil) ModelPolicy {
        let vendorDefault = key == "claude-default"
        let id = if vendorDefault { anthropicDefaultModel } else { key }
        let (found, match) = catalog.FindBehaviorMatch(id)
        return BuildPolicy(id, found, match, flags, hostedVendor, vendorDefault)
    }

    private func BuildPolicy(id string, found CatalogRow?, match ModelCatalog.MatchKind, flags FeatureFlagSnapshot?,
                             hostedVendor CatalogVendor?, vendorDefault bool) ModelPolicy {
        let row = PolicyFor(found)
        let tuningKey = row?.TuningSource ?? found?.Id ?? id

        let profile = if profiles.ContainsKey(id) { id }
                      else if let known = row { known.Profile }
                      else if id == "gpt-5.6-luna-utility" { "gpt56" }
                      else { if hostedVendor == CatalogVendor.Unknown { "local" } else { "default" } }
        var policy = profiles[profile]
        if let message = row?.SystemMessageOverride {
            policy = policy with { SystemMessageProfile = message }
        }
        if overlays.TryGetValue(tuningKey, out let overlay) {
            policy = policy with {
                Supports = policy.Supports.SetItems(overlay.Supports),
                ClientOptions = policy.ClientOptions.SetItems(overlay.ClientOptions),
                ShowReasoningHeaders = overlay.ShowReasoningHeaders
            }
        } else if let cap = OutputOverride(tuningKey, found) {
            policy = WithCap(policy, cap)
        }
        policy = policy with { ClientOptions = policy.ClientOptions.Remove("refusalFallbackModel") }
        if vendorDefault {
            policy = WithCap(policy, anthropicDefaultCap)
        } else if flags?.IsEnabled(RefusalFallbackFlag) != true {
            let fallback = if match is ModelCatalog.MatchKind.Exact or ModelCatalog.MatchKind.NearestVersion {
                               row?.RefusalFallbackOff
                           }
                           else { catalog.FindRefusalFallback(id, RefusalFallbackFor) }
            if let value = fallback {
                policy = policy with { ClientOptions = policy.ClientOptions.SetItem("refusalFallbackModel", JsonString(value)) }
            }
        }
        if let efforts = found?.Efforts {
            if efforts.Kind != CatalogEffortKind.Vendor {
                let levels = if efforts.Kind == CatalogEffortKind.Fixed { catalog.EffortSets["(none)"] } else { efforts }
                policy = policy with { Efforts = levels }
            }
        }
        return policy.WithoutNullClientOptions()
    }

    internal func AnthropicRequestLimits(modelId string, readServerMax Func[int64?]) (int32?, int32?) {
        if !modelId.StartsWith("claude-", StringComparison.Ordinal) { return (nil, nil) }
        if IsHaiku45(modelId) { return (1024, nil) }
        let policy = Build(modelId)
        let budget int32? = if policy.ClientOptions.TryGetValue("thinkingBudget", out let value) { value.GetInt32() } else { nil }
        guard let cap = UnclampedOutputCap(modelId, policy) else { return (budget, nil) }
        if cap <= 32000 {
            let (matched, _) = catalog.FindBehaviorMatch(modelId)
            let tuningKey = PolicyFor(matched)?.TuningSource ?? matched?.Id ?? modelId
            if ListedOutputOverride(tuningKey) == nil { return (budget, cap) }
        }
        let serverMax = readServerMax()
        if serverMax != nil && serverMax > 0 && serverMax < cap { return (budget, int32(serverMax)) }
        return (budget, cap)
    }

    internal func UnclampedOutputCap(modelId string, policy ModelPolicy) int32? {
        if !modelId.StartsWith("claude-", StringComparison.Ordinal) { return nil }
        if IsHaiku45(modelId) || requestDefaults.Contains(modelId) { return nil }
        return policy.MaxOutputTokens ?? (if anthropicDefaultCap > 0 { anthropicDefaultCap } else { 32000 })
    }

    private func IsHaiku45(id string) bool {
        guard let version = ModelCatalogLookup.ClaudeVersion(id) else { return false }
        return version.Family == "claude-haiku" && version.Major == 4 && version.Minor == 5
    }

    private func ExactRow(id string) ModelPolicyRow? -> Rows.GetValueOrDefault(id)

    private func PolicyFor(row CatalogRow?) ModelPolicyRow? -> if let known = row { ExactRow(known.Id) } else { nil }

    private func RefusalFallbackFor(row CatalogRow) string? -> PolicyFor(row)?.RefusalFallbackOff

    private func OutputOverride(key string, matched CatalogRow?) int32? {
        if matched?.Line == CatalogVendor.Anthropic && PolicyFor(matched)?.LegacyProfile != nil {
            if let limit = matched?.Limits.Output { return Math.Min(legacyCap, limit) }
        }
        return ListedOutputOverride(key)
    }

    private func ListedOutputOverride(key string) int32? {
        for rule in caps {
            if rule.Matches(key) { return rule.Tokens }
        }
        return nil
    }

    private func WithCap(policy ModelPolicy, cap int32) ModelPolicy ->
        policy with { ClientOptions = policy.ClientOptions.SetItem(
            "maxOutputTokens", JsonElement.Parse(cap.ToString(System.Globalization.CultureInfo.InvariantCulture))) }

    private func JsonString(value string) JsonElement {
        let buffer = System.Buffers.ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStringValue(value)
        writer.Flush()
        using let doc = JsonDocument.Parse(buffer.WrittenMemory)
        return doc.RootElement.Clone()
    }
}
