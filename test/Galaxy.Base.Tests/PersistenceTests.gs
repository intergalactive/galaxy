package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Testing.Common
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class PersistenceTests {
    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SameValueRewriteInAnotherProcessInvalidatesGuardedWrites(legacy bool) Task {
        using let dir = TestTempDirectory()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(45))
        let token = watchdog.Token
        let path = dir.ChildPath("settings.json")
        let store = JsonFileStore(path, TimeProvider.System)
        if legacy {
            File.WriteAllText(path, "{\n  \"key\": true\n}\n")
            // Create an empty, correctly permissioned sidecar as an older runtime would.
            using let lease = await AdvisoryFileLock.AcquireAsync(path, TimeProvider.System, token)
        } else {
            let _ = await store.WriteKeyAsync("key", JsonElement.Parse("true"), token)
        }
        let snapshot = await store.ReadAsync(token)
        let before = File.ReadAllText(path)
        using let child = StartChild("persistence-rewrite", path)
        try {
            await child.WaitForExitAsync(token)
            Assert.Equal(0, child.ExitCode)
            Assert.Equal(before, File.ReadAllText(path))
            let _ = await Assert.ThrowsAsync[StaleConfigurationException](() ->
                store.DeleteKeyIfUnchangedAsync("key", snapshot, token))
            let _ = await Assert.ThrowsAsync[StaleConfigurationException](() ->
                store.ReplaceAsync(snapshot, JsonElement.Parse("{}"), token))
            Assert.Equal(before, File.ReadAllText(path))
            let current = await store.ReadAsync(token)
            let deleted = await store.DeleteKeyIfUnchangedAsync("key", current, token)
            Assert.False(deleted.Values.ContainsKey("key"))
        } finally {
            if !child.HasExited { child.Kill() }
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SameBytesRenameWithoutRevisionChangeInvalidatesGuardedDelete(legacy bool) Task {
        using let dir = TestTempDirectory()
        let token = CancellationToken.None
        let clock = TimeProvider.System
        let path = dir.ChildPath("settings.json")
        let store = JsonFileStore(path, clock)
        if legacy {
            File.WriteAllText(path, "{\n  \"key\": true\n}\n")
            using let lease = await AdvisoryFileLock.AcquireAsync(path, clock, token)
        } else {
            let written = await store.WriteKeyAsync("key", JsonElement.Parse("true"), token)
            Assert.Same(written, await store.ReadAsync(token))
        }
        let snapshot = await store.ReadAsync(token)
        let sidecar = File.ReadAllBytes(path + ".lock")
        let before = File.ReadAllText(path)
        {
            // An older writer holds the same lease but replaces only the target.
            using let lease = await AdvisoryFileLock.AcquireAsync(path, clock, token)
            let staging = dir.ChildPath("replacement.json")
            File.Copy(path, staging)
            File.Move(staging, path, true)
        }
        Assert.Equal[uint8](sidecar, File.ReadAllBytes(path + ".lock"))
        let _ = await Assert.ThrowsAsync[StaleConfigurationException](() ->
            store.DeleteKeyIfUnchangedAsync("key", snapshot, token))
        Assert.Equal(before, File.ReadAllText(path))
    }

    @Theory
    @InlineData("settings.json", false)
    @InlineData("config.json", true)
    public async func TwoProcessesDoNotLoseUpdates(fileName string, global bool) Task {
        using let dir = TestTempDirectory()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(45))
        let path = dir.ChildPath(fileName)
        let clock = LeaseRetryClock()
        let token = watchdog.Token
        using let child = StartChild("persistence-write", path, global.ToString())
        try {
            Assert.Equal("after-read", await child.StandardOutput.ReadLineAsync(token))
            var entered = false
            let store = JsonFileStore(path, clock, global, () -> { entered = true })
            let value = JsonElement.Parse("true")
            let edits = Dictionary[string, JsonElement?](StringComparer.Ordinal)
            for i in 0 ... 1000 { edits.Add("parent-$i", value) }
            let blocked = store.WriteKeysAsync(edits, token)
            Assert.False(blocked.IsCompleted)
            await AdvanceToJustBeforeLeaseDeadline(clock, token)
            Assert.False(blocked.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            let failure = await Assert.ThrowsAsync[CrossProcessLockException](() -> blocked.WaitAsync(token))
            Assert.Equal(CrossProcessLockCause.Contended, failure.Cause)
            Assert.EndsWith(fileName + ".lock", failure.LockPath)
            Assert.False(entered)
            Assert.False(File.Exists(path))

            let pending = store.WriteKeysAsync(edits, token)
            Assert.False(pending.IsCompleted)
            await clock.WaitForRetryAsync(token)
            child.StandardInput.WriteLine("publish")
            child.StandardInput.Close()
            await child.WaitForExitAsync(token)
            Assert.Equal(0, child.ExitCode)
            Assert.False(entered)
            clock.Advance(TimeSpan.FromMilliseconds(50))
            let _ = await pending.WaitAsync(token)
            Assert.True(entered)
            using let published = JsonDocument.Parse(File.ReadAllText(path))
            let root = published.RootElement
            Assert.Equal(2000, root.GetPropertyCount())
            for i in 0 ... 1000 {
                Assert.True(root.GetProperty("parent-$i").GetBoolean())
                Assert.True(root.GetProperty("child-$i").GetBoolean())
            }
        } finally {
            if !child.HasExited { child.Kill() }
        }
    }

    @OsTheory(TestOs.Unix, "Uses a Unix FIFO to replace the target while the lease is held.")
    @InlineData(false)
    @InlineData(true)
    public async func FifoSwapFailsAndReleasesLease(duringPublication bool) Task {
        using let dir = TestTempDirectory()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, "{}")
        using let child = StartChild("persistence-swap-fifo", path, duringPublication.ToString())
        try {
            await child.WaitForExitAsync(watchdog.Token)
            Assert.Equal(0, child.ExitCode)
            Assert.Equal(0x1000, UnixFilePermissions.Read(path + ".fifo").Mode & 0xF000)
        } finally {
            if !child.HasExited { child.Kill() }
        }
    }

    @OsFact(TestOs.Unix, "Uses a readable file in a searchable, non-listable directory.")
    public async func FreshReadDoesNotRequireDirectoryReadPermission() Task {
        using let dir = TestTempDirectory()
        let parent = Directory.CreateDirectory(dir.ChildPath("search-only")).FullName
        let path = Path.Combine(parent, "settings.json")
        File.WriteAllText(path, "{\"readable\":true}")
        let originalMode = File.GetUnixFileMode(parent)
        try {
            File.SetUnixFileMode(parent, UnixFileMode.UserExecute)
            let store = JsonFileStore(path, ManualTimeProvider())
            let read = await store.ReadAsync(CancellationToken.None)
            Assert.True(read.Values["readable"].GetBoolean())
        } finally {
            File.SetUnixFileMode(parent, originalMode)
        }
    }

    @Fact
    public async func ConfigurationReadsWithJsonReflectionDisabled() Task {
        using let dir = TestTempDirectory()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let path = dir.ChildPath("config.json")
        File.WriteAllText(path, "{\"authTokens\":{\"account\":{\"TOKEN\":\"sample\",\"extra\":true,\"id\":9007199254740993}," +
            "\"sibling\":{\"token\":\"sample\",\"label\":\"\\ud800\"}}," +
            "\"defaultMarketplace\":{\"registered_at\":\"sample-date\"}}")
        using let child = StartChild("persistence-reflection-free", path)
        try {
            await child.WaitForExitAsync(watchdog.Token)
            Assert.Equal(0, child.ExitCode)
        } finally {
            if !child.HasExited { child.Kill() }
        }
    }

    @SkippableFact
    public async func RetargetingAfterTheReadDoesNotPublishToEitherReferent() Task {
        using let dir = TestTempDirectory()
        let source = dir.ChildPath("first.json")
        let other = dir.ChildPath("second.json")
        let link = dir.ChildPath("settings.json")
        File.WriteAllText(source, "{}")
        File.WriteAllText(other, "{\"other\":true}")
        if OperatingSystem.IsWindows() { WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, "first.json") }
        else { let _ = File.CreateSymbolicLink(link, "first.json") }
        let store = JsonFileStore(link, TimeProvider.System, false, () -> {
            File.Delete(link)
            let _ = File.CreateSymbolicLink(link, "second.json")
        })
        let _ = await Assert.ThrowsAsync[IOException](() ->
            store.WriteKeyAsync("new", JsonElement.Parse("true"), CancellationToken.None))
        Assert.Equal("{}", File.ReadAllText(source))
        Assert.Equal("{\"other\":true}", File.ReadAllText(other))
        Assert.Equal("second.json", FileInfo(link).LinkTarget)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ChangedBaselineIsNotOverwritten(replace bool) Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, "{}")
        let newer = if replace { "{}" } else { "{\"edited\":true}" }
        let store = JsonFileStore(path, TimeProvider.System, false, () -> {
            if replace { AtomicFileWriter.Write(path, System.Text.Encoding.UTF8.GetBytes(newer)) }
            else { File.WriteAllText(path, newer) }
        })
        let _ = await Assert.ThrowsAsync[IOException](() ->
            store.WriteKeyAsync("new", JsonElement.Parse("true"), CancellationToken.None))
        Assert.Equal(newer, File.ReadAllText(path))
    }

    @WindowsAtomicFact
    public func WindowsVerifiedReadRejectsReparsePointsAndDifferentFiles() {
        using let dir = TestTempDirectory()
        let target = dir.ChildPath("settings.json")
        let other = dir.ChildPath("other.json")
        File.WriteAllText(target, "{}")
        File.WriteAllText(other, "{\"other\":true}")
        let identity = AtomicFileRead.Capture(target)!!.Identity
        let changed = Assert.Throws[IOException](() -> { using let handle = WindowsAtomicFile.OpenVerifiedRead(other, identity) })
        Assert.Equal(AtomicFileWriter.DestinationChanged(other).Message, changed.Message)

        let link = dir.ChildPath("link.json")
        WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, "settings.json")
        let _ = Assert.Throws[IOException](() -> { using let handle = WindowsAtomicFile.OpenVerifiedRead(link, identity) })
    }

    @OsFact(TestOs.Windows, "Windows enforces read sharing modes.")
    public async func SharingViolationRetriesOnInjectedClock() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, "{}")
        let clock = ManualTimeProvider()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(20))
        using let exclusive = FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None)
        let pending = AtomicFileRead.CaptureAsync(path, clock, watchdog.Token)
        Assert.False(pending.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(49))
        Assert.False(pending.IsCompleted)
        exclusive.Dispose()
        using let writer = FileStream(path, FileMode.Open, FileAccess.Write, FileShare.Read)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let observed = await pending.WaitAsync(watchdog.Token)
        Assert.NotNull(observed)
    }

    @Fact
    public async func CrossProcessContentionExpiresOnClockButUnusablePathFailsImmediately() Task {
        using let dir = TestTempDirectory()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(30))
        let token = watchdog.Token
        let path = dir.ChildPath("settings.json")
        let clock = LeaseRetryClock()
        using let child = StartChild("persistence-hold", path)
        try {
            Assert.Equal("ready", await child.StandardOutput.ReadLineAsync(token))
            let store = JsonFileStore(path, TimeProvider.System)
            let readWhileHeld = await store.ReadAsync(token)
            Assert.Empty(readWhileHeld.Values)
            let acquiring = AdvisoryFileLock.AcquireAsync(path, clock, token)
            Assert.False(acquiring.IsCompleted)
            await AdvanceToJustBeforeLeaseDeadline(clock, token)
            Assert.False(acquiring.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            let failure = await Assert.ThrowsAsync[CrossProcessLockException](() -> acquiring.WaitAsync(token))
            Assert.Equal(CrossProcessLockCause.Contended, failure.Cause)
            Assert.EndsWith("settings.json.lock", failure.LockPath)
            child.StandardInput.Close()
            await child.WaitForExitAsync(token)
            Assert.Equal(0, child.ExitCode)
            let _ = await Assert.ThrowsAsync[StaleConfigurationException](() ->
                store.ReplaceAsync(readWhileHeld, JsonElement.Parse("{}"), token))
            using let recovered = await AdvisoryFileLock.AcquireAsync(path, clock, token)
            let notADirectory = dir.ChildPath("regular-file")
            File.WriteAllText(notADirectory, "")
            let badPath = Path.Combine(notADirectory, "other.json")
            let unsupported = AdvisoryFileLock.AcquireAsync(badPath, clock, token)
            Assert.True(unsupported.IsCompleted)
            let error = await Assert.ThrowsAsync[CrossProcessLockException](() -> unsupported)
            Assert.Equal(CrossProcessLockCause.Unsupported, error.Cause)
        } finally {
            if !child.HasExited { child.Kill() }
        }
    }

    @OsFact(TestOs.Linux, "Uses procfs to locate and duplicate the lease descriptor.")
    public async func DisposingLeaseUnlocksEvenWhenADuplicateRemainsOpen() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        using let lease = await AdvisoryFileLock.AcquireAsync(path, TimeProvider.System, CancellationToken.None)
        let lockPath = lease.TargetPath + ".lock"
        let descriptor = Assert.Single(Directory.GetFileSystemEntries("/proc/self/fd")
            .Where(entry -> FileInfo(entry).LinkTarget == lockPath))
        let fd = DuplicateCloseOnExec(Int32.Parse(Path.GetFileName(descriptor)), 1030, 0) // F_DUPFD_CLOEXEC
        Assert.True(fd >= 0, "Could not duplicate the lease descriptor.")
        using let duplicate = SafeFileHandle(IntPtr(fd), true)
        using let contended = AdvisoryFileLock.TryOpenUnixLease(lockPath)
        Assert.Null(contended)

        lease.Dispose()
        using let acquired = AdvisoryFileLock.TryOpenUnixLease(lockPath)
        Assert.NotNull(acquired)
    }

    shared {
        @DllImport("libc", EntryPoint: "fcntl")
        private func DuplicateCloseOnExec(fd int32, command int32, minimum int32) int32;
    }

    private async func AdvanceToJustBeforeLeaseDeadline(clock LeaseRetryClock, token CancellationToken) Task {
        // Step one registered retry at a time; the next delay may be queued on another thread.
        for i in 0 ... 99 {
            await clock.WaitForRetryAsync(token)
            clock.Advance(TimeSpan.FromMilliseconds(50))
        }
        await clock.WaitForRetryAsync(token)
        clock.Advance(TimeSpan.FromMilliseconds(49))
    }

    private sealed class LeaseRetryClock : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        private let scheduled Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()

        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency
        internal func Advance(amount TimeSpan) { inner.Advance(amount) }

        internal async func WaitForRetryAsync(token CancellationToken) Task {
            Assert.Equal(TimeSpan.FromMilliseconds(50), await scheduled.Reader.ReadAsync(token))
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            let _ = scheduled.Writer.TryWrite(dueTime)
            return timer
        }
    }

    @SkippableFact
    public async func SymlinkAndReferentShareTheInProcessLock() Task {
        using let dir = TestTempDirectory()
        let clock = ManualTimeProvider()
        let path = dir.ChildPath("settings.json")
        let link = dir.ChildPath("alias.json")
        File.WriteAllText(path, "{}")
        if OperatingSystem.IsWindows() { WindowsAtomicTestPaths.CreateSymlinkOrSkip(link, "settings.json") }
        else { let _ = File.CreateSymbolicLink(link, "settings.json") }
        using let original = await AdvisoryFileLock.AcquireAsync(path, clock, CancellationToken.None, false)
        let blocked = AdvisoryFileLock.AcquireAsync(link, clock, CancellationToken.None, false)
        Assert.False(blocked.IsCompleted)
        clock.Advance(TimeSpan.FromSeconds(5))
        let _ = await Assert.ThrowsAsync[TimeoutException](() -> blocked)
        original.Dispose()
        using let alias = await AdvisoryFileLock.AcquireAsync(link, clock, CancellationToken.None, false)
        Assert.Equal(original.TargetPath, alias.TargetPath)
    }

    @Fact
    public async func JsoncRoundTripsUnknownKeysAndUsesJavaScriptFormatting() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        let store = JsonFileStore(path, TimeProvider.System)
        let token = CancellationToken.None
        File.WriteAllText(path, "/* blank configuration */\n// last line")
        let initialized = await store.WriteKeyAsync("init", JsonElement.Parse("true"), token)
        Assert.True(initialized.Values["init"].GetBoolean())
        File.WriteAllText(path, "{ // comment\n \"extra\": [1e-6, -0, 1e21, 1e400, \"☃<\\ud800\"], \"9\": false, }")
        let edit = Dictionary[string, JsonElement?](StringComparer.Ordinal)
        edit.Add("2", JsonElement.Parse("true"))
        edit.Add("name", JsonElement.Parse("\"new\""))
        let _ = await store.WriteKeysAsync(edit, token)
        Assert.Equal("{\n  \"2\": true,\n  \"9\": false,\n  \"extra\": [\n    0.000001,\n    0,\n    1e+21,\n    null,\n    \"☃<\\ud800\"\n  ],\n  \"name\": \"new\"\n}\n",
            File.ReadAllText(path))
    }

    @Fact
    public async func GlobalStatePreservesTopLevelAndNestedUnpairedSurrogateNames() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("config.json")
        let store = JsonFileStore(path, TimeProvider.System, true)
        let token = CancellationToken.None
        let name = char(0xD800).ToString()
        File.WriteAllText(path, "{\"\\uD800\":1,\"\\ud800\":2,\"future\":[{\"☃\\uDC00\":3,\"\\ufffd\":4}]," +
            "\"defaultMarketplace\":{\"registered_at\":\"now\",\"\\ud801\":5}}")

        let read = await store.ReadAsync(token)
        Assert.Equal(2, read.Get(name)!!.GetInt32())
        Assert.Contains(read.Problems, problem -> problem.Key == name)
        Assert.All(read.Problems, problem -> Assert.Equal(ConfigurationProblemCodes.UnknownKey, problem.Code))
        let _ = await store.WriteKeyAsync("sandboxOnboardingShown", JsonElement.Parse("true"), token)
        Assert.Equal("{\n  \"\\ud800\": 2,\n  \"future\": [\n    {\n      \"☃\\udc00\": 3,\n" +
            "      \"�\": 4\n    }\n  ],\n  \"defaultMarketplace\": {\n    \"registeredAt\": \"now\",\n" +
            "    \"\\ud801\": 5\n  },\n  \"sandboxOnboardingShown\": true\n}\n", File.ReadAllText(path))
    }

    @Fact
    public async func UserSettingsPreserveOpaqueNamesAndAnInvalidHeadersProviderOnUnrelatedWrite() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        let settings = SettingsFile(path, TimeProvider.System)
        let token = CancellationToken.None
        let name = char(0xD800).ToString()
        File.WriteAllText(path, "{\"future\":{\"\\ud800\":1},\"telemetry\":{\"\\ud800\":2,\"\\ufffd\":3," +
            "\"headersProvider\":{\"\\ud800\":4}}}")

        let before = await settings.ReadAsync(token)
        let invalid = Assert.Single(before.Problems, problem -> problem.Code == ConfigurationProblemCodes.InvalidValue)
        Assert.Equal("telemetry.headersProvider", invalid.Key)
        Assert.False(before.Get("telemetry")!!.TryGetProperty("headersProvider", out let beforeProvider))

        let committed = await settings.WriteKeyAsync("logLevel", JsonElement.Parse("\"debug\""), token)
        Assert.Equal("debug", committed.Get("logLevel")!!.GetString())
        Assert.Contains(committed.Problems, problem -> problem.Code == ConfigurationProblemCodes.UnknownKey &&
            problem.Key == "telemetry." + name)
        let invalidAfter = Assert.Single(committed.Problems, problem -> problem.Code == ConfigurationProblemCodes.InvalidValue)
        Assert.Equal(invalid.Key, invalidAfter.Key)
        let projected = committed.Get("telemetry")!!
        Assert.False(projected.TryGetProperty("headersProvider", out let afterProvider))
        Assert.Equal(3, projected.GetProperty("�").GetInt32())
        Assert.Contains("\"\\ud800\":2", projected.GetRawText(), StringComparison.Ordinal)
        Assert.Equal("{\n  \"future\": {\n    \"\\ud800\": 1\n  },\n  \"telemetry\": {\n" +
            "    \"\\ud800\": 2,\n    \"�\": 3,\n    \"headersProvider\": {\n      \"\\ud800\": 4\n    }\n" +
            "  },\n  \"logLevel\": \"debug\"\n}\n", File.ReadAllText(path))
    }

    @Fact
    public async func RevisionsRejectStaleReplaceAndSameValueRewriteButAllowUnrelatedEdits() Task {
        using let watchdog = CancellationTokenSource(TestLiveness.Watchdog)
        let token = watchdog.Token
        var phase = "create fixture"
        let worker = TestLiveness.RunDedicated[Task](() ->
            CheckRevisionsAsync(token, next -> Volatile.Write(ref phase, next))).Unwrap()
        try {
            // Bound the driver even if native filesystem work blocks before returning a task.
            await worker.WaitAsync(token)
        } catch (e OperationCanceledException) when (token.IsCancellationRequested) {
            throw TimeoutException("Persistence revisions watchdog expired during '${Volatile.Read(in phase)}'; " +
                "worker status: ${worker.Status}.", e)
        }
    }

    private async func CheckRevisionsAsync(token CancellationToken, enter Action[string]) Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, "{\"key\":null,\"other\":false}")
        // This fixture does not test deadlines; any incidental lease backoff must be able to finish.
        let store = JsonFileStore(path, TimeProvider.System)
        enter("read initial revision")
        let initial = await store.ReadAsync(token)
        enter("write unrelated key")
        let _ = await store.WriteKeyAsync("other", JsonElement.Parse("true"), token)
        enter("reject stale replacement")
        let _ = await Assert.ThrowsAsync[StaleConfigurationException](() -> store.ReplaceAsync(initial, JsonElement.Parse("{}"), token))
        enter("delete unchanged key")
        let deleted = await store.DeleteKeyIfUnchangedAsync("key", initial, token)
        Assert.False(deleted.Values.ContainsKey("key"))
        enter("write deleted key")
        let written = await store.WriteKeyAsync("key", JsonElement.Parse("null"), token)
        enter("rewrite key with same value")
        let _ = await store.WriteKeyAsync("key", JsonElement.Parse("null"), token)
        enter("reject stale deletion")
        let _ = await Assert.ThrowsAsync[StaleConfigurationException](() -> store.DeleteKeyIfUnchangedAsync("key", written, token))
        enter("verify surviving key")
        Assert.Equal(JsonValueKind.Null, (await store.ReadAsync(token)).Values["key"].ValueKind)
        enter("clean up fixture")
    }

    @Fact
    public async func ExternalEditsInvalidateReceiptsAndMalformedBytesAreNotReplaced() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        let token = CancellationToken.None
        // A forked child can hold the sidecar lease until exec, so lease backoff must advance on a real clock.
        let store = JsonFileStore(path, TimeProvider.System)
        let _ = await store.WriteKeyAsync("before", JsonElement.Parse("true"), token)
        let initial = await store.ReadAsync(token)
        File.WriteAllText(path, "{\"edited\":false}")
        let _ = await Assert.ThrowsAsync[StaleConfigurationException](() -> store.ReplaceAsync(initial, JsonElement.Parse("{}"), token))
        let current = await store.ReadAsync(token)
        let replaced = await store.ReplaceAsync(current, JsonElement.Parse("{\"new\":42}"), token)
        Assert.False(replaced.Values.ContainsKey("edited"))
        Assert.Equal(42, replaced.Values["new"].GetInt32())
        File.WriteAllText(path, "{\n  \"broken\": ,\n}")
        let malformed = await store.ReadAsync(token)
        Assert.Empty(malformed.Values)
        let problem = Assert.Single(malformed.Problems)
        Assert.Equal("malformed-file", problem.Code)
        Assert.Equal("user", problem.Source)
        Assert.Equal(1L, problem.Line.Value)
        let _ = await Assert.ThrowsAsync[InvalidConfigurationException](() ->
            store.WriteKeyAsync("before", JsonElement.Parse("true"), token))
        Assert.Equal("{\n  \"broken\": ,\n}", File.ReadAllText(path))
    }

    @Fact
    public async func SalvagesGlobalStateButNeverWritesItBack() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("config.json")
        let original = "// generated\n{\"TRUSTED_FOLDERS\":true,\"RECENT-MODEL-IDS\":[\"test\"],\"external\":null}"
        File.WriteAllText(path, original)
        let token = CancellationToken.None
        let first = PersistenceLayout.OpenGlobalState(dir.Path, TimeProvider.System)
        let second = PersistenceLayout.OpenGlobalState(dir.Path, TimeProvider.System)
        let read = await first.ReadAsync(token)
        Assert.Same(read, await second.ReadAsync(token))
        Assert.False(read.Values.ContainsKey("trustedFolders"))
        Assert.True(read.Values.ContainsKey("recentModelIds"))
        Assert.True(read.Values.ContainsKey("external"))
        let invalid = Assert.Single(read.Problems, p -> p.Code == "invalid-value")
        Assert.Equal("trustedFolders", invalid.Key)
        Assert.Equal(ConfigurationSource.Local, invalid.Source)
        Assert.Equal(AdvisoryFileLock.Resolve(path), invalid.Path)
        let _ = await Assert.ThrowsAsync[InvalidConfigurationException](() ->
            second.WriteKeyAsync("trustedFolders", JsonElement.Parse("[]"), token))
        Assert.Equal(original, File.ReadAllText(path))
        Assert.True(File.Exists(path + ".lock"))
    }

    @Fact
    public async func NestedMutationRefreshesSharedStateAndOwnerNullNeverFallsThrough() Task {
        using let dir = TestTempDirectory()
        let token = CancellationToken.None
        let first = PersistenceLayout.OpenGlobalState(dir.Path, TimeProvider.System)
        let second = PersistenceLayout.OpenGlobalState(dir.Path, TimeProvider.System)
        let initial = await second.WriteKeyAsync("explicitNull", JsonElement.Parse("null"), token)
        let changed = await first.UpdateNestedEntryAsync("AUTH_TOKENS", "case-Sensitive",
            JsonElement.Parse("{\"TOKEN\":\"fixture\"}"), token)
        Assert.NotSame(initial, changed)
        Assert.Same(changed, await second.ReadAsync(token))
        Assert.Equal("fixture", changed.Values["authTokens"].GetProperty("case-Sensitive").GetProperty("token").GetString())
        let env = EnvironmentConfigSection(key -> "from-env")
        let owners = Dictionary[string, IConfigSection](StringComparer.Ordinal)
        owners.Add("trustedFolders", changed)
        owners.Add("explicitNull", changed)
        owners.Add("other", env)
        let view = CompositeConfigSection(owners)
        Assert.Null(view.Get("trustedFolders"))
        Assert.Equal(JsonValueKind.Null, view.Get("explicitNull").Value.ValueKind)
        Assert.Equal("from-env", view.Get("other").Value.GetString())
    }

    @Fact
    public func NoNamedSourceUsesExactDiagnosticAndWritesNothing() {
        using let dir = TestTempDirectory()
        let launch = LaunchConfiguration(dataDirectory: dir.Path)
        let error = Assert.Throws[InvalidOperationException](() -> {
            let _ = PersistenceLayout.OpenUserSettingsForWrite(launch, ManualTimeProvider())
        })
        let expected = InterfaceStrings.Format(StringKeys.S13_001)
        Assert.Equal("Cannot save configuration: no config source is named.", expected)
        Assert.Equal(expected, error.Message)
        Assert.Empty(Directory.GetFileSystemEntries(dir.Path))
    }

    @Fact
    public async func UserWriteUsesFirstSourceAndUnixCreationIsPrivate() Task {
        using let dir = TestTempDirectory()
        let first = PersistenceLayout.CreatePrivateDirectory(dir.ChildPath("first"))
        let second = PersistenceLayout.CreatePrivateDirectory(dir.ChildPath("second"))
        let launch = LaunchConfiguration(dataDirectory: dir.Path, configSources: []string{first.FullName, second.FullName})
        let token = CancellationToken.None
        let store = PersistenceLayout.OpenUserSettingsForWrite(launch, TimeProvider.System)
        let _ = await store.WriteKeyAsync("flag", JsonElement.Parse("true"), token)
        let path = Path.Combine(first.FullName, "settings.json")
        Assert.True(File.Exists(path))
        Assert.Empty(Directory.GetFileSystemEntries(second.FullName))
        Assert.False(File.Exists(dir.ChildPath("settings.json")))
        if OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() {
            Assert.Equal(UnixFileMode(0x1C0), File.GetUnixFileMode(first.FullName))
            Assert.Equal(UnixFileMode(0x180), File.GetUnixFileMode(path))
            Assert.Equal(UnixFileMode(0x180), File.GetUnixFileMode(path + ".lock"))
        }
    }

    private func StartChild(mode string, path string, extraArgument string? = nil) Process {
        let start = ProcessStartInfo(RepoPaths.ResolveDotnetPath())
        start.UseShellExecute = false
        start.RedirectStandardOutput = true
        start.RedirectStandardInput = true
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"))
        start.ArgumentList.Add(mode)
        start.ArgumentList.Add(path)
        if extraArgument != nil { start.ArgumentList.Add(extraArgument) }
        return Process.Start(start) ?? throw InvalidOperationException("The persistence fixture did not start.")
    }
}
