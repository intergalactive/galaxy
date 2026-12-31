package Galaxy.Base.Tests.Protocol

import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Immutable
import System.Text
import System.Text.Json
import Xunit

public class EditMatcherTests {
    @Theory
    @InlineData(0, "one\r\ntwo", "one\ntwo", "first\nsecond")
    @InlineData(1, "    one\n    two", "one\ntwo", "first\nsecond")
    @InlineData(2, "say “Hello”", "say \"Hello\"", "say \"goodbye\"")
    @InlineData(3, "one + two", "one+two", "three")
    @InlineData(4, "one\n\n two", "one\n two", "first\nsecond")
    @InlineData(5, "one;\ntwo;", "one\ntwo", "first\nsecond")
    @InlineData(6, "prefix one\ntwo suffix", "...one\ntwo...", "first\nsecond")
    @InlineData(7, "old", "missing\nold", "missing\nnew")
    @InlineData(8, "old", "old\nmissing", "new\nmissing")
    @InlineData(9, "old", "missing\nold\nabsent", "missing\nnew\nabsent")
    @InlineData(10, "  one\n    two", "one\ntwo", "first\nsecond")
    public func StopsAtTheFirstMatchingLevel(level int32, file string, before string, after string) {
        let match = EditMatcher.Match(file, before, after)
        Assert.Equal(EditMatchKind.Fuzzy, match.Kind)
        Assert.Equal[int32?](level, match.Level)
        if level > 0 {
            Assert.Equal(EditMatchKind.NoMatch,
                EditMatcher.Match(file, before, after, level - 1).Kind)
        }
    }

    @Fact
    public func ExactRangesDisambiguateAndWholeLineDeletionConsumesCrLf() {
        let text = FileEffectText(Encoding.UTF8.GetBytes("same\r\nother\r\nsame\r\n"))
        let match = EditMatcher.Match(text.Text, "same", "")
        Assert.Equal(EditMatchKind.Ambiguous, match.Kind)
        Assert.Equal([]EditLineRange{EditLineRange(1, 1), EditLineRange(3, 3)}, match.Ranges)
        let selected = EditMatcher.Match(text.Text, "same", "", exactRange: EditLineRange(1, 1))
        Assert.Equal(EditMatchKind.Exact, selected.Kind)
        Assert.Equal("other\r\nsame\r\n", Encoding.UTF8.GetString(text.Apply(selected.Changes, "\r\n")))
        let partial = EditMatcher.Match("same same\n", "same ", "")
        Assert.Equal(5, Assert.Single(partial.Changes).Length)
    }

    @Fact
    public func ExactReplacementPreservesShiftedContextBytesAndTheirMixedEndings() {
        let file = FileEffectText(Encoding.Latin1.GetBytes("headé\r\nold\r\nmiddleñ\nlast\r\ntailü\noutside"))
        let match = EditMatcher.Match(file.Text, "head�\r\nold\r\nmiddle�\nlast\r\ntail�",
            "head�\nnew\nextra\nmiddle�\nfinal\ntail�")
        Assert.Equal(EditMatchKind.Exact, match.Kind)
        Assert.Equal(Encoding.Latin1.GetBytes("headé\r\nnew\r\nextra\r\nmiddleñ\nfinal\r\ntailü\noutside"),
            file.Apply(match.Changes, FileEffectEndings.Detect(file.Text, false)))
    }

    @Theory
    @InlineData("\n", "extra", "new\nkeepé\nextra")
    @InlineData("\r\n", "\nextra", "new\r\nkeepé\r\n\r\nextra")
    @InlineData("\n", "", "new\nkeepé\n")
    public func ExactReplacementPreservesContextWhenItGainsATerminator(ending string, tail string, expected string) {
        let file = FileEffectText(Encoding.Latin1.GetBytes("old${ending}keepé"))
        let match = EditMatcher.Match(file.Text, "old${ending}keep�", "new\nkeep�\n${tail}")
        Assert.Equal(EditMatchKind.Exact, match.Kind)
        Assert.Equal(Encoding.Latin1.GetBytes(expected), file.Apply(match.Changes, ending))
    }

    @Theory
    @InlineData("")
    @InlineData("extra")
    public func ExactReplacementPreservesContextWhenItLosesACrLf(tail string) {
        let file = FileEffectText(Encoding.Latin1.GetBytes("old\r\nkeepé\r\n${tail}"))
        let match = EditMatcher.Match(file.Text, "old\r\nkeep�\r\n${tail}", "new\nkeep�")
        Assert.Equal(EditMatchKind.Exact, match.Kind)
        Assert.Equal(Encoding.Latin1.GetBytes("new\r\nkeepé"), file.Apply(match.Changes, "\r\n"))
    }

    @Fact
    public func ExactReplacementDoesNotConsumeAnEndingOutsideItsMatch() {
        let file = FileEffectText(Encoding.Latin1.GetBytes("old\nkeepé\r\noutside"))
        let match = EditMatcher.Match(file.Text, "old\nkeep�", "new\nkeep�\nextra")
        Assert.Equal(EditMatchKind.Exact, match.Kind)
        Assert.Equal(Encoding.Latin1.GetBytes("new\nkeepé\nextra\r\noutside"), file.Apply(match.Changes, "\n"))
    }

    @Fact
    public func ExactReplacementPreservesInvalidBytesNextToAChangedUnicodeScalar() {
        let before = []uint8{0xe9, 0xf0, 0x9f, 0x98, 0x80, 0xf1}
        let expected = []uint8{0xe9, 0xf0, 0x9f, 0x98, 0x81, 0xf1}
        let file = FileEffectText(before)
        let match = EditMatcher.Match(file.Text, "�😀�", "�😁�")
        Assert.Equal(EditMatchKind.Exact, match.Kind)
        Assert.Equal(expected, file.Apply(match.Changes, "\n"))
    }

    @Fact
    public func ExactInsertionDoesNotMergeALoneCrWithAnInsertedLf() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("first\rnext\n"))
        let match = EditMatcher.Match(file.Text, "first\rnext\n", "first\n\nnext\n")
        Assert.Equal(EditMatchKind.Exact, match.Kind)
        Assert.Equal(Encoding.UTF8.GetBytes("first\n\nnext\n"), file.Apply(match.Changes, "\n"))
    }

    @Fact
    public func LowestFuzzyLevelWinsEvenWhenAmbiguous() {
        let match = EditMatcher.Match("  one\n  two\n  one\n  two\nONE\nTWO\n", "one\ntwo", "new")
        Assert.Equal(EditMatchKind.Ambiguous, match.Kind)
        Assert.Equal[int32?](1, match.Level)
        Assert.Equal([]EditLineRange{EditLineRange(1, 2), EditLineRange(3, 4)}, match.Ranges)
    }

    @Fact
    public func ShiftedContextKeepsInvalidBytesAndMixedEndingsWhenAnInteriorLineChanges() {
        let bytes = Encoding.Latin1.GetBytes("  lefté\r\n  old\r\n  right\noutside\r\n")
        let file = FileEffectText(bytes)
        let match = EditMatcher.Match(file.Text, "left�\nold\nright", "left�\nnew\nextra\nright")
        Assert.Equal[int32?](1, match.Level)
        Assert.Equal(Encoding.Latin1.GetBytes("  lefté\r\nnew\r\nextra\r\n  right\noutside\r\n"),
            file.Apply(match.Changes, FileEffectEndings.Detect(file.Text, false)))
    }

    @Fact
    public func IgnoredFileBlankLinesAreNotReencoded() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("one\n\r\ntwo"))
        let match = EditMatcher.Match(file.Text, "one\ntwo", "first\nsecond", 4)
        Assert.Equal[int32?](4, match.Level)
        Assert.Equal("first\n\r\nsecond", Encoding.UTF8.GetString(file.Apply(match.Changes, "\n")))
    }

    @Fact
    public func MissFeedbackIgnoresBoilerplateAndUsesOneBasedRanges() {
        let file = "unrelated\n{\nreturn oldName + value;\n}\n{\ncompletely distinct\n}\n"
        let miss = EditMatcher.Match(file, "{\nreturn newName + value;\n}", "", 1, missFeedback: true)
        Assert.Equal(EditMatchKind.NoMatch, miss.Kind)
        Assert.Equal(EditLineRange(2, 4), miss.Closest!!.Range)
        Assert.Equal("return oldName + value;", miss.Closest!!.Lines[1])
        Assert.Null(EditMatcher.Match(file, "{\nunknown tokens\n}", "", 1, missFeedback: true).Closest)
        Assert.Null(EditMatcher.Match(file, "{\nreturn newName + value;\n}", "", 1).Closest)
    }

    @Fact
    public func PolicyUsesLocalProfileAndCatalogOverlayWithSessionAndFlagPrecedence() {
        let catalog = ModelPolicyCatalog.BuiltIn
        let flags = FeatureFlagSnapshot(ImmutableDictionary[string, bool].Empty.Add("EDIT_RESULT_FEEDBACK", true))
        let local = catalog.ResolveProfile("local")
        let hosted = catalog.Resolve("gpt-oss-20b", "openai", CatalogVendor.Unknown).Policy
        let overlaid = catalog.Resolve("gpt-oss-20b", "openai", CatalogVendor.Unknown, localOrigin: true).Policy
        let explicit = catalog.Resolve("gpt-oss-20b", "openai", CatalogVendor.Unknown, localOrigin: true,
            toolConfigOverrides: ImmutableDictionary[string, JsonElement].Empty.Add("maxFuzzyLevel", JsonElement.Parse("3"))).Policy
        Assert.NotEqual("local", overlaid.Profile)
        Assert.Equal(EditMatchOptions(1, true, true), EditMatchOptions.Resolve(default(JsonElement), local, flags))
        Assert.Equal(EditMatchOptions(1, true), EditMatchOptions.Resolve(default(JsonElement), overlaid, nil))
        Assert.Equal(EditMatchOptions(10, false, true), EditMatchOptions.Resolve(default(JsonElement), hosted, flags))
        Assert.Equal(EditMatchOptions(10, true, true), EditMatchOptions.Resolve(default(JsonElement), nil, flags))
        Assert.Equal(EditMatchOptions(3, true, true), EditMatchOptions.Resolve(default(JsonElement), explicit, flags))
        let session = JsonElement.Parse("{\"edit\":{\"maxFuzzyLevel\":0,\"missFeedback\":false}}")
        Assert.Equal(EditMatchOptions(0, false, true), EditMatchOptions.Resolve(session, overlaid, flags))
    }

    @Fact
    public func PatchGroupsRetryInFileOrderAndHonorWindowsAndEof() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("header\r\nsame\r\nnext\r\nsame\r\ntail\r\nsame"))
        let groups = []EditPatchGroup{
            EditPatchGroup(nil, []string{"same", ""}, []string{"last", ""}, true),
            EditPatchGroup("header", []string{"same"}, []string{"first"}),
            EditPatchGroup("next", []string{"same"}, []string{"second"})
        }
        let result = EditPatchMatcher.Match(file.Text, groups, 0)
        Assert.Equal(EditPatchMatchKind.Matched, result.Kind)
        Assert.Equal("header\r\nfirst\r\nnext\r\nsecond\r\ntail\r\nlast",
            Encoding.UTF8.GetString(file.Apply(result.Changes, "\r\n")))
        let empty = EditPatchMatcher.Match(file.Text,
            []EditPatchGroup{EditPatchGroup(nil, []string{"same"}, Array.Empty[string](), true)})
        Assert.Equal("header\r\nsame\r\nnext\r\nsame\r\ntail", Encoding.UTF8.GetString(file.Apply(empty.Changes, "\r\n")))
    }

    @Fact
    public func PatchEofInsertionUsesThePlannedTailAfterDeletion() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("keep\r\nold"))
        let groups = []EditPatchGroup{
            EditPatchGroup(nil, []string{"old"}, Array.Empty[string]()),
            EditPatchGroup(nil, Array.Empty[string](), []string{"new"}, true)
        }
        let result = EditPatchMatcher.Match(file.Text, groups, 0)
        Assert.Equal(EditPatchMatchKind.Matched, result.Kind)
        Assert.Equal("keep\r\nnew", Encoding.UTF8.GetString(file.Apply(result.Changes, "\r\n")))
    }

    @Theory
    @InlineData("\n")
    @InlineData("\r\n")
    public func PatchEofInsertionKeepsExplicitBlankLine(ending string) {
        let file = FileEffectText(Encoding.UTF8.GetBytes("old"))
        let groups = []EditPatchGroup{
            EditPatchGroup(nil, Array.Empty[string](), []string{"new", ""}, true)
        }
        let match = EditPatchMatcher.Match(file.Text, groups, 0)
        Assert.Equal(EditPatchMatchKind.Matched, match.Kind)
        Assert.Equal("old${ending}new${ending}", Encoding.UTF8.GetString(file.Apply(match.Changes, ending)))
    }

    @Theory
    @InlineData(false, "new")
    @InlineData(true, "new\n")
    public func PatchEofDeletionRemovesOnlyTheSyntheticTerminator(blank bool, expected string) {
        let file = FileEffectText(Encoding.UTF8.GetBytes("change\nold"))
        let after = if blank { []string{"new", ""} } else { []string{"new"} }
        let groups = []EditPatchGroup{
            EditPatchGroup(nil, []string{"change"}, after),
            EditPatchGroup(nil, []string{"old"}, Array.Empty[string](), true)
        }
        let match = EditPatchMatcher.Match(file.Text, groups, 0)
        Assert.Equal(EditPatchMatchKind.Matched, match.Kind)
        Assert.Equal(expected, Encoding.UTF8.GetString(file.Apply(match.Changes, "\n")))
    }

    @Fact
    public func PatchResolvesTheNextAnchorAfterTheCurrentBlockAndRejectsAmbiguity() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("start\na\nnext\nb\nnext\nc\n"))
        let groups = []EditPatchGroup{
            EditPatchGroup("start", []string{"a", "next", "b"}, []string{"first"}),
            EditPatchGroup("next", []string{"c"}, []string{"last"})
        }
        let result = EditPatchMatcher.Match(file.Text, groups, 0)
        Assert.Equal(EditPatchMatchKind.Matched, result.Kind)
        Assert.Equal("start\nfirst\nnext\nlast\n", Encoding.UTF8.GetString(file.Apply(result.Changes, "\n")))
        let ambiguous = EditPatchMatcher.Match("start\na\nnext\nb\nnext\na\nnext\nb\nnext\nc\n", groups, 0)
        Assert.Equal(EditPatchMatchKind.Ambiguous, ambiguous.Kind)
        Assert.Empty(ambiguous.Changes)
    }

    @Fact
    public func ExactWholeLineDeletionAfterBomPreservesBomAndConsumesNewline() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("\ufeffremove\r\nkeep\r\n"))
        let result = EditMatcher.Match(file.Text, "remove", "")
        Assert.Equal(EditMatchKind.Exact, result.Kind)
        Assert.Equal(Encoding.UTF8.GetBytes("\ufeffkeep\r\n"), file.Apply(result.Changes, "\r\n"))
    }

    @Fact
    public func PatchUsesFirstLineAnchorAfterBomBeforeALaterDuplicate() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("\ufeffanchor\nfirst\nanchor\nlast\n"))
        let groups = []EditPatchGroup{
            EditPatchGroup("anchor", []string{"first"}, []string{"one"}),
            EditPatchGroup("anchor", []string{"last"}, []string{"two"})
        }
        let match = EditPatchMatcher.Match(file.Text, groups, 0)
        Assert.Equal(EditPatchMatchKind.Matched, match.Kind)
        Assert.Equal(Encoding.UTF8.GetBytes("\ufeffanchor\none\nanchor\ntwo\n"), file.Apply(match.Changes, "\n"))
    }

    @Fact
    public func DirectBlockIncludesFirstLineAfterBomAtLevelZero() {
        let file = FileEffectText(Encoding.UTF8.GetBytes("\ufeffone\r\ntwo\none\nother\n"))
        let match = EditMatcher.Match(file.Text, "one\ntwo", "first\nsecond", 0)
        Assert.Equal(EditMatchKind.Fuzzy, match.Kind)
        Assert.Equal[int32?](0, match.Level)
        Assert.Equal(EditLineRange(1, 2), Assert.Single(match.Ranges))
        Assert.Equal(Encoding.UTF8.GetBytes("\ufefffirst\nsecond\none\nother\n"), file.Apply(match.Changes, "\n"))
    }
}
