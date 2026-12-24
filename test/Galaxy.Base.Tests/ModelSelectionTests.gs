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
    @InlineData(4, "default", "default-model")
    @InlineData(5, "provider_discovered", "discovered-model")
    @InlineData(6, "none", nil)
    public func FirstApplicableInputWins(step int32, source string, expected string?) {
        using let provider = ProviderConfiguration.Read(JsonElement.Parse(
            if step <= 2 { "{\"modelId\":\"claude-sonnet-5.5\",\"wireModel\":\"native-sonnet\"}" } else { "{}" }),
            RedactionFilter(TimeProvider.System), _ -> {})
        let client = if step == 0 || source == "client" { "client-model" }
            else if step == 1 && source == "provider_config" { "native-sonnet" } else { " " }
        let result = ModelSelection.Resolve(ModelCatalog.BuiltIn, step != 0, sessionModel: client,
            persistedModel: if step <= 1 { "persisted-model" } else { nil }, singleProvider: provider,
            configModel: if step <= 3 { "config-model" } else { nil },
            defaultModel: if step <= 4 { Candidate("default-model") } else { nil },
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
        let automatic = if wireOnly { ModelIdentity("router-alias", "router-alias", router) }
            else { ModelIdentity(router, router, "wire-model") }
        let configured = Candidate("custom-model")
        let discovered = Candidate("claude-sonnet-5-5")
        let listed = ModelSelection.Resolve(catalog, true, defaultModel: automatic,
            firstProviderConfigured: ImmutableArray.Create(automatic, configured),
            firstProviderDiscovered: ImmutableArray.Create(discovered))
        Assert.Equal(configured.SelectionId, listed.Model)
        Assert.Equal("provider_discovered", listed.Source)
        Assert.False(listed.DiscoveredMayBeStale)
        let found = ModelSelection.Resolve(catalog, true, defaultModel: automatic,
            firstProviderDiscovered: ImmutableArray.Create(automatic, discovered))
        Assert.Equal(discovered.SelectionId, found.Model)
        Assert.False(found.DiscoveredMayBeStale)
        let none = ModelSelection.Resolve(catalog, true, defaultModel: automatic,
            firstProviderDiscovered: ImmutableArray.Create(automatic))
        Assert.Equal("none", none.Source)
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
}
