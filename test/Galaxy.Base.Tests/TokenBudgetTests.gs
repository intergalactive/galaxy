package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Base.Tokens
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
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

    @Fact
    public func LongContextUsesDeclaredLimitWithoutLiftingWindowCap() {
        let response = JsonElement.Parse("[{\"id\":\"fixture\",\"name\":\"fixture\"," +
            "\"capabilities\":{\"limits\":{\"max_prompt_tokens\":64000,\"max_context_window_tokens\":128000}}," +
            "\"billing\":{\"token_prices\":{\"long_context\":{\"max_prompt_tokens\":120000}}}}]")
        let entry = Assert.Single(ModelCatalogEntryReader.ReadList(response, ProviderType.GitHubCopilot))
        Assert.Equal(64000.0, ContextBudget.ForModel(entry, 16000.0, 0.0))
        Assert.Equal(112000.0, ContextBudget.ForModel(entry, 16000.0, 0.0, ContextTier.LongContext))
    }

    private func Estimator(model string) ModelTokenEstimator ->
        ModelTokenEstimator(SessionTokenCounts(), ProviderKey("fixture", ProviderKind.OpenAi), model,
            ModelTokenPolicy.Resolve(model, "openai"))
}
