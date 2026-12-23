package Galaxy.Base.Tests

import Galaxy.Base.IO
import System
import System.Linq
import Xunit

public class UnifiedDiffTests {
    @Fact
    public func Creation() {
        Matches(nil, "one\ntwo\n", 2, 0,
            "create file mode 100644\n--- a/dev/null\n+++ b/dir/file\n@@ -0,0 +1,2 @@\n+one\n+two\n")
    }

    @Fact
    public func EditMergesNearbyChangesAndSeparatesDistantHunks() {
        Matches(
            "zero\none\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\nfourteen\nfifteen\nsixteen\n",
            "zero\none\ntwo\nthree\nFOUR\nfive\nsix\nSEVEN\nextra\neight\nnine\nten\neleven\ntwelve\nthirteen\nfourteen\nFIFTEEN\nsixteen\n",
            4, 3,
            "index 0000000..0000000 100644\n--- a/dir/file\n+++ b/dir/file\n" +
            "@@ -2,10 +2,11 @@\n one\n two\n three\n-four\n+FOUR\n five\n six\n-seven\n+SEVEN\n+extra\n eight\n nine\n ten\n" +
            "@@ -13,5 +14,5 @@\n twelve\n thirteen\n fourteen\n-fifteen\n+FIFTEEN\n sixteen\n")
    }

    @Fact
    public func Deletion() {
        Matches("one\n", nil, 0, 1,
            "deleted file mode 100644\nindex 0000000..0000000\n--- a/dir/file\n+++ /dev/null\n@@ -1 +0,0 @@\n-one\n")
    }

    @Theory
    @InlineData("one\nlast", "one\nlast\n", "-last\n\\ No newline at end of file\n+last\n")
    @InlineData("one\nlast\n", "one\nlast", "-last\n+last\n\\ No newline at end of file\n")
    @InlineData("one\nlast", "one\nnew", "-last\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n")
    public func UnterminatedFinalLineCountsOncePerSide(before string, after string, changed string) {
        Matches(before, after, 1, 1,
            "index 0000000..0000000 100644\n--- a/dir/file\n+++ b/dir/file\n@@ -1,2 +1,2 @@\n one\n" + changed)
    }

    @Fact
    public func PreservesCarriageReturnsWithoutSplittingOnThem() {
        Matches("one\r\ntwo\rthree\nend", "one\ntwo\rthree\nend", 1, 1,
            "index 0000000..0000000 100644\n--- a/dir/file\n+++ b/dir/file\n" +
            "@@ -1,3 +1,3 @@\n-one\r\n+one\n two\rthree\n end\n\\ No newline at end of file\n")
    }

    @Fact
    public func DistinguishesLiteralBackslashFromPathSeparator() {
        let literal = UnifiedDiff.Create("dir\\file", "before\n", "after\n").Patch!!
        let nested = UnifiedDiff.Create("dir/file", "before\n", "after\n").Patch!!
        Assert.StartsWith("diff --git \"a/dir\\\\file\" \"b/dir\\\\file\"\n", literal, StringComparison.Ordinal)
        Assert.StartsWith("diff --git a/dir/file b/dir/file\n", nested, StringComparison.Ordinal)
        Assert.Contains("--- \"a/dir\\\\file\"\n+++ \"b/dir\\\\file\"\n", literal, StringComparison.Ordinal)
    }

    @Fact
    public func StopsMyersSearchWithinWorkBudgetEvenWhenPatchWouldFit() {
        let before = String.Concat(Enumerable.Repeat("a\n", 50_000))
        let after = String.Concat(Enumerable.Repeat("b\n", 50_000))
        let result = UnifiedDiff.Create("file", before, after)
        Assert.Equal(UnifiedDiffLimit.Work, result.Limit)
        Assert.Null(result.Patch)
        Assert.Equal(0, result.AddedLines)
        Assert.Equal(0, result.RemovedLines)
    }

    @Fact
    public func StopsTokenizingTooManySmallLines() {
        let result = UnifiedDiff.Create("file", nil, String('\n', 300_000))
        Assert.Equal(UnifiedDiffLimit.Work, result.Limit)
        Assert.Null(result.Patch)
        Assert.Equal(0, result.AddedLines)
        Assert.Equal(0, result.RemovedLines)
    }

    @Fact
    public func LargeOneSidedChangeDoesNotRequireQuadraticSearch() {
        let before = "head\ntail\n"
        let after = "head\n" + String('\n', 50_000) + "tail\n"
        let result = UnifiedDiff.Create("file", before, after)
        Assert.Equal(UnifiedDiffLimit.None, result.Limit)
        Assert.Equal(50_000, result.AddedLines)
        Assert.Equal(0, result.RemovedLines)
    }

    @Fact
    public func RejectsOversizedInputsAndRenderedPatch() {
        let tooLong = String('x', 5 * 1024 * 1024 + 1)
        let beyondUtf8Limit = String('é', (5 * 1024 * 1024 / 2) + 1)
        let atLimit = String('x', 5 * 1024 * 1024)
        for result in []UnifiedDiffResult{
            UnifiedDiff.Create("file", tooLong, ""),
            UnifiedDiff.Create("file", nil, beyondUtf8Limit),
            UnifiedDiff.Create("file", nil, atLimit)
        } {
            Assert.True(result.SizeExceeded)
            Assert.Null(result.Patch)
            Assert.Equal(0, result.AddedLines)
            Assert.Equal(0, result.RemovedLines)
        }
        Assert.False(UnifiedDiff.Create("file", atLimit, atLimit).SizeExceeded)
    }

    private func Matches(before string?, after string?, added int32, removed int32, body string) {
        let actual = UnifiedDiff.Create("dir/file", before, after)
        Assert.Equal(UnifiedDiffLimit.None, actual.Limit)
        Assert.Equal("diff --git a/dir/file b/dir/file\n" + body, actual.Patch)
        Assert.Equal(added, actual.AddedLines)
        Assert.Equal(removed, actual.RemovedLines)
    }
}
