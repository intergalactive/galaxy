package Galaxy.Base.Tests

import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Text.Json
import Xunit

public class ModelPolicyTests {
    private let policies ModelPolicyCatalog = ModelPolicyCatalog.BuiltIn
    private let catalog ModelCatalog = ModelCatalog.BuiltIn

    @Fact
    public func ResolvedProfilesAndToolVariantsMatchGolden() {
        let expected = Cases("profile")
        Assert.Equal(expected.Keys.Order(), policies.ProfileIds.Order())
        for id, cells in expected {
            let policy = policies.ResolveProfile(id)
            Assert.Equal(id, policy.Profile)
            Assert.Equal(cells[2], policy.SystemMessageProfile)
            Assert.Equal(cells[3], policy.Efforts.Code)
            Assert.Equal(Optional(cells[4]), policy.ReasoningPickerType)
            Assert.False(policy.ShowReasoningHeaders)
            Assert.Equal(ModelToolVariant(cells[5], cells[6]), policies.ToolVariantFor(policy))
            AssertOptions(Bag(cells[7]), policy.Supports)
            AssertOptions(Bag(cells[8]), policy.ClientOptions)
            AssertOptions(Bag(cells[9]), policy.ToolConfigOverrides)
        }
    }

    @Fact
    public func ExactRowsMatchPolicySnapshots() {
        let rows = Cases("row")
        let profiles = Cases("profile")
        let overlays = Cases("overlay")
        let caps = Cases("cap")
        Assert.Equal(rows.Keys.Order(), policies.Rows.Keys.Order())
        for id, cells in rows {
            let row = policies.Rows[id]
            Assert.Equal(cells[2], row.Profile)
            Assert.Equal(Optional(cells[3]), row.LegacyProfile)
            Assert.Equal(Optional(cells[4]), row.SystemMessageOverride)
            Assert.Equal(cells[5], row.Slot.ToString())
            Assert.Equal(Optional(cells[6]), row.Advisor)
            Assert.Equal(Optional(cells[7]), row.RefusalFallbackOff)
            Assert.Equal(Optional(cells[8]), row.RefusalFallbackOn)
            Assert.Equal(Optional(cells[11]), row.TuningSource)
            let updates = policies.UpdatesFor(id)
            Assert.Equal(cells[9], Encoding(updates.Reasoning))
            Assert.Equal(cells[10], Encoding(updates.Tools))

            let policy = policies.Build(id)
            let profile = profiles[cells[2]]
            Assert.Equal(cells[2], policy.Profile)
            Assert.Equal(Optional(cells[4]) ?? profile[2], policy.SystemMessageProfile)
            let effort = catalog.Rows[id].Efforts
            Assert.Equal(if effort.Kind == CatalogEffortKind.Vendor { profile[3] } else { effort.Code }, policy.Efforts.Code)
            Assert.Equal(Optional(profile[4]), policy.ReasoningPickerType)
            let supports = Bag(profile[7])
            let options = Bag(profile[8])
            var headers = false
            if overlays.TryGetValue(id, out let overlay) {
                Patch(supports, overlay[2])
                Patch(options, overlay[3])
                headers = overlay[4] == "true"
            }
            if caps.TryGetValue(id, out let cap) && cap[2] != "-" {
                options["maxOutputTokens"] = JsonElement.Parse(cap[2])
            }
            if let fallback = Optional(cells[7]) {
                options["refusalFallbackModel"] = JsonElement.Parse("\"$fallback\"")
            }
            Assert.Equal(headers, policy.ShowReasoningHeaders)
            AssertOptions(supports, policy.Supports)
            AssertOptions(options, policy.ClientOptions)
            AssertOptions(Bag(profile[9]), policy.ToolConfigOverrides)
        }
    }

    @Fact
    public func ClaudeOutputCapsMatchGolden() {
        for id, cells in Cases("cap") {
            let policy = policies.Build(id)
            let cap = policies.UnclampedOutputCap(id, policy)
            Assert.Equal(cells[2], cap?.ToString(CultureInfo.InvariantCulture) ?? "-")
        }
        let vendor = policies.Build("claude-default")
        let sonnet = policies.Build("claude-sonnet-5.5")
        Assert.Equal(sonnet.Profile, vendor.Profile)
        Assert.Equal(sonnet.SystemMessageProfile, vendor.SystemMessageProfile)
        Assert.Equal(sonnet.Efforts, vendor.Efforts)
        AssertOptions(sonnet.Supports, vendor.Supports)
        AssertOptions(sonnet.ToolConfigOverrides, vendor.ToolConfigOverrides)
        Assert.Null(vendor.RefusalFallbackModel)
        Assert.Equal(48000, vendor.MaxOutputTokens)
    }

    @Theory
    @InlineData("claude-sonnet-5-5-custom", 64000)
    @InlineData("claude-sonnet-5-20261130", 64000)
    @InlineData("claude-sonnet-5-fast", nil)
    @InlineData("claude-opus-5-5-20261130", 48000)
    @InlineData("claude-opus-5-5-fast", nil)
    @InlineData("claude-opus-5-20261130", 40000)
    @InlineData("claude-opus-5-2026113x", nil)
    @InlineData("claude-fable-5-2-20261130", 48000)
    @InlineData("claude-haiku-5-5-custom", 128000)
    @InlineData("claude-sonnet-4-5-20250929", 48000)
    public func ClaudeCapRulesMatchOnlyEligibleSpellings(id string, expected int32?) {
        Assert.Equal(expected, policies.Build(id).MaxOutputTokens)
    }

    shared {
        public func OverlayCases() IEnumerable[[]object] ->
            Cases("overlay").Select(pair -> []object{pair.Key, pair.Value[2], pair.Value[3], bool.Parse(pair.Value[4])})

        private func Cases(kind string) Dictionary[string, []string] {
            let result = Dictionary[string, []string](StringComparer.Ordinal)
            for line in File.ReadLines(Path.Combine(AppContext.BaseDirectory, "model-policy.golden.txt")) {
                if !line.StartsWith(kind + "|", StringComparison.Ordinal) { continue }
                let cells = line.Split('|')
                for id in cells[1].Split(',') { result.Add(id, cells) }
            }
            return result
        }
    }

    @Theory
    @MemberData("OverlayCases")
    public func OverlayKeysApplyTheirOwnChanges(id string, supports string, options string, headers bool) {
        let policy = policies.Build(id)
        for key, value in Bag(supports) { Assert.True(JsonElement.DeepEquals(value, policy.Supports[key]), key) }
        for key, value in Bag(options) { Assert.True(JsonElement.DeepEquals(value, policy.ClientOptions[key]), key) }
        Assert.Equal(headers, policy.ShowReasoningHeaders)
    }

    @Fact
    public func NativeAdvisorRanksAndExactOnlyUpdatesMatchGolden() {
        let ranks = Cases("rank")
        Assert.Equal(ranks.Keys.Order(), policies.NativeAdvisorRanks.Keys.Order())
        for id, cells in ranks {
            Assert.Equal(int32.Parse(cells[2], CultureInfo.InvariantCulture), policies.NativeAdvisorRanks[id])
        }
        Assert.Equal(Cases("overlay").Keys.Order(), policies.OverlayKeys.Order())
        let none = ModelUpdates(ModelUpdateEncoding.None, ModelUpdateEncoding.None)
        Assert.Equal(none, policies.UpdatesFor("gpt-6.3-sol"))
        Assert.Equal(none, policies.UpdatesFor("claude-sonnet-5-5"))
        Assert.Equal(none, policies.UpdatesFor("claude-default"))
        Assert.NotEqual(none, policies.UpdatesFor("gpt-6.2-sol"))
    }

    @Fact
    public func RefusalFallbackIsOmittedOnlyWhenTheFlagIsOn() {
        let overrides = Dictionary[string, bool]() { [ModelPolicyCatalog.RefusalFallbackFlag] = true }
        let gates = FeatureFlagResolver.ResolveProviderGates(nil)
        let defaults = FeatureFlagResolver.ResolveSession(gates, false, nil, nil, nil).Snapshot()
        let forced = FeatureFlagResolver.ResolveSession(gates, false, nil, nil, overrides).Snapshot()
        Assert.Equal("claude-opus-4.8", policies.Build("claude-mythos-5.1", defaults).RefusalFallbackModel)
        Assert.Null(policies.Build("claude-mythos-5.1", forced).RefusalFallbackModel)
        Assert.Equal("claude-sonnet-5", policies.Build("claude-sonnet-5-5", defaults).RefusalFallbackModel)
        Assert.Null(policies.Build("claude-sonnet-5.5", forced).RefusalFallbackModel)
    }

    @Fact
    public func NonSlotExactRowsAndExplicitTuningCopiesBuildIndependentlyOfLookupFallback() {
        let mythos = policies.Build("claude-mythos-5.1")
        Assert.Equal("claude-opus48", mythos.SystemMessageProfile)
        Assert.Equal(32000, mythos.MaxOutputTokens)
        Assert.Equal("default", policies.Build("gpt-5.4-nano").Profile)
        Assert.Equal(policies.Build("gpt-6.1-sol"), policies.Build("gpt-6.2-sol"))
        let neon = policies.Build("gemini-4-neon")
        let carbon = policies.Build("gemini-4-carbon")
        Assert.Equal(carbon with { Efforts = neon.Efforts }, neon)
        Assert.NotEqual(carbon.Efforts, neon.Efforts)
    }

    @Theory
    @InlineData("gpt-5.6-luna-utility", false, "gpt56", "gpt56")
    @InlineData("gpt-4-0613", false, "gpt-legacy-text", "default")
    @InlineData("gpt-6.3-sol", false, "gpt56", "gpt6")
    @InlineData("unknown", false, "default", "default")
    @InlineData("gpt-oss:latest", true, "local", "default")
    @InlineData("claude-sonnet-5-5", true, "local", "claude-sonnet-5.5")
    @InlineData("claude-opus-4-1-20261130", false, "default", "default")
    public func MissingRowsFollowProfilePrecedence(id string, offVendor bool, profile string, message string) {
        let policy = policies.Build(id, offVendor: offVendor)
        Assert.Equal(profile, policy.Profile)
        Assert.Equal(message, policy.SystemMessageProfile)
    }

    @Fact
    public func InheritanceReplacesNestedOptionValuesAndFixedRowsClearEfforts() {
        using let modelText = StreamReader(typeof(ModelCatalog).Assembly.GetManifestResourceStream("Galaxy.Providers.model-catalog")!!)
        let rows = modelText.ReadToEnd().Replace("row|OpenAI|gpt-5|-|400000|128000|yes|-|mLMH|-|-",
                                                  "row|OpenAI|gpt-5|-|400000|128000|yes|-|(fixed)|-|-")
        using let modelReader = StringReader(rows)
        using let policyText = StreamReader(typeof(ModelPolicyCatalog).Assembly.GetManifestResourceStream("Galaxy.Providers.model-policy")!!)
        using let policyReader = StringReader(policyText.ReadToEnd() +
            "\nprofile|test|codex|test|-|-|{}|{\"responsesTextConfig\":{\"other\":true}}|{\"grepToolName\":\"grep\"}\n")
        let testCatalog = ModelPolicyReader.Read(policyReader, ModelCatalogReader.Read(modelReader))
        let child = testCatalog.ResolveProfile("test")
        Assert.Equal("{\"other\":true}", child.ClientOptions["responsesTextConfig"].GetRawText())
        Assert.Equal(ModelToolVariant("apply-patch", "grep"), testCatalog.ToolVariantFor(child))
        Assert.Empty(testCatalog.Build("gpt-5").Efforts.Levels)
    }

    private func AssertOptions(expected IReadOnlyDictionary[string, JsonElement], actual IReadOnlyDictionary[string, JsonElement]) {
        Assert.Equal(expected.Keys.Order(), actual.Keys.Order())
        for key, value in expected { Assert.True(JsonElement.DeepEquals(value, actual[key]), key) }
    }

    private func Patch(target Dictionary[string, JsonElement], json string) {
        for key, value in Bag(json) { target[key] = value }
    }

    private func Bag(json string) Dictionary[string, JsonElement] ->
        JsonElement.Parse(json).EnumerateObject().ToDictionary(item -> item.Name, item -> item.Value, StringComparer.Ordinal)

    private func Optional(value string) string? -> if value == "-" { nil } else { value }

    private func Encoding(value ModelUpdateEncoding) string -> switch value {
        case ModelUpdateEncoding.Anthropic: "A"
        case ModelUpdateEncoding.Responses: "O"
        default: "-"
    }
}
