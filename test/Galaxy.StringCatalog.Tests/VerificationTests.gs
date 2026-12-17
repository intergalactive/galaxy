package Galaxy.StringCatalog.Tests

import Galaxy.Base.Strings
import Galaxy.Testing.Common
import Galaxy.Tools.StringCatalog
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

public class VerificationTests {
    private func FileName(name string) string -> Path.Combine(RepoPaths.FindRepoRoot(), "strings", name)
    private func Index() CatalogIndex -> CatalogIndex.Read(File.ReadAllText(FileName("strings.index.json")))
    private func Pending() []string -> File.ReadAllLines(FileName("pending-ids.txt"))

    @Fact
    public func CommittedCatalogPartitionsEveryIdAndPreservesRetirements() {
        let index = Index()
        Assert.Equal("S08-014 S08-076 S08-078 SX-071", string.Join(" ", index.WithdrawnIds))
        Assert.Equal(index.ToJson(), File.ReadAllText(FileName("strings.index.json")))
        CatalogChecks.CheckResources(index, InterfaceStrings.Entries, Pending())
    }

    @Fact
    public func RejectsDuplicateMissingAndDriftingResources() {
        let active = InterfaceStrings.Entries
        let index = Index()
        let pending = Pending()
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(index, active.Append(active[0]), pending))
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(index, active.Skip(1), pending))
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(index, active, pending.Append(active[0].Id)))
        let drift = active.Select(e -> if e.Id == "S01-001" { StringEntry(e.Id, e.Pattern + ".") } else { e })
        let error = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(index, drift, pending))
        Assert.Contains("literal differs", error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func LineAliasesCannotSilentlyBecomeWholeAliases() {
        let active = InterfaceStrings.Entries.Select(e -> if e.Id == "S08-013" {
            StringEntry.Alias(e.Id, "S18-027")
        } else { e })
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(Index(), active, Pending()))
    }

    @Fact
    public func EveryIndependentPatternAndFixedFirstTailCanBePromoted() {
        let index = Index()
        let row = index.Entries["S14-049"]
        let patterns = row.Patterns()
        Assert.Equal(11, patterns.Length)
        Assert.Equal(row.Parts[0].Text + "\n" + row.Parts[5].Text, patterns[4])
        Assert.Equal(row.Parts.Skip(6).Select(p -> p.Text).ToArray(), patterns.Skip(5).ToArray())
        let options = index.Entries["S15-068"].Patterns()
        let suggestion = StringEntry("S15-068", options, "", []SlotBinding{
            SlotBinding("stem", "stem"), SlotBinding("name", "suggestion"), SlotBinding("a", "a"), SlotBinding("b", "b")
        })
        Assert.Equal("Unknown command: /halp. Did you mean /help?", suggestion.Format(0, []StringSlot{
            StringSlot("stem", "/halp"), StringSlot("suggestion", "help")
        }))
        let active = InterfaceStrings.Entries.Append(suggestion).Append(StringEntry("S14-011", index.Entries["S14-011"].Patterns()))
        let pending = Pending().Except([]string{"S14-049", "S15-068", "S14-011"})
        CatalogChecks.CheckResources(index, active.Append(StringEntry(row.Id, patterns)), pending)
        let missingTail = StringEntry(row.Id, patterns.Take(5).ToArray())
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(index, active.Append(missingTail), pending))
    }

    @Fact
    public func AliasCannotResolveToAnotherKey() {
        let active = InterfaceStrings.Entries.Select(e -> if e.Id == "S02-007" {
            StringEntry.Alias(e.Id, "S18-019")
        } else { e })
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(Index(), active, Pending()))
    }

    @Theory
    @InlineData("S08-014")
    @InlineData("S08-076")
    @InlineData("S08-078")
    @InlineData("SX-071")
    public func WithdrawalsCannotBeActiveOrPending(id string) {
        let active = InterfaceStrings.Entries
        let index = Index()
        let pending = Pending()
        let first = Assert.Throws[InvalidDataException](() ->
            CatalogChecks.CheckResources(index, active.Append(StringEntry(id, "withdrawn")), pending))
        let second = Assert.Throws[InvalidDataException](() ->
            CatalogChecks.CheckResources(index, active, pending.Append(id)))
        Assert.Contains("Withdrawn", first.Message, StringComparison.Ordinal)
        Assert.Contains("Withdrawn", second.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData(5, false)
    @InlineData(6, true)
    @InlineData(10, true)
    @InlineData(11, false)
    public func OnlyContractWordsCountAgainstInclusiveBounds(words int32, allowed bool) {
        let index = MarkdownCatalog.Parse("| S01-001 | one message | `several fixed words` ⏎ **Contract** (~8 words): x | x | x |")
        let text = string.Join(" ", Enumerable.Repeat("word", words))
        let active = []StringEntry{StringEntry("S01-001", "several fixed words\n{contract}", text)}
        if allowed {
            CatalogChecks.CheckResources(index, active, Array.Empty[string]())
        } else {
            let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(index, active, Array.Empty[string]()))
        }
    }

    private func TestOutputs() IReadOnlyDictionary[string, string] {
        let configuration = DirectoryInfo(AppContext.BaseDirectory).Parent!!.Name
        return SolutionAssemblies(RepoPaths.FindRepoRoot(), configuration).Tests
    }

    private func CheckMap(json string) {
        CatalogChecks.CheckMap(json, InterfaceStrings.Entries, TestOutputs())
    }

    @Fact
    public func TestDiscoveryIncludesOtherSuitesButNotHelperLibraries() {
        let assemblies = TestOutputs()
        Assert.Contains("Galaxy.Base.Tests", assemblies.Keys)
        Assert.Contains("Galaxy.Architecture.Tests", assemblies.Keys)
        Assert.DoesNotContain("Galaxy.Testing.Common", assemblies.Keys)
    }

    @Fact
    public func EveryMappingNamesATestLoadingTheKey() {
        CheckMap(File.ReadAllText(FileName("strings.map.json")))
    }

    @Fact
    public func RejectsMissingMappingMissingTestAndWrongKey() {
        let mappings = File.ReadAllText(FileName("strings.map.json"))
        let missing = Assert.Throws[InvalidDataException](() -> CheckMap("{}"))
        Assert.Contains("Unmapped", missing.Message, StringComparison.Ordinal)
        let absent = Assert.Throws[InvalidDataException](() -> CheckMap(mappings.Replace("PreviewFollowsBlankLine", "NoSuchTest")))
        Assert.Contains("missing test", absent.Message, StringComparison.Ordinal)
        let wrong = Assert.Throws[InvalidDataException](() -> CheckMap(mappings.Replace("PreviewFollowsBlankLine", "InterruptionAliasesShareResource")))
        Assert.Contains("does not load S18-027", wrong.Message, StringComparison.Ordinal)
    }
}
