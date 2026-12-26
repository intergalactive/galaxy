package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
import System.Linq

internal enum CatalogVendor { Unknown, Anthropic, OpenAI, Google, XAi, MoonshotAi }
internal enum CatalogList { Supported, Recommended, New, Hidden, SubagentOnly, Excluded, NotAutomaticDefault }
internal enum CatalogLifecycleStatus { Active, Deprecated, Retired, LimitedAvailability }
internal enum CatalogEffort { None, Minimal, Low, Medium, High, XHigh, Max }
internal enum CatalogEffortKind { Levels, None, Fixed, Vendor }

internal data class CatalogEffortSet(Code string, Kind CatalogEffortKind, Levels ImmutableArray[CatalogEffort])
internal data class CatalogLimits(Prompt int32?, Context int32?, Output int32?, LongContextPromptTokens int64? = nil) {
    internal prop HasLimits bool -> Prompt != nil || Context != nil || Output != nil
}
internal data class CatalogLifecycle(Status CatalogLifecycleStatus, Date DateOnly?, EndDate DateOnly?)
internal data class CatalogVendorRule(Prefix string, Vendor CatalogVendor, Ceiling CatalogEffortSet)
internal data class CatalogRow(
    Id string, Line CatalogVendor, Limits CatalogLimits, ResponsesPreference bool?,
    Endpoints ImmutableArray[string], Efforts CatalogEffortSet, AgentDefault CatalogEffort?,
    CliDefault CatalogEffort?, Tier string?, Lifecycle CatalogLifecycle?, Aliases ImmutableArray[string])

internal sealed class ModelCatalog {
    internal enum MatchKind { None, Exact, LegacyAlias, NearestVersion, ClaudeIdentity, OllamaTag }

    shared {
        internal let BuiltIn ModelCatalog = Load()

        private func Load() ModelCatalog {
            using let stream = typeof(ModelCatalog).Assembly.GetManifestResourceStream("Galaxy.Providers.model-catalog")
                ?? throw InvalidOperationException("The built-in model catalog resource is missing.")
            using let reader = StreamReader(stream)
            return ModelCatalogReader.Read(reader)
        }
    }

    internal let Rows ImmutableDictionary[string, CatalogRow]
    internal let EffortSets ImmutableDictionary[string, CatalogEffortSet]
    internal let EndpointSets ImmutableDictionary[string, ImmutableArray[string]]
    internal let Lists ImmutableDictionary[CatalogList, ImmutableArray[string]]
    internal let VendorRules ImmutableArray[CatalogVendorRule]
    internal let DefaultCandidates ImmutableArray[string]
    private let aliases ImmutableDictionary[string, string]
    private let lookup ModelCatalogLookup

    internal init(rows ImmutableDictionary[string, CatalogRow], efforts ImmutableDictionary[string, CatalogEffortSet],
                  endpoints ImmutableDictionary[string, ImmutableArray[string]],
                  lists ImmutableDictionary[CatalogList, ImmutableArray[string]],
                  vendorRules ImmutableArray[CatalogVendorRule], aliasIndex ImmutableDictionary[string, string]) {
        Rows = rows
        EffortSets = efforts
        EndpointSets = endpoints
        Lists = lists
        VendorRules = vendorRules
        aliases = aliasIndex
        lookup = ModelCatalogLookup(rows, lists[CatalogList.Excluded])
        let candidates = ImmutableArray.CreateBuilder[string]()
        for id in Lists[CatalogList.Supported] {
            if !id.StartsWith("claude-fable-", StringComparison.Ordinal) &&
                !Lists[CatalogList.Hidden].Contains(id) && !Lists[CatalogList.SubagentOnly].Contains(id) &&
                !Lists[CatalogList.Excluded].Contains(id) && !Lists[CatalogList.NotAutomaticDefault].Contains(id) {
                candidates.Add(id)
            }
        }
        DefaultCandidates = candidates.ToImmutable()
    }

    internal func FindExact(id string) CatalogRow? ->
        if Rows.TryGetValue(id, out let row) { row } else { nil }

    internal func ValidateOverlayVersions(overlayIds IEnumerable[string]) {
        let overlay = HashSet[string](StringComparer.Ordinal)
        for id in overlayIds {
            if !overlay.Add(id) { throw InvalidDataException("Duplicate model catalog overlay id: $id.") }
        }
        ModelCatalogLookup.ValidateVersions(Rows.Keys.Union(overlay, StringComparer.Ordinal))
    }

    internal func FindExactOrAlias(id string) CatalogRow? ->
        FindExact(id) ?? FindLegacyAlias(id)

    internal func CanonicalSelectionId(id string) string ->
        FindExactOrAlias(id)?.Id ?? FindClaudeAlias(id)?.Id ?? id

    internal func InferVendor(id string) CatalogVendor {
        for rule in VendorRules {
            if id.StartsWith(rule.Prefix, StringComparison.Ordinal) { return rule.Vendor }
        }
        return CatalogVendor.Unknown
    }

    private func FindLegacyAlias(id string) CatalogRow? ->
        if aliases.TryGetValue(id, out let target) && ModelCatalogLookup.PreservesClaudeFast(id, target) {
            Rows[target]
        } else { nil }

    internal func Find(id string, providerType string? = nil) CatalogRow? {
        let (row, _) = FindMatch(id, providerType)
        return row
    }

    internal func InList(list CatalogList, behaviorId string, row CatalogRow?) bool ->
        Lists[list].Contains(behaviorId) || (row != nil && Lists[list].Contains(row.Id))

    internal func IsSubagentOnly(nativeId string, behaviorId string, providerType string?) bool {
        let (row, _) = FindBehaviorMatch(behaviorId, providerType, allowNearestVersion: false)
        return InList(CatalogList.SubagentOnly, behaviorId, row) ||
            (nativeId != behaviorId && InList(CatalogList.SubagentOnly, nativeId, FindIdentityRow(nativeId, providerType)))
    }

    internal func FindIdentityRow(id string, providerType string?) CatalogRow? {
        let (row, _) = FindBehaviorMatch(ProviderBehaviorId(id, providerType), providerType, allowNearestVersion: false)
        return row
    }

    internal func MatchesCatalogModel(id string, other string, providerType string) bool {
        if id == other { return true }
        let (otherRow, otherKind) = FindMatch(other, providerType)
        // The configured model must itself be the row; two versions sharing a nearest-version fallback are distinct.
        if otherKind == MatchKind.NearestVersion { return false }
        let (row, _) = FindMatch(id, providerType)
        if row != nil && row.Id == otherRow?.Id { return true }
        let claude = ModelCatalogLookup.ClaudeVersion(row?.Id ?? id)
        return claude != nil && claude == ModelCatalogLookup.ClaudeVersion(otherRow?.Id ?? other)
    }

    private func FindMatch(id string, providerType string?) (CatalogRow?, MatchKind) ->
        FindBehaviorMatch(ProviderBehaviorId(id, providerType), providerType)

    internal func FindBehaviorMatch(behaviorId string, providerType string? = nil,
                                    allowNearestVersion bool = true) (CatalogRow?, MatchKind) {
        let gateway = providerType == ProviderType.OpenRouter
        if let row = FindExact(behaviorId) { return (row, MatchKind.Exact) }
        if let row = FindLegacyAlias(behaviorId) { return (row, MatchKind.LegacyAlias) }
        if allowNearestVersion {
            if let row = FindNearest(behaviorId) { return (row, MatchKind.NearestVersion) }
        }
        if let row = lookup.FindClaudeAlias(behaviorId) { return (row, MatchKind.ClaudeIdentity) }
        if !gateway {
            if let row = FindOllamaTag(behaviorId) { return (row, MatchKind.OllamaTag) }
        }
        return (nil, MatchKind.None)
    }

    internal func FindOllamaTag(id string) CatalogRow? {
        let colon = id.IndexOf(':')
        if colon <= 0 || colon == id.Length - 1 || id.IndexOf(':', colon + 1) >= 0 { return nil }
        let tag = id.Substring(colon + 1)
        if tag == "latest" { return nil }
        return FindExactOrAlias(id.Substring(0, colon) + "-" + tag)
    }

    internal func FindNearest(id string) CatalogRow? -> lookup.FindNearest(id)

    internal func FindClaudeAlias(id string) CatalogRow? -> lookup.FindClaudeAlias(id)

    internal func HasCataloguedLimits(id string, providerType string? = nil) bool {
        let (row, kind) = FindMatch(id, providerType)
        return (kind is MatchKind.Exact or MatchKind.ClaudeIdentity) && row?.Limits.HasLimits == true
    }

    internal func FindRefusalFallback(id string, fallbackForRow Func[CatalogRow, string?]) string? {
        if let row = FindExact(id) { return fallbackForRow(row) }
        return lookup.AgreeingClaudeFallback(id, FindLegacyAlias(id), fallbackForRow)
    }

    internal func ParseEfforts(cell string) CatalogEffortSet {
        return ModelCatalogReader.ParseEfforts(EffortSets, cell)
    }

    internal func PrefersResponses(id string, providerType string? = nil) bool {
        let known = Find(id, providerType)
        if let row = known {
            if !row.Endpoints.IsEmpty {
                return row.Endpoints.Contains(ProviderEndpoint.Responses) &&
                    !row.Endpoints.Contains(ProviderEndpoint.ChatCompletions)
            }
            if let preference = row.ResponsesPreference { return preference }
        }
        let behaviorId = if providerType == ProviderType.OpenRouter { GatewayBehaviorId(id) } else { id }
        return ModelCatalogRules.GptGeneration(known?.Id ?? behaviorId) >= 5
    }

    internal func ResolveEfforts(id string, providerType string, hostedVendor CatalogVendor = CatalogVendor.Unknown,
                                 reportedVendor CatalogVendor = CatalogVendor.Unknown) CatalogEffortSet {
        let behaviorId = if providerType == ProviderType.OpenRouter { GatewayBehaviorId(id) } else { id }
        if let row = Find(id, providerType) {
            if row.Efforts.Kind != CatalogEffortKind.Vendor { return row.Efforts }
        }

        return VendorEfforts(behaviorId, providerType, hostedVendor, reportedVendor)
    }

    internal func VendorEfforts(behaviorId string, providerType string, hostedVendor CatalogVendor,
                                reportedVendor CatalogVendor) CatalogEffortSet {
        for rule in VendorRules {
            let matches = if providerType == ProviderType.GitHubCopilot { rule.Vendor == reportedVendor }
                          else { behaviorId.StartsWith(rule.Prefix, StringComparison.Ordinal) }
            if matches && ((providerType is ProviderType.OpenRouter or ProviderType.GitHubCopilot) ||
                hostedVendor == rule.Vendor) &&
                !(rule.Vendor == CatalogVendor.OpenAI && ModelCatalogRules.GptGeneration(behaviorId) is 3 or 35 or 4 or 41) {
                return rule.Ceiling
            }
        }
        return EffortSets["(none)"]
    }

    internal func GatewayBehaviorId(id string) string {
        let variant = id.IndexOf(':')
        let withoutVariant = if variant < 0 { id } else { id.Substring(0, variant) }
        return withoutVariant.Substring(withoutVariant.IndexOf('/') + 1)
    }

    internal func ProviderBehaviorId(id string, providerType string?) string -> switch providerType {
        case ProviderType.OpenRouter: GatewayBehaviorId(id)
        case ProviderType.AnthropicVertex: id.Replace('@', '-')
        case ProviderType.AnthropicBedrock: BedrockBehaviorId(id)
        default: id
    }

    internal func ConfiguredBehaviorId(nativeId string, modelId string?, providerType string) string {
        if let configured = modelId {
            if FindExactOrAlias(configured) != nil { return configured }
        }
        return ProviderBehaviorId(modelId ?? nativeId, providerType)
    }

    private func BedrockBehaviorId(id string) string {
        let firstDot = id.IndexOf('.')
        let start = if id.StartsWith("anthropic.", StringComparison.Ordinal) { 0 }
                    else if firstDot > 0 && id.AsSpan(firstDot + 1).StartsWith("anthropic.", StringComparison.Ordinal) {
                        firstDot + 1
                    } else { return id }
        let model = id.Substring(start + "anthropic.".Length)
        let version = model.LastIndexOf("-v", StringComparison.Ordinal)
        if version <= 0 { return model }
        let suffix = model.AsSpan(version + 2)
        let colon = suffix.IndexOf(':')
        let revision = if colon < 0 { suffix } else { suffix.Slice(0, colon) }
        return if Digits(revision) && (colon < 0 || Digits(suffix.Slice(colon + 1))) {
            model.Substring(0, version)
        } else { model }
    }

    private func Digits(value ReadOnlySpan[char]) bool {
        if value.IsEmpty { return false }
        for ch in value {
            if ch < '0' || ch > '9' { return false }
        }
        return true
    }
}

internal shared class ModelCatalogRules {
    internal func HostedVendor(providerType string, baseUrl Uri?) CatalogVendor -> switch providerType {
        case ProviderType.Azure: CatalogVendor.OpenAI
        case ProviderType.OpenAi when baseUrl?.Host == "api.openai.com": CatalogVendor.OpenAI
        case ProviderType.OpenAi when baseUrl?.Scheme == Uri.UriSchemeHttps && baseUrl?.Host == "api.x.ai": CatalogVendor.XAi
        case ProviderType.OpenAi when baseUrl?.Scheme == Uri.UriSchemeHttps &&
            baseUrl?.Host is ("api.moonshot.ai" or "api.moonshot.cn"): CatalogVendor.MoonshotAi
        case ProviderType.Anthropic or ProviderType.AnthropicBedrock or ProviderType.AnthropicVertex: CatalogVendor.Anthropic
        case ProviderType.Google or ProviderType.GoogleVertex: CatalogVendor.Google
        default: CatalogVendor.Unknown
    }

    internal func GptGeneration(id string) int32 {
        if !id.StartsWith("gpt-", StringComparison.Ordinal) { return 0 }
        var end = 4
        while end < id.Length && id[end] >= '0' && id[end] <= '9' { end++ }
        return if int32.TryParse(id.AsSpan(4, end - 4), NumberStyles.None, CultureInfo.InvariantCulture, out let generation) {
            generation
        } else { 0 }
    }

    internal func Limits(id string, line CatalogVendor, prompt int32?, context int32?, output int32?) CatalogLimits {
        if line is (CatalogVendor.Anthropic or CatalogVendor.OpenAI or CatalogVendor.Google) &&
            id is not ("gpt-oss-20b" or "gpt-oss-120b") {
            if prompt != nil { throw InvalidDataException("Unexpected prompt override for $id.") }
            if let window = context, let cap = output {
                if window <= cap { throw InvalidDataException("Invalid context and output limits for $id.") }
                return CatalogLimits(window - cap, window, cap)
            }
        }
        return CatalogLimits(prompt, context, output)
    }

    internal func Tier(id string, line CatalogVendor, lifecycle CatalogLifecycle?) string? {
        if lifecycle?.Status == CatalogLifecycleStatus.Retired ||
            id is "chat-latest" or "gpt-oss-20b" or "gpt-oss-120b" {
            return nil
        }
        return switch line {
            case CatalogVendor.Anthropic:
                if id.StartsWith("claude-haiku-", StringComparison.Ordinal) { ModelTier.Small }
                else if id.StartsWith("claude-sonnet-", StringComparison.Ordinal) { ModelTier.Standard }
                else { ModelTier.Frontier }
            case CatalogVendor.OpenAI:
                if EndsWith(id, "-nano", "-mini", "-luna") { ModelTier.Small }
                else if EndsWith(id, "-sol", "-astra") || id.StartsWith("o", StringComparison.Ordinal) { ModelTier.Frontier }
                else { ModelTier.Standard }
            case CatalogVendor.Google:
                if id.EndsWith("-flash-lite", StringComparison.Ordinal) { ModelTier.Small }
                else if id.Contains("-flash", StringComparison.Ordinal) || id == "gemini-4-hydrogen" { ModelTier.Standard }
                else { ModelTier.Frontier }
            default:
                switch id {
                    case "qwen3-coder-480b-a35b-instruct": ModelTier.Standard
                    case "qwen3-coder-30b-a3b-instruct" or "qwen3.8-27b" or "gemma-4-26b-a4b-it" or "gemma-4-31b-it": ModelTier.Small
                    default: nil
                }
        }
    }

    private func EndsWith(id string, suffixes ...string) bool {
        for suffix in suffixes {
            if id.EndsWith(suffix, StringComparison.Ordinal) { return true }
        }
        return false
    }
}
