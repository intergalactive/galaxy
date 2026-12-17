package Galaxy.Spikes.S9.Tests

import Galaxy.Base.Time
import System
import System.Threading.Tasks
import Xunit

public class SpikeS9Tests : IClassFixture[S9BuildFixture] {
    private let fixture S9BuildFixture
    private let pacScript string =
        "function FindProxyForURL(url, host) {" +
        " if (isPlainHostName(host)) return 'DIRECT';" +
        " if (dnsDomainIs(host, '.corp') && shExpMatch(url, 'https://*.corp/f?o'))" +
        "   return 'PROXY proxy.corp:8080';" +
        " return 'DIRECT'; }"

    public init(fixture S9BuildFixture) {
        this.fixture = fixture
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func HostPromisesResolveJsonAndRejectWithCatchableErrors(form string) Task {
        let json = "{\"value\":[42,null,true,\"雪\"],\"nested\":{\"id\":3}}"
        let result = await fixture.Run(form, []string{
            "eval", "return await host.call('echo', $json);",
            "try { await host.call('missing', {}); } catch (e) { return [e instanceof Error, e.message]; }",
            "return await Promise.all([host.call('echo',1), host.call('echo',2)]);"
        })
        Assert.Equal("OK $json\nOK [true,\"Unknown host call: missing\"]\nOK [1,2]", result.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func HostRejectionsDefineOwnNonEnumerableMessageWithoutCallingInheritedSetter(form string) Task {
        let reject =
            "try { await host.call('missing', {}); } catch (e) {" +
            " return [e instanceof Error, e.message, Object.keys(e).length, setterCalled]; }"
        let result = await fixture.Run(form, []string{
            "eval",
            "let setterCalled = false; Object.freeze(Error.prototype);" + reject,
            "let setterCalled = false; Object.defineProperty(Error.prototype, 'message'," +
            " { set(value) { setterCalled = true; } });" + reject
        })
        let expected = "OK [true,\"Unknown host call: missing\",0,false]"
        Assert.Equal("$expected\n$expected", result.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func EmbeddedNulPreservesFullDiagnosticAndJsonResult(form string) Task {
        let result = await fixture.Run(form, []string{
            "eval", "throw new Error('left\\0right');", "return 'left\\0right雪';"
        })
        Assert.Equal("ERROR Error: left\0right\nOK \"left\\u0000right雪\"", result.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func BusyLoopIsInterruptedPastOneSecondOfActiveTime(form string) Task {
        let result = await fixture.Run(form, []string{
            "--manual", "400", "0", "eval", "while (true) {}", "await Promise.resolve(); while (true) {}"
        })
        Assert.Equal("ERROR InternalError: interrupted\nERROR InternalError: interrupted", result.StdoutUtf8.Replace("\r\n", "\n").Trim())
        Assert.Equal("activeMs=1200 elapsedMs=1200\nactiveMs=1200 elapsedMs=1200", result.StderrUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func SuspendedHostWaitNeitherConsumesNorResetsActiveBudget(form string) Task {
        let result = await fixture.Run(form, []string{
            "--manual", "400", "2000", "eval",
            "return await host.call('echo', {resumed:true});",
            "await host.call('echo', {}); while (true) {}"
        })
        Assert.Equal("OK {\"resumed\":true}\nERROR InternalError: interrupted", result.StdoutUtf8.Replace("\r\n", "\n").Trim())
        Assert.Equal("activeMs=400 elapsedMs=2400\nactiveMs=1200 elapsedMs=3200", result.StderrUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func HeapAndStackFailuresAllowSubsequentEvaluationsInProcess(form string) Task {
        let result = await fixture.Run(form, []string{
            "eval", "return new ArrayBuffer(48 * 1024 * 1024).byteLength;",
            "return new ArrayBuffer(64 * 1024 * 1024);", "return 6 * 7;",
            "function f() { return f(); } return f();", "return 42 + 1;"
        })
        Assert.Equal(
            "OK 50331648\nERROR InternalError: out of memory\nOK 42\n" +
            "ERROR InternalError: stack overflow (RangeError: Maximum call stack size exceeded)\nOK 43",
            result.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func FrozenClockAndAbsentAmbientCapabilities(form string) Task {
        let start = ManualTimeProvider().GetUtcNow().ToUnixTimeMilliseconds()
        let result = await fixture.Run(form, []string{
            "--manual", "0", "2000", "eval",
            "const initial = Date.now(); await host.call('echo', null);" +
            "return [initial, Date.now(), +new Date(), +new Date.prototype.constructor(), +new Date(123)];",
            "return typeof Math.random === 'undefined' && " +
            "['performance','setTimeout','setInterval','std','os','process','require','fetch','XMLHttpRequest','WebSocket'," +
            "'Deno','Bun','readFile','writeFile','Atomics','SharedArrayBuffer','__s9Call']" +
            ".every(k => typeof globalThis[k] === 'undefined');",
            "try { await import('x'); return false; } catch (e) { return e instanceof ReferenceError; }"
        })
        Assert.Equal("OK [$start,$start,$start,$start,123]\nOK true\nOK true", result.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func RejectsOversizedManagedCopiesAndUnsettleablePromises(form string) Task {
        let result = await fixture.Run(form, []string{
            "eval", "return await host.call('echo', 'x'.repeat(1024 * 1024));",
            "return await new Promise(() => {});", "return await host.call('echo', 42);"
        })
        Assert.Equal(
            "ERROR TypeError: invalid or oversized host request\nERROR InternalError: promise has no pending work\nOK 42",
            result.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func PacRoutesProxyAndDirectWithoutHostAccess(form string) Task {
        let proxy = await fixture.Run(form, []string{"pac", "https://a.corp/foo", "a.corp", pacScript})
        let direct = await fixture.Run(form, []string{
            "pac", "https://intranet/foo", "intranet", pacScript,
            "function FindProxyForURL() { return typeof globalThis.host; }"
        })
        Assert.Equal("OK \"PROXY proxy.corp:8080\"", proxy.StdoutUtf8.Trim())
        Assert.Equal("OK \"DIRECT\"\nOK \"undefined\"", direct.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func PacEnforcesSixteenMiBAndBoundedRecursion(form string) Task {
        let result = await fixture.Run(form, []string{
            "pac", "https://a.corp/foo", "a.corp",
            "function FindProxyForURL() { return new ArrayBuffer(16 * 1024 * 1024); }",
            "function FindProxyForURL() { return FindProxyForURL(); }", pacScript
        })
        Assert.Equal(
            "ERROR InternalError: out of memory\nERROR InternalError: stack overflow " +
            "(RangeError: Maximum call stack size exceeded)\nOK \"PROXY proxy.corp:8080\"",
            result.StdoutUtf8.Replace("\r\n", "\n").Trim())
    }

    @Theory
    @InlineData("jit")
    @InlineData("aot")
    public async func PacBusyLoopIsInterruptedAtFiveSeconds(form string) Task {
        let result = await fixture.Run(form, []string{
            "--manual", "250", "0", "pac", "https://a.corp/foo", "a.corp",
            "function FindProxyForURL() { while (true) {} }"
        })
        Assert.Equal("ERROR InternalError: interrupted", result.StdoutUtf8.Trim())
        Assert.Equal("activeMs=5000 elapsedMs=5000", result.StderrUtf8.Trim())
    }
}
