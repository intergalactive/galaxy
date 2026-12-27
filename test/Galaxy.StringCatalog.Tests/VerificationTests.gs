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
        CatalogChecks.CheckResources(index, InterfaceStrings.Entries, Pending())
    }

    @Fact
    public func IndexCheckRejectsHandEditsAndSourceDrift() {
        let source = "| S01-001 | label | `Value` | x | x |"
        let json = MarkdownCatalog.Parse(source).ToJson()
        let _ = CatalogChecks.CheckIndex(json, source)
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckIndex(json + "\n"))
        let _ = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckIndex(json, source.Replace("Value", "Values")))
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

    @Theory
    @InlineData("<error>fixed</error >; received <error>", "error")
    @InlineData("<error code='io'>Could not read <path>: <error></error>", "error")
    @InlineData("<error code='io'><error></error>Items: <n></error>", "error")
    @InlineData("<error code='x>y'/>; received <error>", "error")
    @InlineData("<a·b code='<n>'/>; received <n>", "n")
    public func RejectsBindingsWhoseSpellingIsAlsoAnXmlTag(pattern string, spelling string) {
        let index = MarkdownCatalog.Parse("| S01-001 | label | `" + pattern + "` | x | x |")
        let row = index.Entries["S01-001"]
        row.Slots.Add(spelling, "detail")
        if pattern.Contains("<path>", StringComparison.Ordinal) {
            row.Slots.Add("path", "path")
        }
        let bindings = row.Slots.Select(s -> SlotBinding(s.Key, s.Value)).ToArray()
        let resources = []StringEntry{StringEntry("S01-001", pattern, "", bindings)}
        let error = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(index, resources, Array.Empty[string]()))
        Assert.Contains("declared slot <$spelling>", error.Message, StringComparison.Ordinal)
        Assert.Contains("literal XML", error.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("</reason>")
    @InlineData("<reason/>")
    @InlineData("<reason status='denied'>")
    public func SlotCannotShareAMarkupNameInAnotherVariant(markup string) {
        let index = MarkdownCatalog.Parse("| S01-001 | label | `Approval reason: <reason>` / `" + markup + "` | x | x |")
        let row = index.Entries["S01-001"]
        row.Slots.Add("reason", "reason")
        let error = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckIndex(index.ToJson()))
        Assert.Contains("declared slot <reason> also appears as literal XML", error.Message, StringComparison.Ordinal)
        let entry = StringEntry(row.Id, row.Patterns(), "", []SlotBinding{SlotBinding("reason", "reason")})
        let promotionError = Assert.Throws[InvalidDataException](() ->
            CatalogChecks.CheckResources(index, []StringEntry{entry}, Array.Empty[string]()))
        Assert.Contains("declared slot <reason> also appears as literal XML", promotionError.Message, StringComparison.Ordinal)
    }

    @Fact
    public func RejectsDeclarationsThatDoNotOccur() {
        let index = MarkdownCatalog.Parse("| S01-001 | label | `Value: <name>` | x | x |")
        let _ = index.Entries["S01-001"].Literals.Add("name")
        index.Entries["S01-001"].Slots.Add("typo", "value")
        let entry = StringEntry("S01-001", "Value: <name>", "", []SlotBinding{SlotBinding("typo", "value")})
        let error = Assert.Throws[InvalidDataException](() ->
            CatalogChecks.CheckResources(index, []StringEntry{entry}, Array.Empty[string]()))
        Assert.Contains("declared angle token <typo> occurs in no variant", error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func RemovingAResourceBindingDoesNotRemoveCanonicalSlotIntent() {
        let entries = InterfaceStrings.Entries.Select(e -> if e.Id == "S01-001" { StringEntry(e.Id, e.Pattern) } else { e })
        let error = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckResources(Index(), entries, Pending()))
        Assert.Contains("S01-001: runtime bindings differ from index slots", error.Message, StringComparison.Ordinal)
    }

    @Fact
    public func IndexRejectsUnclassifiedAngleTextEvenWithoutBindings() {
        let index = MarkdownCatalog.Parse("| S01-001 | label | `Value: <x>` | x | x |")
        let error = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckIndex(index.ToJson()))
        Assert.Contains("unclassified angle token <x>", error.Message, StringComparison.Ordinal)
        let _ = index.Entries["S01-001"].Literals.Add("x")
        let _ = CatalogChecks.CheckIndex(index.ToJson())
    }

    @Theory
    @InlineData("<reason/> Assisted approval reason: <reason>")
    @InlineData("<reason>fixed</reason> Assisted approval reason: <reason>")
    @InlineData("<reason status='denied'>Assisted approval reason: <reason></reason>")
    public func BareOccurrencesRequireIntentAndLiteralIntentAppliesToAll(pattern string) {
        let index = MarkdownCatalog.Parse("| S01-001 | label | `" + pattern + "` | x | x |")
        let resources = []StringEntry{StringEntry("S01-001", pattern)}
        let indexError = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckIndex(index.ToJson()))
        Assert.Contains("unclassified angle token <reason>", indexError.Message, StringComparison.Ordinal)
        let promotionError = Assert.Throws[InvalidDataException](() ->
            CatalogChecks.CheckResources(index, resources, Array.Empty[string]()))
        Assert.Contains("unclassified angle token <reason>", promotionError.Message, StringComparison.Ordinal)
        let _ = index.Entries["S01-001"].Literals.Add("reason")
        let _ = CatalogChecks.CheckIndex(index.ToJson())
        CatalogChecks.CheckResources(index, resources, Array.Empty[string]())
        Assert.Equal(pattern, resources[0].Format(0, Array.Empty[StringSlot]()))
    }

    @Fact
    public func IndexClassifiesEmbeddedContractTokensAndLiteralContext() {
        let source = "| S01-001 | label | **Contract** (~4 words): `Approval: <decision>` inside `<wrapper>` and `</wrapper>` | x | x |"
        let index = MarkdownCatalog.Parse(source)
        let error = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckIndex(index.ToJson()))
        Assert.Contains("unclassified angle token <decision>", error.Message, StringComparison.Ordinal)
        let row = index.Entries["S01-001"]
        row.Slots.Add("decision", "decision")
        let contextError = Assert.Throws[InvalidDataException](() -> CatalogChecks.CheckIndex(index.ToJson()))
        Assert.Contains("unclassified angle token <wrapper>", contextError.Message, StringComparison.Ordinal)
        let _ = row.Literals.Add("wrapper")
        let _ = CatalogChecks.CheckIndex(index.ToJson(), source)
        let entry = StringEntry(row.Id, row.Patterns(), "The verdict was <decision>.", []SlotBinding{SlotBinding("decision", "decision")})
        CatalogChecks.CheckResources(index, []StringEntry{entry}, Array.Empty[string]())
    }

    @Theory
    @InlineData("S09-021", "reason",
        "Permission was not granted automatically. Do not retry, reword, repackage, or work around this operation. Continue only with independent work or a safer action that cannot reproduce the denial. If a required step remains denied, report it as blocked. Assisted approval reason: <reason>")
    @InlineData("S08-033", "JSON-quoted path",
        "Narrow this listing with glob by file pattern or subdirectory, or use the shell to inspect only part of the entries in the directory <JSON-quoted path>.")
    public func PromotionRequiresContractExampleSlotsInTheExpandedResource(id string, spelling string, contract string) {
        let row = Index().Entries[id]
        let index = CatalogIndex()
        index.Add(row)
        let bindings = row.Slots.Select(s -> SlotBinding(s.Key, s.Value)).ToArray()
        let omitBinding = StringEntry(id, row.Patterns(), contract, bindings.Where(b -> b.Spelling != spelling).ToArray())
        let bindingError = Assert.Throws[InvalidDataException](() ->
            CatalogChecks.CheckResources(index, []StringEntry{omitBinding}, Array.Empty[string]()))
        Assert.Contains("runtime bindings differ from index slots", bindingError.Message, StringComparison.Ordinal)
        let omitUse = StringEntry(id, row.Patterns(), contract.Replace("<$spelling>", "value", StringComparison.Ordinal), bindings)
        let useError = Assert.Throws[InvalidDataException](() ->
            CatalogChecks.CheckResources(index, []StringEntry{omitUse}, Array.Empty[string]()))
        Assert.Contains("declared angle token <$spelling> occurs in no variant", useError.Message, StringComparison.Ordinal)
        let entry = StringEntry(id, row.Patterns(), contract, bindings)
        CatalogChecks.CheckResources(index, []StringEntry{entry}, Array.Empty[string]())
        let values = bindings.Select(b -> StringSlot(b.Name, if b.Spelling == spelling { "example-value" } else { "1" })).ToArray()
        Assert.Contains("example-value", entry.Format(0, values), StringComparison.Ordinal)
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
        let login = StringEntry("S14-011", index.Entries["S14-011"].Patterns(), "", []SlotBinding{
            SlotBinding("authorizationUrl", "authorizationUrl")
        })
        Assert.EndsWith("\nhttps://example.test/auth", login.Format(1, []StringSlot{StringSlot("authorizationUrl", "https://example.test/auth")}))
        let active = InterfaceStrings.Entries.Append(suggestion).Append(login)
        let pending = Pending().Except([]string{"S14-049", "S15-068", "S14-011"})
        let bindings = row.Slots.Select(s -> SlotBinding(s.Key, s.Value)).ToArray()
        CatalogChecks.CheckResources(index, active.Append(StringEntry(row.Id, patterns, "", bindings)), pending)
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
        let outputs = TestOutputs()
        CatalogChecks.CheckMap(File.ReadAllText(FileName("strings.map.json")), InterfaceStrings.Entries, outputs)
        CatalogChecks.CheckMap(File.ReadAllText(FileName("prompt-strings.map.json")), PromptStrings.Keys(), outputs)
    }

    @Fact
    public func RejectsMissingMappingMissingTestAndWrongKey() {
        let mappings = File.ReadAllText(FileName("strings.map.json"))
        let missing = Assert.Throws[InvalidDataException](() -> CheckMap("{}"))
        Assert.Contains("Unmapped", missing.Message, StringComparison.Ordinal)
        let absent = Assert.Throws[InvalidDataException](() -> CheckMap(mappings.Replace(
            "LargeOutputMessageKeepsExactEnvelopeAndInspectionContract", "NoSuchTest")))
        Assert.Contains("missing test", absent.Message, StringComparison.Ordinal)
        let wrong = Assert.Throws[InvalidDataException](() -> CheckMap(mappings.Replace(
            "LargeOutputMessageKeepsExactEnvelopeAndInspectionContract", "OrdinaryNudgesUseExactCatalogText")))
        Assert.Contains("does not load S18-027", wrong.Message, StringComparison.Ordinal)
        let invalidSlice = Assert.Throws[InvalidDataException](() -> CheckMap(mappings.Replace("\"P02.27\"", "\"TCP\"")))
        Assert.Contains("expected an emitting slice ID", invalidSlice.Message, StringComparison.Ordinal)
    }
}
