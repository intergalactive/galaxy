package Galaxy.Architecture.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Prompts
import Galaxy.Runtime.Replay
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Text.Json
import System.Text.Json.Nodes
import Xunit

// The tag-index lint (18 §1.4, §12; 19 §2). The index copies live under TagIndex/.
public class TagIndexLintTests {
    private let index string = TagIndexLintTests.Read("tag-index.md")
    private let replayTable string = TagIndexLintTests.Read("replay-normalizations.md")

    @Fact
    @Trait("Scenario", "p03-a")
    public func EveryCatalogTagAndMarkerHasAnIndexRow() {
        let rows = Rows(index)
        Assert.True(rows.Count > 50, "The 18 §12 index copy parsed to only ${rows.Count} rows.")
        let missing = TagIndexLint.Undeclared(ModelVisibleTags.Tags, ModelVisibleTags.Markers, rows)
        Assert.True(missing.Count == 0, string.Join("\n", missing))
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public func ModelVisibleCodeBuildsTagsOnlyFromTheCatalog() {
        let root = Path.Combine(RepoPaths.FindRepoRoot(), "src")
        let hits = List[string]()
        let consts = TagConsts()
        for (name, source) in AssemblySources(root) {
            hits.AddRange(TagIndexLint.TagLiterals(name, source))
            hits.AddRange(TagIndexLint.TagArguments(name, source, consts))
        }
        let rows = Rows(index)
        let promptFile = "Galaxy.Base.Strings/PromptStrings.gs"
        for literal in TagIndexLint.Literals(File.ReadAllText(Path.Combine(root, promptFile))) {
            hits.AddRange(TagIndexLint.PromptMarkup("$promptFile:${literal.Item1}", literal.Item2, rows))
        }
        for key in PromptStrings.Keys() {
            hits.AddRange(TagIndexLint.PromptMarkup("PromptStrings/$key", PromptStrings.Get(key), rows))
        }
        let modelVisible = ModelVisibleInterfaceIds()
        for entry in InterfaceStrings.Entries.Where(item -> modelVisible.Contains(item.Id)) {
            let resource = InterfaceStrings.Resolve(entry.Id)
            if entry.AliasLine > 0 {
                let line = resource.Texts.Single().Split('\n')[entry.AliasLine - 1]
                hits.AddRange(TagIndexLint.InterfaceMarkup(entry.Id, resource, line, rows))
            } else {
                for template in resource.Texts {
                    hits.AddRange(TagIndexLint.InterfaceMarkup(entry.Id, resource, template, rows))
                }
            }
        }
        Assert.True(hits.Count == 0, string.Join("\n", hits))
    }

    private func AssemblySources(root string) IEnumerable[(string, string)] {
        let sources = List[(string, string)]()
        for project in []string{"Galaxy.Runtime.Core", "Galaxy.Runtime.Tools", "Galaxy.Runtime"} {
            for file in Directory.EnumerateFiles(Path.Combine(root, project), "*.gs", SearchOption.AllDirectories)
                .Order(StringComparer.Ordinal) {
                let name = Path.GetRelativePath(root, file).Replace('\\', '/')
                let parts = name.Split('/')
                if parts.Contains("bin") || parts.Contains("obj") ||
                    name == "Galaxy.Runtime.Core/Prompts/ModelVisibleTags.gs" { continue }
                if project == "Galaxy.Runtime.Core" && parts.Length > 2 &&
                    (parts[1] is "Hosting" or "HostEvents" or "Logging" or "Network") { continue }
                sources.Add((name, File.ReadAllText(file)))
            }
        }
        let sharedFile = "Shared/OfferedToolRoutes.gs"
        sources.Add((sharedFile, File.ReadAllText(Path.Combine(root, sharedFile))))
        return sources
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public func CatalogConstsAreExactlyTheTagsAndMarkers() {
        let consts = CatalogConsts()
        Assert.True(consts.Count > 30, "Only ${consts.Count} catalog consts were found.")
        let drift = TagIndexLint.CatalogDrift(consts, ModelVisibleTags.Tags, ModelVisibleTags.Markers)
        Assert.True(drift.Count == 0, string.Join("\n", drift))
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public func DirectReplayRemovalsAgreeAcrossCatalogIndexAndReplayTable() {
        let rows = Rows(index)
        let removals = TagIndexLint.ReadReplayRemovals(replayTable)
        Assert.Equal(
            []string{"<agent_instructions>", "<current_datetime>", "<github_status>", "<mode_changed_notice>",
                "<reminder>", "<system_reminder>", "[[PLAN]]"},
            removals.Order(StringComparer.Ordinal).ToArray())
        let problems = TagIndexLint.ReplayMismatches(ModelVisibleTags.ReplayDirect, rows, removals)
        Assert.True(problems.Count == 0, string.Join("\n", problems))
        for nested in []string{"code_context", "context_window"} {
            let row = Assert.Single(rows, item -> item.Tags.Contains(nested))
            Assert.True(row.Indirect && !row.Direct, "<$nested> must be removed only inside <system_reminder>.")
        }
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public func ReplayStripsEachDirectMarkerFromAUserMessage() {
        for marker in ModelVisibleTags.ReplayDirect {
            let content = if marker == ModelVisibleTags.PlanMarker {
                marker + "  \nFix it."
            } else {
                marker + "notice" + marker.Insert(1, "/") + "\nFix it."
            }
            Assert.Equal("Fix it.", NormalizedUserText(content))
        }
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public func NestedBlocksLeaveOnlyWithTheirSystemReminder() {
        for nested in []string{"code_context", "context_window"} {
            let block = "<$nested>\nentries\n</$nested>"
            let inside = ModelVisibleTags.Block(ModelVisibleTags.SystemReminder, block) + "\nFix it."
            Assert.Equal("Fix it.", NormalizedUserText(inside))
            let standalone = block + "\nFix it."
            Assert.Equal(standalone, NormalizedUserText(standalone))
        }
    }

    @Fact
    public func LintRejectsAnUndeclaredTag() {
        let tags = ModelVisibleTags.Tags.Append("imaginary_notice").ToArray()
        let missing = Assert.Single(TagIndexLint.Undeclared(tags, ModelVisibleTags.Markers, Rows(index)))
        Assert.Contains("<imaginary_notice>", missing)
        let marker = Assert.Single(TagIndexLint.Undeclared(ModelVisibleTags.Tags, []string{"Imaginary:"}, Rows(index)))
        Assert.Contains("Imaginary:", marker)
    }

    @Fact
    public func PromptCatalogCannotDeclareUnindexedMarkup() {
        let rows = Rows(index)
        Assert.Empty(TagIndexLint.PromptMarkup("example", "<model id=\"x\" /> <unknown> [[PLAN]]", rows))
        let hits = TagIndexLint.PromptMarkup("example", "<model id=\"x\" /><imaginary_notice />", rows)
        Assert.Contains("<imaginary_notice", Assert.Single(hits))
    }

    @Fact
    public func WebFetchExceptionsDoNotAllowOtherCatalogMarkup() {
        let rows = Rows(index)
        let visible = ModelVisibleInterfaceIds()
        let note = InterfaceStrings.Resolve("S08-064")
        let error = InterfaceStrings.Resolve("S08-065")
        Assert.Contains(note.Id, visible)
        Assert.Contains(error.Id, visible)
        Assert.Empty(TagIndexLint.InterfaceMarkup(note.Id, note, note.Text, rows))
        Assert.Empty(TagIndexLint.InterfaceMarkup(error.Id, error, error.Text, rows))
        let hits = TagIndexLint.InterfaceMarkup(note.Id, note, note.Text + "<error>", rows)
        Assert.Contains("<error", Assert.Single(hits))
    }

    @Fact
    public func LintRejectsTagLiteralsOutsideTheCatalog() {
        let d = '$'.ToString()
        let source = "let a = \"<system_reminder>\\n\" + body\n" +
            "let b = \"</" + d + "{tag}>\"\n" +
            "let c = \"<session id=\\\"" + d + "id\\\">\"\n" +
            "// \"<comment_only>\" is not code\n" +
            "let d = \"a < b and " + d + "{x > \"<inner\"}\" + '\"'\n" +
            "let e = \"<" + d + "tag>\"\n"
        let hits = TagIndexLint.TagLiterals("Fixture.gs", source)
        Assert.Equal(
            []string{"Fixture.gs:1:", "Fixture.gs:2:", "Fixture.gs:3:", "Fixture.gs:5:", "Fixture.gs:6:"},
            hits.Select(hit -> hit.Substring(0, hit.IndexOf(':', 11) + 1)).ToArray())
    }

    @Fact
    public func LintRejectsANestedBlockMarkedForDirectRemoval() {
        let removals = TagIndexLint.ReadReplayRemovals(replayTable)
        for nested in []string{"code_context", "context_window"} {
            let lines = index.Split('\n')
            let at = Array.FindIndex(lines, line -> line.StartsWith("| `<$nested>` |", StringComparison.Ordinal))
            Assert.True(at >= 0, "No index row for <$nested>.")
            lines[at] = lines[at].Replace("(replay: inside `<system_reminder>`)", "(replay)")
            let marked = TagIndexLint.ReplayMismatches(ModelVisibleTags.ReplayDirect, Rows(string.Join("\n", lines)), removals)
            Assert.Contains(marked, problem -> problem.Contains("'<$nested>'", StringComparison.Ordinal))
            let catalog = ModelVisibleTags.ReplayDirect.Append("<$nested>").ToArray()
            let listed = TagIndexLint.ReplayMismatches(catalog, Rows(index), removals)
            Assert.Contains(listed, problem -> problem.Contains("'<$nested>'", StringComparison.Ordinal))
        }
        let incomplete = ModelVisibleTags.ReplayDirect.Where(item -> item != "<github_status>").ToArray()
        let missing = TagIndexLint.ReplayMismatches(incomplete, Rows(index), removals)
        Assert.Contains(missing, problem -> problem.Contains("'<github_status>'", StringComparison.Ordinal))
    }

    @Fact
    public func LintRejectsATagBuiltFromAnythingButACatalogConst() {
        let d = '$'.ToString()
        let source = "let a = ModelVisibleTags.Open(\"new_tag\")\n" +
            "func F(name string) string -> ModelVisibleTags.Wrap(name, body)\n" +
            "let c = ModelVisibleTags.Close(ModelVisibleTags.PlanMarker)\n" +
            "let e = ModelVisibleTags.Block(Pick(\"x\", y), body)\n" +
            "let f = \"" + d + "{ModelVisibleTags.Start(\"new_tag\")}\"\n" +
            "let loose []string = []string{ModelVisibleTags.Session, \"new_tag\"}\n" +
            "for g in loose { let _ = ModelVisibleTags.Open(g) }\n" +
            "// ModelVisibleTags.Open(\"comment_only\") is not code\n" +
            "let names []string = []string{ModelVisibleTags.Session, \"\", ModelVisibleTags.Tools}\n" +
            "for tag in names { let _ = ModelVisibleTags.Open(tag) }\n" +
            "let h = names[0]\n" +
            "let i = ModelVisibleTags.Wrap(ModelVisibleTags.Session, ModelVisibleTags.Close(h))\n"
        let hits = TagIndexLint.TagArguments("Fixture.gs", source, TagConsts())
        Assert.Equal(
            []string{"Fixture.gs:1:", "Fixture.gs:2:", "Fixture.gs:3:", "Fixture.gs:4:", "Fixture.gs:5:", "Fixture.gs:7:"},
            hits.Select(hit -> hit.Substring(0, hit.IndexOf(':', 11) + 1)).ToArray())
    }

    @Fact
    public func LintRejectsACatalogConstOutsideTagsAndMarkers() {
        let added = CatalogConsts().Append(("NewNotice", "new_notice")).ToList()
        let missing = Assert.Single(TagIndexLint.CatalogDrift(added, ModelVisibleTags.Tags, ModelVisibleTags.Markers))
        Assert.Contains("NewNotice", missing)
        let listed = ModelVisibleTags.Tags.Append("listed_only").ToArray()
        let orphan = Assert.Single(TagIndexLint.CatalogDrift(CatalogConsts(), listed, ModelVisibleTags.Markers))
        Assert.Contains("'listed_only'", orphan)
    }

    @Fact
    public func LintRejectsAnIndexRowMarkedBothDirectAndNested() {
        let lines = index.Split('\n')
        let at = Array.FindIndex(lines, line -> line.StartsWith("| `<code_context>` |", StringComparison.Ordinal))
        Assert.True(at >= 0, "No index row for <code_context>.")
        lines[at] = lines[at].Replace("(replay: inside `<system_reminder>`)", "(replay) (replay: inside `<system_reminder>`)")
        let row = Assert.Single(Rows(string.Join("\n", lines)), item -> item.Tags.Contains("code_context"))
        Assert.True(row.Direct && row.Indirect)
        let problems = TagIndexLint.ReplayMismatches(ModelVisibleTags.ReplayDirect, Rows(string.Join("\n", lines)),
            TagIndexLint.ReadReplayRemovals(replayTable))
        Assert.Contains(problems, problem -> problem.Contains("marked both direct and inside another block", StringComparison.Ordinal))
    }

    // The catalog's const fields, read by reflection so a new const cannot hide from the lists.
    private func CatalogConsts() IReadOnlyList[(string, string)] ->
        typeof(ModelVisibleTags).GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static)
            .Where(field -> field.IsLiteral && field.FieldType == typeof(string))
            .Select(field -> (field.Name, (field.GetRawConstantValue() as string)!!)).ToList()

    // The names of the catalog consts whose value is a tag, the only legal tag-builder arguments.
    private func TagConsts() IReadOnlySet[string] {
        let tags = HashSet[string](ModelVisibleTags.Tags, StringComparer.Ordinal)
        return HashSet[string](CatalogConsts().Where(item -> tags.Contains(item.Item2)).Select(item -> item.Item1),
            StringComparer.Ordinal)
    }

    private func Rows(markdown string) IReadOnlyList[TagIndexRow] -> TagIndexLint.ReadIndex(markdown)

    private func NormalizedUserText(content string) string {
        let request = JsonObject()
        let message = JsonObject()
        message["role"] = "user"
        message["content"] = content
        request["messages"] = JsonArray(message)
        let normalized = ReplayRequestNormalizer.NormalizeJson(request.ToJsonString())
        return Assert.Single(normalized.Messages)!!["content"]!!.GetValue[string]()
    }

    shared {
        private func ModelVisibleInterfaceIds() IReadOnlySet[string] ->
            HashSet[string](Read("model-visible-interface-strings.txt").Split('\n')
                .Where(line -> !line.StartsWith("#", StringComparison.Ordinal))
                .SelectMany(line -> line.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries)), StringComparer.Ordinal)

        private func Read(name string) string ->
            File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Architecture.Tests", "TagIndex", name))
    }
}
