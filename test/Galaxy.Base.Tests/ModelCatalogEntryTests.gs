package Galaxy.Base.Tests

import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import Xunit

public class ModelCatalogEntryTests {
    @Fact
    public func ListSkipsMalformedEntriesAndKeepsValidSubobjects() {
        using let doc = JsonDocument.Parse("[{\"id\":\"claude-opus-5.5\",\"name\":\"Opus\",\"unknown\":true," +
            "\"capabilities\":{\"family\":\"opus\",\"supports\":{\"adaptive_thinking\":true,\"toolCalls\":true}," +
            "\"limits\":{\"max_output_tokens\":64,\"vision\":{\"max_prompt_images\":\"bad\"}}}," +
            "\"billing\":{\"multiplier\":0,\"restricted_to\":[\"pro\"]}," +
            "\"policy\":{\"state\":\"disabled\",\"terms\":\"Test terms\"},\"metadata\":{\"key\":\"value\"}}," +
            "{\"id\":7,\"name\":\"Broken\"}," +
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
    @InlineData("gpt-oss:20b", nil, nil, nil, 131072L, 131072L, 117964L, "o-series-text", false)
    @InlineData("gpt-unlisted", nil, nil, nil, 200000L, nil, nil, "local", false)
    @InlineData("configured", "gpt-6.1-sol", "provider-native", 97L, 1050000L, 922000L, 97L, nil, true)
    public func ProviderMetadataUsesBehaviorRowAndDeclaredLimits(
        native string, behavior string?, wire string?, limit int64?,
        context int64, prompt int64?, output int64?, profile string?, vision bool) {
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
        Assert.Equal(wire ?? native, model.Identity.WireModel)
        if profile != nil { Assert.Equal(profile, model.Profile) }
        let actual = model.Entry.Capabilities!!
        Assert.Equal(context, actual.Limits!!.MaxContextWindowTokens)
        Assert.Equal(prompt, actual.Limits!!.MaxPromptTokens)
        Assert.Equal(output, actual.Limits!!.MaxOutputTokens)
        Assert.Equal(vision, actual.Supports!!.Vision)
    }

    @Theory
    @InlineData("openai/gpt-oss-20b", "first/openai/gpt-oss-20b")
    @InlineData("second/openai/gpt-oss-20b", "second/openai/gpt-oss-20b")
    @InlineData("first/missing", nil)
    public func SelectionUsesProviderOrderUnlessProviderIsExplicit(id string, expected string?) {
        let named = HashSet[string](StringComparer.Ordinal)
        named.Add("first")
        named.Add("second")
        let native = "openai/gpt-oss-20b"
        let models = []CataloguedProviderModel{Candidate("second", native, 9), Candidate("first", native, 3),
            Candidate("second", "first/missing", 0)}
        Assert.Equal(expected, ModelCatalogSynthesis.Select(models, id, named)?.Entry.Id)
    }

    private func Candidate(provider string, native string, order int32) CataloguedProviderModel {
        let identity = ModelIdentity.Resolve(provider, native, nil, nil)
        return CataloguedProviderModel(native, identity, ModelCatalogEntry(identity.SelectionId, native,
            ModelProviderId: provider, ModelProviderOrdering: order), "local")
    }
}
