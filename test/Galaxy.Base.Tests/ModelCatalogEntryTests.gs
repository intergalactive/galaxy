package Galaxy.Base.Tests

import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import Xunit

public class ModelCatalogEntryTests {
    @Fact
    public func ListSkipsMalformedEntriesAndKeepsValidSubobjects() {
        using let doc = JsonDocument.Parse("[{\"id\":\"claude-opus-5.5\",\"name\":\"Opus\",\"unknown\":true," +
            "\"capabilities\":{\"family\":\"opus\",\"supports\":{\"adaptive_thinking\":true,\"toolCalls\":true}," +
            "\"limits\":{\"max_output_tokens\":64,\"vision\":{\"supported_media_types\":[\"\\uD800\"]}}}," +
            "\"billing\":{\"multiplier\":0,\"restricted_to\":[\"pro\"]}," +
            "\"policy\":{\"state\":\"disabled\",\"terms\":\"Test terms\"},\"metadata\":{\"key\":\"value\"}}," +
            "{\"id\":\"broken\",\"name\":\"\\uD800\"}," +
            "{\"id\":\"other\",\"name\":\"Other\",\"capabilities\":{\"supports\":{\"vision\":7}," +
            "\"limits\":{\"max_context_window_tokens\":128}},\"billing\":{\"multiplier\":-1}," +
            "\"policy\":[],\"prices\":{\"input\":1.25,\"output\":2.5,\"cacheWrite1h\":3}}]")
        let list = ModelCatalogEntryReader.ReadList(doc.RootElement, ProviderType.GitHubCopilot)
        Assert.Equal([]string{"claude-opus-5.5", "other"}, list.Select(entry -> entry.Id))
        let first = list[0]
        Assert.Equal("opus", first.Capabilities!!.Family)
        Assert.Equal(AdaptiveThinking.AdaptiveOnly, first.Capabilities!!.Supports!!.AdaptiveThinking)
        Assert.True(first.Capabilities!!.Supports!!.ToolCalls)
        Assert.Equal(64L, first.Capabilities!!.Limits!!.MaxOutputTokens)
        Assert.Null(first.Capabilities!!.Limits!!.Vision)
        Assert.Equal(0.0, first.Billing!!.Multiplier)
        Assert.Equal("pro", Assert.Single(first.Billing!!.RestrictedTo))
        Assert.Equal(ModelCatalogProviderPolicy("disabled", "Test terms"), first.Policy)
        Assert.Equal("value", first.Metadata.GetProperty("key").GetString())
        let second = list[1]
        Assert.Null(second.Capabilities!!.Supports)
        Assert.Equal(128L, second.Capabilities!!.Limits!!.MaxContextWindowTokens)
        Assert.Null(second.Policy)
        Assert.Null(second.Billing)
        Assert.Null(second.Prices)
        let ordinary = ModelCatalogEntryReader.ReadList(doc.RootElement, ProviderType.OpenAi)
        Assert.Null(ordinary[0].Policy)
        Assert.Null(ordinary[0].Billing)
        Assert.Equal(ModelCatalogPrices(1.25, 2.5, nil, nil, 3.0), ordinary[1].Prices)
    }

    @Theory
    @InlineData("0", "0", nil)
    @InlineData("null", "\"unusable\"", nil)
    @InlineData("-1", "105000", 105000L)
    @InlineData("96000", "120000", 96000L)
    @InlineData("120000", "96000", 120000L)
    public func CopilotTierHintsPreserveOrdinaryCatalogData(capability string, billing string, expected int64?) {
        let response = JsonElement.Parse("[{\"id\":\"fixture\",\"name\":\"Fixture\"," +
            "\"capabilities\":{\"limits\":{\"max_prompt_tokens\":64000,\"max_output_tokens\":16000," +
            "\"max_long_context_prompt_tokens\":" + capability + "}}," +
            "\"billing\":{\"multiplier\":2,\"token_prices\":{\"long_context\":{\"max_prompt_tokens\":" +
            billing + "}}}}]")
        let copilot = Assert.Single(ModelCatalogEntryReader.ReadList(response, ProviderType.GitHubCopilot))
        Assert.Equal(64000L, copilot.Capabilities!!.Limits!!.MaxPromptTokens)
        Assert.Equal(16000L, copilot.Capabilities!!.Limits!!.MaxOutputTokens)
        Assert.Equal(2.0, copilot.Billing!!.Multiplier)
        Assert.Equal(expected, copilot.CatalogLongContextPromptTokens)
        Assert.True(copilot.SupportedContextTiers.IsDefaultOrEmpty)

        let openAi = Assert.Single(ModelCatalogEntryReader.ReadList(response, ProviderType.OpenAi))
        Assert.Null(openAi.Billing)
        Assert.Null(openAi.CatalogLongContextPromptTokens)
    }

    @Theory
    @InlineData(false, "96000.0", 96000L)
    @InlineData(true, "96000.0", 96000L)
    @InlineData(false, "null", 110000L)
    @InlineData(true, "0", 110000L)
    public func CopilotTierLookupSkipsUndecodableSiblingNames(inLimits bool, capability string, expected int64) {
        let caps = CapabilitiesWithUndecodableSibling(inLimits, capability)
        let response = JsonElement.Parse("[{\"id\":\"fixture\",\"name\":\"Fixture\",\"capabilities\":" + caps +
            ",\"billing\":{\"multiplier\":2,\"token_prices\":{\"long_context\":{\"max_prompt_tokens\":12," +
            "\"max_prompt_tokens\":110000.0,\"\\uD800extension\":true},\"\\uD800extension\":true}," +
            "\"\\uD800extension\":true}}]")
        let entry = Assert.Single(ModelCatalogEntryReader.ReadList(response, ProviderType.GitHubCopilot))
        Assert.Equal(expected, entry.CatalogLongContextPromptTokens)
        Assert.Equal(64000L, entry.Capabilities!!.Limits!!.MaxPromptTokens)
        Assert.Equal(2.0, entry.Billing!!.Multiplier)
    }

    @Theory
    @InlineData("gpt-oss:20b", nil, nil, "gpt-oss:20b", nil, 131072L, 131072L, 117964L, "o-series-text", false, nil)
    @InlineData("gpt-unlisted", nil, nil, "gpt-unlisted", nil, 200000L, nil, nil, "local", false, "small")
    @InlineData("configured", "gpt-6.1-sol", "provider-native", "configured", 97L, 1050000L, 922000L, 97L, nil, true, "frontier")
    @InlineData("gpt-6.1-sol", "gpt-6.1-sol", "provider-native", "provider-native", 97L, 1050000L, 922000L, 97L, nil, true, "frontier")
    public func ProviderMetadataUsesBehaviorRowAndDeclaredLimits(
        native string, behavior string?, wire string?, expectedWire string, limit int64?,
        context int64, prompt int64?, output int64?, profile string?, vision bool, tier string?) {
        let caps = if behavior == nil { default(JsonElement) }
                   else { JsonElement.Parse("{\"supports\":{\"vision\":true},\"limits\":{\"max_output_tokens\":3}}") }
        let config = ProviderConfiguration.Validate(ProviderConfig{
            BaseUrl: "http://localhost:11434/v1", ServerKind: ProviderConfigServerKind("ollama"),
            ModelId: behavior, WireModel: wire, MaxOutputTokens: limit, ModelCapabilities: caps
        }, RedactionFilter(TimeProvider.System), _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance("ollama", config, native)})
        let model = Assert.Single(registry.ListModels())
        Assert.Equal("ollama/" + native, model.Entry.Id)
        Assert.Equal(behavior ?? native, model.Identity.BehaviorId)
        Assert.Equal(expectedWire, model.Identity.WireModel)
        Assert.Equal(tier, model.Entry.Tier)
        if profile != nil { Assert.Equal(profile, model.Profile) }
        let actual = model.Entry.Capabilities!!
        Assert.Equal(context, actual.Limits!!.MaxContextWindowTokens)
        Assert.Equal(prompt, actual.Limits!!.MaxPromptTokens)
        Assert.Equal(output, actual.Limits!!.MaxOutputTokens)
        Assert.Equal(vision, actual.Supports!!.Vision)
    }

    @Fact
    public func ListSkipsUndecodablePropertyNameAndKeepsSibling() {
        let list = ModelCatalogEntryReader.ReadList(JsonElement.Parse(
            "[{\"id\":\"bad\",\"name\":\"Bad\",\"\\uD800\":null},{\"id\":\"good\",\"name\":\"Good\"}]"))
        Assert.Equal("good", Assert.Single(list).Id)
    }

    @Theory
    @InlineData("4294967295.0", 4294967295L)
    @InlineData("0", 0L)
    public func ConfiguredLongContextLimitSurvivesCatalogSynthesisWithoutCreatingTierSupport(value string, expected int64) {
        let builtIn = ModelCatalog.BuiltIn
        let row = builtIn.Rows["chat-latest"]
        let limits = row.Limits with { LongContextPromptTokens = 320000L }
        let fixture = row with { Limits = limits }
        let catalog = ModelCatalog(builtIn.Rows.SetItem(row.Id, fixture), builtIn.EffortSets, builtIn.EndpointSets,
            builtIn.Lists, builtIn.VendorRules, ImmutableDictionary[string, string].Empty)
        using let config = ProviderConfiguration.Validate(ProviderConfig{
            BaseUrl: "https://provider.invalid", ModelId: "chat-latest", ModelCapabilities: LongContextCapabilities(value)
        }, RedactionFilter(TimeProvider.System), _ -> {})
        let entry = config.CatalogModel("fixture", "chat-latest", 0, true, catalog, nil).Entry
        Assert.Equal(expected, entry.Capabilities!!.Limits!!.LongContextPromptTokens)
        Assert.Equal(expected, entry.ConfiguredLongContextPromptTokens)
        Assert.Equal(320000L, entry.StaticLongContextPromptTokens)
        Assert.True(entry.SupportedContextTiers.IsDefaultOrEmpty)
    }

    @Theory
    @InlineData("-1")
    @InlineData("4294967296")
    @InlineData("1.5")
    @InlineData("1.000000000000000000000000000001")
    @InlineData("\"42\"")
    @InlineData("null")
    public func InvalidConfiguredLongContextLimitFailsValidation(value string) {
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            using let _ = ProviderConfiguration.Validate(ProviderConfig{
                ModelCapabilities: LongContextCapabilities(value)
            }, RedactionFilter(TimeProvider.System), _ -> {})
        })
        Assert.Contains("capabilities.limits.max_long_context_prompt_tokens", error.Message)
    }

    @Theory
    @InlineData(false, "96000.0", 96000L)
    @InlineData(true, "96000.0", 96000L)
    @InlineData(false, nil, nil)
    @InlineData(true, nil, nil)
    public func ConfiguredTierLookupSkipsUndecodableSiblingNames(inLimits bool, value string?, expected int64?) {
        using let config = ProviderConfiguration.Validate(ProviderConfig{
            BaseUrl: "https://provider.invalid", ModelId: "fixture",
            ModelCapabilities: JsonElement.Parse(CapabilitiesWithUndecodableSibling(inLimits, value))
        }, RedactionFilter(TimeProvider.System), _ -> {})
        let entry = config.CatalogModel("fixture", "fixture", 0, true, ModelCatalog.BuiltIn, nil).Entry
        Assert.Equal(expected, entry.ConfiguredLongContextPromptTokens)
        Assert.Equal(64000L, entry.Capabilities!!.Limits!!.MaxPromptTokens)
    }

    @Theory
    @InlineData("-1")
    @InlineData("null")
    public func InvalidConfiguredOutputLimitFailsValidationEvenForHaiku(value string) {
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            using let _ = ProviderConfiguration.Validate(ProviderConfig{
                Type: ProviderConfigType("anthropic"), ModelId: "claude-haiku-4-5",
                ModelCapabilities: JsonElement.Parse("{\"limits\":{\"max_output_tokens\":" + value + "}}")
            }, RedactionFilter(TimeProvider.System), _ -> {})
        })
        Assert.Equal("capabilities.limits.max_output_tokens must be a whole number from 0 to 4294967295.", error.Message)
    }

    @Theory
    @InlineData("-1")
    @InlineData("0")
    public func CatalogOutputLimitIgnoresNonpositiveValuesWithoutDroppingPromptLimit(value string) {
        let entry = Assert.Single(ModelCatalogEntryReader.ReadList(JsonElement.Parse(
            "[{\"id\":\"fixture\",\"name\":\"Fixture\",\"capabilities\":{\"limits\":{\"max_prompt_tokens\":64000," +
            "\"max_output_tokens\":" + value + "}}}]")))
        let limits = entry.Capabilities!!.Limits!!
        Assert.Null(limits.MaxOutputTokens)
        Assert.Equal(64000L, limits.MaxPromptTokens)
    }

    @Fact
    public func SdkProviderConfigRejectsExplicitNullLongContextLimit() {
        let sdkConfig = JsonSerializer.Serialize(ProviderConfig{ModelCapabilities: LongContextCapabilities("null")},
            RpcJsonContext.Default.ProviderConfig)
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            using let _ = ProviderConfiguration.Read(JsonElement.Parse(sdkConfig), RedactionFilter(TimeProvider.System), _ -> {})
        })
        Assert.Contains("capabilities.limits.max_long_context_prompt_tokens", error.Message)
    }

    @Fact
    public func ConfiguredRowsKeepProviderOrderAndOverrideStaticMetadata() {
        let redaction = RedactionFilter(TimeProvider.System)
        let claude = ProviderConfiguration.Validate(ProviderConfig{
            Type: ProviderConfigType("anthropic"), BaseUrl: "https://api.anthropic.com", ModelId: "claude-sonnet-5-5",
            ModelCapabilities: JsonElement.Parse("{\"limits\":{\"max_output_tokens\":97},\"supports\":{\"reasoning_effort\":[]}}")
        }, redaction, _ -> {})
        let openai = ProviderConfiguration.Validate(ProviderConfig{
            BaseUrl: "https://api.openai.com/v1", ModelId: "chat-latest"
        }, redaction, _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{
            ProviderInstance("z-first", claude), ProviderInstance("a-second", openai)
        })
        let models = registry.ListModels()
        Assert.Equal([]string{"z-first/claude-sonnet-5-5", "a-second/chat-latest"}, models.Select(model -> model.Entry.Id))
        Assert.Equal([]string?{"z-first", "a-second"}, models.Select(model -> model.Entry.ModelProviderId))
        Assert.Equal([]int32?{0, 1}, models.Select(model -> model.Entry.ModelProviderOrdering))
        let sonnet = models[0]
        Assert.Equal("claude-sonnet-5-5", sonnet.Identity.WireModel)
        Assert.Equal(872000L, sonnet.PromptLimit)
        Assert.Equal(97L, sonnet.Entry.Capabilities!!.Limits!!.MaxOutputTokens)
        Assert.Contains("high", sonnet.Entry.Capabilities!!.Supports!!.ReasoningEffort)
        Assert.Equal([]string{ProviderEndpoint.ChatCompletions, ProviderEndpoint.Responses}, models[1].Entry.SupportedEndpoints.AsEnumerable())
        Assert.Null(registry.ResolveModel("claude-sonnet-5"))
    }

    @Theory
    @InlineData("https://api.openai.com/v1", true, false)
    @InlineData("http://127.0.0.1:11434/v1", false, false)
    @InlineData("https://api.openai.com/v1", true, true)
    public func UnknownModelUsesEndpointEffortFallback(baseUrl string, hosted bool, declareEmpty bool) {
        let config = ProviderConfiguration.Validate(ProviderConfig{
            BaseUrl: baseUrl, ModelId: "gpt-unlisted",
            ModelCapabilities: if declareEmpty {
                JsonElement.Parse("{\"supports\":{\"reasoning_effort\":[]}}")
            } else { default(JsonElement) }
        }, RedactionFilter(TimeProvider.System), _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance("fixture", config)})
        let model = Assert.Single(registry.ListModels())
        let caps = model.Entry.Capabilities!!
        Assert.Equal(128000L, model.PromptLimit)
        Assert.Null(caps.Limits!!.MaxPromptTokens)
        Assert.False(caps.Supports!!.Vision)
        if hosted {
            Assert.Equal([]string{"low", "medium", "high", "xhigh", "max"}, caps.Supports!!.ReasoningEffort.AsEnumerable())
        } else { Assert.True(caps.Supports!!.ReasoningEffort.IsDefaultOrEmpty) }
    }

    @Theory
    @InlineData("claude-sonnet-5.7", "openrouter", "Required")
    @InlineData("claude-opus:5.5", "openai", "AdaptiveOnly")
    public func AdaptiveDefaultUsesRequestedVersionOrSuccessfulOllamaRewrite(
        native string, listProvider string, expected string) {
        let caps = "{\"supports\":{\"adaptive_thinking\":true}}"
        let gateway = listProvider == ProviderType.OpenRouter
        let listedId = if gateway { "anthropic/" + native } else { native }
        let list = ModelCatalogEntryReader.ReadList(JsonElement.Parse(
            "[{\"id\":\"" + listedId + "\",\"name\":\"Claude\",\"capabilities\":" + caps + "}]"), listProvider)
        let config = ProviderConfiguration.Validate(ProviderConfig{
            Type: ProviderConfigType(if gateway { ProviderType.Anthropic } else { ProviderType.OpenAi }),
            BaseUrl: if gateway { "https://api.anthropic.com" } else { "http://localhost:11434/v1" },
            ServerKind: if gateway { nil } else { ProviderConfigServerKind("ollama") },
            ModelCapabilities: JsonElement.Parse(caps)
        }, RedactionFilter(TimeProvider.System), _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance("provider", config, native)})
        let entry = Assert.Single(registry.ListModels()).Entry
        let adaptive = Enum.Parse[AdaptiveThinking](expected)
        Assert.Equal(adaptive, Assert.Single(list).Capabilities!!.Supports!!.AdaptiveThinking)
        Assert.Equal(adaptive, entry.Capabilities!!.Supports!!.AdaptiveThinking)
    }

    @Fact
    public func UncataloguedModelUsesConfiguredFamilyPolicy() {
        let config = ProviderConfiguration.Validate(ProviderConfig{BaseUrl: "http://localhost:11434/v1"},
            RedactionFilter(TimeProvider.System), _ -> {}, modelFamily: "gpt-6.1-sol")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance("local", config, "gpt-7")})
        let model = Assert.Single(registry.ListModels())
        Assert.Equal("gpt56", model.Profile)
        Assert.True(model.Entry.Capabilities!!.Supports!!.ReasoningEffort.IsDefaultOrEmpty)
        Assert.Null(model.Entry.Capabilities!!.Limits!!.MaxPromptTokens)
    }

    @Fact
    public func ExplicitSelectionIgnoresUnnamedModelWithSameSelectionId() {
        let native = "gpt-oss:20b"
        let id = "b/" + native
        let unnamed = CataloguedProviderModel(id, ModelIdentity(id, id, id),
            ModelCatalogEntry(id, id, ModelProviderId: "unnamed", ModelProviderOrdering: 0), "local")
        let target = Candidate("b", native, 1)
        let named = HashSet[string]([]string{"b"}, StringComparer.Ordinal)
        Assert.Same(target, ModelCatalogSynthesis.Select([]CataloguedProviderModel{unnamed, target}, id, named, ModelCatalog.BuiltIn))
        Assert.Null(ModelCatalogSynthesis.Select([]CataloguedProviderModel{unnamed}, id, named, ModelCatalog.BuiltIn))
    }

    @Theory
    @InlineData("openai/gpt-oss-20b", "first/openai/gpt-oss-20b")
    @InlineData("second/openai/gpt-oss-20b", "second/openai/gpt-oss-20b")
    @InlineData("second/claude-sonnet-5.5", "second/claude-sonnet-5-5")
    @InlineData("first/claude-sonnet-5.5", nil)
    @InlineData("claude-sonnet-5.7", nil)
    @InlineData("first/missing", nil)
    public func SelectionUsesProviderOrderUnlessProviderIsExplicit(id string, expected string?) {
        let named = HashSet[string](StringComparer.Ordinal)
        named.Add("first")
        named.Add("second")
        let native = "openai/gpt-oss-20b"
        let models = []CataloguedProviderModel{Candidate("second", native, 9), Candidate("first", native, 3),
            Candidate("second", "first/missing", 0), Candidate("second", "claude-sonnet-5-5", 9),
            Candidate("first", "claude-sonnet-5.6", 3)}
        Assert.Equal(expected, ModelCatalogSynthesis.Select(models, id, named, ModelCatalog.BuiltIn)?.Entry.Id)
    }

    private func Candidate(provider string, native string, order int32) CataloguedProviderModel {
        let identity = ModelIdentity.Resolve(provider, native, nil, nil)
        return CataloguedProviderModel(native, identity, ModelCatalogEntry(identity.SelectionId, native,
            ModelProviderId: provider, ModelProviderOrdering: order), "local")
    }

    private func LongContextCapabilities(value string) JsonElement ->
        JsonElement.Parse("{\"limits\":{\"max_long_context_prompt_tokens\":" + value + "}}")

    private func CapabilitiesWithUndecodableSibling(inLimits bool, value string?) string {
        let extension = ",\"\\uD800extension\":true"
        let tier = if value == nil { "" } else {
            ",\"max_long_context_prompt_tokens\":12,\"max_long_context_prompt_tokens\":" + value
        }
        return "{\"limits\":{\"max_long_context_prompt_tokens\":3},\"limits\":{\"max_prompt_tokens\":64000" +
            tier + (if inLimits { extension } else { "" }) + "}" + (if inLimits { "" } else { extension }) + "}"
    }
}
