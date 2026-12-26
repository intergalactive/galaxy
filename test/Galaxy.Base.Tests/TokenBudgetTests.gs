package Galaxy.Base.Tests

import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Tokens
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Immutable
import System.Globalization
import System.Text.Json
import Xunit

public class TokenBudgetTests {
    @Fact
    public func TokenRanksAreEmbeddedInTheBaseAssembly() {
        Assert.Contains("Galaxy.Tokens.o200k_base", typeof(O200kTokenizer).Assembly.GetManifestResourceNames())
    }

    @Fact
    public func SharedTokenizerMatchesGoldenWithoutProvider() {
        Assert.Equal(13, O200kTokenizer.Count("Hello, 世界! 𐐀𐐨"))
    }

    @Fact
    public func EmptyAndSampledTextDoNotPolluteExactCounts() {
        let counts = SessionTokenCounts()
        let tally = PromptTokenTally(counts)
        tally.AddText("")
        tally.AddToolDefinitions("[]", false)
        Assert.Equal(TokenCount(0m), tally.Result)
        let text = String('a', 8192)
        Assert.True(counts.Count(text, 64).Approximate)
        Assert.Equal(TokenCount(1024m), counts.Count(text))
        Assert.Equal(TokenCount(1m), counts.Count("hello", 64))
    }

    @Fact
    public func MessageToolImageAndFileBaseCounts() {
        let request = JsonElement.Parse("{\"messages\":[" +
            "{\"role\":\"user\",\"name\":\"name\",\"content\":\"hello\"}," +
            "{\"role\":\"assistant\",\"content\":\"\",\"reasoning_text\":\"hello\",\"tool_calls\":[" +
            "{\"id\":\"1\",\"type\":\"function\",\"function\":{\"name\":\"tool\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"1\",\"content\":\"hello\"}," +
            "{\"role\":\"user\",\"content\":[" +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"fixture\",\"detail\":\"low\"}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"fixture\"}}," +
            "{\"type\":\"file\",\"file\":{\"filename\":\"a.txt\",\"file_data\":\"data:text/plain;base64,YWJjZGU=\"}}]}]," +
            "\"tools\":[{}]}")
        let regular = Estimator("regular")
        // 22 framing + 7 text + 8 tools + 1190 images + (5 + 5)/4 file.
        Assert.Equal(TokenCount(1229.5m), regular.Count(request).BaseCount)
        let renamed = JsonElement.Parse(request.GetRawText().Replace("a.txt", "a.txt.more"))
        Assert.Equal(1.25m, regular.Count(renamed).BaseCount.Tokens - regular.Count(request).BaseCount.Tokens)
        let document = PromptTokenTally(SessionTokenCounts())
        document.AddFile("é", "😺")
        Assert.Equal(0.75m, document.Result.Tokens)
        let claude = ModelTokenEstimator(SessionTokenCounts(), ProviderKey("fixture", ProviderKind.Anthropic), "claude",
            ModelTokenPolicy.Resolve("claude-sonnet-5.5", "anthropic"))
        Assert.Equal(TokenCount(1548.3m), claude.Count(request).BaseCount)
    }

    @Fact
    public func TextDataUrlsCountUtf16UnitsAndBinaryDataUrlsCountBytes() {
        let estimator = Estimator("file-units")
        for (encoded, expected) in [](string, decimal){
            ("漢", 5.25m),
            ("data:text/plain;charset=utf-8;base64,5ryi", 5.25m),
            ("data:text/plain,%C3%A9", 5.25m),
            ("data:text/plain,%F0%9F%98%BA", 5.5m),
            ("data:text/plain;charset=utf-16le;base64,QQA=", 5.25m),
            ("data:text/plain;charset=UTF-16BE,%00%41", 5.25m),
            ("data:text/plain;charset=utf-16,%FF%FEA%00", 5.25m),
            ("data:text/plain;charset=unsupported;base64,5ryi", 5.75m),
            ("data:application/octet-stream;base64,5ryi", 5.75m),
            ("data:application/octet-stream;base64,YQ%3D%3D", 5.25m),
            ("data:application/octet-stream,%C3%A9", 5.5m),
            ("data:application/octet-stream,é", 5.5m),
            ("data:application/octet-stream,漢", 5.75m)
        } {
            let request = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":[" +
                "{\"type\":\"file\",\"file\":{\"filename\":\"file\",\"file_data\":\"$encoded\"}}]}]}")
            Assert.Equal(TokenCount(expected), estimator.Count(request).BaseCount)
        }
    }

    @Fact
    public func CalibrationSharesRatiosAndRejectsUnusableUsage() {
        let first = Estimator("calibration")
        let second = Estimator("calibration")
        let baseline = TokenCount(100m)
        first.Observe(baseline, 300L)
        first.Observe(baseline, nil)
        first.Observe(baseline, 150L, true)
        Assert.Equal(100L, second.Estimate(baseline).Estimate)
        first.Observe(baseline, 150L)
        Assert.Equal(110L, second.Estimate(baseline).Estimate)
        Assert.Equal(100L, second.Estimate(baseline).UncalibratedEstimate)
        Assert.Equal(2L, second.Estimate(TokenCount(1.01m)).UncalibratedEstimate)
        Assert.Equal(100L, Estimator("another-wire").Estimate(baseline).Estimate)
    }

    @Theory
    @InlineData(120000.0, 128000.0, 16000.0, 112000.0)
    @InlineData(100000.0, 128000.0, 16000.0, 100000.0)
    @InlineData(0.0, 128000.0, 16000.0, 112000.0)
    @InlineData(0.0, 0.0, 16000.0, 50000.0)
    public func BudgetUsesPromptLimitAndOutputReservation(prompt float64, context float64, output float64,
                                                           expected float64) {
        Assert.Equal(expected, ContextBudget.Effective(prompt, context, output, 50000.0))
    }

    @Fact
    public func AdvertisedLimitsHaveExactErrorsAndInvalidLimitsFail() {
        let full = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = ContextBudget.Effective(128000.0, 128000.0, 128000.0, 0.0)
        })
        let expected = InterfaceStrings.Format(StringKeys.SX_019,
            []StringSlot{StringSlot("output", "128000"), StringSlot("context", "128000")})
        Assert.Equal("Output token reservation 128000 leaves no room in the 128000-token context window", expected)
        Assert.Equal(expected, full.Message)
        let above = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = ContextBudget.Effective(100.0, 0.0, 20.0, 0.0, 16.0)
        })
        Assert.Equal("Output token limit 20 exceeds the advertised maximum of 16 tokens", above.Message)
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> { let _ = ContextBudget.Effective(-1.0, 0.0, 0.0, 0.0) })
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> { let _ = ContextBudget.Effective(0.0, double.NaN, 0.0, 0.0) })
    }

    @Theory
    @InlineData(96000L, 112000L, 96000.0)
    @InlineData(0L, 112000L, 112000.0)
    @InlineData(nil, 112000L, 112000.0)
    @InlineData(0L, 0L, 64000.0)
    public func LongContextPrefersConfiguredThenStaticWithoutACatalogLimit(
        declared int64?, staticLimit int64, expected float64) {
        let entry = ModelCatalogEntry("fixture", "fixture",
            Capabilities: ModelCatalogCapabilities(Limits: ModelCatalogLimits(MaxPromptTokens: 64000L)),
            SupportedContextTiers: ImmutableArray.Create(ContextTier.LongContext),
            StaticLongContextPromptTokens: staticLimit,
            ConfiguredLongContextPromptTokens: declared)
        Assert.Equal(expected, ContextBudget.ForModel(entry, 0.0, 0.0, ContextTier.LongContext))
        Assert.Equal(64000.0, ContextBudget.ForModel(entry, 0.0, 0.0, ContextTier.Default))
    }

    @Theory
    @InlineData(90000L, "96000", "120000", 80000L, 90000.0)
    @InlineData(0L, "96000", "120000", 80000L, 96000.0)
    @InlineData(nil, "120000", "96000", 80000L, 112000.0)
    @InlineData(0L, "0", "105000", 80000L, 105000.0)
    @InlineData(nil, "null", "105000", 80000L, 105000.0)
    @InlineData(nil, "4294967296", "105000", 80000L, 105000.0)
    @InlineData(nil, nil, "105000", 80000L, 105000.0)
    @InlineData(nil, "\"96000\"", "105000.000000000000000000000001", 80000L, 80000.0)
    @InlineData(nil, "-1", "null", nil, 64000.0)
    public func CopilotCatalogLimitFallsBetweenDeclaredAndStatic(
        declared int64?, capability string?, billing string, staticLimit int64?, expected float64) {
        using let config = ProviderConfiguration.Validate(ProviderConfig{
            BaseUrl: "https://provider.invalid", ModelId: "fixture",
            ModelCapabilities: if let count = declared {
                JsonElement.Parse("{\"limits\":{\"max_long_context_prompt_tokens\":" +
                    count.ToString(CultureInfo.InvariantCulture) + "}}")
            } else { default(JsonElement) }
        }, RedactionFilter(TimeProvider.System), _ -> {})
        let configured = config.CatalogModel("test", "fixture", 0, true, ModelCatalog.BuiltIn, nil).Entry
        let discovered = DiscoverLongContextModel(ProviderType.GitHubCopilot, capability, billing)
        let entry = discovered with {
            StaticLongContextPromptTokens = staticLimit,
            ConfiguredLongContextPromptTokens = configured.ConfiguredLongContextPromptTokens
        }
        Assert.Equal(64000.0, ContextBudget.ForModel(entry, 16000.0, 0.0))
        Assert.Equal(expected, ContextBudget.ForModel(entry, 16000.0, 0.0, ContextTier.LongContext))
    }

    @Fact
    public func DiscoveredLongContextCapabilityIsNotAConfiguredOverride() {
        let entry = DiscoverLongContextModel(ProviderType.OpenAi, "96000", "120000")
        Assert.Equal(96000L, entry.Capabilities!!.Limits!!.LongContextPromptTokens)
        Assert.Null(entry.ConfiguredLongContextPromptTokens)
        Assert.Null(entry.CatalogLongContextPromptTokens)
        Assert.Null(entry.Billing)
        Assert.Equal(64000.0, ContextBudget.ForModel(entry, 16000.0, 128000.0, ContextTier.LongContext))
    }

    @Theory
    @InlineData(200000L, 128000.0)
    @InlineData(100000L, 84000.0)
    public func ServedWindowCanOnlyReduceTheDefaultPromptBudget(servedWindow int64, expected float64) {
        let entry = ModelCatalogEntry("fixture", "fixture", Capabilities: ModelCatalogCapabilities(
            Limits: ModelCatalogLimits(ServedContextWindowTokens: servedWindow)))
        Assert.Equal(128000.0, ContextBudget.ForModel(entry, 16000.0, 128000.0))
        Assert.Equal(expected, ContextBudget.ForModel(entry, 16000.0, 128000.0, applyServedWindow: true))
    }

    @Fact
    public func LongContextStillRespectsTierSupportAndBudgetCaps() {
        let entry = ModelCatalogEntry("fixture", "fixture",
            Capabilities: ModelCatalogCapabilities(Limits: ModelCatalogLimits(128000L, 64000L, 16000L, 100000L)),
            ConfiguredLongContextPromptTokens: 120000L)
        Assert.Equal(64000.0, ContextBudget.ForModel(entry, 16000.0, 0.0, ContextTier.LongContext))
        let supported = entry with { SupportedContextTiers = ImmutableArray.Create(ContextTier.LongContext) }
        Assert.Equal(112000.0, ContextBudget.ForModel(supported, 16000.0, 0.0, ContextTier.LongContext))
        Assert.Equal(84000.0, ContextBudget.ForModel(supported, 16000.0, 0.0, ContextTier.LongContext, applyServedWindow: true))
        let _ = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = ContextBudget.ForModel(supported, 16001.0, 0.0, ContextTier.LongContext)
        })
    }

    private func DiscoverLongContextModel(providerType string, capability string?, billing string) ModelCatalogEntry {
        let tier = if capability == nil { "" } else { ",\"max_long_context_prompt_tokens\":" + capability }
        let response = JsonElement.Parse("[{\"id\":\"fixture\",\"name\":\"fixture\"," +
            "\"supportedContextTiers\":[\"long_context\"]," +
            "\"capabilities\":{\"limits\":{\"max_prompt_tokens\":64000,\"max_context_window_tokens\":128000" +
            tier + "}},\"billing\":{\"token_prices\":{\"long_context\":{\"max_prompt_tokens\":" + billing + "}}}}]")
        return Assert.Single(ModelCatalogEntryReader.ReadList(response, providerType))
    }

    private func Estimator(model string) ModelTokenEstimator ->
        ModelTokenEstimator(SessionTokenCounts(), ProviderKey("fixture", ProviderKind.OpenAi), model,
            ModelTokenPolicy.Resolve(model, "openai"))
}
