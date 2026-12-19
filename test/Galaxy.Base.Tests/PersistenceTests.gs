package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class PersistenceTests {
    @Fact
    public async func TwoProcessesDoNotLoseUpdates() Task {
        using let dir = TestTempDirectory()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(45))
        let path = dir.ChildPath("settings.json")
        using let child = StartChild("persistence-write", path)
        try {
            Assert.Equal("ready", await child.StandardOutput.ReadLineAsync(watchdog.Token))
            child.StandardInput.WriteLine("go")
            child.StandardInput.Close()
            let store = JsonFileStore(path, TimeProvider.System)
            let value = JsonElement.Parse("true")
            // Exercise many separate leases without spending CI time on 2,000 renames.
            for batch in 0 ... 100 {
                let edits = Dictionary[string, JsonElement?](StringComparer.Ordinal)
                for offset in 0 ... 10 { edits.Add("parent-${batch * 10 + offset}", value) }
                let _ = await store.WriteKeysAsync(edits, watchdog.Token)
            }
            await child.WaitForExitAsync(watchdog.Token)
            Assert.Equal(0, child.ExitCode)
            let result = await store.ReadAsync(watchdog.Token)
            Assert.Equal(2000, result.Values.Count)
            for i in 0 ... 1000 {
                Assert.True(result.Values["parent-$i"].GetBoolean())
                Assert.True(result.Values["child-$i"].GetBoolean())
            }
        } finally {
            if !child.HasExited { child.Kill() }
        }
    }

    @Fact
    public async func CrossProcessContentionExpiresOnClockButUnusablePathFailsImmediately() Task {
        using let dir = TestTempDirectory()
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(30))
        let token = watchdog.Token
        let path = dir.ChildPath("settings.json")
        let clock = ManualTimeProvider()
        using let child = StartChild("persistence-hold", path)
        try {
            Assert.Equal("ready", await child.StandardOutput.ReadLineAsync(token))
            let acquiring = AdvisoryFileLock.AcquireAsync(path, clock, token)
            Assert.False(acquiring.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(4999))
            Assert.False(acquiring.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            let failure = await Assert.ThrowsAsync[CrossProcessLockException](() -> acquiring.WaitAsync(token))
            Assert.Equal(CrossProcessLockCause.Contended, failure.Cause)
            Assert.EndsWith("settings.json.lock", failure.LockPath)
            child.Kill()
            await child.WaitForExitAsync(token)
            using let recovered = await AdvisoryFileLock.AcquireAsync(path, clock, token)
            let badPath = dir.ChildPath("other.json")
            let _ = Directory.CreateDirectory(badPath + ".lock")
            let unsupported = AdvisoryFileLock.AcquireAsync(badPath, clock, token)
            Assert.True(unsupported.IsCompleted)
            let error = await Assert.ThrowsAsync[CrossProcessLockException](() -> unsupported)
            Assert.Equal(CrossProcessLockCause.Unsupported, error.Cause)
        } finally {
            if !child.HasExited { child.Kill() }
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
        let store = JsonFileStore(path, ManualTimeProvider())
        let token = CancellationToken.None
        File.WriteAllText(path, "/* blank configuration */\n// last line")
        let initialized = await store.WriteKeyAsync("init", JsonElement.Parse("true"), token)
        Assert.True(initialized.Values["init"].GetBoolean())
        File.WriteAllText(path, "{ // comment\n \"extra\": [1e-6, -0, 1e21, \"☃<\\ud800\"], \"9\": false, }")
        let edit = Dictionary[string, JsonElement?](StringComparer.Ordinal)
        edit.Add("2", JsonElement.Parse("true"))
        edit.Add("name", JsonElement.Parse("\"new\""))
        let _ = await store.WriteKeysAsync(edit, token)
        Assert.Equal("{\n  \"2\": true,\n  \"9\": false,\n  \"extra\": [\n    0.000001,\n    0,\n    1e+21,\n    \"☃<\\ud800\"\n  ],\n  \"name\": \"new\"\n}\n",
            File.ReadAllText(path))
    }

    @Fact
    public async func RevisionsRejectStaleReplaceAndSameValueRewriteButAllowUnrelatedEdits() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, "{\"key\":null,\"other\":false}")
        let token = CancellationToken.None
        let store = JsonFileStore(path, ManualTimeProvider())
        let initial = await store.ReadAsync(token)
        let _ = await store.WriteKeyAsync("other", JsonElement.Parse("true"), token)
        let _ = await Assert.ThrowsAsync[StaleConfigurationException](() -> store.ReplaceAsync(initial, JsonElement.Parse("{}"), token))
        let deleted = await store.DeleteKeyIfUnchangedAsync("key", initial, token)
        Assert.False(deleted.Values.ContainsKey("key"))
        let written = await store.WriteKeyAsync("key", JsonElement.Parse("null"), token)
        let _ = await store.WriteKeyAsync("key", JsonElement.Parse("null"), token)
        let _ = await Assert.ThrowsAsync[StaleConfigurationException](() -> store.DeleteKeyIfUnchangedAsync("key", written, token))
        Assert.Equal(JsonValueKind.Null, (await store.ReadAsync(token)).Values["key"].ValueKind)
    }

    @Fact
    public async func ExternalEditsInvalidateReceiptsAndMalformedBytesAreNotReplaced() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        let token = CancellationToken.None
        let store = JsonFileStore(path, ManualTimeProvider())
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
        let first = PersistenceLayout.OpenGlobalState(dir.Path, ManualTimeProvider())
        let second = PersistenceLayout.OpenGlobalState(dir.Path, ManualTimeProvider())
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
        Assert.False(File.Exists(path + ".lock"))
    }

    @Fact
    public async func NestedMutationRefreshesSharedStateAndOwnerNullNeverFallsThrough() Task {
        using let dir = TestTempDirectory()
        let token = CancellationToken.None
        let first = PersistenceLayout.OpenGlobalState(dir.Path, ManualTimeProvider())
        let second = PersistenceLayout.OpenGlobalState(dir.Path, ManualTimeProvider())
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
        let store = PersistenceLayout.OpenUserSettingsForWrite(launch, ManualTimeProvider())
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

    private func StartChild(mode string, path string) Process {
        let start = ProcessStartInfo(RepoPaths.ResolveDotnetPath())
        start.UseShellExecute = false
        start.RedirectStandardOutput = true
        start.RedirectStandardInput = true
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"))
        start.ArgumentList.Add(mode)
        start.ArgumentList.Add(path)
        return Process.Start(start) ?? throw InvalidOperationException("The persistence fixture did not start.")
    }
}
