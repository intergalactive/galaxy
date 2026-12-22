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
