package Galaxy.Base.Tests

import Galaxy.Testing.Common
import System
import System.IO
import Xunit
import Xunit.Sdk

public class GoldenAssertTests {
    @Fact
    public func Mismatch_FailsWithReadableDiff() {
        using let temp = TestTempDirectory("golden-diff")
        let goldenPath = temp.ChildPath("sample.golden")
        GoldenAssert.MatchesFile(goldenPath, "line 1\nexpected line 2\nline 3\n", true)

        let ex = Assert.Throws[XunitException](() ->
            GoldenAssert.MatchesFile(goldenPath, "line 1\nactual line 2\nline 3\n", false)
        )

        Assert.Contains("--- expected", ex.Message, StringComparison.Ordinal)
        Assert.Contains("+++ actual", ex.Message, StringComparison.Ordinal)
        Assert.Contains("- [2] expected line 2", ex.Message, StringComparison.Ordinal)
        Assert.Contains("+ [2] actual line 2", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public func WriteGoldenFile_NormalizesCrlfToLfOnDisk() {
        using let temp = TestTempDirectory("golden-lf")
        let goldenPath = temp.ChildPath("lf.golden")

        GoldenAssert.MatchesFile(goldenPath, "alpha\r\nbeta\r\ngamma\r\n", true)

        let rawBytes = File.ReadAllBytes(goldenPath)
        Assert.DoesNotContain(uint8(13), rawBytes)
        Assert.Contains(uint8(10), rawBytes)

        GoldenAssert.MatchesFile(goldenPath, "alpha\nbeta\ngamma\n", false)
        GoldenAssert.MatchesFile(goldenPath, "alpha\r\nbeta\r\ngamma\r\n", false)
    }

    @Fact
    public func ReblessEnvironmentVariable_UpdatesGoldenFileWhenSetToOne() {
        using let temp = TestTempDirectory("golden-rebless-env")
        let goldenPath = temp.ChildPath("env.golden")
        let previous = Environment.GetEnvironmentVariable(GoldenAssert.ReblessEnvironmentVariable)
        try {
            Environment.SetEnvironmentVariable(GoldenAssert.ReblessEnvironmentVariable, "1")
            Assert.True(GoldenAssert.IsReblessEnabled())
            GoldenAssert.MatchesFile(goldenPath, "first\r\nsecond\r\n")
        } finally {
            Environment.SetEnvironmentVariable(GoldenAssert.ReblessEnvironmentVariable, previous)
        }

        let rawBytes = File.ReadAllBytes(goldenPath)
        Assert.DoesNotContain(uint8(13), rawBytes)
        GoldenAssert.MatchesFile(goldenPath, "first\nsecond\n", false)
    }
}
