package Galaxy.Base.Tests

import Galaxy.Base.Ids
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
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
    @InlineData("claude-opus-5-5", 48000)
    @InlineData("claude-opus-5-5-fast", nil)
    @InlineData("claude-opus-5-20261130", 40000)
    @InlineData("claude-opus-5-2026113x", nil)
    @InlineData("claude-fable-5-2-20261130", 48000)
    @InlineData("claude-haiku-5-5-custom", 128000)
    @InlineData("claude-sonnet-5-6-custom", 64000)
    @InlineData("claude-opus-5-6-20261222", 48000)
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
        Assert.Equal("claude-opus-4.8", policies.Build("claude-fable-5.1", defaults).RefusalFallbackModel)
        Assert.Null(policies.Build("claude-fable-5.1", forced).RefusalFallbackModel)
        Assert.Equal("claude-sonnet-5", policies.Build("claude-sonnet-5-5", defaults).RefusalFallbackModel)
        Assert.Null(policies.Build("claude-sonnet-5.5", forced).RefusalFallbackModel)
    }

    @Fact
    public func NonSlotExactRowsAndExplicitTuningCopiesBuildIndependentlyOfLookupFallback() {
        let openWeight = policies.Build("gpt-oss-20b")
        Assert.Equal("o-series-text", openWeight.Profile)
        Assert.False(openWeight.Supports["vision"].GetBoolean())
        Assert.Equal(policies.Build("gpt-6.1-sol"), policies.Build("gpt-6.2-sol"))
        Assert.Equal(policies.Build("gpt-6.2-astra"), policies.Build("gpt-6.3-astra"))
        let neon = policies.Build("gemini-4-neon")
        let carbon = policies.Build("gemini-4-carbon")
        Assert.Equal(carbon with { Efforts = neon.Efforts }, neon)
        Assert.NotEqual(carbon.Efforts, neon.Efforts)
    }

    @Theory
    @InlineData("gpt-5.6-luna-utility", false, "gpt56", "gpt56")
    @InlineData("openai/gpt-oss-20b", false, "o-series-text", "default")
    @InlineData("gpt-6.3-sol", false, "gpt56", "gpt6")
    @InlineData("unknown", false, "default", "default")
    @InlineData("gpt-oss:latest", true, "local", "default")
    @InlineData("claude-sonnet-5-5", true, "claude-default", "claude-sonnet-5.5")
    @InlineData("claude-opus-9-1-20261130", false, "default", "default")
    public func MissingRowsFollowProfilePrecedence(id string, offVendor bool, profile string, message string) {
        let policy = policies.Build(id, hostedVendor: if offVendor { CatalogVendor.Unknown } else { nil })
        Assert.Equal(profile, policy.Profile)
        Assert.Equal(message, policy.SystemMessageProfile)
    }

    @Theory
    @InlineData("claude-policyfixture-9-2-20251001", "claude-policyfixture-9.2")
    @InlineData("claude-policyfixture-legacy", "claude-policyfixture-9.2")
    @InlineData("gpt-9.3-fixture", "gpt-9.2-fixture")
    @InlineData("fixture:32b", "fixture-32b")
    public func LookupMatchesSupplyPolicyEvenWhenNotSlotKeys(id string, rowId string) {
        let fixture = ReadFixture(
            "row|Anthropic|claude-policyfixture-9.2|-|100|10|-|-|(none)|-|-\n" +
            "row|OpenAI|gpt-9.2-fixture|-|100|10|-|-|(none)|-|-\n" +
            "row|Unknown|fixture-32b|-|100|10|-|-|(none)|-|-\n" +
            "alias|claude-policyfixture-legacy|claude-policyfixture-9.2\n",
            "row|claude-policyfixture-9.2,gpt-9.2-fixture,fixture-32b|claude-effort|-|fixture-prompt|no|-|-|-|-|-\n" +
            "overlay|claude-policyfixture-9.2,gpt-9.2-fixture,fixture-32b|{\"parallel_tool_calls\":false}|{\"maxOutputTokens\":8192}|yes\n")
        let resolved = fixture.Resolve(id, "openai", CatalogVendor.Unknown, modelFamily: "gpt-6.1-sol")
        Assert.Equal("gpt-6.1-sol", resolved.Slot.Key)
        Assert.Equal("claude-effort", resolved.Policy.Profile)
        Assert.Equal("fixture-prompt", resolved.Policy.SystemMessageProfile)
        Assert.True(resolved.Policy.ShowReasoningHeaders)
        Assert.Equal(8192, resolved.Policy.MaxOutputTokens)
        Assert.Equal(fixture.Build(rowId).Efforts, resolved.Policy.Efforts)
    }

    @Fact
    public func InheritanceReplacesNestedOptionValuesAndEffortMarkersRemainDistinct() {
        let fixture = ReadFixture(
            "row|OpenAI|gpt-9-fixed-fixture|-|100|10|yes|-|(fixed)|-|-\n" +
            "row|OpenAI|gpt-9-vendor-fixture|-|100|10|yes|-|(from vendor)|-|-\n",
            "row|gpt-9-fixed-fixture,gpt-9-vendor-fixture|gpt5|-|-|yes|-|-|-|-|-\n" +
            "profile|test|codex|test|-|-|{}|{\"responsesTextConfig\":{\"other\":true}}|{\"grepToolName\":\"grep\"}\n")
        let child = fixture.ResolveProfile("test")
        Assert.Equal("{\"other\":true}", child.ClientOptions["responsesTextConfig"].GetRawText())
        Assert.Equal(ModelToolVariant("apply-patch", "grep"), fixture.ToolVariantFor(child))
        Assert.Empty(fixture.Build("gpt-9-fixed-fixture").Efforts.Levels)
        Assert.Equal("LMH", fixture.Build("gpt-9-vendor-fixture").Efforts.Code)
    }

    @Fact
    public func LegacyCapsAndOverlaysWorkOnSyntheticRows() {
        let fixture = ReadFixture(
            "row|Anthropic|claude-legacyfixture-9|-|128000|64000|no|-|(none)|-|-\n" +
            "row|Anthropic|claude-legacyfixture-9.1|-|128000|4096|no|-|(none)|-|-\n" +
            "row|OpenAI|gpt-9-overlay-fixture|-|100|10|yes|-|(none)|-|-\n" +
            "alias|claude-legacyfixture-9-20261222|claude-legacyfixture-9\n",
            "row|claude-legacyfixture-9,claude-legacyfixture-9.1|claude|claude|-|no|-|-|-|-|-\n" +
            "row|gpt-9-overlay-fixture|default|-|-|no|-|-|-|-|-\n" +
            "overlay|gpt-9-overlay-fixture|{\"parallel_tool_calls\":false}|{\"disableWebSocketResponses\":true}|yes\n")
        Assert.Equal(48000, fixture.Build("claude-legacyfixture-9-20261222").MaxOutputTokens)
        Assert.Equal(4096, fixture.Build("claude-legacyfixture-9.1").MaxOutputTokens)
        let overlay = fixture.Build("gpt-9-overlay-fixture")
        Assert.Equal("default", overlay.Profile)
        Assert.False(overlay.Supports["parallel_tool_calls"].GetBoolean())
        Assert.True(overlay.ClientOptions["disableWebSocketResponses"].GetBoolean())
        Assert.True(overlay.ShowReasoningHeaders)
    }

    @Theory
    @InlineData("gpt-7", "openai", "api.openai.com", nil, "VendorDefault", nil, "gpt56")
    @InlineData("gpt-7", "openai", "localhost", nil, "Local", nil, "local")
    @InlineData("gpt-7", "openai", "localhost", "gpt-6.1-sol", "ModelEntry", "gpt-6.1-sol", "gpt56")
    @InlineData("gpt-7", "openai", "localhost", "not-a-slot", "Local", nil, "local")
    @InlineData("gpt-6.1-sol", "openai", "localhost", "kimi-k3", "ModelEntry", "gpt-6.1-sol", "gpt56")
    @InlineData("gpt-6.3-sol", "openai", "localhost", "kimi-k3", "ModelEntry", "kimi-k3", "gpt56")
    @InlineData("gpt-6.3-sol", "openai", "localhost", nil, "ModelEntry", "gpt-6.2-sol", "gpt56")
    @InlineData("claude-opus-5-5", "anthropic", nil, nil, "ModelEntry", "claude-opus-5.5", "claude-default")
    @InlineData("claude-opus-5-5", "anthropic", nil, "gpt-6.1-sol", "ModelEntry", "gpt-6.1-sol", "claude-default")
    @InlineData("mystery", "anthropic", nil, nil, "Default", nil, "default")
    @InlineData("gpt-7", "anthropic", nil, nil, "Local", nil, "local")
    @InlineData("gpt-7", "local_model", nil, nil, "Local", nil, "local")
    @InlineData("gpt-7", "azure", nil, nil, "VendorDefault", nil, "gpt56")
    @InlineData("gemini-9", "google-vertex", nil, nil, "VendorDefault", nil, "gemini")
    @InlineData("claude-mystery", "anthropic-bedrock", nil, nil, "VendorDefault", nil, "claude-default")
    public func ConfigurationSlotsFollowPrecedence(id string, provider string, host string?, family string?,
                                                  kind string, key string?, profile string) {
        let resolved = policies.Resolve(id, provider, HostedVendor(provider, host), family)
        Assert.Equal(kind, resolved.Slot.Kind.ToString())
        Assert.Equal(key, resolved.Slot.Key)
        Assert.Equal(profile, resolved.Policy.Profile)
        if id == "claude-opus-5-5" {
            Assert.Equal("claude-opus48", resolved.Policy.SystemMessageProfile)
            Assert.Equal(48000, resolved.Policy.MaxOutputTokens)
        }
        if id == "gpt-7" && kind == "VendorDefault" {
            Assert.Equal(CatalogVendor.OpenAI, resolved.Slot.Vendor)
            Assert.Equal("gpt6", resolved.Policy.SystemMessageProfile)
        }
    }

    @Fact
    public func GatewayFallbackUsesTheBehaviorIdOrReportedVendor() {
        let behavior = catalog.GatewayBehaviorId("x-ai/grok-9:fast")
        let router = policies.Resolve(behavior, "openrouter", CatalogVendor.Unknown)
        Assert.Equal(ConfigurationSlot(ConfigurationSlotKind.VendorDefault, Vendor: CatalogVendor.XAi), router.Slot)
        Assert.Equal("grok", router.Policy.Profile)
        let copilot = policies.Resolve("gpt-7", "github-copilot", CatalogVendor.Unknown, reportedVendor: CatalogVendor.Anthropic)
        Assert.Equal(ConfigurationSlot(ConfigurationSlotKind.VendorDefault, Vendor: CatalogVendor.Anthropic), copilot.Slot)
        Assert.Equal(48000, copilot.Policy.MaxOutputTokens)
        let fixture = ReadFixture(
            "row|Unknown|kimi-fixture|-|100|10|no|-|(none)|-|-\n",
            "row|kimi-fixture|kimi|-|-|no|-|-|-|-|-\n")
        let moonshot = fixture.Resolve("kimi-fixture", "openrouter", CatalogVendor.Unknown)
        Assert.Equal(ConfigurationSlot(ConfigurationSlotKind.VendorDefault, Vendor: CatalogVendor.MoonshotAi), moonshot.Slot)
        Assert.Equal(ToolCallIdStyle.FunctionIndexed, moonshot.Capabilities.ToolCallIds)
    }

    @Fact
    public func LegacyClaudeIdentityWinsBeforeConfiguredFamily() {
        let fixture = ReadFixture(
            "row|Anthropic|claude-fixture-9.2|-|100|10|-|-|(none)|-|-\n",
            "row|claude-fixture-9.2|claude|claude|-|no|-|claude-opus-5|-|-|-\n")
        let resolved = fixture.Resolve("claude-fixture-9-2", "anthropic", CatalogVendor.Anthropic, modelFamily: "gpt-6.1-sol")
        Assert.Equal("claude-fixture-9.2", resolved.Slot.Key)
        Assert.True(resolved.Capabilities.AnthropicCacheControl)
        Assert.Equal("claude-opus-5", resolved.Policy.RefusalFallbackModel)
    }

    @Fact
    public func ClaudeAliasSlotUsesOnlyAnAgreedRefusalFallback() {
        let fixture = ReadFixture(
            "row|Anthropic|claude-fixture-9.2|-|100|10|-|-|(none)|-|-\n" +
            "row|Anthropic|claude-fixture-9-2|-|100|10|-|-|(none)|-|-\n" +
            "alias|claude-fixture-9-2-20251002|claude-fixture-9-2\n",
            "row|claude-fixture-9.2|claude-effort|-|-|yes|-|claude-opus-5|-|-|-\n" +
            "row|claude-fixture-9-2|claude|claude|-|yes|-|claude-opus-4.8|-|-|-\n" +
            "overlay|claude-fixture-9.2|{}|{\"refusalFallbackModel\":\"claude-opus-5\"}|-\n")
        let alias = fixture.Resolve("claude-fixture-9-2-20251001", "anthropic", CatalogVendor.Anthropic)
        Assert.Equal("claude-fixture-9.2", alias.Slot.Key)
        Assert.Equal("claude-effort", alias.Policy.Profile)
        Assert.True(alias.Capabilities.AnthropicCacheControl)
        Assert.Null(alias.Policy.RefusalFallbackModel)
        let explicit = fixture.Resolve("claude-fixture-9-2-20251002", "anthropic", CatalogVendor.Anthropic)
        Assert.Equal("claude-fixture-9-2", explicit.Slot.Key)
        Assert.Null(explicit.Policy.RefusalFallbackModel)
        Assert.Equal("claude-opus-5", fixture.Resolve("claude-fixture-9.2", "anthropic", CatalogVendor.Anthropic).Policy.RefusalFallbackModel)
    }

    @Fact
    public func NonSlotExactRowsKeepTheirOwnPolicyForEveryResolvedSlot() {
        let fixture = ReadFixture(
            "row|Google|gemini-2.5-pro|-|100|10|no|-|mLMH|-|-\n",
            "row|gemini-2.5-pro|gemini|-|fixture-system|no|-|claude-opus-5|-|-|-\n")
        let expected = fixture.Build("gemini-2.5-pro")
        Assert.Equal("gemini", expected.Profile)
        Assert.Equal("fixture-system", expected.SystemMessageProfile)
        Assert.Equal("claude-opus-5", expected.RefusalFallbackModel)
        let cases = [](string, string?, string?, ConfigurationSlotKind){
            ("openai", "localhost", "gpt-6.1-sol", ConfigurationSlotKind.ModelEntry),
            ("google", nil, nil, ConfigurationSlotKind.VendorDefault),
            ("anthropic", nil, nil, ConfigurationSlotKind.Default),
            ("openai", "localhost", nil, ConfigurationSlotKind.Local)
        }
        for (provider, host, family, kind) in cases {
            let resolved = fixture.Resolve("gemini-2.5-pro", provider, HostedVendor(provider, host), family)
            Assert.True(kind == resolved.Slot.Kind, "$provider, family $family: expected $kind, got ${resolved.Slot}")
            Assert.Equal(family, resolved.Slot.Key)
            AssertOptions(expected.ClientOptions, resolved.Policy.ClientOptions)
            Assert.Equal(expected.Profile, resolved.Policy.Profile)
            Assert.Equal(expected.SystemMessageProfile, resolved.Policy.SystemMessageProfile)
            Assert.Equal(expected.RefusalFallbackModel, resolved.Policy.RefusalFallbackModel)
        }
    }

    @Fact
    public func DerivedClientCapabilitiesMatchGolden() {
        let fixture = ReadFixture(
            "row|OpenAI|gpt-5-mini|-|100|10|yes|-|(none)|-|-\n" +
            "row|OpenAI|gpt-5.6-sol-fixture|-|100|10|yes|-|(none)|-|-\n",
            "row|gpt-5-mini|gpt5|-|-|yes|-|-|-|-|-\n" +
            "row|gpt-5.6-sol-fixture|gpt56|-|-|internal|-|-|-|-|-\n")
        for line in File.ReadLines(Path.Combine(AppContext.BaseDirectory, "model-capabilities.golden.txt")) {
            if line.StartsWith("#", StringComparison.Ordinal) { continue }
            let fields = line.Split('|')
            let resolved = fixture.Resolve(fields[0], fields[1], HostedVendor(fields[1], Optional(fields[2])), Optional(fields[3]))
            let caps = resolved.Capabilities
            let actual = string.Join("|", []string{
                resolved.Slot.Kind.ToString(), resolved.Slot.Key ?? "-",
                caps.AnthropicCacheControl.ToString(), caps.WebSocketResponsesDisabled.ToString(),
                caps.ProgrammaticToolCalling.ToString(), caps.ExplicitPromptCaching.ToString(), caps.CustomTools.ToString(),
                caps.ToolCallIds.ToString(), caps.HostedWebSearch.ToString(), caps.GenericToolSearch.ToString(),
                caps.ResponsesTextOptions?.GetRawText() ?? "-"
            })
            Assert.Equal(string.Join("|", fields.Skip(4)), actual)
        }
    }

    @Fact
    public func ReadsOnlyWireOptionsAndReplacesTheEntireToolOverrideObject() {
        let overrides = ImmutableDictionary[string, JsonElement].Empty.Add("grepToolName", JsonElement.Parse("\"grep\""))
        let modelEntry = policies.Resolve("gpt-6.1-sol", "openai", CatalogVendor.OpenAI, toolConfigOverrides: overrides)
        AssertOptions(overrides, modelEntry.Policy.ToolConfigOverrides)
        Assert.Equal("split", policies.ToolVariantFor(modelEntry.Policy).EditingToolsStyle)
        let empty = policies.Resolve("gpt-6.1-sol", "openai", CatalogVendor.OpenAI,
            toolConfigOverrides: ImmutableDictionary[string, JsonElement].Empty)
        Assert.Empty(empty.Policy.ToolConfigOverrides)
        let fallback = policies.Resolve("gpt-7", "openai", CatalogVendor.OpenAI)
        Assert.True(fallback.Policy.ClientOptions.ContainsKey("responsesTextConfig"))
        Assert.Null(fallback.Capabilities.ResponsesTextOptions)
        let wire = JsonElement.Parse("{\"model\":\"test\",\"text\":{\"format\":{\"type\":\"text\"},\"verbosity\":\"medium\"}}")
        let responses = ResponsesRequestOptions.Apply(wire, "responses", modelEntry.Capabilities, nil, false)
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(
            "{\"model\":\"test\",\"text\":{\"verbosity\":\"low\",\"format\":{\"type\":\"text\"}}}"), responses))
        let selected = ResponsesRequestOptions.Apply(wire, "responses", modelEntry.Capabilities, "high", true)
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(
            "{\"model\":\"test\",\"text\":{\"verbosity\":\"high\",\"format\":{\"type\":\"text\"}},\"tools\":[{\"type\":\"web_search\"}]}"), selected))
        Assert.True(JsonElement.DeepEquals(wire, ResponsesRequestOptions.Apply(wire, "chat", modelEntry.Capabilities, "high", true)))
        Assert.True(JsonElement.DeepEquals(wire, ResponsesRequestOptions.Apply(wire, "responses", fallback.Capabilities, nil, false)))
    }

    @Fact
    public func OptionRewritesPreserveDeepOpaqueValues() {
        let opaque = String('[', 80) + "{ \"note\" : \"\\ud800\", \"number\" : 2.00 }" + String(']', 80)
        let wire = JsonElement.Parse("{\"model\":\"test\",\"deep\":$opaque,\"text\":{\"format\":{\"schema\":$opaque}}," +
            "\"output_config\":{\"effort\":\"low\"},\"reasoning_effort\":\"low\",\"tools\":[{\"schema\":$opaque}]}",
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        let modelEntry = policies.Resolve("gpt-6.1-sol", "openai", CatalogVendor.OpenAI)
        let responses = ResponsesRequestOptions.Apply(wire, "responses", modelEntry.Capabilities, nil, true)
        Assert.Equal(opaque, responses.GetProperty("deep").GetRawText())
        Assert.Equal(opaque, responses.GetProperty("text").GetProperty("format").GetProperty("schema").GetRawText())
        Assert.Equal("low", responses.GetProperty("text").GetProperty("verbosity").GetString())
        Assert.Equal(opaque, responses.GetProperty("tools")[0].GetProperty("schema").GetRawText())
        Assert.Equal("web_search", responses.GetProperty("tools")[1].GetProperty("type").GetString())

        let anthropic = ReasoningRequestOptions.DisableAnthropicThinking(wire)
        Assert.Equal(opaque, anthropic.GetProperty("deep").GetRawText())
        Assert.Equal(opaque, anthropic.GetProperty("tools")[0].GetProperty("schema").GetRawText())
        Assert.Equal("{\"type\":\"disabled\"}", anthropic.GetProperty("thinking").GetRawText())
        Assert.False(anthropic.TryGetProperty("output_config", out _))
        Assert.False(anthropic.TryGetProperty("reasoning_effort", out _))
    }

    private func HostedVendor(provider string, host string?) CatalogVendor ->
        ModelCatalogRules.HostedVendor(provider, if host == nil { nil } else { Uri("https://" + host) })

    private func ReadFixture(modelRows string, policyRows string) ModelPolicyCatalog {
        using let modelText = StreamReader(typeof(ModelCatalog).Assembly.GetManifestResourceStream("Galaxy.Providers.model-catalog")!!)
        using let modelReader = StringReader(modelText.ReadToEnd() + "\n" + modelRows)
        using let policyText = StreamReader(typeof(ModelPolicyCatalog).Assembly.GetManifestResourceStream("Galaxy.Providers.model-policy")!!)
        using let policyReader = StringReader(policyText.ReadToEnd() + "\n" + policyRows)
        return ModelPolicyReader.Read(policyReader, ModelCatalogReader.Read(modelReader))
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
