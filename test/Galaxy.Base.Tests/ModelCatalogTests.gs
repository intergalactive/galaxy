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
                if row.Line != CatalogVendor.Unknown && limits.Prompt != window - output { exceptions.Add(row.Id) }
            }
        }
        Assert.True(exceptions.SetEquals([]string{"gpt-oss-20b", "gpt-oss-120b"}))
        Assert.True(catalog.Rows["llama-3.3-70b-instruct"].Limits.HasLimits)

        let lifecycle = Cases("lifecycle")
        Assert.Equal(lifecycle.Length, catalog.Rows.Values.Count(row -> row.Lifecycle != nil))
        for expected in lifecycle {
            let item = catalog.Rows[expected[1]].Lifecycle!!
            let status = if item.Status == CatalogLifecycleStatus.LimitedAvailability { "limited-availability" }
                         else { item.Status.ToString().ToLowerInvariant() }
            Assert.Equal(string.Join("|", expected), string.Join("|", []string{
                "lifecycle", expected[1], status, DateText(item.Date), DateText(item.EndDate), item.RedirectTo ?? "-"
            }))
        }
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
        Assert.Equal("LMHXM", catalog.ResolveEfforts("gpt-7-foo", "openai", "api.openai.com").Code)
        Assert.Equal("(none)", catalog.ResolveEfforts("gpt-41-deploy", "openai", "api.openai.com").Code)
        Assert.Equal("LMHX", catalog.ResolveEfforts("x-ai/grok-9", "openrouter").Code)
        Assert.Equal("(none)", catalog.ResolveEfforts("gpt-7-foo", "openai", "example.com").Code)
        Assert.Equal("LMH", catalog.ResolveEfforts("openai/gpt-oss-20b", "openrouter").Code)
        Assert.Equal("LMHX", catalog.ResolveEfforts("x-ai/grok-4.7:free", "openrouter").Code)
        Assert.Equal("(none)", catalog.ResolveEfforts("claude-haiku-4.5", "anthropic").Code)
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
    @InlineData("lifecycle|missing|retired|-|-|-", "no row: missing")
    @InlineData("lifecycle|known|deprecated|-|-|missing", "no row: missing")
    @InlineData("list|Supported|missing", "no row: missing")
    @InlineData("list|99|missing", "Unknown model list: 99")
    public func LoaderRejectsDanglingReferences(record string, message string) {
        using let reader = StringReader("row|Unknown|known|-|-|-|-|-|(none)|-|-\n" + record)
        let error = Assert.Throws[InvalidDataException](() -> { let _ = ModelCatalogReader.Read(reader) })
        Assert.Contains(message, error.Message)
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
            "lifecycle|claude-retired-fixture|retired|2025-01-01|2025-02-01|visible-fixture\n" +
            "lifecycle|partial-fixture|deprecated|-|-|visible-fixture\n" +
            "lifecycle|grok-vendor-fixture|limited-availability|-|-|-\n" +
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
        Assert.Equal("2025-01-01", DateText(retired.Lifecycle!!.Date))
        Assert.Equal("2025-02-01", DateText(retired.Lifecycle!!.EndDate))
        Assert.Equal("visible-fixture", retired.Lifecycle!!.RedirectTo)
        let partial = fixture.Rows["partial-fixture"]
        Assert.True(partial.Limits.HasLimits)
        Assert.Null(partial.Limits.Output)
        Assert.Equal(CatalogLifecycleStatus.Deprecated, partial.Lifecycle!!.Status)
        Assert.Null(partial.Lifecycle!!.Date)
        Assert.Equal("visible-fixture", partial.Lifecycle!!.RedirectTo)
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
