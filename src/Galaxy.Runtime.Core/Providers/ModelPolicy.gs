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
        return ModelToolVariant(style ?? toolDefaults.EditingToolsStyle, grep ?? toolDefaults.GrepToolName)
    }

    internal func Resolve(behaviorId string, providerType string, host string? = nil, modelFamily string? = nil,
                          reportedVendor CatalogVendor = CatalogVendor.Unknown, flags FeatureFlagSnapshot? = nil,
                          toolConfigOverrides ImmutableDictionary[string, JsonElement]? = nil) ResolvedModelPolicy {
        let exact = catalog.FindExact(behaviorId)
        let (slot, viaClaudeAlias) = ResolveSlot(behaviorId, exact, providerType, host, modelFamily, reportedVendor)
        var policy = if exact != nil { Build(exact.Id, flags) }
                     else {
                         switch slot.Kind {
                             case ConfigurationSlotKind.ModelEntry: Build(slot.Key!!, flags)
                             case ConfigurationSlotKind.VendorDefault: VendorPolicy(slot.Vendor, flags)
                             case ConfigurationSlotKind.Local: ResolveProfile("local")
                             default: ResolveProfile("default")
                         }
                     }
        if exact == nil && viaClaudeAlias {
            let fallback = if flags?.IsEnabled(RefusalFallbackFlag) == true { nil }
                               else { catalog.FindRefusalFallback(behaviorId, RefusalFallbackFor) }
            let options = policy.ClientOptions.Remove("refusalFallbackModel")
            policy = policy with { ClientOptions = if let value = fallback {
                options.SetItem("refusalFallbackModel", JsonString(value))
            } else { options } }
        }
        let effective = if let overrides = toolConfigOverrides { policy with { ToolConfigOverrides = overrides } }
                        else { policy }
        let slotRow = if let key = slot.Key { ExactRow(key) } else { nil }
        let slotPolicy = if let key = slot.Key {
            if exact == nil || key == exact.Id { policy } else { Build(key, flags) }
        } else { nil }
        return ResolvedModelPolicy(slot, effective, ModelClientCapabilities.Derive(
            behaviorId, slot, slotRow?.LegacyProfile, slotPolicy, effective))
    }

    private func ResolveSlot(id string, exact CatalogRow?, providerType string, host string?, modelFamily string?,
                             reportedVendor CatalogVendor) (ConfigurationSlot, bool) {
        let nearest = if exact == nil { catalog.FindNearest(id) } else { nil }
        let explicit = exact ?? catalog.FindExactOrAlias(id)
        let claude = catalog.FindClaudeAlias(id)
        let legacy = explicit ?? claude ??
            (if providerType != ProviderType.OpenRouter { catalog.FindOllamaTag(id) } else { nil })
        if let key = DirectSlotKey(id, legacy, nearest == nil) {
            return (Entry(key), claude != nil)
        }
        if let family = modelFamily {
            if let key = DirectSlotKey(family, catalog.FindExact(family), true) { return (Entry(key), false) }
        }
        if let key = RowSlotKey(nearest) { return (Entry(key), false) }
        if let key = RowSlotKey(claude) { return (Entry(key), true) }

        if providerType is ProviderType.OpenRouter or ProviderType.GitHubCopilot {
            let catalogVendor = (explicit ?? nearest ?? claude)?.Line ?? CatalogVendor.Unknown
            let vendor = if providerType == ProviderType.GitHubCopilot { reportedVendor }
                         else if catalogVendor == CatalogVendor.Unknown { InferVendor(id) }
                         else { catalogVendor }
            if vendor != CatalogVendor.Unknown {
                return (ConfigurationSlot(ConfigurationSlotKind.VendorDefault, Vendor: vendor), false)
            }
        } else {
            let hosted = ModelCatalogRules.HostedVendor(providerType, host)
            if hosted == CatalogVendor.Unknown { return (ConfigurationSlot(ConfigurationSlotKind.Local), false) }
            if InferVendor(id) == hosted {
                return (ConfigurationSlot(ConfigurationSlotKind.VendorDefault, Vendor: hosted), false)
            }
        }
        return (ConfigurationSlot(ConfigurationSlotKind.Default), false)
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

    private func InferVendor(id string) CatalogVendor {
        for rule in catalog.VendorRules {
            if id.StartsWith(rule.Prefix, StringComparison.Ordinal) { return rule.Vendor }
        }
        return CatalogVendor.Unknown
    }

    internal func Build(key string, flags FeatureFlagSnapshot? = nil, offVendor bool = false) ModelPolicy {
        let vendorDefault = key == "claude-default"
        let id = if vendorDefault { anthropicDefaultModel } else { key }
        let exact = catalog.FindExact(id)
        let exactRow = PolicyFor(exact)
        let explicitMatch = exact ?? catalog.FindExactOrAlias(id)
        let found = explicitMatch ?? catalog.Find(id)
        let foundRow = PolicyFor(found)
        let legacy = PolicyFor(explicitMatch)?.LegacyProfile
        let nearest = if exact == nil && legacy == nil { catalog.FindNearest(id) } else { nil }
        let model = exact ?? (if legacy != nil { explicitMatch } else { nearest })
        let row = PolicyFor(model)
        let tuningKey = row?.TuningSource ?? model?.Id ?? id

        let profile = if profiles.ContainsKey(id) { id }
                      else if let own = exactRow { own.Profile }
                      else if id == "gpt-5.6-luna-utility" { "gpt56" }
                      else { legacy ?? row?.Profile ?? (if offVendor { "local" } else { "default" }) }
        var policy = profiles[profile]
        if let message = (row ?? foundRow)?.SystemMessageOverride {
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
        if vendorDefault {
            policy = WithCap(policy, anthropicDefaultCap)
        } else if flags?.IsEnabled(RefusalFallbackFlag) != true {
            let fallback = if let known = exactRow { known.RefusalFallbackOff }
                           else if nearest != nil && found?.Id == nearest.Id { row?.RefusalFallbackOff }
                           else { catalog.FindRefusalFallback(id, RefusalFallbackFor) }
            if let value = fallback {
                policy = policy with { ClientOptions = policy.ClientOptions.SetItem("refusalFallbackModel", JsonString(value)) }
            }
        }
        if let efforts = (exact ?? model)?.Efforts {
            if efforts.Kind != CatalogEffortKind.Vendor {
                let levels = if efforts.Kind == CatalogEffortKind.Fixed { catalog.EffortSets["(none)"] } else { efforts }
                policy = policy with { Efforts = levels }
            }
        }
        return policy.WithoutNullClientOptions()
    }

    internal func UnclampedOutputCap(modelId string, policy ModelPolicy) int32? {
        if !modelId.StartsWith("claude-", StringComparison.Ordinal) { return nil }
        if requestDefaults.Contains(modelId) { return nil }
        return policy.MaxOutputTokens ?? anthropicDefaultCap
    }

    private func ExactRow(id string) ModelPolicyRow? -> Rows.GetValueOrDefault(id)

    private func PolicyFor(row CatalogRow?) ModelPolicyRow? -> if let known = row { ExactRow(known.Id) } else { nil }

    private func RefusalFallbackFor(row CatalogRow) string? -> PolicyFor(row)?.RefusalFallbackOff

    private func OutputOverride(key string, matched CatalogRow?) int32? {
        if matched?.Line == CatalogVendor.Anthropic && PolicyFor(matched)?.LegacyProfile != nil {
            if let limit = matched?.Limits.Output { return Math.Min(legacyCap, limit) }
        }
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
