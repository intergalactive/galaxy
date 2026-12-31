package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime.Host
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Net
import System.Net.Sockets
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class StandaloneStdioTests {
    @Theory
    @InlineData("HTTPS_PROXY", false)
    @InlineData("https_proxy", false)
    @InlineData("http_proxy", false)
    @InlineData("ALL_PROXY", true)
    @InlineData("", true)
    public func NamedProxySettingRespectsEnvironmentAndLogsOnlyRedactedOrigin(explicitName string, applied bool) {
        using let dir = TestTempDirectory("startup-proxy")
        let proxy = "http://startup-user:startup-password@proxy:8080"
        File.WriteAllText(dir.ChildPath("settings.json"), "{\"proxyUrl\":\"" + proxy + "\"}")
        let snapshot = Dictionary[string, string](StringComparer.Ordinal)
        if explicitName.Length != 0 { snapshot[explicitName] = "http://explicit:8080" }
        for name in []string{"https_proxy", "HTTP_PROXY", "HTTPS_PROXY"} {
            if name != explicitName { snapshot[name] = " \t" }
        }
        using let stderr = StringWriter()
        let changes = ResolveStartup(dir, snapshot, dir.ChildPath("private-tmp"))
        let (overlay, failure, note) = WrapperStartupEnvironment.Prepare(changes, stderr, false)
        Assert.Null(failure)
        note?.Join()
        for entry in overlay!! { UpdateSnapshot(snapshot, entry.Key, entry.Value) }
        if explicitName.Length != 0 { Assert.Equal("http://explicit:8080", snapshot[explicitName]) }
        if explicitName != "https_proxy" { Assert.False(snapshot.ContainsKey("https_proxy")) }
        if applied {
            Assert.Equal(proxy, snapshot["HTTP_PROXY"])
            Assert.Equal(proxy, snapshot["HTTPS_PROXY"])
            let expected = "Applied proxy URL from user setting to HTTP_PROXY/HTTPS_PROXY: http://******@proxy:8080"
            Assert.Equal(expected, InterfaceStrings.Format("S01-025", []StringSlot{StringSlot("proxyUrl", "http://******@proxy:8080")}))
            Assert.Equal(expected + Environment.NewLine, stderr.ToString())
        } else {
            Assert.False(snapshot.ContainsKey("HTTP_PROXY"))
            if explicitName != "HTTPS_PROXY" { Assert.False(snapshot.ContainsKey("HTTPS_PROXY")) }
            Assert.Empty(stderr.ToString())
        }
    }

    @Fact
    public async func AmbientProxyModeFailsBeforeWritingStartupState() Task {
        using let dir = TestTempDirectory("startup-ambient-proxy")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--proxy-mode", "ambient"})
        await child.AssertDiagnosticAsync("S01-047", "invalid --proxy-mode 'ambient'; expected environment")
        Assert.IsType[EndOfStream](await child.ReadNextAsync())
        Assert.Empty(Directory.GetFileSystemEntries(data))
    }

    @Fact
    public func StartupSnapshotUsesPrivateTempAndCopiesOnlyItsAllowlistedSettings() {
        using let dir = TestTempDirectory("startup-spn")
        let parent = WrapperArgumentTests.PrivateDataDirectory(dir)
        File.WriteAllText(dir.ChildPath("settings.json"),
            "{\"proxyKerberosServicePrincipal\":\"HTTP@saved\",\"dynamicRetrieval\":{\"enabled\":true}}")
        using let temp = StartupTempDirectory(parent)
        let snapshot = Dictionary[string, string]()
        let spn = "GALAXY_PROXY_KERBEROS_SPN"
        let saved = ResolveStartup(dir, snapshot, temp.Path)
        Assert.Equal("HTTP@saved", saved.Values!![spn])
        snapshot[spn] = "HTTP@explicit"
        let explicit = ResolveStartup(dir, snapshot, temp.Path)
        let (overlay, failure, _) = WrapperStartupEnvironment.Prepare(explicit, nil, false)
        Assert.Null(failure)
        Assert.Equal("HTTP@explicit", snapshot[spn])
        Assert.Equal(temp.Path, Assert.Single(overlay!!).Value)
        let (_, directoryFailure, _) = LaunchArguments.Parse([]string{"--data-dir", overlay!!["TMPDIR"]!!})
        Assert.Null(directoryFailure)
        if !OperatingSystem.IsWindows() {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
                File.GetUnixFileMode(temp.Path))
        }
        let unnamed = StandaloneStartupEnvironment.Resolve(Array.Empty[string](), temp.Path,
            EnvironmentKnobRegistry(StartupEnvironmentSource(Dictionary[string, string]()), TimeProvider.System))
        Assert.Equal("TMPDIR", Assert.Single(unnamed.Values!!).Key)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func StartupProxyOverridesReachInitialAndLiveFetchWithoutChangingOtherKnobs(windows bool) {
        let ambient = Dictionary[string, string]()
        ambient["https_proxy"] = "http://inherited:8080"
        ambient["NO_PROXY"] = "localhost"
        let values = Dictionary[string, string]()
        values["HTTPS_PROXY"] = "http://saved:8080"
        let changes = StartupEnvironmentChanges(values, []string{"https_proxy"})
        let (overlay, failure, _) = WrapperStartupEnvironment.Prepare(changes, nil, windows)
        Assert.Null(failure)
        let registry = EnvironmentKnobRegistry(StartupEnvironmentSource(ambient), TimeProvider.System)
        let (_, initial) = FetchStartupEnvironment.Capture(registry, Dictionary[string, string](), windows, overlay)
        Assert.Equal("http://saved:8080", initial.HttpsProxy)
        Assert.Equal("localhost", initial.NoProxy)
        ambient["NO_PROXY"] = "example.test"
        let live = FetchStartupEnvironment.CaptureLiveProxy(registry, windows, overlay)
        Assert.Equal("http://saved:8080", live.HttpsProxy)
        Assert.Equal("example.test", live.NoProxy)
        Assert.Equal("http://inherited:8080", ambient["https_proxy"])
    }

    @Fact
    public func TempCleanupStaysWithThePinnedUnixDataDirectory() {
        if OperatingSystem.IsWindows() { return }
        using let dir = TestTempDirectory("startup-temp-rename")
        let parent = WrapperArgumentTests.PrivateDataDirectory(dir)
        let moved = dir.ChildPath("moved")
        using let temp = StartupTempDirectory(parent)
        Directory.Move(parent, moved)
        let original = Path.Combine(moved, Path.GetFileName(temp.Path))
        let replacement = temp.Path
        let _ = Directory.CreateDirectory(replacement)
        Assert.True(Directory.Exists(original))
        temp.Dispose()
        Assert.False(Directory.Exists(original))
        Assert.True(Directory.Exists(replacement))
    }

    @OsFact(TestOs.Windows, "Verifies Windows handle-based cleanup after a directory rename.")
    public func WindowsStartupTempCleanupRemovesOnlyTheEmptyOriginalDirectory() {
        using let dir = TestTempDirectory("startup-windows-cleanup")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let empty = StartupTempDirectory(data)
        let moved = Path.Combine(data, "moved")
        Directory.Move(empty.Path, moved)
        let _ = Directory.CreateDirectory(empty.Path)
        using let nonempty = StartupTempDirectory(data)
        let childFile = Path.Combine(nonempty.Path, "keep")
        File.WriteAllText(childFile, "preserved")

        empty.Dispose()
        nonempty.Dispose()

        Assert.False(Directory.Exists(moved))
        Assert.True(Directory.Exists(empty.Path))
        Assert.Equal("preserved", File.ReadAllText(childFile))
    }

    @SkippableTheory
    @InlineData(0xC0)  // 0300: owner write and search, without read.
    @InlineData(0x5C0) // 02700: owner access with setgid inheritance.
    public func StartupTempUsesPrivateParentWithoutRequiringReadAccess(mode int32) {
        Skip.IfNot(TestOsFilter.IsCurrentOsIncluded(TestOs.Unix), TestOsFilter.ValidateAndFormatSkipReason(
            TestOs.Unix, "Uses Unix search access and private directory permissions."))
        Skip.If(UnixFilePermissions.EffectiveUser() == 0, "Root can open a directory without read permission.")
        using let dir = TestTempDirectory("startup-parent-mode")
        let parent = WrapperArgumentTests.PrivateDataDirectory(dir)
        let previous = File.GetUnixFileMode(parent)
        try {
            File.SetUnixFileMode(parent, UnixFileMode(mode))
            Assert.Equal(UnixFileMode(mode), File.GetUnixFileMode(parent))
            using let temp = StartupTempDirectory(parent)
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
                UnixFilePermissions.Read(temp.Path).PermissionBits)
        } finally {
            File.SetUnixFileMode(parent, previous)
        }
        Assert.Empty(Directory.GetFileSystemEntries(parent))
    }

    @Fact
    public func BlockedProxyNoteWriterDoesNotDelayEnvironmentApplication() {
        let values = Dictionary[string, string]()
        values.Add("HTTPS_PROXY", "http://proxy:8080")
        let changes = StartupEnvironmentChanges(values, Array.Empty[string](), values["HTTPS_PROXY"])
        using let entered = ManualResetEventSlim()
        using let release = ManualResetEventSlim()
        using let stderr = BlockedStartupWriter(entered, release)
        let (overlay, failure, note) = WrapperStartupEnvironment.Prepare(changes, stderr, false)
        try {
            Assert.Null(failure)
            Assert.NotNull(note)
            entered.Wait()
            Assert.True(note!!.IsAlive)
            Assert.Equal("http://proxy:8080", overlay!!["HTTPS_PROXY"])
        } finally {
            release.Set()
            note?.Join()
        }
    }

    private sealed class BlockedStartupWriter(entered ManualResetEventSlim, release ManualResetEventSlim) : StringWriter {
        private let caller int32 = Environment.CurrentManagedThreadId

        public override func WriteLine(value string?) {
            entered.Set()
            if Environment.CurrentManagedThreadId != caller { release.Wait() }
            throw IOException("The diagnostic sink is unavailable.")
        }
    }

    @Fact
    public func MalformedStartupResultsNeverProduceAnOverlay() {
        let values = Dictionary[string, string]()
        let remove = []string{"HTTP_PROXY"}
        AssertInvalid(StartupEnvironmentChanges(values, nil), StartupEnvironmentFailure.MissingRemovalList)
        AssertInvalid(StartupEnvironmentChanges(nil, remove), StartupEnvironmentFailure.MissingValues)
        for name in []string{"", "A=B", "A\0B"} {
            AssertInvalid(StartupEnvironmentChanges(values, []string{name}), StartupEnvironmentFailure.InvalidName)
            values[name] = "value"
            AssertInvalid(StartupEnvironmentChanges(values, remove), StartupEnvironmentFailure.InvalidName)
            values.Clear()
        }
        values["HTTP_PROXY"] = "value\0suffix"
        AssertInvalid(StartupEnvironmentChanges(values, remove), StartupEnvironmentFailure.InvalidValue)
    }

    @Fact
    public async func StartupEnvironmentFailureExitsOneWithExactDiagnostic() Task {
        using let dir = TestTempDirectory("startup-failure")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        File.WriteAllText(dir.ChildPath("settings.json"), "{\"proxyUrl\":\"http://proxy:8080\"}")
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--config-source", dir.Path,
            "--test-wrapper-fault=startup-environment"})
        let reason = InterfaceStrings.Format("S01-028")
        Assert.Equal("runtime rejected startup settings resolution", reason)
        await child.AssertDiagnosticAsync("S01-009", "failed to apply standalone startup settings: " + reason)
        Assert.IsType[EndOfStream](await child.ReadNextAsync())
    }

    @Fact
    public func StartupResolverRejectsUnknownNamesBeforeReadingEnvironment() {
        let name = "GALAXY_UNREGISTERED_STARTUP_KNOB"
        let values = Dictionary[string, string]()
        values.Add(name, "unexpected")
        let source = StartupEnvironmentSource(values)
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)
        let error = Assert.Throws[InvalidOperationException](() -> {
            let _ = StandaloneStartupEnvironment.ReadKnob(name, registry)
        })
        Assert.Contains("is not registered", error.Message, StringComparison.Ordinal)
        Assert.Equal(0, source.ReadCount)
    }

    private func ResolveStartup(dir TestTempDirectory, snapshot Dictionary[string, string], temp string) StartupEnvironmentChanges ->
        StandaloneStartupEnvironment.Resolve([]string{dir.Path}, temp,
            EnvironmentKnobRegistry(StartupEnvironmentSource(snapshot), TimeProvider.System))

    private class StartupEnvironmentSource : IEnvironmentKnobSource {
        private let values Dictionary[string, string]
        internal prop ReadCount int32 { get; private set; }
        internal init(values Dictionary[string, string]) { this.values = values }
        public func Read(name string) string? {
            ReadCount++
            return if values.TryGetValue(name, out let value) { value } else { nil }
        }
        public func TakeConnectionToken() string? -> throw NotSupportedException()
    }

    private func UpdateSnapshot(snapshot Dictionary[string, string], name string, value string?) {
        if value == nil { let _ = snapshot.Remove(name) }
        else { snapshot[name] = value }
    }

    private func AssertInvalid(changes StartupEnvironmentChanges, expected StartupEnvironmentFailure) {
        using let stderr = StringWriter()
        let (overlay, failure, note) = WrapperStartupEnvironment.Prepare(changes, stderr, false)
        Assert.Equal[StartupEnvironmentFailure?](expected, failure)
        Assert.Null(overlay)
        Assert.Null(note)
        Assert.Empty(stderr.ToString())
    }

    @Fact
    public async func ConnectIsFirstFrameAndEofIsCleanWithSanitizedEnvironment() Task {
        using let dir = TestTempDirectory("stdio-connect")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data}, observe: true, lowFileLimit: true)
        await child.ExpectStageAsync("token-removed")
        let reply = await child.RequestAsync(1, "connect")
        let result = JsonElement.Parse(reply).GetProperty("result")
        Assert.True(result.GetProperty("ok").GetBoolean())
        let (connect, _) = await child.ExchangeAsync(2, "connect", "{\"token\":\"x\"}")
        let refused = connect.GetProperty("error")
        Assert.Equal(-32003, refused.GetProperty("code").GetInt32())
        Assert.Equal("AUTHENTICATION_NOT_CONFIGURED", refused.GetProperty("message").GetString())
        if OperatingSystem.IsLinux() {
            let limits = File.ReadLines("/proc/${child.Pid}/limits").Single(line -> line.StartsWith("Max open files", StringComparison.Ordinal))
            let columns = limits.Substring("Max open files".Length).Split(' ', StringSplitOptions.RemoveEmptyEntries)
            Assert.Equal(columns[1], columns[0])
        }
        child.CloseInput()
        await child.AssertExitAsync(0, "")
        Assert.IsType[EndOfStream](await child.ReadNextAsync())
    }

    @Fact
    public async func ConnectFollowedImmediatelyByEofStillGetsAReply() Task {
        using let dir = TestTempDirectory("stdio-connect-eof")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data}, observe: true)
        await child.SendAsync(1, "connect")
        child.CloseInput()
        let frame = Assert.IsType[Frame](await child.ReadNextAsync())
        let reply = JsonElement.Parse(frame.Body.Span)
        Assert.Equal(1, reply.GetProperty("id").GetInt32())
        Assert.True(reply.GetProperty("result").GetProperty("ok").GetBoolean())
        await child.AssertExitAsync(0, "")
        // The observer must retain its stages even when the test first reads after exit.
        await child.ExpectStageAsync("token-removed")
        await child.ExpectStageAsync(nil)
        Assert.IsType[EndOfStream](await child.ReadNextAsync())
    }

    @Theory
    @InlineData("abc", "Invalid Content-Length header.")
    @InlineData("268435457", "Content-Length exceeds the decoder's body limit.")
    public async func FatalFramingFlushesParseErrorAndExitsWithStdinOpen(length string, message string) Task {
        using let dir = TestTempDirectory("stdio-fatal-frame")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data})
        await child.SendWireAsync("Content-Length: $length\r\n\r\n")
        let frame = Assert.IsType[Frame](await child.ReadNextAsync())
        let reply = JsonElement.Parse(frame.Body.Span)
        Assert.Equal(JsonValueKind.Null, reply.GetProperty("id").ValueKind)
        let error = reply.GetProperty("error")
        Assert.Equal(-32700, error.GetProperty("code").GetInt32())
        Assert.Equal(message, error.GetProperty("message").GetString())
        await child.AssertExitAsync(0, "")
        Assert.IsType[EndOfStream](await child.ReadNextAsync())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FatalFramingFailsTheTransportOnlyWhenBlockedStdoutDiscardsTheFinalFrame(blockedPastDeadline bool) Task {
        using let dir = TestTempDirectory("stdio-fatal-blocked")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=blocked-output"},
            observe: true)
        await child.SendAsync(1, "connect")
        await child.ExpectStageAsync("output-blocked")
        await child.SendWireAsync("Content-Length: abc\r\n\r\n")
        // The fixture holds the fatal fault after arming its five-second flush deadline and before queueing the frame.
        await child.ExpectStageAsync("input-ended")
        if blockedPastDeadline { await child.AdvanceAsync(Limits.ParseErrorAndPostShutdownFlushTimeout) }
        // Release the fatal fault and the blocked stdout write; either order is equivalent.
        child.ReleaseObserverCheckpoint()
        child.ReleaseObserverCheckpoint()
        let connect = Assert.IsType[Frame](await child.ReadNextAsync())
        Assert.Equal(1, JsonElement.Parse(connect.Body.Span).GetProperty("id").GetInt32())
        if blockedPastDeadline {
            Assert.IsType[EndOfStream](await child.ReadNextAsync())
            await child.AssertDiagnosticAsync("S01-019", "runtime connection did not drain before the shutdown deadline")
        } else {
            let frame = Assert.IsType[Frame](await child.ReadNextAsync())
            let error = JsonElement.Parse(frame.Body.Span).GetProperty("error")
            Assert.Equal(-32700, error.GetProperty("code").GetInt32())
            Assert.Equal("Invalid Content-Length header.", error.GetProperty("message").GetString())
            await child.AssertExitAsync(0, "")
            Assert.IsType[EndOfStream](await child.ReadNextAsync())
        }
    }

    @Fact
    public async func PrintSchemaMatchesWireBytesAndDoesNotTouchDataDirectory() Task {
        using let dir = TestTempDirectory("stdio-schema")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let schema = await StdioChild.StartAsync([]string{"--print-schema", "api"}, cwd: data)
        let bytes = await schema.ReadUnframedAsync()
        await schema.AssertExitAsync(0, "")
        Assert.Empty(Directory.GetFileSystemEntries(data))
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data})
        let _ = await child.RequestAsync(1, "connect")
        let (_, payload) = await child.ExchangeAsync(2, "runtime.getSchema", "{\"name\":\"api\"}")
        let text = Encoding.UTF8.GetString(payload)
        let field = "\"schema\":"
        let start = text.IndexOf(field, StringComparison.Ordinal) + field.Length
        let embedded = Encoding.UTF8.GetBytes(text.Substring(start, text.Length - start - 2))
        Assert.Equal(bytes, embedded)
        child.CloseInput()
        await child.AssertExitAsync(0, "")
    }

    @Fact
    public async func IdleConsoleSignalIsClean() Task {
        using let dir = TestTempDirectory("stdio-signal")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-watch-signal"}, observe: true)
        await child.SignalAsync()
        await child.AssertExitAsync(0, "")
        Assert.IsType[EndOfStream](await child.ReadNextAsync())
    }

    @OsFact(TestOs.Windows, "Runs the Windows console Close dispatch path.")
    public async func IdleConsoleCloseWaitsForShutdownAndExitsCleanly() Task {
        using let dir = TestTempDirectory("stdio-close")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-watch-signal"}, observe: true)
        await child.SignalAsync(close: true)
        await child.ExpectStageAsync("shutdown-complete")
        await child.ExpectStageAsync("close-returned")
        await child.DrainAndCloseObserverAsync()
        await child.AssertExitAsync(0, "")
    }

    @Fact
    public async func LateConsoleCloseCannotReturnBeforeStartupTempCleanup() Task {
        using let dir = TestTempDirectory("stdio-late-close")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=late-close"}, observe: true)
        let _ = await child.RequestAsync(1, "connect")
        let _ = Assert.Single(Directory.GetDirectories(data, "tmp-*"))
        child.CloseInput()
        await child.ExpectStageAsync("before-shutdown-complete")
        child.SendClose()
        await child.ExpectStageAsync("close-armed")
        await child.ExpectStageAsync("shutdown-complete")
        await child.ExpectStageAsync("close-returned")
        Assert.Empty(Directory.GetDirectories(data, "tmp-*"))
        await child.DrainAndCloseObserverAsync()
        await child.AssertExitAsync(0, "")
    }

    @OsFact(TestOs.Windows, "Runs the Windows console Close dispatch path.")
    public async func ConsoleCloseReturnsAtDeadlineWithHungServerShutdown() Task {
        using let dir = TestTempDirectory("stdio-close-hung")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-watch-signal",
            "--test-wrapper-fault=hung-session"}, observe: true)
        await child.SignalAsync(close: true)
        await child.ExpectStageAsync("dispose")
        // SignalAsync advances 500 ms after both the Close deadline and the poll timers are armed.
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(3999))
        Assert.False(child.HasExited)
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await child.ExpectStageAsync("close-expired:4500")
        await child.ExpectStageAsync("close-returned")
        await child.AssertExitCodeAsync(1)
    }

    @Theory
    @InlineData(200, 4700, 4699, true, true)
    @InlineData(200, 4700, 4700, true, false)
    @InlineData(200, 4701, 4701, true, false)
    @InlineData(800, 4900, 4899, false, true)
    @InlineData(800, 4900, 4900, false, false)
    @InlineData(800, 4901, 4901, false, false)
    public func CompletionTimestampDecidesAgainstEarlierCutoff(closeAt int32, observedAt int32, finishedAt int32,
                                                                closeWins bool, timely bool) {
        let clock = ManualTimeProvider()
        let start = clock.GetTimestamp()
        let reply = ShutdownCutoff(start, ShutdownReply.TeardownBudget)
        let close = ShutdownCutoff(start + TimeSpan.FromMilliseconds(closeAt).Ticks, TimeSpan.FromMilliseconds(4500))
        // The observer can wake at or after expiry even when the work finished in time.
        let (armed, stillOpen) = ShutdownCutoff.Evaluate(clock, close, reply, start + TimeSpan.FromMilliseconds(observedAt).Ticks)
        Assert.False(stillOpen)
        let (cutoff, accepted) = ShutdownCutoff.Evaluate(clock, close, reply, start + TimeSpan.FromMilliseconds(finishedAt).Ticks)
        Assert.Same(if closeWins { close } else { reply }, armed)
        Assert.Same(armed, cutoff)
        Assert.Equal(timely, accepted)
    }

    @Theory
    @InlineData(4999, true)
    @InlineData(5000, false)
    @InlineData(5001, false)
    public func CloseCannotReplaceAnExpiredHostCutoff(closeAt int32, closeWins bool) {
        let clock = ManualTimeProvider()
        let start = clock.GetTimestamp()
        let host = ShutdownCutoff(start, TimeSpan.FromSeconds(5))
        clock.Advance(TimeSpan.FromMilliseconds(closeAt))
        let close = ShutdownCutoff(clock.GetTimestamp(), TimeSpan.FromMilliseconds(4500))
        let (armed, _) = ShutdownCutoff.Evaluate(clock, close, nil, clock.GetTimestamp(), host)
        Assert.Same(if closeWins { close } else { host }, armed)
        clock.Advance(TimeSpan.FromMilliseconds(5002 - closeAt))
        let (cutoff, accepted) = ShutdownCutoff.Evaluate(clock, close, nil, clock.GetTimestamp(), host)
        Assert.Same(armed, cutoff)
        Assert.Equal(closeWins, accepted)
    }

    @Fact
    public func CloseCanShortenTheOverallDeadlineAfterATimelyReplySupersedesTheHostCutoff() {
        let clock = ManualTimeProvider()
        let start = clock.GetTimestamp()
        let host = ShutdownCutoff(start, TimeSpan.FromSeconds(5))
        let reply = ShutdownCutoff(start + TimeSpan.FromMilliseconds(4999).Ticks, ShutdownReply.TeardownBudget)
        let close = ShutdownCutoff(start + TimeSpan.FromMilliseconds(5001).Ticks, TimeSpan.FromMilliseconds(4500))
        let (cutoff, accepted) = ShutdownCutoff.Evaluate(clock, close, reply, close.Started, host)
        Assert.Same(close, cutoff)
        Assert.True(accepted)
    }

    @Fact
    public async func CloseDuringHostShutdownRearmsEarlierThanFlushedReplyCutoff() Task {
        using let dir = TestTempDirectory("stdio-close-during-shutdown")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data,
            "--test-wrapper-fault=close-during-host-shutdown"}, observe: true)
        let reply = await child.RequestAsync(1, "runtime.shutdown")
        Assert.True(JsonElement.Parse(reply).TryGetProperty("result", out _))
        await child.ExpectStageAsync("host-shutdown")
        let _ = Assert.Single(Directory.GetDirectories(data, "tmp-*"))
        child.SendClose()
        await child.ExpectStageAsync("close-armed")
        await child.ExpectStageAsync("close-and-reply-armed")
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(4500))
        await child.ExpectStagesInAnyOrderAsync("close-expired:4500", "close-returned", "shutdown-diagnostic",
            "startup-temp-cleaned")
        // The reply deadline still holds the process open, so exit cannot mask late cleanup.
        Assert.Empty(Directory.GetDirectories(data, "tmp-*"))
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(500))
        await child.AssertExitCodeAsync(1)
    }

    @Fact
    public async func UngatedStdioServesBeforeConnectAndFlushedShutdownDisposesOnce() Task {
        using let dir = TestTempDirectory("stdio-shutdown")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--framing", "ndjson",
            "--test-wrapper-fault=count-dispose"}, observe: true)
        let ping = JsonElement.Parse(await child.RequestAsync(1, "ping"))
        Assert.Equal("pong", ping.GetProperty("result").GetProperty("message").GetString())
        let (experimental, _) = await child.ExchangeAsync(2, "secrets.addFilterValues", "{\"values\":[]}")
        let restricted = experimental.GetProperty("error")
        Assert.Equal(-32020, restricted.GetProperty("code").GetInt32())
        Assert.Equal(InterfaceStrings.Format("S02-013"), restricted.GetProperty("message").GetString())
        let reply = await child.RequestAsync(3, "runtime.shutdown")
        Assert.True(JsonElement.Parse(reply).TryGetProperty("result", out _))
        await child.ExpectStageAsync("dispose")
        // No clock advance or stdin close is needed after a successful finalization.
        await child.AssertExitAsync(0, "")
        await child.ExpectStageAsync(nil)
    }

    @Fact
    public async func HungSessionGetsThirtySecondsThenFiveToDrainAfterSigterm() Task {
        if OperatingSystem.IsWindows() { return }
        using let dir = TestTempDirectory("stdio-hung-session")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-watch-signal",
            "--test-wrapper-fault=hung-session"}, observe: true)
        await child.SignalAsync()
        await child.ExpectStageAsync("dispose")
        await child.AdvanceAsync(TimeSpan.FromSeconds(30))
        await child.ExpectStageAsync("dispose-cancelled")
        Assert.False(child.HasExited)
        await child.AdvanceAsync(TimeSpan.FromSeconds(5))
        await child.AssertDiagnosticAsync("S01-011", "runtime shutdown failed: server_shutdown_succeeded=false, host_shutdown_succeeded=true")
    }

    @Theory
    @InlineData(4999, true)
    @InlineData(5000, false)
    public async func HostFinalizationPublishedNearTheEofCutoffUsesPublicationTime(publishedAt int32, timely bool) Task {
        using let dir = TestTempDirectory("stdio-host-release")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=release-host"}, observe: true)
        child.CloseInput()
        await child.ExpectStageAsync("host-shutdown")
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(publishedAt))
        child.ReleaseObserverCheckpoint()
        await child.ExpectStageAsync("host-shutdown-published")
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(5001 - publishedAt))
        child.ReleaseObserverCheckpoint()
        if timely {
            await child.AssertExitAsync(0, "")
        } else {
            await child.AssertDiagnosticAsync("S01-011",
                "runtime shutdown failed: server_shutdown_succeeded=true, host_shutdown_succeeded=false")
        }
    }

    @Theory
    @InlineData("eof")
    @InlineData("signal")
    @InlineData("io")
    public async func HungHostFinalizationTimesOutWithoutAnOverallDeadline(trigger string) Task {
        using let dir = TestTempDirectory("stdio-host-timeout")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let args = List[string]{ "--data-dir", data,
            if trigger == "io" { "--test-wrapper-fault=hung-host-after-io" } else { "--test-wrapper-fault=hung-host" } }
        if trigger == "signal" { args.Add("--test-wrapper-watch-signal") }
        using let child = await StdioChild.StartAsync(args.ToArray(), observe: true)
        if trigger == "eof" { child.CloseInput() }
        if trigger == "signal" { await child.SignalAsync() }
        await child.ExpectStageAsync("host-shutdown")
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(4999))
        Assert.False(child.HasExited)
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await child.AssertDiagnosticAsync("S01-011",
            "runtime shutdown failed: server_shutdown_succeeded=true, host_shutdown_succeeded=false")
        let _ = Assert.Single(Directory.GetDirectories(data, "tmp-*"))
    }

    @Fact
    public async func HungHostReportsExactDiagnosticDuringTheReservedSlice() Task {
        using let dir = TestTempDirectory("stdio-hung-host")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=hung-host-after-reply"},
            observe: true, drainStderr: false)
        let _ = await child.RequestAsync(1, "connect")
        let reply = await child.RequestAsync(2, "runtime.shutdown")
        Assert.True(JsonElement.Parse(reply).TryGetProperty("result", out _))
        await child.ExpectStageAsync("connection-close")
        await child.AdvanceAsync(TimeSpan.FromSeconds(1))
        await child.ExpectStageAsync("host-shutdown")
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(3899))
        Assert.False(child.HasExited)
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await child.AssertDiagnosticLineAsync("S01-011",
            "runtime shutdown failed: server_shutdown_succeeded=true, host_shutdown_succeeded=false")
        Assert.False(child.HasExited)
        // Without Close, cleanup must not run ahead of the reply-deadline diagnostic.
        let _ = Assert.Single(Directory.GetDirectories(data, "tmp-*"))
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(100))
        await child.AssertExitAsync(1, "")
    }

    @OsFact(TestOs.Linux, "Uses Linux pipe readiness to fill stderr without reading it.")
    public async func FullStderrDoesNotDelayExitAfterTheHostTimeout() Task {
        using let dir = TestTempDirectory("stdio-host-timeout-full-stderr")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=full-stderr-after-eof"},
            observe: true, drainStderr: false)
        child.CloseInput()
        await child.ExpectStageAsync("stderr-full")
        await child.AdvanceAsync(TimeSpan.FromSeconds(5))
        await child.AssertExitCodeAsync(1)
    }

    @OsTheory(TestOs.Linux, "Uses Linux pipe readiness to fill stderr without reading it.")
    @InlineData("full-stderr")
    @InlineData("full-stderr-at-cutoff")
    public async func FullStderrDoesNotDelayExitAfterTheFlushedReply(fault string) Task {
        using let dir = TestTempDirectory("stdio-full-stderr")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=" + fault},
            observe: true, drainStderr: false)
        let _ = await child.RequestAsync(1, "connect")
        let reply = await child.RequestAsync(2, "runtime.shutdown")
        Assert.True(JsonElement.Parse(reply).TryGetProperty("result", out _))
        if fault == "full-stderr-at-cutoff" {
            await child.ExpectStageAsync("connection-close")
            await child.AdvanceAsync(TimeSpan.FromSeconds(1))
        }
        await child.ExpectStageAsync("stderr-full")
        if fault == "full-stderr" { await child.ExpectStageAsync("shutdown-diagnostic") }
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(if fault == "full-stderr" { 4900 } else { 3900 }))
        if fault == "full-stderr-at-cutoff" { await child.ExpectStageAsync("shutdown-diagnostic") }
        Assert.False(child.HasExited)
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(100))
        await child.AssertExitCodeAsync(1)
    }

    @OsTheory(TestOs.Linux, "Uses Linux pipe readiness to fill stderr without reading it.")
    @InlineData(false)
    @InlineData(true)
    public async func FatalDiagnosticHandoffIsBoundedWhenStderrIsFull(full bool) Task {
        using let dir = TestTempDirectory("stdio-fatal-full-stderr")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let fault = if full { "read-full-stderr" } else { "read" }
        using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=" + fault},
            observe: true, drainStderr: !full)
        if !full {
            // Writable stderr receives the line without any time passing on the runtime clock.
            await child.AssertDiagnosticAsync("S01-020", "transport I/O failed: injected read failure")
            return
        }
        await child.ExpectStageAsync("stdio-stderr-full")
        await child.ExpectStageAsync("shutdown-diagnostic")
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(4999))
        Assert.False(child.HasExited)
        await child.AdvanceAsync(TimeSpan.FromMilliseconds(1))
        await child.AssertExitCodeAsync(1)
    }

    @Fact
    public async func ExactDiagnosticsAndExitStatusForLaunchAndTransportFailures() Task {
        using let dir = TestTempDirectory("stdio-diagnostics")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let missing = dir.ChildPath("missing")
        var reason = ""
        try { Directory.SetCurrentDirectory(missing) }
        catch (error DirectoryNotFoundException) { reason = error.Message }
        Assert.NotEmpty(reason)
        using let cwdFailure = await StdioChild.StartAsync([]string{"--data-dir", data, "-C", missing})
        await cwdFailure.AssertDiagnosticAsync("S01-012", "failed to change working directory to " +
            LaunchDiagnostic.Escape(missing) + ": " + LaunchDiagnostic.Escape(reason))
        let rows = [](string, string, string){
            ("host-start", "S01-008", "failed to start the runtime host"),
            ("connection-open", "S01-017", "failed to open a runtime connection"),
            ("connection-write", "S01-018", "runtime rejected inbound connection bytes"),
            ("connection-close", "S01-019", "runtime connection did not drain before the shutdown deadline"),
            ("output", "S01-020", "transport I/O failed: injected write failure"),
            ("signals", "S01-021", "failed to install process signal handlers"),
            ("worker", "S01-022", "a connection worker failed unexpectedly")
        }
        for (fault, id, text) in rows {
            using let child = await StdioChild.StartAsync([]string{"--data-dir", data, "--test-wrapper-fault=" + fault},
                observe: fault is "connection-close" or "output")
            if fault == "connection-write" { await child.SendAsync(1, "connect") }
            if fault == "connection-close" {
                child.CloseInput()
                for var attempt = 0; attempt < 30; attempt++ {
                    await child.ExpectStageAsync("connection-close")
                    Assert.False(child.HasExited)
                    await child.AdvanceAsync(TimeSpan.FromSeconds(1))
                }
            }
            if fault == "output" {
                await child.SendAsync(1, "connect")
                await child.ExpectStageAsync("write-error")
            }
            await child.AssertDiagnosticAsync(id, text)
            if fault == "connection-close" {
                // The final diagnostic is handed to the dedicated writer before exit.
                await child.ExpectStageAsync("shutdown-diagnostic")
                await child.ExpectStageAsync(nil)
            }
            let bytes = await child.ReadUnframedAsync()
            Assert.Empty(bytes)
        }
    }
}

internal sealed class StdioChild : IDisposable {
    private let process Process
    private let stderr Task[string]?
    private let clock ManualTimeProvider = ManualTimeProvider()
    private let watchdog CancellationTokenSource = CancellationTokenSource(TestLiveness.Watchdog)
    private let clockServer ClockHookServer?
    private let listener TcpListener?
    private var observer TcpClient?
    private var events StreamReader?
    private var framingPipe PipeReader?
    private var codec IFrameCodec?
    private let framing FramingKind
    private var readerReady bool

    internal prop Pid int32 -> process.Id
    internal prop HasExited bool -> process.HasExited
    internal prop Watchdog CancellationToken -> watchdog.Token

    private init(args []string, observe bool, lowFileLimit bool, cwd string?, drainStderr bool,
                 connectionToken string?, useManualClock bool) {
        let dotnet = RepoPaths.ResolveDotnetPath()
        let lower = lowFileLimit && OperatingSystem.IsLinux()
        let info = ProcessStartInfo{
            FileName: if lower { "/bin/sh" } else { dotnet },
            RedirectStandardInput: true, RedirectStandardOutput: true, RedirectStandardError: true, UseShellExecute: false
        }
        if let directory = cwd { info.WorkingDirectory = directory }
        if lower {
            for value in []string{"-c", "ulimit -Sn 1024 && exec \"$@\"", "galaxy-stdio-test", dotnet} { info.ArgumentList.Add(value) }
        }
        info.ArgumentList.Add(ClockHookTests.FixtureDll("galaxy-runtime"))
        for arg in args { info.ArgumentList.Add(arg) }
        framing = if args.Contains("ndjson") { FramingKind.Ndjson } else { FramingKind.ContentLength }
        let _ = info.Environment.Remove("GALAXY_CONNECTION_TOKEN")
        if connectionToken != nil { info.Environment["GALAXY_CONNECTION_TOKEN"] = connectionToken }
        info.Environment["GALAXY_RUNTIME_PROCESS_FILE_LOGGING"] = "0"
        let _ = info.Environment.Remove(RuntimeClock.HookEnvironmentVariable)
        if observe {
            let local = TcpListener(IPAddress.Loopback, 0)
            local.Start()
            listener = local
            let port = (local.LocalEndpoint as IPEndPoint)!!.Port
            info.ArgumentList.Add("--test-wrapper-observe=$port")
            if useManualClock {
                let hook = ClockHookServer(clock)
                clockServer = hook
                info.Environment[RuntimeClock.HookEnvironmentVariable] = hook.EndpointSpec
            }
        }
        process = Process.Start(info)!!
        if drainStderr { stderr = process.StandardError.ReadToEndAsync(watchdog.Token) }
    }

    shared {
        internal async func StartAsync(args []string, observe bool = false, lowFileLimit bool = false, cwd string? = nil,
                            drainStderr bool = true, connectionToken string? = "stdio-test-token",
                            useManualClock bool = true) Task[StdioChild] {
            let child = StdioChild(args, observe, lowFileLimit, cwd, drainStderr, connectionToken, useManualClock)
            try {
                if observe { await child.AcceptObserverAsync() }
                return child
            } catch (Exception) {
                child.Dispose()
                rethrow
            }
        }

        @DllImport("libc", EntryPoint: "kill")
        private func LinuxKill(pid int32, signal int32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "kill")
        private func MacKill(pid int32, signal int32) int32;
    }

    // Restarts the liveness budget after verified progress. An expired watchdog stays cancelled.
    internal func RenewWatchdog() { watchdog.CancelAfter(TestLiveness.Watchdog) }

    internal func CloseInput() { process.StandardInput.Close() }

    internal func CloseOutput() { process.StandardOutput.Close() }

    internal func ReadStdoutLineAsync() ValueTask[string?] -> process.StandardOutput.ReadLineAsync(watchdog.Token)

    internal async func ReadUnframedAsync() Task[[]uint8] {
        using let bytes = MemoryStream()
        await process.StandardOutput.BaseStream.CopyToAsync(bytes, watchdog.Token)
        return bytes.ToArray()
    }

    internal func SendAsync(id int32, method string, args string = "{}") Task {
        let body = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$args}"
        let wire = if framing == FramingKind.Ndjson { body + "\n" } else { "Content-Length: ${body.Length}\r\n\r\n$body" }
        return SendWireAsync(wire)
    }

    internal async func SendWireAsync(wire string) Task {
        let input = process.StandardInput.BaseStream
        await input.WriteAsync(Encoding.UTF8.GetBytes(wire), watchdog.Token)
        await input.FlushAsync(watchdog.Token)
    }

    internal func ReadNextAsync() ValueTask[FrameReadResult] {
        if codec == nil {
            let pipe = PipeReader.Create(process.StandardOutput.BaseStream, StreamPipeReaderOptions(leaveOpen: true))
            framingPipe = pipe
            codec = FramingSelector.Create(framing, pipe)
        }
        return codec!!.ReadNextAsync(watchdog.Token)
    }

    internal async func ExchangeAsync(id int32, method string, args string = "{}") Task[(JsonElement, []uint8)] {
        await SendAsync(id, method, args)
        var frame = Assert.IsType[Frame](await ReadNextAsync())
        var parsed = JsonElement.Parse(frame.Body.Span)
        while !parsed.TryGetProperty("id", out _) {
            Assert.Equal("session.lifecycle", parsed.GetProperty("method").GetString())
            frame = Assert.IsType[Frame](await ReadNextAsync())
            parsed = JsonElement.Parse(frame.Body.Span)
        }
        if id == 1 && framing == FramingKind.ContentLength {
            let header = "Content-Length: ${frame.Body.Length}\r\n\r\n"
            Assert.Equal(int64(header.Length + frame.Body.Length), frame.WireLength)
        }
        Assert.Equal(id, parsed.GetProperty("id").GetInt32())
        return (parsed, frame.Body.ToArray())
    }

    internal async func RequestAsync(id int32, method string) Task[[]uint8] {
        let (_, bytes) = await ExchangeAsync(id, method)
        return bytes
    }

    internal async func AssertDiagnosticLineAsync(id string, text string) Task {
        Assert.StartsWith("S01-", id)
        Assert.Equal("galaxy-runtime: " + text, await ReadStderrLineAsync())
    }

    internal func ReadStderrLineAsync() ValueTask[string?] -> process.StandardError.ReadLineAsync(watchdog.Token)

    internal async func AssertExitAsync(code int32, diagnostic string) Task {
        await AssertExitCodeAsync(code)
        let output = if stderr != nil { stderr } else { process.StandardError.ReadToEndAsync(watchdog.Token) }
        Assert.Equal(diagnostic, await output)
    }

    internal async func AssertExitCodeAsync(code int32) Task {
        await process.WaitForExitAsync(watchdog.Token)
        Assert.Equal(code, process.ExitCode)
    }

    internal func AssertDiagnosticAsync(id string, text string) Task {
        Assert.StartsWith("S01-", id)
        return AssertExitAsync(1, "galaxy-runtime: " + text + Environment.NewLine)
    }

    private async func AcceptObserverAsync() Task {
        let client = await listener!!.AcceptTcpClientAsync(watchdog.Token)
        observer = client
        let stream = client.GetStream()
        events = StreamReader(stream)
        await stream.WriteAsync([]uint8{0}, watchdog.Token)
    }

    internal func ExpectStageAsync(wanted string?) Task ->
        if wanted == nil { ExpectStagesInAnyOrderAsync() } else { ExpectStagesInAnyOrderAsync(wanted) }

    internal async func ExpectStagesInAnyOrderAsync(wanted ...string) Task {
        let pending = HashSet[string](wanted, StringComparer.Ordinal)
        while let stage = await events!!.ReadLineAsync(watchdog.Token) {
            if stage == "reader-ready" { readerReady = true }
            if pending.Remove(stage) {
                if pending.Count == 0 { return }
                continue
            }
            // These routine checkpoints are not relevant to all scenarios.
            if stage is not ("supervising" or "token-removed" or "reader-ready" or "tcp-opened" or "signal") {
                Assert.Fail("Expected checkpoint '${String.Join(", ", pending)}', got '$stage'.")
            }
        }
        Assert.Empty(pending)
    }

    internal async func ReadStageValueAsync(wanted string) Task[string] {
        await ExpectStageAsync(wanted)
        return Assert.IsType[string](await events!!.ReadLineAsync(watchdog.Token))
    }

    internal func ReleaseObserverCheckpoint() { observer!!.GetStream().WriteByte(1) }

    internal async func DrainAndCloseObserverAsync() Task {
        Assert.Null(await events!!.ReadLineAsync(watchdog.Token))
        observer!!.Dispose()
    }

    internal async func SignalAsync(close bool = false) Task {
        await ExpectStageAsync("supervising")
        if !readerReady { await ExpectStageAsync("reader-ready") }
        if close {
            SendClose()
            await ExpectStageAsync("close-armed")
        } else {
            await SendSignalAsync()
        }
        await AdvanceAsync(TimeSpan.FromMilliseconds(250))
        await ExpectStageAsync("reader-grace")
        await AdvanceAsync(TimeSpan.FromMilliseconds(250))
    }

    internal func SendClose() { observer!!.GetStream().WriteByte(2) }

    internal async func SendSignalAsync() Task {
        RequestSignal()
        await ExpectStageAsync("signal")
    }

    internal func RequestSignal() {
        if OperatingSystem.IsWindows() { ReleaseObserverCheckpoint() }
        else {
            Assert.Equal(0, if OperatingSystem.IsMacOS() { MacKill(Pid, 15) } else { LinuxKill(Pid, 15) })
        }
    }

    internal async func AdvanceAsync(delta TimeSpan) Task {
        Assert.True(await clockServer!!.WaitForClientConnectedAsync().WaitAsync(watchdog.Token))
        await TestLiveness.RunDedicated(() -> clock.Advance(delta)).WaitAsync(watchdog.Token)
    }

    public func Dispose() {
        if !process.HasExited { process.Kill(entireProcessTree: true) }
        framingPipe?.Complete()
        process.Dispose()
        events?.Dispose()
        observer?.Dispose()
        listener?.Stop()
        clockServer?.Dispose()
        watchdog.Dispose()
    }
}
