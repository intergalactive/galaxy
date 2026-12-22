package Galaxy.Base.Tests

import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import Xunit

public class ReasoningPolicyTests {
    private let catalog ModelCatalog = ModelCatalog.BuiltIn
    private let policies ModelPolicyCatalog = ModelPolicyCatalog.BuiltIn

    @Theory
    @InlineData("nLMH", "minimal", "low")
    @InlineData("LMH", "xhigh", "high")
    @InlineData("LHM", "max", "max")
    @InlineData("LHM", "medium", "low")
    @InlineData("LHM", "none", "low")
    @InlineData("nLMH", "none", "none")
    @InlineData("(none)", "high", nil)
    public func EffortClampUsesOrderedNonNoneFallback(set string, requested string, expected string?) {
        Assert.Equal(ReasoningPolicy.ParseEffort(expected),
            ReasoningPolicy.Clamp(ReasoningPolicy.ParseEffort(requested) ?? throw Xunit.Sdk.XunitException(requested),
                catalog.EffortSets[set].Levels))
    }

    @Theory
    @InlineData("LMH", false, "[\"low\",\"high\"]", "Low,High")
    @InlineData("nLMH", false, "[\"high\",\"none\",\"low\",\"none\",\"max\"]", "None,Low,High")
    @InlineData("LMH", false, "[\"none\"]", "")
    @InlineData("LMH", false, "[]", "Low,Medium,High")
    @InlineData("LMH", true, "[\"max\",\"none\",\"unknown\"]", "None,Max")
    @InlineData("LMH", true, "null", "")
    @InlineData("(fixed)", true, "[\"low\"]", "")
    public func AllowedEffortsReconcileDeclarations(set string, local bool, declared string, expected string) {
        let actual = ReasoningPolicy.Allowed(catalog.EffortSets[set], local, JsonElement.Parse(declared))
        Assert.Equal(expected, string.Join(",", actual))
    }

    @Fact
    public func CliDefaultsCoverEverySupportedModel() {
        let noEffort = (" chat-latest claude-haiku-4.5 kimi-k2.7-code qwen3-coder-30b-a3b-instruct " +
            "qwen3-coder-480b-a35b-instruct qwen3.8-27b qwen4-35b-a3b gemma-4-26b-a4b-it gemma-4-31b-it " +
            "llama-3.3-70b-instruct muse-wonder-1.0 muse-ember-1.1 meta/muse-glimmer-1.5 mistral-large-4-0 ").Split(' ')
        for id in catalog.Lists[CatalogList.Supported] {
            let expected CatalogEffort? = if noEffort.Contains(id) { nil } else {
                switch id {
                    case "grok-4.7" or "kimi-k3" or "deepseek-flash" or "deepseek-v4-pro": CatalogEffort.High
                    case "gemini-3.5-flash-lite": CatalogEffort.Minimal
                    case "qwen4-max" or "kimi-k3.1-pro": CatalogEffort.Low
                    default: CatalogEffort.Medium
                }
            }
            let result = policies.Resolve(id, ProviderType.OpenAi, CatalogVendor.OpenAI).Reasoning
            Assert.True(result.DefaultForCli(true) == expected, "$id: expected $expected, got ${result.CliDefault}")
        }
    }

    @Fact
    public func ReasoningDefaultsDistinguishExplicitNoneFromDefaultAndUseFamilyBeforeLookup() {
        let row = catalog.Rows["gpt-5.2"] with { AgentDefault = CatalogEffort.None, CliDefault = CatalogEffort.None }
        let policy = policies.Resolve("gpt-5.2", ProviderType.OpenAi, CatalogVendor.OpenAI)
        let reasoning ModelReasoningPolicy = ReasoningPolicy.Resolve(policy.Policy, row, row, nil,
            default(JsonElement), policy.Reasoning.Anthropic)
        Assert.Equal[CatalogEffort?](CatalogEffort.Low, reasoning.AgentDefault)
        Assert.Equal[CatalogEffort?](CatalogEffort.Low, reasoning.DefaultForCli(true))
        Assert.Contains(CatalogEffort.None, reasoning.AllowedEfforts)
        let declared = JsonElement.Parse("{\"supports\":{\"reasoning_effort\":[\"none\",\"high\"]}}")
        let clamped ModelReasoningPolicy = ReasoningPolicy.Resolve(policy.Policy, row, row, nil, declared, policy.Reasoning.Anthropic)
        Assert.Equal[CatalogEffort?](CatalogEffort.High, clamped.AgentDefault)
        Assert.Equal[CatalogEffort?](CatalogEffort.High, clamped.CliDefault)
        let family = policies.Resolve("grok-4.8", ProviderType.OpenAi, CatalogVendor.OpenAI,
            "gemini-3.5-flash-lite", declaredCapabilities: JsonElement.Parse("{\"supports\":{\"reasoning_effort\":[\"minimal\"]}}")).Reasoning
        Assert.False(family.SupportsEffort)
        Assert.Null(family.DefaultForCli(true))
        Assert.Equal[CatalogEffort?](CatalogEffort.Minimal, family.DefaultForCli(false))
        Assert.Null(family.AgentDefault)
        let lookup = policies.Resolve("grok-4.8", ProviderType.OpenAi, CatalogVendor.OpenAI, "gemini-3.5-flash-lite").Reasoning
        Assert.Equal[CatalogEffort?](CatalogEffort.High, lookup.DefaultForCli(true))
        let inherited = policies.Resolve("fixture", ProviderType.OpenAi, CatalogVendor.OpenAI, "grok-4.7").Reasoning
        Assert.Equal[CatalogEffort?](CatalogEffort.High, inherited.DefaultForCli(true))
        let fixedRow = row with { Efforts = catalog.EffortSets["(fixed)"] }
        let fixedPolicy ModelReasoningPolicy = ReasoningPolicy.Resolve(policy.Policy, fixedRow, fixedRow, nil,
            declared, policy.Reasoning.Anthropic)
        Assert.False(fixedPolicy.SupportsEffort)
        Assert.Null(fixedPolicy.AgentDefault)
    }

    @Theory
    @InlineData("gpt-5.2", true)
    @InlineData("claude-haiku-4.5", true)
    @InlineData("chat-latest", false)
    public func SummaryWireDefaultAndVisibilityAreIndependent(id string, visible bool) {
        let result = policies.Resolve(id, ProviderType.OpenAi, CatalogVendor.OpenAI).Reasoning
        let unset ReasoningSummary? = nil
        let concise ReasoningSummary? = ReasoningSummary.Concise
        let detailed ReasoningSummary? = ReasoningSummary.Detailed
        let hidden ReasoningSummary? = ReasoningSummary.None
        Assert.Equal(ReasoningSummary.Detailed, result.ResolveSummary(unset))
        Assert.Equal(ReasoningSummary.Concise, result.ResolveSummary(concise))
        Assert.Equal(visible, result.ShowSummaries(unset))
        Assert.False(result.ShowSummaries(hidden))
        Assert.True(result.ShowSummaries(concise))
        Assert.True(result.ShowSummaries(detailed))
    }

    @Theory
    @InlineData("gpt-5.2", "Unsupported", "Optional", "Unsupported")
    @InlineData("claude-opus-5.5", "AdaptiveOnly", "AdaptiveOnly", "Unsupported")
    @InlineData("claude-sonnet-5-6", "AdaptiveOnly", "AdaptiveOnly", "Unsupported")
    @InlineData("claude-haiku-5-5", "Required", "Required", "Unsupported")
    @InlineData("claude-haiku-5.5-fast", "Unsupported", "Optional", "Unsupported")
    @InlineData("claude-haiku-4.5", "Unsupported", "Optional", "Unsupported")
    @InlineData("claude-opus-4-7", "Required", "Required", "Unsupported")
    @InlineData("claude-sonnet-6", "Required", "Required", "Unsupported")
    @InlineData("claude-sonnet-4-6", "Optional", "Optional", "Unsupported")
    @InlineData("claude-sonnet-4.5", "Unsupported", "Optional", "Unsupported")
    @InlineData("claude-fable-5", "AdaptiveOnly", "AdaptiveOnly", "Unsupported")
    @InlineData("claude-other-3", "Optional", "Optional", "Unsupported")
    public func AdaptiveFallbackAndDeclarations(id string, absent string, yes string, no string) {
        for (declaration, expected) in [](string, string){("null", absent), ("true", yes), ("false", no),
            ("\"unsupported\"", "Unsupported"), ("\"optional\"", "Optional"), ("\"required\"", "Required"),
            ("\"adaptive_only\"", "AdaptiveOnly")} {
            let caps = JsonElement.Parse("{\"supports\":{\"adaptive_thinking\":" + declaration + "}}")
            let thinking = policies.Resolve(id, ProviderType.Anthropic, CatalogVendor.Anthropic, declaredCapabilities: caps).Reasoning.Anthropic
            Assert.Equal(expected, thinking.Adaptive.ToString())
        }
    }

    @Theory
    @InlineData("claude-fable-5", false, true, nil, false)
    @InlineData("claude-fable-5-1", true, true, "high", false)
    @InlineData("claude-fable-5.2", true, true, "high", false)
    @InlineData("claude-opus-5", false, false, "high", false)
    @InlineData("claude-opus-5-5", true, true, "medium", false)
    @InlineData("claude-opus-5.6", true, true, "medium", false)
    @InlineData("claude-sonnet-5.5", true, true, "high", false)
    @InlineData("claude-sonnet-5-6", true, true, "high", false)
    @InlineData("claude-sonnet-5.7", true, false, nil, false)
    @InlineData("claude-haiku-5-5", true, false, "medium", false)
    @InlineData("claude-haiku-4-5", false, false, nil, true)
    public func ClaudeThinkingPolicyTracksIndependentModelLists(id string, binding bool, progress bool,
                                                               native string?, preserve bool) {
        let flags = FeatureFlagSnapshot(ImmutableDictionary[string, bool].Empty.Add("THINKING_DISPLAY_UPDATES", true))
        let off = policies.Resolve(id, ProviderType.Anthropic, CatalogVendor.Anthropic).Reasoning.Anthropic
        let enabled = policies.Resolve(id, ProviderType.Anthropic, CatalogVendor.Anthropic, flags: flags).Reasoning.Anthropic
        Assert.False(off.DisplayUpdates)
        Assert.Equal(progress, enabled.DisplayUpdates)
        Assert.Equal(progress, enabled.IsInterruption("This part of the response was interrupted before it finished."))
        Assert.False(enabled.IsInterruption("This part of the response was interrupted before it finished. "))
        Assert.Equal(binding, enabled.UseBlockBinding("adaptive", false))
        Assert.False(enabled.UseBlockBinding("adaptive", true))
        Assert.False(enabled.UseBlockBinding("disabled", false))
        Assert.False(enabled.UseBlockBinding("between_tools", false))
        Assert.Equal(ReasoningPolicy.ParseEffort(native), enabled.NativeDefaultEffort)
        Assert.Equal(preserve, enabled.DropsPriorThinking)
        Assert.Equal(preserve, enabled.PreservesThinkingOnTruncation)
    }
}
