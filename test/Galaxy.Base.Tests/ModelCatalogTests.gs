package Galaxy.Base.Tests

import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import Xunit

public class ModelCatalogTests {
    private let catalog ModelCatalog = ModelCatalog.BuiltIn

    @Fact
    public func RowsAndLifecycleMatchGolden() {
        let rows = Cases("row")
        Assert.Equal(rows.Length, catalog.Rows.Count)
        let exceptions = HashSet[string](StringComparer.Ordinal)
        for expected in rows {
            let row = catalog.Rows[expected[2]]
            let limits = row.Limits
            let preference = if let value = row.ResponsesPreference { if value { "yes" } else { "no" } }
                             else { "-" }
            let endpoints = if expected[7] == "-" { Array.Empty[string]() }
                            else { catalog.EndpointSets[expected[7]].ToArray() }
            Assert.Equal(endpoints, row.Endpoints)
            let vendor = if row.Line == CatalogVendor.Unknown { "Other" } else { row.Line.ToString() }
            Assert.Equal(string.Join("|", expected), string.Join("|", []string{
                "row", vendor, row.Id, Limit(limits.Prompt), Limit(limits.Context), Limit(limits.Output),
                preference, expected[7], row.Efforts.Code, Effort(row.AgentDefault), Effort(row.CliDefault), row.Tier ?? "-"
            }))
            if let window = limits.Context, let output = limits.Output {
                if row.Line is (CatalogVendor.Anthropic or CatalogVendor.OpenAI or CatalogVendor.Google) &&
                    limits.Prompt != window - output { exceptions.Add(row.Id) }
            }
        }
        Assert.True(exceptions.SetEquals([]string{"gpt-oss-20b", "gpt-oss-120b"}))
        Assert.True(catalog.Rows["llama-3.3-70b-instruct"].Limits.HasLimits)

        Assert.All(catalog.Rows.Values, row -> Assert.Null(row.Lifecycle))
    }

    @Fact
    public func EffortAndEndpointShorthandsMatchGolden() {
        let efforts = Cases("effort")
        let order = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}
        Assert.Equal(efforts.Length, catalog.EffortSets.Count)
        for expected in efforts {
            let parsed = catalog.ParseEfforts(expected[1])
            let levels = parsed.Levels.Select(level -> Effort(level)).ToArray()
            Assert.Equal(expected[2], string.Join(",", levels))
            Assert.Equal(order.Where(level -> levels.Contains(level)), levels)
        }
        Assert.Equal(CatalogEffortKind.None, catalog.ParseEfforts("(none)").Kind)
        Assert.Equal(CatalogEffortKind.Fixed, catalog.ParseEfforts("(fixed)").Kind)
        Assert.Equal(CatalogEffortKind.Vendor, catalog.ParseEfforts("(from vendor)").Kind)
        let endpoints = Cases("endpoint")
        Assert.Equal(endpoints.Length, catalog.EndpointSets.Count)
        for expected in endpoints {
            Assert.Equal(expected[2], string.Join(",", catalog.EndpointSets[expected[1]]))
        }
    }

    @Fact
    public func LegacyAliasesMatchGolden() {
        let aliases = Cases("alias")
        Assert.Equal(aliases.Length, catalog.Rows.Values.Sum(row -> row.Aliases.Length))
        for expected in aliases {
            let row = catalog.FindExactOrAlias(expected[1])!!
            Assert.Equal(expected[2], row.Id)
            Assert.Contains(expected[1], row.Aliases)
        }
        Assert.Null(catalog.FindExactOrAlias("gemini-flash-latest"))
    }

    @Theory
    @InlineData("gpt-oss:20b", nil, "gpt-oss-20b", nil, false)
    @InlineData("qwen3-coder:480b-a35b-instruct", nil, "qwen3-coder-480b-a35b-instruct", nil, false)
    @InlineData("claude-haiku:4-5-20251001", nil, "claude-haiku-4.5", nil, false)
    @InlineData("qwen3-coder:30b", nil, nil, nil, false)
    @InlineData("gpt-oss:latest", nil, nil, nil, false)
    @InlineData("gpt-oss:", nil, nil, nil, false)
    @InlineData("chat:latest", nil, nil, nil, false)
    @InlineData("gpt-oss:20b:extra", nil, nil, nil, false)
    @InlineData("claude-sonnet-5:5", nil, nil, nil, false)
    @InlineData("gpt:6.3-sol", nil, nil, nil, false)
    @InlineData("openai/gpt-oss-20b", nil, "gpt-oss-20b", nil, false)
    @InlineData("claude-sonnet-5-5", nil, "claude-sonnet-5.5", nil, true)
    @InlineData("claude-haiku-4-5-20251001", nil, "claude-haiku-4.5", nil, false)
    @InlineData("claude-haiku-4-5-20240229", nil, "claude-haiku-4.5", nil, true)
    @InlineData("claude-haiku-4-5-20230229", nil, nil, nil, false)
    @InlineData("claude-fable-5.3", nil, "claude-fable-5.2", "claude-fable-5.2", false)
    @InlineData("gpt-6.3-sol", nil, "gpt-6.2-sol", "gpt-6.2-sol", false)
    @InlineData("gpt-4.2", nil, nil, nil, false)
    @InlineData("gpt-6-terra", nil, nil, nil, false)
    @InlineData("claude-opus-4.9", nil, "claude-opus-4.8", "claude-opus-4.8", false)
    @InlineData("claude-opus-5-5", nil, "claude-opus-5.5", nil, true)
    @InlineData("claude-opus-5.5-20240229", nil, "claude-opus-5.5", nil, true)
    @InlineData("claude-opus-5-20240229", nil, "claude-opus-5", nil, true)
    @InlineData("gpt-7-sol", nil, nil, nil, false)
    @InlineData("gpt-6.05-sol", nil, nil, nil, false)
    @InlineData("claude-opus-5-5-fast", nil, nil, nil, false)
    @InlineData("claude-opus-5-5-fast-20260101", nil, nil, nil, false)
    @InlineData("claude-opus-5-5-20260101-fast", nil, nil, nil, false)
    @InlineData("claude-opus-5-5-20261340", nil, nil, nil, false)
    @InlineData("20261340", nil, nil, nil, false)
    @InlineData("~openai/gpt-6.3-sol:nitro", "openrouter", "gpt-6.2-sol", nil, false)
    @InlineData("anthropic/claude-sonnet-5-5:free", "openrouter", "claude-sonnet-5.5", nil, true)
    @InlineData("anthropic.claude-opus-5-5-v1", "anthropic-bedrock", "claude-opus-5.5", nil, true)
    @InlineData("us.anthropic.claude-haiku-4-5-20240229-v1:0", "anthropic-bedrock", "claude-haiku-4.5", nil, true)
    @InlineData("claude-haiku-4-5@20240229", "anthropic-vertex", "claude-haiku-4.5", nil, true)
    @InlineData("openai/gpt-oss:20b", "openrouter", nil, nil, false)
    @InlineData("meta/muse-wonder", "openrouter", "muse-wonder-1.0", nil, false)
    @InlineData("meta/muse-glimmer-1.5", "openrouter", "meta/muse-glimmer-1.5", "meta/muse-glimmer-1.5", false)
    public func CatalogLookupKeepsMatchingModesDistinct(
        id string, providerType string?, expected string?, nearest string?, hasLimits bool) {
        Assert.Equal(expected, catalog.Find(id, providerType)?.Id)
        Assert.Equal(nearest, catalog.FindNearest(id)?.Id)
        Assert.Equal(hasLimits, catalog.HasCataloguedLimits(id, providerType))
        let exact = if expected == id { expected } else { nil }
        Assert.Equal(exact, catalog.FindExact(id)?.Id)
    }

    @Fact
    public func RefusalFallbackRequiresClaudeAliasRowsToAgree() {
        let fixture = ReadFixture(
            "effort|(none)|\n" +
            "row|Anthropic|claude-fixture-9.2|-|100|10|-|-|(none)|-|-\n" +
            "row|Anthropic|claude-fixture-9-2|-|100|10|-|-|(none)|-|-\n" +
            "row|Anthropic|claude-fixture-9.2-20241231|-|100|10|-|-|(none)|-|-\n" +
            "row|Anthropic|claude-fixture-9.3-20241231|-|100|10|-|-|(none)|-|-\n" +
            "row|Anthropic|claude-fixture-9.3-20240229|-|100|10|-|-|(none)|-|-\n" +
            "alias|claude-fixture-9-2-20251001|claude-fixture-9-2\n" +
            "alias|claude-fixture-9-2-fast|claude-fixture-9-2\n" +
            "alias|claude-9-2-fixture|claude-fixture-9-2\n" +
            "list|Supported|\nlist|Recommended|\nlist|New|\nlist|Hidden|\n" +
            "list|SubagentOnly|\nlist|Excluded|\nlist|NotAutomaticDefault|\n")
        let alias = "claude-fixture-9-2-20240229"
        Assert.Equal("claude-fixture-9.2", fixture.Find(alias)?.Id)
        Assert.Equal("claude-fixture-9-2", fixture.Find("claude-fixture-9-2-20251001")?.Id)
        Assert.Equal("claude-fixture-9-2", fixture.Find("claude-9-2-fixture")?.Id)
        Assert.Equal("claude-fixture-9.3-20240229", fixture.Find("claude-fixture-9-3-20241230")?.Id)
        Assert.Null(fixture.Find("claude-9-2-fixture-20240229"))
        Assert.Null(ModelCatalogLookup.ClaudeVersion("claude--9.2"))
        Assert.Null(ModelCatalogLookup.ClaudeVersion("claude-two-families-9.2"))
        Assert.Null(fixture.Find("claude-fixture-9-2-fast"))
        Assert.Null(fixture.FindRefusalFallback("claude-fixture-9-2-fast", _ -> "fallback"))
        Assert.Equal("agreed", fixture.FindRefusalFallback(alias, _ -> "agreed"))
        Assert.Null(fixture.FindRefusalFallback(alias, row -> row.Id))
        Assert.Null(fixture.FindRefusalFallback(alias, row -> if row.Id == "claude-fixture-9.2" { "fallback" } else { nil }))
        Assert.Null(fixture.FindRefusalFallback("claude-fixture-9-2-20251001", row -> row.Id))
        Assert.Equal("claude-fixture-9-2", fixture.FindRefusalFallback("claude-fixture-9-2", row -> row.Id))
        Assert.Null(catalog.FindRefusalFallback("claude-fable-5.3", _ -> "fallback"))
    }

    @Fact
    public func NearestVersionRespectsExclusionsAndFastVariants() {
        let fixture = ReadFixture(
            "effort|(none)|\nendpoint|CR|/chat/completions,/responses\n" +
            "row|OpenAI|gpt-4|-|100|10|-|-|(none)|-|-\n" +
            "row|OpenAI|gpt-9|-|100|10|-|-|(none)|-|-\n" +
            "row|OpenAI|gpt-9.1|-|100|10|-|-|(none)|-|-\n" +
            "row|OpenAI|gpt-9-nano|-|100|10|yes|CR|(none)|-|-\n" +
            "row|Anthropic|claude-fixture-9.2-fast|-|100|10|-|-|(none)|-|-\n" +
            "row|Anthropic|claude-other-9.2|-|100|10|-|-|(none)|-|-\n" +
            "alias|anthropic/claude-other-9.2-fast|claude-other-9.2\n" +
            "alias|claude-fixture-9-2|claude-fixture-9.2-fast\n" +
            "list|Supported|\nlist|Recommended|\nlist|New|\nlist|Hidden|\n" +
            "list|SubagentOnly|\nlist|Excluded|gpt-9.1\nlist|NotAutomaticDefault|\n")
        Assert.True(fixture.HasCataloguedLimits("gpt-4"))
        Assert.Null(fixture.FindNearest("gpt-4.2"))
        Assert.True(fixture.HasCataloguedLimits("gpt-9.1"))
        Assert.Equal("gpt-9", fixture.FindNearest("gpt-9.2")?.Id)
        Assert.Equal("gpt-9-nano", fixture.FindNearest("gpt-9.1-nano")?.Id)
        Assert.False(fixture.PrefersResponses("gpt-9.1-nano"))
        Assert.Equal("claude-fixture-9.2-fast", fixture.FindNearest("claude-fixture-9.2-fast")?.Id)
        Assert.True(fixture.HasCataloguedLimits("claude-fixture-9.2-fast"))
        Assert.Null(fixture.FindNearest("claude-fixture-9-2-fast"))
        Assert.True(fixture.HasCataloguedLimits("claude-fixture-9-2-fast"))
        Assert.Null(fixture.Find("claude-fixture-9.2"))
        Assert.Null(fixture.Find("claude-fixture-9-2"))
        Assert.Null(fixture.Find("anthropic/claude-other-9.2-fast"))
    }

    @Fact
    public func RankAndVisibilityOrderMatchesGolden() {
        let lists = Cases("list")
        Assert.Equal(lists.Length, catalog.Lists.Count)
        for expected in lists {
            let name = Enum.Parse[CatalogList](expected[1])
            let members = catalog.Lists[name]
            Assert.Equal(expected[2], string.Join(",", members))
            for id in members { Assert.NotNull(catalog.FindExact(id)) }
        }
        Assert.False(catalog.DefaultCandidates.Intersect(catalog.Lists[CatalogList.Hidden]).Any())
        Assert.DoesNotContain("gpt-6.2-astra", catalog.DefaultCandidates)
        Assert.Equal("gpt-6.1-sol", catalog.DefaultCandidates.First(id -> id.StartsWith("gpt-", StringComparison.Ordinal)))
    }

    @Fact
    public func VendorRulesAndFallbacksMatchGolden() {
        let rules = Cases("vendor")
        Assert.Equal(rules.Length, catalog.VendorRules.Length)
        for idx in 0 ... rules.Length {
            let rule = catalog.VendorRules[idx]
            Assert.Equal(string.Join("|", rules[idx]), "vendor|${rule.Prefix}|${rule.Vendor}|${rule.Ceiling.Code}")
        }
        Assert.Equal("LMHXM", catalog.ResolveEfforts("gpt-7-foo", "openai", CatalogVendor.OpenAI).Code)
        Assert.Equal("(none)", catalog.ResolveEfforts("gpt-41-deploy", "openai", CatalogVendor.OpenAI).Code)
        Assert.Equal("LMHX", catalog.ResolveEfforts("x-ai/grok-9", "openrouter").Code)
        Assert.Equal("(none)", catalog.ResolveEfforts("gpt-7-foo", "openai", CatalogVendor.Unknown).Code)
        Assert.Equal("LMH", catalog.ResolveEfforts("openai/gpt-oss-20b", "openrouter").Code)
        Assert.Equal("LMHX", catalog.ResolveEfforts("x-ai/grok-4.7:free", "openrouter").Code)
        Assert.Equal("(none)", catalog.ResolveEfforts("claude-haiku-4.5", "anthropic").Code)
        Assert.Equal("LMHXM", catalog.ResolveEfforts("claude-sonnet-5-5", "anthropic").Code)
    }

    @Theory
    @InlineData("chat-latest", false)
    @InlineData("openai/gpt-chat-latest", false)
    @InlineData("gpt-6.3-astra", true)
    @InlineData("grok-4.7", true)
    @InlineData("claude-haiku-4.5", false)
    @InlineData("gpt-7-foo", true)
    @InlineData("gpt4", false)
    public func ResponsesPreferenceUsesMetadataBeforeGeneration(id string, expected bool) {
        Assert.Equal(expected, catalog.PrefersResponses(id))
    }

    @Theory
    @InlineData("alias|old|missing", "no row: missing")
    @InlineData("lifecycle|missing|retired|-|-", "no row: missing")
    @InlineData("lifecycle|known|deprecated|-|-|redirect", "Invalid model catalog record")
    @InlineData("list|Supported|missing", "no row: missing")
    @InlineData("list|99|missing", "Unknown model list: 99")
    public func LoaderRejectsDanglingReferences(record string, message string) {
        using let reader = StringReader("row|Unknown|known|-|-|-|-|-|(none)|-|-\n" + record)
        let error = Assert.Throws[InvalidDataException](() -> { let _ = ModelCatalogReader.Read(reader) })
        Assert.Contains(message, error.Message)
    }

    @Fact
    public func LoaderRejectsDuplicateVersionsEvenWhenOneRowIsExcluded() {
        let error = Assert.Throws[InvalidDataException](() -> {
            let _ = ReadFixture(
                "effort|(none)|\n" +
                "row|Unknown|x-5|-|-|-|-|-|(none)|-|-\n" +
                "row|Unknown|x-5.0|-|-|-|-|-|(none)|-|-\n" +
                "list|Supported|\nlist|Recommended|\nlist|New|\nlist|Hidden|\n" +
                "list|SubagentOnly|\nlist|Excluded|x-5\nlist|NotAutomaticDefault|\n")
        })
        Assert.Contains("Duplicate model catalog version", error.Message)
    }

    @Fact
    public func OverlayValidationChecksNewVersionsAgainstBuiltInRows() {
        catalog.ValidateOverlayVersions([]string{"claude-opus-5"})
        let error = Assert.Throws[InvalidDataException](() ->
            catalog.ValidateOverlayVersions([]string{"claude-opus-5.0"}))
        Assert.Contains("Duplicate model catalog version: claude-opus-5 and claude-opus-5.0.", error.Message)
        let repeated = Assert.Throws[InvalidDataException](() ->
            catalog.ValidateOverlayVersions([]string{"x-5", "x-5"}))
        Assert.Contains("Duplicate model catalog overlay id: x-5.", repeated.Message)
    }

    @Theory
    @InlineData("openai/gpt-6.1-sol", "gpt-6.1-sol")
    @InlineData("meta/muse-glimmer-1.5", "meta/muse-glimmer-1.5")
    public func QualifiedBehaviorBridgeRetainsExactRowsAndNormalizesUnmatchedIds(id string, expected string) {
        let behavior = catalog.ConfiguredBehaviorId("native", id, ProviderType.OpenRouter)
        let (row, _) = catalog.FindBehaviorMatch(behavior, ProviderType.OpenRouter)
        Assert.Equal(expected, row?.Id)
    }

    @Theory
    @InlineData("XAi", nil, 100, 10, nil)
    @InlineData("MoonshotAi", 75, 100, nil, 75)
    @InlineData("OpenAI", nil, 100, 10, 90)
    public func LimitsDerivePromptOnlyForDesignatedVendors(
        line string, prompt int32?, context int32?, output int32?, expected int32?) {
        let limits = ModelCatalogRules.Limits("fixture", Enum.Parse[CatalogVendor](line), prompt, context, output)
        Assert.Equal(expected, limits.Prompt)
        Assert.Equal(context, limits.Context)
        Assert.Equal(output, limits.Output)
    }

    @Fact
    public func NonPublicCatalogCasesUseSyntheticRows() {
        let fixture = ReadFixture(
            "effort|(none)|\n" +
            "endpoint|CR|/chat/completions,/responses\n" +
            "endpoint|R|/responses\n" +
            "row|Anthropic|claude-retired-fixture|-|-|-|-|-|(none)|-|-\n" +
            "row|Unknown|partial-fixture|12000|16000|-|-|-|(none)|-|-\n" +
            "row|Unknown|gpt-9-both-fixture|-|-|-|yes|CR|(none)|-|-\n" +
            "row|Unknown|responses-fixture|-|-|-|no|R|(none)|-|-\n" +
            "row|Unknown|gpt-9-metadata-fixture|-|-|-|-|-|(none)|-|-\n" +
            "row|Unknown|grok-vendor-fixture|-|-|-|-|-|(from vendor)|-|-\n" +
            "row|Unknown|visible-fixture|-|-|-|-|-|(none)|-|-\n" +
            "lifecycle|claude-retired-fixture|retired|2099-01-01|2099-02-01\n" +
            "lifecycle|partial-fixture|deprecated|-|-\n" +
            "lifecycle|grok-vendor-fixture|limited-availability|-|-\n" +
            "alias|gpt-9-both-alias|gpt-9-both-fixture\n" +
            "alias|responses-alias|responses-fixture\n" +
            "list|Supported|visible-fixture,partial-fixture,gpt-9-both-fixture,responses-fixture\n" +
            "list|Recommended|\nlist|New|\nlist|Hidden|partial-fixture\n" +
            "list|SubagentOnly|responses-fixture\nlist|Excluded|gpt-9-both-fixture\nlist|NotAutomaticDefault|\n" +
            "effort|LMHX|low,medium,high,xhigh\nvendor|grok-|XAi|LMHX\n")
        let retired = fixture.Rows["claude-retired-fixture"]
        Assert.False(retired.Limits.HasLimits)
        Assert.Null(retired.Tier)
        Assert.Equal(CatalogLifecycleStatus.Retired, retired.Lifecycle!!.Status)
        Assert.Equal("2099-01-01", DateText(retired.Lifecycle!!.Date))
        Assert.Equal("2099-02-01", DateText(retired.Lifecycle!!.EndDate))
        Assert.Equal(retired.Id, fixture.Find(retired.Id)?.Id)
        let partial = fixture.Rows["partial-fixture"]
        Assert.True(partial.Limits.HasLimits)
        Assert.Null(partial.Limits.Output)
        Assert.Equal(CatalogLifecycleStatus.Deprecated, partial.Lifecycle!!.Status)
        Assert.Null(partial.Lifecycle!!.Date)
        Assert.Equal(CatalogLifecycleStatus.LimitedAvailability, fixture.Rows["grok-vendor-fixture"].Lifecycle!!.Status)
        Assert.Equal("LMHX", fixture.ResolveEfforts("x-ai/grok-vendor-fixture:free", "openrouter").Code)
        Assert.Equal("visible-fixture", Assert.Single(fixture.DefaultCandidates))
        Assert.False(fixture.PrefersResponses("gpt-9-both-fixture"))
        Assert.False(fixture.PrefersResponses("gpt-9-both-alias"))
        Assert.True(fixture.PrefersResponses("responses-fixture"))
        Assert.True(fixture.PrefersResponses("responses-alias"))
        Assert.True(fixture.PrefersResponses("gpt-9-metadata-fixture"))
    }

    private func ReadFixture(text string) ModelCatalog {
        using let reader = StringReader(text)
        return ModelCatalogReader.Read(reader)
    }

    private func Cases(kind string) [][]string ->
        File.ReadLines(Path.Combine(AppContext.BaseDirectory, "model-catalog.golden.txt"))
            .Where(line -> line.StartsWith(kind + "|", StringComparison.Ordinal))
            .Select(line -> line.Split('|')).ToArray()

    private func Limit(value int32?) string -> value?.ToString(CultureInfo.InvariantCulture) ?? "-"
    private func DateText(value DateOnly?) string -> value?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) ?? "-"
    private func Effort(value CatalogEffort?) string -> value?.ToString().ToLowerInvariant() ?? "-"
}
