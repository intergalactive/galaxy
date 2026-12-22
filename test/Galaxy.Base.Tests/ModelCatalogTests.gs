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
        Assert.True(exceptions.SetEquals([]string{"gpt-4", "gpt-4o", "gpt-4o-2024-05-13", "gpt-oss-20b", "gpt-oss-120b"}))
        Assert.False(catalog.Rows["gpt-5.6-sol-fast"].Limits.HasLimits)
        Assert.True(catalog.Rows["llama-3.3-70b-instruct"].Limits.HasLimits)
        Assert.Null(catalog.Rows["llama-3.3-70b-instruct"].Limits.Output)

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

    @Theory
    @InlineData("gpt-oss:20b", nil, "gpt-oss-20b", nil, false)
    @InlineData("o3:mini", nil, "o3-mini", nil, false)
    @InlineData("o3:2025-04-16", nil, "o3", nil, false)
    @InlineData("qwen3-coder:30b", nil, nil, nil, false)
    @InlineData("gpt-oss:latest", nil, nil, nil, false)
    @InlineData("chat:latest", nil, nil, nil, false)
    @InlineData("o3:mini:extra", nil, nil, nil, false)
    @InlineData("claude-sonnet-5:5", nil, nil, nil, false)
    @InlineData("gpt:6.3-sol", nil, nil, nil, false)
    @InlineData("gpt-4o-2024-08-06", nil, "gpt-4o", nil, false)
    @InlineData("claude-sonnet-5-5", nil, "claude-sonnet-5.5", nil, true)
    @InlineData("claude-sonnet-4-5-20250929", nil, "claude-sonnet-4-5", nil, false)
    @InlineData("claude-sonnet-4-5-20240229", nil, "claude-sonnet-4.5", nil, true)
    @InlineData("claude-sonnet-4-5-20230229", nil, nil, nil, false)
    @InlineData("claude-fable-5.3", nil, "claude-fable-5.2", "claude-fable-5.2", false)
    @InlineData("gpt-6.3-sol", nil, "gpt-6.2-sol", "gpt-6.2-sol", false)
    @InlineData("gpt-5.5-nano", nil, "gpt-5-nano", "gpt-5-nano", false)
    @InlineData("gpt-4.1", nil, "gpt-4.1", nil, true)
    @InlineData("gpt-4.2", nil, nil, nil, false)
    @InlineData("gpt-6-terra", nil, nil, nil, false)
    @InlineData("claude-opus-4.1", nil, "claude-opus-4", "claude-opus-4", false)
    @InlineData("claude-opus-5-5", nil, "claude-opus-5.5", nil, true)
    @InlineData("claude-opus-5.5-20240229", nil, "claude-opus-5.5", nil, true)
    @InlineData("claude-opus-5-20240229", nil, "claude-opus-5", nil, true)
    @InlineData("gpt-7-sol", nil, nil, nil, false)
    @InlineData("gpt-6.05-sol", nil, nil, nil, false)
    @InlineData("claude-opus-4.8-fast", nil, "claude-opus-4.8-fast", "claude-opus-4.8-fast", true)
    @InlineData("claude-opus-4-8-fast", nil, "claude-opus-4.8-fast", nil, true)
    @InlineData("claude-opus-5-5-fast", nil, nil, nil, false)
    @InlineData("claude-opus-5-5-fast-20260101", nil, nil, nil, false)
    @InlineData("claude-opus-5-5-20260101-fast", nil, nil, nil, false)
    @InlineData("claude-opus-5-5-20261340", nil, nil, nil, false)
    @InlineData("20261340", nil, nil, nil, false)
    @InlineData("~openai/gpt-6.3-sol:nitro", "openrouter", "gpt-6.2-sol", nil, false)
    @InlineData("anthropic/claude-sonnet-5-5:free", "openrouter", "claude-sonnet-5.5", nil, true)
    @InlineData("openai/gpt-oss:20b", "openrouter", nil, nil, false)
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
        let alias = "claude-sonnet-4-5-20240229"
        Assert.Equal("agreed", catalog.FindRefusalFallback(alias, _ -> "agreed"))
        Assert.Null(catalog.FindRefusalFallback(alias, row -> row.Id))
        Assert.Null(catalog.FindRefusalFallback(alias, row -> if row.Id == "claude-sonnet-4.5" { "fallback" } else { nil }))
        Assert.Null(catalog.FindRefusalFallback("claude-sonnet-4-5-20250929", row -> row.Id))
        Assert.Equal("claude-sonnet-4-5", catalog.FindRefusalFallback("claude-sonnet-4-5", row -> row.Id))
        Assert.Null(catalog.FindRefusalFallback("claude-fable-5.3", _ -> "fallback"))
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
        Assert.Equal("LMHX", catalog.ResolveEfforts("x-ai/grok-code-fast-1:free", "openrouter").Code)
        Assert.Equal("(none)", catalog.ResolveEfforts("claude-opus-4.5", "anthropic").Code)
        Assert.Equal("LMHXM", catalog.ResolveEfforts("claude-sonnet-5-5", "anthropic").Code)
    }

    @Theory
    @InlineData("gpt-5-chat-latest", false)
    @InlineData("gpt-5-nano", false)
    @InlineData("gpt-5.5-nano", false)
    @InlineData("gpt-5-nano-2025-08-07", false)
    @InlineData("o3", true)
    @InlineData("o3-2025-04-16", true)
    @InlineData("grok-4.7", true)
    @InlineData("gpt-5.6-sol-fast", true)
    @InlineData("claude-opus-4.6-fast", false)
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

    private func Cases(kind string) [][]string ->
        File.ReadLines(Path.Combine(AppContext.BaseDirectory, "model-catalog.golden.txt"))
            .Where(line -> line.StartsWith(kind + "|", StringComparison.Ordinal))
            .Select(line -> line.Split('|')).ToArray()

    private func Limit(value int32?) string -> value?.ToString(CultureInfo.InvariantCulture) ?? "-"
    private func DateText(value DateOnly?) string -> value?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) ?? "-"
    private func Effort(value CatalogEffort?) string -> value?.ToString().ToLowerInvariant() ?? "-"
}
