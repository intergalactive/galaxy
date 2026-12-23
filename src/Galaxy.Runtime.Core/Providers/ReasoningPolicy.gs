package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Immutable
import System.Text.Json

internal enum ReasoningSummary { None, Concise, Detailed }
internal enum ReasoningVerbosity { Low, Medium, High }

internal data class ModelReasoningPolicy(
    AllowedEfforts ImmutableArray[CatalogEffort], AgentDefault CatalogEffort?, CliDefault CatalogEffort?,
    UnrestrictedCliDefault CatalogEffort, ShowSummariesByDefault bool, Anthropic AnthropicThinkingPolicy) {
    internal prop SupportsEffort bool -> !AllowedEfforts.IsEmpty

    internal func ResolveEffort(requested CatalogEffort?) CatalogEffort? ->
        if let effort = requested { ReasoningPolicy.Clamp(effort, AllowedEfforts) } else { AgentDefault }

    internal func DefaultForCli(supportedOnly bool) CatalogEffort? ->
        if SupportsEffort || supportedOnly { CliDefault } else { UnrestrictedCliDefault }

    internal func ResolveSummary(requested ReasoningSummary?) ReasoningSummary -> requested ?? ReasoningSummary.Detailed

    internal func ShowSummaries(requested ReasoningSummary?) bool ->
        if let summary = requested { summary != ReasoningSummary.None } else { ShowSummariesByDefault }
}

internal shared class ReasoningPolicy {
    private let orderedEfforts []CatalogEffort = Enum.GetValues[CatalogEffort]()

    internal func ParseEffort(value string?) CatalogEffort? -> switch value {
        case "none": CatalogEffort.None
        case "minimal": CatalogEffort.Minimal
        case "low": CatalogEffort.Low
        case "medium": CatalogEffort.Medium
        case "high": CatalogEffort.High
        case "xhigh": CatalogEffort.XHigh
        case "max": CatalogEffort.Max
        default: nil
    }

    internal func Names(efforts ImmutableArray[CatalogEffort]) ImmutableArray[string] {
        if efforts.IsDefaultOrEmpty { return default(ImmutableArray[string]) }
        let names = ImmutableArray.CreateBuilder[string](efforts.Length)
        for effort in efforts { names.Add(effort.ToString().ToLowerInvariant()) }
        return names.ToImmutable()
    }

    internal func Allowed(staticEfforts CatalogEffortSet, local bool, declared JsonElement) ImmutableArray[CatalogEffort] {
        if staticEfforts.Kind == CatalogEffortKind.Fixed { return ImmutableArray[CatalogEffort].Empty }
        let hasDeclaration = declared.ValueKind == JsonValueKind.Array && declared.GetArrayLength() > 0
        if !hasDeclaration {
            return if local { ImmutableArray[CatalogEffort].Empty } else { staticEfforts.Levels }
        }
        let supported = ImmutableHashSet.CreateBuilder[CatalogEffort]()
        for value in declared.EnumerateArray() {
            if value.ValueKind != JsonValueKind.String { continue }
            if let effort = ParseEffort(value.GetString()) { supported.Add(effort) }
        }
        let result = ImmutableArray.CreateBuilder[CatalogEffort]()
        for effort in orderedEfforts {
            if supported.Contains(effort) && (local || staticEfforts.Levels.Contains(effort)) { result.Add(effort) }
        }
        return result.ToImmutable()
    }

    internal func Clamp(requested CatalogEffort, allowed ImmutableArray[CatalogEffort]) CatalogEffort? {
        var below CatalogEffort? = nil
        for effort in allowed {
            if effort == requested { return effort }
            if effort == CatalogEffort.None { continue }
            if int32(effort) > int32(requested) { return below ?? effort }
            below = effort
        }
        return below
    }

    internal func ConfiguredDefault(configured CatalogEffort?, localLevels ImmutableArray[CatalogEffort]) CatalogEffort {
        if configured == CatalogEffort.None {
            for effort in localLevels {
                if effort != CatalogEffort.None { return effort }
            }
        } else if let value = configured { return value }
        return CatalogEffort.Medium
    }

    internal func Capability(capabilities JsonElement, name string) JsonElement ->
        if capabilities.ValueKind == JsonValueKind.Object && capabilities.TryGetProperty("supports", out let supports) &&
            supports.ValueKind == JsonValueKind.Object && supports.TryGetProperty(name, out let value) { value }
        else { default(JsonElement) }

    internal func Resolve(policy ModelPolicy, exact CatalogRow?, matched CatalogRow?, family CatalogRow?,
                          declared JsonElement, anthropic AnthropicThinkingPolicy, inheritedFamily bool = false) ModelReasoningPolicy {
        let local = policy.Profile == "local"
        let staticEfforts = if matched?.Efforts.Kind == CatalogEffortKind.Fixed { matched!!.Efforts } else { policy.Efforts }
        let allowed = Allowed(staticEfforts, local, Capability(declared, "reasoning_effort"))
        let defaults = if local { allowed } else { staticEfforts.Levels }
        let agent = ConfiguredDefault(matched?.AgentDefault, defaults)
        let familyDefault = if allowed.IsEmpty || inheritedFamily { family?.CliDefault } else { nil }
        let cli = ConfiguredDefault(exact?.CliDefault ?? familyDefault ?? matched?.CliDefault, defaults)
        let visible = (policy.ClientOptions.TryGetValue("thinkingMode", out let mode) && mode.ValueKind == JsonValueKind.True) ||
            (policy.ClientOptions.TryGetValue("defaultReasoningSummary", out let summary) &&
             summary.ValueKind == JsonValueKind.String && !summary.ValueEquals("none"))
        return ModelReasoningPolicy(allowed, Clamp(agent, allowed), Clamp(cli, allowed), cli, visible, anthropic)
    }
}
