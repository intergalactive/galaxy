package Galaxy.Conformance.Tests

import Galaxy.Base.Time
import Galaxy.Conformance
import Galaxy.Conformance.Dotnet
import Galaxy.Testing.Common
import System
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class CallbackBehaviorTests {
    private let clock ManualTimeProvider = ManualTimeProvider()
    private let output StringWriter = StringWriter()
    private let empty JsonElement = SuiteJson.Parse("{}")

    private func Bind(name string, behavior string) CallbackBehaviorInterpreter {
        let driver = DriverShell(NdjsonCodec(TextReader.Null, output), clock)
        return driver.Bind(name, SuiteJson.Parse(behavior))
    }

    @Fact
    public async func SequenceUsesInvocationOrderEvenWhenTheFirstCallIsDelayed() Task {
        let handler = Bind("handler", "{\"sequence\":[" +
            "{\"delayMs\":2.5e1,\"then\":{\"return\":{\"n\":9223372036854775807}}}," +
            "{\"sequence\":[{\"throw\":\"fixture failure\"},{\"return\":null}]}]}")
        let first = handler.InvokeAsync(SuiteJson.Parse("{\"n\":1}"), CancellationToken.None)
        let error = await Assert.ThrowsAsync[InvalidOperationException](() ->
            handler.InvokeAsync(SuiteJson.Parse("{\"n\":2}"), CancellationToken.None))
        Assert.Equal("fixture failure", error.Message)
        for _ in 0 ... 2 {
            let result = await handler.InvokeAsync(empty, CancellationToken.None)
            Assert.Equal(JsonValueKind.Null, result.Value.ValueKind)
            Assert.False(result.NoResult)
        }
        clock.Advance(TimeSpan.FromMilliseconds(24))
        Assert.False(first.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let returned = await first.WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(int64.MaxValue, returned.Value.GetProperty("n").GetInt64())
        let lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(4, lines.Length)
        for index in 0 ... 2 {
            let callback = SuiteJson.Parse(lines[index])
            Assert.Equal("callback", SuiteJson.Text(callback, "kind"))
            Assert.Equal("handler", SuiteJson.Text(callback, "name"))
            Assert.Equal(index + 1, callback.GetProperty("args").GetProperty("n").GetInt32())
        }
    }

    @Theory
    @InlineData("{\"waitForCancel\":true}")
    @InlineData("{\"delayMs\":1000,\"then\":{\"sequence\":[{\"delayMs\":25,\"then\":{\"waitForCancel\":true}}]}}")
    public async func OnlyWaitForCancelEmitsCallbackCancelled(behavior string) Task {
        using let stop = CancellationTokenSource()
        let wait = Bind("hook", behavior).InvokeAsync(empty, stop.Token)
        let throwing = Bind("transform", "{\"delayMs\":25,\"then\":{\"throw\":\"never\"}}").InvokeAsync(empty, stop.Token)
        let returning = Bind("lookup", "{\"delayMs\":25,\"then\":{\"return\":null}}").InvokeAsync(empty, stop.Token)
        Assert.False(wait.IsCompleted)
        stop.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> wait)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> throwing)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> returning)
        let lines = output.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries)
        Assert.Equal(4, lines.Length)
        let cancelled = SuiteJson.Parse(lines[3])
        Assert.Equal("callback.cancelled", SuiteJson.Text(cancelled, "kind"))
        Assert.Equal("hook", SuiteJson.Text(cancelled, "name"))
        Assert.False(cancelled.TryGetProperty("args", out _))
    }

    @Fact
    public async func NoResultDeclinesPermissionWithoutReturningAJsonAnswer() Task {
        let handler = Bind("onPermissionRequest", "{\"delayMs\":0,\"then\":{\"noResult\":true}}")
        let result = await handler.InvokeAsync(empty, CancellationToken.None)
        Assert.True(result.NoResult)
        Assert.Equal(JsonValueKind.Undefined, result.Value.ValueKind)
        Assert.Equal("onPermissionRequest", SuiteJson.Text(SuiteJson.Parse(output.ToString()), "name"))
    }

    @Fact
    public async func MemoryProviderKeepsStateBySessionNotOnDisk() Task {
        let factory = Bind("createSessionFsProvider", "{\"store\":\"memory\"}")
        let one = SuiteJson.Parse("{\"sessionId\":\"one\"}")
        let two = SuiteJson.Parse("{\"sessionId\":\"two\"}")
        let store = (await factory.InvokeAsync(one, CancellationToken.None)).Store!!
        store.Mkdir("/work/nested", true)
        store.WriteFile("/work/nested/log", "π")
        store.AppendFile("/work/nested/log", "!")
        store.Rename("/work/nested", "/work/moved")
        let same = (await factory.InvokeAsync(one, CancellationToken.None)).Store!!
        Assert.Equal("π!", same.ReadFile("/work/moved/log"))
        Assert.Equal("file", same.ReadDirWithTypes("/work/moved")["log"])
        Assert.Equal("moved", same.ReadDir("/work")[0])
        let (directory, size, modified, created) = same.Stat("/work/moved/log")
        Assert.False(directory)
        Assert.Equal(3, size)
        Assert.Equal(clock.GetUtcNow(), modified)
        Assert.Equal(clock.GetUtcNow(), created)
        let other = (await factory.InvokeAsync(two, CancellationToken.None)).Store!!
        Assert.False(other.Exists("/work"))
        let _ = Assert.Throws[FileNotFoundException](() -> other.ReadFile("/work/moved/log"))
        let _ = Assert.Throws[IOException](() -> same.Rm("/work", false, false))
        same.Rm("/work", true, false)
        Assert.False(store.Exists("/work/moved/log"))
    }

    @Theory
    @InlineData("handler", "{\"return\":1,\"throw\":\"two\"}")
    @InlineData("handler", "{\"throw\":true}")
    @InlineData("handler", "{\"waitForCancel\":false}")
    @InlineData("handler", "{\"delayMs\":-1,\"then\":{\"return\":1}}")
    @InlineData("handler", "{\"delayMs\":1.5,\"then\":{\"return\":1}}")
    @InlineData("handler", "{\"delayMs\":1}")
    @InlineData("handler", "{\"sequence\":[]}")
    @InlineData("handler", "{\"sequence\":[{\"return\":0},{\"noResult\":true}]}")
    @InlineData("onPermissionRequest", "{\"noResult\":false}")
    @InlineData("onPermissionRequest", "{\"delayMs\":1,\"then\":{\"store\":\"memory\"}}")
    @InlineData("createSessionFsProvider", "{\"store\":\"disk\"}")
    @InlineData("createSessionFsProvider", "{\"noResult\":true}")
    @InlineData("handler", "{\"record\":true}")
    public func InvalidOrMisplacedBehaviorIsRejectedBeforeAnyInvocation(name string, behavior string) {
        let _ = Assert.Throws[InvalidDataException](() -> Bind(name, behavior))
        Assert.Empty(output.ToString())
    }
}
