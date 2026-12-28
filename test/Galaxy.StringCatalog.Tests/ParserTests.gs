package Galaxy.StringCatalog.Tests

import Galaxy.Tools.StringCatalog
import System
import System.IO
import System.Linq
import Xunit

public class ParserTests {
    @Fact
    public func PreservesSpansAndSeparatorsWithoutJoiningIndependentStrings() {
        let markdown = "| S01-001 | Several | ` one ` · `` two `ticks` `` / `a\\|b` ⏎ `\\`c\\`⏎d` | x | x |\r\n" +
            "| S01-002 | Alias | Alias of S01-001 | x | x |\r\n" +
            "S08-014 is withdrawn. S08-076 and S08-078 are withdrawn.\r\nSX-071 is withdrawn."
        let index = MarkdownCatalog.Parse(markdown)
        let row = index.Entries["S01-001"]
        Assert.Equal(" one ;two `ticks`;a|b;`c`\nd", string.Join(";", row.Patterns()))
        Assert.Equal("·/⏎", string.Join("", row.Parts.Select(p -> p.Separator)))
        Assert.Equal("S01-001", index.Entries["S01-002"].AliasOf)
        Assert.Equal("S08-014 S08-076 S08-078 SX-071", string.Join(" ", index.WithdrawnIds))
        Assert.Equal(index.ToJson(), MarkdownCatalog.Parse(markdown.Replace("\r\n", "\n")).ToJson())
        Assert.Equal(index.ToJson(), CatalogIndex.Read(index.ToJson()).ToJson())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func JoinsOnlyOneMessageAndKeepsContractTokensOutOfLines() {
        let source = "| S01-001 | One message. | `first` ⏎ `second` ⏎ ⏎ `` third `line` `` | x | x |\n" +
            "| S01-002 | one message | `prefix` ⏎ **Contract** (~16 words): mention `term` ⏎ ⏎ `last` | x | x |\n" +
            "| S01-003 | notice | **contract** (about 10 words): include `token` | x | x |\n" +
            "| S01-004 | One message each | `a` ⏎ `b` / `c⏎ ⏎d` | x | x |"
        let index = MarkdownCatalog.Parse(source)
        Assert.Equal("first\nsecond\n\nthird `line`", index.Entries["S01-001"].Patterns().Single())
        let row = index.Entries["S01-002"]
        Assert.Equal("prefix\n{contract}\n\nlast", row.Patterns().Single())
        Assert.Equal(16, row.Parts[1].TargetWordCount)
        Assert.Equal("term", row.Parts[1].Tokens.Single())
        Assert.Equal(10, index.Entries["S01-003"].Parts[0].TargetWordCount)
        Assert.Equal([]string{"a\nb", "c\n\nd"}, index.Entries["S01-004"].Patterns())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func IgnoresEditorialFieldsWithoutDroppingParenthesizedAlternatives() {
        let index = MarkdownCatalog.Parse(
            "| SX-001 | count | `Found <m> file<s>.` (`s` omitted when `m` is 1) | x | x |\n" +
            "| SX-002 | reply | `Failed` (`form` variant: `Could not read form`) | x | x |\n" +
            "| SX-003 | by value | `off`: `No updates` ⏎ `on`: `Show updates` | x | x |\n" +
            "| SX-004 | Methods | `First` (`session.sendAndWait`) · `Second` (`other.method`) | x | x |")
        Assert.Equal("Found <m> file<s>.", index.Entries["SX-001"].Patterns().Single())
        Assert.Equal([]string{"Failed", "Could not read form"}, index.Entries["SX-002"].Patterns())
        Assert.Equal([]string{"No updates", "Show updates"}, index.Entries["SX-003"].Patterns())
        Assert.Equal("⏎", index.Entries["SX-003"].Parts[1].Separator)
        Assert.Equal([]string{"First", "Second"}, index.Entries["SX-004"].Patterns())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func RejectsDuplicateAndMalformedRows() {
        let row = "| S01-001 | x | `same` | x | x |\n"
        let _ = Assert.Throws[InvalidDataException](() -> MarkdownCatalog.Parse(row + row))
        let _ = Assert.Throws[InvalidDataException](() -> MarkdownCatalog.Parse("| S01-001 | x | `open | x | x |"))
    }

    @Theory
    @InlineData("0")
    @InlineData("-1")
    @Trait("CiScope", "PrPortable")
    public func LineAliasesCannotUseTheWholeMessageSentinel(line string) {
        let source = "| S01-001 | One message | `first` ⏎ `second` | x | x |\n" +
            "| S01-002 | Alias | Alias of line $line of S01-001 | x | x |"
        let error = Assert.Throws[InvalidDataException](() -> MarkdownCatalog.Parse(source))
        Assert.Contains("alias line must be a positive integer", error.Message, StringComparison.Ordinal)
        let valid = MarkdownCatalog.Parse(source.Replace("line $line of", "line 1 of"))
        Assert.Equal(1, valid.Entries["S01-002"].AliasLine)
    }
}
