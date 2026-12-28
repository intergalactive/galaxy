package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text.Json
import System.Threading
import Xunit

@Collection("Process environment")
public class ProviderContextTests {
    private let key ProviderKey = ProviderKey("openai", ProviderKind.OpenAi)

    @Theory
    @InlineData("{\"provider\":{}}")
    @InlineData("{\"provider\":{\"modelId\":\"not-a-session-model\"}}")
    @InlineData("{\"provider\":{},\"model\":null}")
    @InlineData("{\"provider\":{},\"model\":\"  \"}")
    public func SingleProviderRequiresAnExplicitModel(body string) {
        let expected = InterfaceStrings.Format("SX-017")
        Assert.Equal("Providers require an explicit model.", expected)
        AssertRejected(body, expected, exact: true)
    }

    @Theory
    @InlineData("{\"providers\":null}", "providers")
    @InlineData("{\"models\":null}", "models")
    @InlineData("{\"provider\":{},\"model\":\"explicit\",\"providers\":null}", "providers")
    @InlineData("{\"provider\":{},\"model\":\"explicit\",\"models\":null}", "models")
    @InlineData("{\"provider\":null,\"model\":\"explicit\"}", "provider")
    @InlineData("{\"provider\":{},\"model\":4}", "model")
    @InlineData("{\"provider\":{\"type\":\"local_model\"},\"model\":\"explicit\"}", "Invalid provider type")
    public func UnsupportedOrMalformedOptionsNameTheField(body string, field string) {
        AssertRejected(body, field)
    }

    @Fact
    public func SingleProviderIsExclusiveAndNotRecoveredFromPreviousSessionsOrConfigSources() {
        using let directory = TestTempDirectory()
        File.WriteAllText(directory.ChildPath("providers.json"), "not-json")
        File.WriteAllText(directory.ChildPath("settings.json"), "{\"model\":\"settings-model\"}")
        using let engine = Process().OpenEngine(LaunchConfiguration(configSources: []string{directory.Path}))
        let options = JsonElement.Parse("{\"provider\":{\"baseUrl\":\"https://provider.invalid\",\"modelId\":\"behavior\"},\"model\":\"explicit\"}")
        using let configured = engine.OpenSession(CancellationToken.None, sessionOptions: options)
        let selected = configured.Providers.Resolve(key)
        Assert.Equal("explicit", selected.SessionModel)
        Assert.Equal("behavior", selected.Configuration.DeclaredModelId)
        Assert.Equal("settings-model", configured.Settings.Get("model")!!.GetString())
        let error = Assert.Throws[StructuredRequestException](() ->
            engine.OpenSession(CancellationToken.None, sessionOptions: JsonElement.Parse("{\"model\":\"explicit\"}")))
        Assert.Equal(-32602, error.Error.Code)
        File.Delete(directory.ChildPath("providers.json"))
        using let unconfigured = engine.OpenSession(CancellationToken.None, sessionOptions: JsonElement.Parse("{\"model\":\"explicit\"}"))
        AssertNoProvider(unconfigured)
    }

    @Theory
    @InlineData(nil)
    @InlineData("provider-sonnet")
    public func SessionCreateNormalizesClaudeAliasAndKeepsProviderWireId(wireId string?) {
        using let engine = Process().OpenEngine(LaunchConfiguration())
        let wireField = if wireId == nil { "" } else { ",\"wireModel\":\"$wireId\"" }
        let options = JsonElement.Parse("{\"provider\":{\"baseUrl\":\"https://provider.invalid\",\"modelId\":\"claude-sonnet-5.5\"$wireField}," +
            "\"model\":\"claude-sonnet-5-5\"}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options)
        Assert.Equal("provider_config", session.ModelSelection.Source)
        Assert.Equal("claude-sonnet-5.5", session.Route!!.Model.SelectedModel)
        Assert.Equal("claude-sonnet-5.5", session.Providers.Resolve(key).SessionModel)
        Assert.Equal(wireId ?? "claude-sonnet-5.5", session.Providers.ResolveModel("claude-sonnet-5.5")?.Identity.WireModel)
    }

    @Fact
    public func SessionCreateUsesNearestCatalogMatchAndKeepsProviderWireId() {
        using let engine = Process().OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse("{\"provider\":{\"baseUrl\":\"https://provider.invalid\",\"modelId\":\"gpt-6.3-astra\",\"wireModel\":\"deployment-astra\"}," +
            "\"model\":\"gpt-6.4-astra\"}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options)
        Assert.Equal("provider_config", session.ModelSelection.Source)
        Assert.Equal("gpt-6.3-astra", session.Route!!.Model.SelectedModel)
        Assert.Equal("deployment-astra", session.Providers.ResolveModel("gpt-6.3-astra")?.Identity.WireModel)
    }

    @Theory
    @InlineData("", "gpt-6.5-astra", "gpt-6.4-astra")
    @InlineData("\"type\":\"anthropic\",", "claude-sonnet-5.7", "claude-sonnet-5.8")
    public func SessionCreateKeepsRequestWhenConfiguredModelOnlySharesNearestFallback(type string, configured string,
                                                                                      requested string) {
        using let engine = Process().OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse("{\"provider\":{$type\"baseUrl\":\"https://provider.invalid\",\"modelId\":\"$configured\",\"wireModel\":\"deployment\"}," +
            "\"model\":\"$requested\"}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options)
        Assert.Equal("client", session.ModelSelection.Source)
        Assert.Equal(requested, session.Route!!.Model.SelectedModel)
    }

    @Theory
    @InlineData("auto")
    @InlineData("github-copilot/auto")
    public func ExplicitCopilotAutoFailsBeforeSessionPublication(model string) {
        AssertRejected("{\"provider\":{\"baseUrl\":\"https://provider.invalid\"},\"model\":\"$model\"}", "not supported in this build")
    }

    @Fact
    public func SessionCreateRejectsSubagentOnlyModelAndFiltersPickerRows() {
        let builtIn = ModelCatalog.BuiltIn
        let lists = builtIn.Lists
            .SetItem(CatalogList.SubagentOnly, ImmutableArray.Create("claude-sonnet-5.5"))
            .SetItem(CatalogList.Hidden, ImmutableArray.Create("claude-sonnet-5"))
            .SetItem(CatalogList.Excluded, ImmutableArray.Create("claude-fable-5"))
        let catalog = ModelCatalog(builtIn.Rows, builtIn.EffortSets, builtIn.EndpointSets, lists,
            builtIn.VendorRules, ImmutableDictionary[string, string].Empty)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry(), nil, catalog)
        using let engine = process.OpenEngine(LaunchConfiguration())
        let provider = "{\"provider\":{\"baseUrl\":\"https://provider.invalid\",\"modelId\":\"claude-sonnet-5.5\",\"wireModel\":\"gpt-6.3-astra\"},\"model\":"
        for id in []string{"claude-sonnet-5-5", "gpt-6.3-astra", "gpt-6.4-astra"} {
            let options = JsonElement.Parse(provider + "\"$id\"}")
            let failure = Assert.Throws[StructuredRequestException](() ->
                engine.OpenSession(CancellationToken.None, publicId: "not-published", sessionOptions: options))
            Assert.Equal(-32602, failure.Error.Code)
            Assert.Contains("subagents", failure.Error.Message)
            Assert.Null(engine.FindSession("not-published"))
        }
        for id in []string{"claude-opus-5.5", "gpt-6.2-astra"} {
            using let unrelated = engine.OpenSession(CancellationToken.None,
                sessionOptions: JsonElement.Parse(provider + "\"$id\"}"))
            Assert.Equal(id, unrelated.Providers.Resolve(key).SessionModel)
            Assert.Equal(id, Assert.Single(unrelated.Providers.ListModels()).Entry.Id)
            Assert.Equal("claude-sonnet-5.5", unrelated.Providers.ResolveModel(id)?.Identity.BehaviorId)
        }

        let config = ProviderConfiguration.Read(JsonElement.Parse("{\"baseUrl\":\"https://provider.invalid\"}"), process.Redaction, _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{
            ProviderInstance("helper", config, "claude-sonnet-5-5"),
            ProviderInstance("hidden", config, "claude-sonnet-5"),
            ProviderInstance("excluded", config, "claude-fable-5")
        }, catalog: catalog)
        Assert.Empty(registry.ListModels())
        Assert.Equal("hidden/claude-sonnet-5", Assert.Single(registry.ListModels(includeHidden: true)).Entry.Id)
        Assert.Null(registry.ResolveModel("helper/claude-sonnet-5-5"))
        Assert.NotNull(registry.ResolveModel("hidden/claude-sonnet-5"))
    }

    @Theory
    @InlineData("{\"baseUrl\":\"https://provider.invalid\"}")
    @InlineData("{\"baseUrl\":\"https://provider.invalid\",\"modelId\":\"gpt-6.2-astra\",\"wireModel\":\"deployment-astra\"}")
    public func SessionCreateAndPickerAllowDistinctModelNearSubagentOnlyVersion(provider string) {
        let catalog = SubagentOnlyAstraCatalog()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry(), nil, catalog)
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None,
            sessionOptions: JsonElement.Parse("{\"provider\":" + provider + ",\"model\":\"gpt-6.4-astra\"}"))
        Assert.Equal("gpt-6.4-astra", Assert.Single(session.Providers.ListModels()).Entry.Id)
        Assert.NotNull(session.Providers.ResolveModel("gpt-6.4-astra"))
    }

    @Fact
    public func SessionCreateAndPickerRestrictDeclaredAliasOfSubagentOnlyModel() {
        let catalog = SubagentOnlyAstraCatalog()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry(), nil, catalog)
        using let engine = process.OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse("{\"provider\":{\"baseUrl\":\"https://provider.invalid\"},\"model\":\"astra-helper\"}")
        let failure = Assert.Throws[StructuredRequestException](() ->
            engine.OpenSession(CancellationToken.None, sessionOptions: options))
        Assert.Equal(-32602, failure.Error.Code)
        Assert.Contains("subagents", failure.Error.Message)

        let config = ProviderConfiguration.Read(JsonElement.Parse("{\"baseUrl\":\"https://provider.invalid\"}"), process.Redaction, _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{
            ProviderInstance("helper", config, "astra-helper")
        }, catalog: catalog)
        Assert.Empty(registry.ListModels(includeHidden: true))
        Assert.Null(registry.ResolveModel("helper/astra-helper"))
    }

    private func SubagentOnlyAstraCatalog() ModelCatalog {
        let builtIn = ModelCatalog.BuiltIn
        let lists = builtIn.Lists.SetItem(CatalogList.SubagentOnly, ImmutableArray.Create("gpt-6.3-astra"))
        return ModelCatalog(builtIn.Rows, builtIn.EffortSets, builtIn.EndpointSets, lists,
            builtIn.VendorRules, ImmutableDictionary[string, string].Empty.Add("astra-helper", "gpt-6.3-astra"))
    }

    @Theory
    @InlineData("GALAXY_MODEL")
    @InlineData("GALAXY_PROVIDERS_CONFIG")
    @InlineData("GALAXY_PROVIDER_BASE_URL")
    @InlineData("GALAXY_PROVIDER_TYPE")
    @InlineData("GALAXY_PROVIDER_API_KEY")
    @InlineData("GALAXY_PROVIDER_API_KEY_COMMAND")
    @InlineData("GALAXY_PROVIDER_BEARER_TOKEN")
    @InlineData("GALAXY_PROVIDER_WIRE_API")
    @InlineData("GALAXY_PROVIDER_TRANSPORT")
    @InlineData("GALAXY_PROVIDER_AZURE_API_VERSION")
    @InlineData("GALAXY_PROVIDER_MODEL_ID")
    @InlineData("GALAXY_PROVIDER_WIRE_MODEL")
    @InlineData("GALAXY_PROVIDER_MAX_PROMPT_TOKENS")
    @InlineData("GALAXY_PROVIDER_MAX_CONTEXT_WINDOW_TOKENS")
    @InlineData("GALAXY_PROVIDER_MAX_OUTPUT_TOKENS")
    @InlineData("GALAXY_PROVIDER_VISION")
    @InlineData("GALAXY_PROVIDER_HEADERS")
    @InlineData("ANTHROPIC_API_KEY")
    @InlineData("OPENAI_API_KEY")
    @InlineData("OPENAI_BASE_URL")
    @InlineData("AZURE_OPENAI_API_KEY")
    @InlineData("AZURE_OPENAI_API_ENDPOINT")
    @InlineData("OPENROUTER_API_KEY")
    @InlineData("GEMINI_API_KEY")
    @InlineData("GOOGLE_API_KEY")
    @InlineData("GOOGLE_APPLICATION_CREDENTIALS")
    @InlineData("GOOGLE_CLOUD_PROJECT")
    @InlineData("GOOGLE_CLOUD_LOCATION")
    @InlineData("AWS_BEARER_TOKEN_BEDROCK")
    @InlineData("AWS_REGION")
    @InlineData("AWS_DEFAULT_REGION")
    @InlineData("COPILOT_GITHUB_TOKEN")
    @InlineData("GITHUB_TOKEN")
    @InlineData("GH_TOKEN")
    @InlineData("IDENTITY_ENDPOINT")
    @InlineData("IDENTITY_HEADER")
    public func ProviderVariablesAreNotReadOrUsed(name string) {
        let previous = Environment.GetEnvironmentVariable(name)
        Assert.False(EnvironmentKnobRegistry.IsRegistered(name))
        using let directory = TestTempDirectory("provider-env")
        let data = WrapperArgumentTests.PrivateDataDirectory(directory)
        try {
            Environment.SetEnvironmentVariable(name, "ambient-provider-canary")
            for standalone in []bool{false, true} {
                using let errors = StringWriter()
                EnvironmentKnobRegistry.Process.ResetAudit()
                let before = EnvironmentKnobRegistry.Process.SnapshotReads()
                let process = Process()
                let (launch, diagnostic, _) = LaunchArguments.Parse([]string{"--data-dir=$data"})
                Assert.Null(diagnostic)
                let id = if standalone {
                    StandaloneRuntime(process, TimeProvider.System, errors).HostStartParsed(launch!!, false)
                } else {
                    // Containment-helper startup is tested separately; this audit needs no child.
                    EmbeddedHostStart.StartValidated(process, launch!!, Dictionary[string, string](), 0U,
                        errors, EnvironmentKnobRegistry.Process, TimeProvider.System, OperatingSystem.IsWindows(), false, nil, nil)
                }
                Assert.True(id != 0U, "Provider environment startup (standalone=$standalone) returned server ID $id. Stderr: $errors")
                using let engine = process.FindServer(id)!!
                Assert.False(engine.Environment.Value.TryGet(name, out _))
                using let unconfigured = engine.OpenSession(CancellationToken.None)
                AssertNoProvider(unconfigured)
                Assert.Null(unconfigured.ModelSelection.Model)
                using let configured = engine.OpenSession(CancellationToken.None,
                    sessionOptions: JsonElement.Parse("{\"provider\":{\"baseUrl\":\"https://fixture.invalid/v1\"},\"model\":\"explicit\"}"))
                Assert.Equal("explicit", configured.ModelSelection.Model)
                let provider = configured.Providers.Resolve(key).Configuration
                Assert.Equal("https://fixture.invalid/v1", provider.BaseUrl)
                Assert.Empty(provider.BuildHeaders(Uri(provider.BaseUrl), Array.Empty[FetchHeader]()))
                if name is "IDENTITY_ENDPOINT" or "IDENTITY_HEADER" {
                    let options = JsonElement.Parse("{\"provider\":{\"type\":\"azure\",\"azure\":{\"managedIdentity\":true}}," +
                        "\"model\":\"explicit\"}")
                    let failure = Assert.Throws[StructuredRequestException](() ->
                        engine.OpenSession(CancellationToken.None, sessionOptions: options))
                    Assert.Equal(-32602, failure.Error.Code)
                }
                let beforeClient = EnvironmentKnobRegistry.Process.SnapshotReads()
                let _ = engine.Fetch.CreateProviderClient()
                let after = EnvironmentKnobRegistry.Process.SnapshotReads()
                Assert.Equal(before.DroppedCount, after.DroppedCount)
                Assert.True(after.Reads.Length > before.Reads.Length)
                if standalone {
                    Assert.True(after.Reads.Length > beforeClient.Reads.Length)
                    for i in beforeClient.Reads.Length ... after.Reads.Length {
                        Assert.True(after.Reads[i].Name is
                            "https_proxy" or "HTTPS_PROXY" or "http_proxy" or "HTTP_PROXY" or "no_proxy" or "NO_PROXY" or "GALAXY_SYSTEM_PROXY")
                    }
                } else { Assert.Equal(beforeClient.Reads.Length, after.Reads.Length) }
                for i in before.Reads.Length ... after.Reads.Length {
                    Assert.False(string.Equals(name, after.Reads[i].Name, StringComparison.OrdinalIgnoreCase))
                }
            }
        } finally {
            Environment.SetEnvironmentVariable(name, previous)
        }
    }

    private func AssertRejected(body string, message string, exact bool = false) {
        using let engine = Process().OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse(body)
        let failure = Assert.Throws[StructuredRequestException](() ->
            engine.OpenSession(CancellationToken.None, publicId: "not-published", sessionOptions: options))
        Assert.Equal(-32602, failure.Error.Code)
        if exact { Assert.Equal(message, failure.Error.Message) } else { Assert.Contains(message, failure.Error.Message) }
        Assert.Null(engine.FindSession("not-published"))
    }

    private func AssertNoProvider(session SessionScope) {
        let _ = Assert.Throws[ProviderHttpConfigurationException](() -> session.Providers.Resolve(key))
    }

    private func Process() ProcessScope -> ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
}
