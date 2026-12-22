package Galaxy.Runtime.Replay.Tests

import Galaxy.Testing.Common
import System.IO
import System.Text
import Xunit
import Xunit.Sdk

public class RequestGoldenTests {
    @Fact
    public func IgnoresDatetimeOnlyInNormalizedMode() {
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Runtime.Replay.Tests",
            "Goldens", "datetime.request.golden.json")
        let actual = Encoding.UTF8.GetBytes(File.ReadAllText(path).Replace("12:30", "18:45"))
        RequestGolden.MatchesFile(path, actual, RequestComparisonMode.Normalized)
        let error = Assert.Throws[XunitException](() -> RequestGolden.MatchesFile(path, actual, RequestComparisonMode.Raw))
        Assert.Contains("byte offset", error.Message)
        Assert.Contains("12:30", error.Message)
        Assert.Contains("18:45", error.Message)
        RequestGolden.MatchesFile(path, File.ReadAllBytes(path), RequestComparisonMode.Raw)
    }

    @Fact
    public func ReportsChangedUserTextWithItsJsonPath() {
        let expected = Encoding.UTF8.GetBytes("{\"messages\":[{\"role\":\"user\",\"content\":\"first question\"}]}")
        let actual = Encoding.UTF8.GetBytes("{\"messages\":[{\"role\":\"user\",\"content\":\"second question\"}]}")
        let diff = RequestGolden.Compare(expected, actual, RequestComparisonMode.Normalized)!!
        Assert.Contains(".messages[0].content", diff)
        Assert.Contains("expected \"first question\"", diff)
        Assert.Contains("actual \"second question\"", diff)
    }

    @Fact
    public func RawModeReportsMissingTrailingBytes() {
        let expected = Encoding.UTF8.GetBytes("{\"messages\":[]}\r\n")
        let actual = Encoding.UTF8.GetBytes("{\"messages\":[]}")
        let diff = RequestGolden.Compare(expected, actual, RequestComparisonMode.Raw)!!
        Assert.Contains("0x0D", diff)
        Assert.Contains("<end of file>", diff)
        Assert.Null(RequestGolden.Compare(expected, actual, RequestComparisonMode.Normalized))
    }
}
