package Galaxy.Testing.Common

import Galaxy.Runtime.Replay
import System
import System.Collections.Concurrent
import System.IO
import System.Text
import System.Text.Json
import System.Threading.Tasks
import Xunit
import Xunit.Sdk

public sealed class RequestGoldenHarness {
    private data class Capture(Body []uint8, Options ReplayNormalizationOptions?)
    private let captures ConcurrentQueue[Capture] = ConcurrentQueue[Capture]()

    // Call at the replay boundary, before handing the request to the reply matcher.
    public func Record(canonicalBody JsonElement, options ReplayNormalizationOptions? = nil) ->
        captures.Enqueue(Capture(Encoding.UTF8.GetBytes(canonicalBody.GetRawText()), options))

    // The script waits for its final completion signal before the capture is compared.
    public async func RunAsync(path string, script Func[Task]) Task {
        await script().ConfigureAwait(false)
        MatchesFile(path)
    }

    public func MatchesFile(path string) -> Matches(path, JsonElement.Parse(File.ReadAllBytes(path)))

    public func Matches(name string, expected JsonElement) {
        let actual = captures.ToArray()
        Assert.Equal(expected.GetArrayLength(), actual.Length)
        for i in 0 ... actual.Length {
            let diff = RequestGolden.Compare(Encoding.UTF8.GetBytes(expected[i].GetRawText()), actual[i].Body,
                RequestComparisonMode.Normalized, liveOptions: actual[i].Options)
            if diff != nil { throw XunitException("Golden '$name', model request ${i + 1}:\n$diff") }
        }
    }
}
