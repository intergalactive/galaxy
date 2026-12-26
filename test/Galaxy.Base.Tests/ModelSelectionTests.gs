package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text.Json
import Xunit

public class ModelSelectionTests {
    @Theory
    @InlineData(0, "none", nil)
    @InlineData(1, "provider_config", "claude-sonnet-5.5")
    @InlineData(1, "client", "client-model")
    @InlineData(1, "session", "persisted-model")
    @InlineData(2, "provider_config", "claude-sonnet-5.5")
    @InlineData(3, "config", "config-model")
    @InlineData(4, "default", "gpt-6.1-sol")
    @InlineData(5, "provider_discovered", "discovered-model")
    @InlineData(6, "none", nil)
    public func FirstApplicableInputWins(step int32, source string, expected string?) {
        using let provider = ProviderConfiguration.Read(JsonElement.Parse(
            if step <= 2 { "{\"baseUrl\":\"https://provider.invalid\",\"modelId\":\"claude-sonnet-5.5\",\"wireModel\":\"native-sonnet\"}" }
            else { "{\"baseUrl\":\"https://provider.invalid\"}" }),
            RedactionFilter(TimeProvider.System), _ -> {})
        let client = if step == 0 || source == "client" { "client-model" }
            else if step == 1 && source == "provider_config" { "native-sonnet" } else { " " }
        let result = ModelSelection.Resolve(ModelCatalog.BuiltIn, step != 0, sessionModel: client,
            persistedModel: if step <= 1 { "persisted-model" } else { nil }, singleProvider: ProviderInstance.Single(provider),
            configModel: if step <= 3 { "config-model" } else { nil },
            availableModels: if step <= 4 { ImmutableArray.Create(Listed("gpt-6.1-sol")) }
                else { default(ImmutableArray[CataloguedProviderModel]) },
            firstProviderDiscovered: if step <= 5 { ImmutableArray.Create(Candidate("discovered-model")) }
                else { default(ImmutableArray[ModelIdentity]) })
        Assert.Equal(expected, result.Model)
        Assert.Equal(source, result.Source)
        Assert.Equal(step, result.Step)
        if source == "provider_config" { Assert.Equal("native-sonnet", result.Identity?.WireModel) }
        let diagnostics = List[(RuntimeLogLevel, string)]()
        result.Report((level, message) -> diagnostics.Add((level, message)))
        if step >= 3 && step <= 5 {
            Assert.Equal(if step == 5 { 2 } else { 1 }, diagnostics.Count)
            Assert.Equal(RuntimeLogLevel.Info, diagnostics[0].Item1)
            Assert.Contains(expected!!, diagnostics[0].Item2)
            Assert.Contains("step $step", diagnostics[0].Item2)
            if step == 5 {
                Assert.Equal(RuntimeLogLevel.Warn, diagnostics[1].Item1)
                Assert.Contains("may be stale", diagnostics[1].Item2)
            }
        } else { Assert.Empty(diagnostics) }
    }

    @Theory
    @InlineData("auto", false)
    @InlineData("openrouter/auto", false)
    @InlineData("github-copilot/auto", false)
    @InlineData("openrouter/auto-code", false)
    @InlineData("openrouter/auto-code", true)
    @InlineData("openrouter/auto-beta", false)
    @InlineData("openrouter/auto-beta", true)
    public func AutomaticSourcesSkipRoutersAndKeepProviderOrder(router string, wireOnly bool) {
        let catalog = ModelCatalog.BuiltIn
        let automatic = if wireOnly { ModelIdentity("router-alias", "gpt-6.1-sol", router) }
            else { ModelIdentity(router, "gpt-6.1-sol", "wire-model") }
        let rows = ImmutableArray.Create(CataloguedProviderModel(automatic.WireModel, automatic,
            ModelCatalogEntry(automatic.SelectionId, automatic.SelectionId), "fixture"))
        let configured = Candidate("custom-model")
        let discovered = Candidate("claude-sonnet-5-5")
        let listed = ModelSelection.Resolve(catalog, true, availableModels: rows,
            firstProviderConfigured: ImmutableArray.Create(automatic, configured),
            firstProviderDiscovered: ImmutableArray.Create(discovered))
        Assert.Equal(configured.SelectionId, listed.Model)
        Assert.Equal("provider_discovered", listed.Source)
        Assert.False(listed.DiscoveredMayBeStale)
        let found = ModelSelection.Resolve(catalog, true, availableModels: rows,
            firstProviderDiscovered: ImmutableArray.Create(automatic, discovered))
        Assert.Equal(discovered.SelectionId, found.Model)
        Assert.False(found.DiscoveredMayBeStale)
        let none = ModelSelection.Resolve(catalog, true, availableModels: rows,
            firstProviderDiscovered: ImmutableArray.Create(automatic))
        Assert.Equal("none", none.Source)
    }

    @Theory
    @InlineData("anthropic", "claude-sonnet-5-5", "claude-sonnet-5.5")
    @InlineData("openai", "gpt-6.1-sol", "gpt-6.1-sol")
    @InlineData("openai", "deepseek-v4-flash", "deepseek-flash")
    public func DefaultKeepsProviderWireId(type string, wireId string, expected string) {
        let catalog = ModelCatalog.BuiltIn
        let config = ProviderConfiguration.Read(JsonElement.Parse(
            "{\"baseUrl\":\"https://provider.invalid\",\"type\":\"$type\",\"modelId\":\"$wireId\"}"),
            RedactionFilter(TimeProvider.System), _ -> {})
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(type, config, named: false)})
        let result = ModelSelection.Resolve(catalog, true, availableModels: providers.ListModels())
        Assert.Equal("default", result.Source)
        Assert.Equal(expected, result.Model)
        Assert.Equal(wireId, result.RequireIdentity().WireModel)
        Assert.Equal(type, result.RequireIdentity().Provider?.Id)
    }

    @Theory
    @InlineData("deepseek-v4-flash", "deepseek-flash")
    @InlineData("gemini-3.7-flash", "gemma-4-31b-it")
    public func DefaultRanksCatalogAliasesButNotNearestVersions(offered string, expected string) {
        let result = ModelSelection.Resolve(ModelCatalog.BuiltIn, true,
            availableModels: ImmutableArray.Create(Listed("gemma-4-31b-it"), Listed(offered)))
        Assert.Equal("default", result.Source)
        Assert.Equal(expected, result.Model)
    }

    @Fact
    public func GoogleDefaultUsesSupportedRankNotProviderOrder() {
        let result = ModelSelection.Resolve(ModelCatalog.BuiltIn, true, availableModels: ImmutableArray.Create(
            Listed("gemini-3.6-flash"), Listed("gemini-4-neon"), Listed("gemini-3.8-flash"), Listed("gemini-4-carbon")))
        Assert.Equal("default", result.Source)
        Assert.Equal("gemini-3.8-flash", result.Model)
    }

    @Fact
    public func DefaultSkipsUnavailableHiddenAndFableBeforeDiscovery() {
        let result = ModelSelection.Resolve(ModelCatalog.BuiltIn, true, availableModels: ImmutableArray.Create(
            Listed("claude-sonnet-5.5", unavailable: "offline"), Listed("claude-sonnet-5", hidden: true),
            Listed("claude-fable-5.2")), firstProviderDiscovered: ImmutableArray.Create(Candidate("fixture-model")))
        Assert.Equal("provider_discovered", result.Source)
        Assert.Equal("fixture-model", result.Model)
    }

    @Theory
    @InlineData("openrouter/auto")
    @InlineData("openrouter/auto-code")
    @InlineData("openrouter/auto-beta")
    public func OpenRouterModelsCanBeSelectedExplicitly(router string) {
        let result = ModelSelection.Resolve(ModelCatalog.BuiltIn, true, sessionModel: router)
        Assert.Equal("client", result.Source)
        Assert.Equal(router, result.Model)
    }

    private func Candidate(id string) ModelIdentity -> ModelIdentity(id, id, id)

    private func Listed(id string, unavailable string? = nil, hidden bool = false) CataloguedProviderModel ->
        CataloguedProviderModel(id, Candidate(id), ModelCatalogEntry(id, id, ModelPickerEnabled: !hidden), "fixture", unavailable)
}
