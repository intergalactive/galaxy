package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Sdk
import Galaxy.Testing.Common
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.IO
import System.Runtime.InteropServices
import Xunit

public class SdkStdioLaunchTests {
    @Fact
    public func TimedOutWindowsStopRetainsHandleAndRetriesAfterPipesClose() {
        let process = SafeFileHandle(IntPtr(1), false)
        let input = MemoryStream()
        var exited = false
        var kills = 0
        let child = SdkStdioChild(1, input, Stream.Null, Stream.Null, process, handle ->
            SdkWindowsStdio.Stop(milliseconds -> {
                Assert.False(handle.IsClosed)
                if milliseconds != 0 { Assert.Equal(uint32(SdkTimeouts.KilledProcessExitMilliseconds), milliseconds) }
                return exited ? uint32(0) : uint32(258)
            }, () -> {
                kills += 1
                return 1
            }))

        child.Dispose()
        Assert.IsType[TimeoutException](child.StopFailure)
        Assert.False(process.IsClosed)
        Assert.False(input.CanWrite)

        child.Dispose()
        Assert.IsType[TimeoutException](child.StopFailure)
        Assert.False(process.IsClosed)
        Assert.Equal(2, kills)

        exited = true
        child.Dispose()
        Assert.Null(child.StopFailure)
        Assert.True(process.IsClosed)
        child.Dispose()
        Assert.Equal(2, kills)
    }

    @Fact
    public func WindowsStopReleasesHandleWhenBoundedWaitConfirmsExit() {
        let process = SafeFileHandle(IntPtr(1), false)
        var terminated = false
        let child = SdkStdioChild(1, Stream.Null, Stream.Null, Stream.Null, process, handle ->
            SdkWindowsStdio.Stop(milliseconds -> {
                Assert.False(handle.IsClosed)
                if milliseconds == 0 { return uint32(258) }
                Assert.True(terminated)
                return uint32(0)
            }, () -> {
                terminated = true
                return 1
            }))

        child.Dispose()
        Assert.Null(child.StopFailure)
        Assert.True(process.IsClosed)
    }

    @Fact
    public func BuildsDefaultAndConfiguredArgv() {
        let data = Path.Combine(AppContext.BaseDirectory, "data with spaces")
        let configs = []string{Path.Combine(data, "first"), Path.Combine(data, "second")}
        let defaults = GalaxyClient(GalaxyClientOptions{DataDirectory: data, SessionIdleTimeoutSeconds: 0})
        Assert.Equal([]string{"--stdio", "--framing", "content-length", "--data-dir", data, "--secret-store", "memory"},
            SdkLaunchArguments.Build(defaults.Configuration))

        let configured = GalaxyClient(GalaxyClientOptions{
            Connection: RuntimeConnection.ForStdio(args: []string{"--offline"}, framing: RuntimeFraming.Ndjson),
            DataDirectory: data, ConfigSources: configs, ProxyMode: ProxyMode.Ambient,
            LogLevel: RuntimeLogLevel.Warning, SessionIdleTimeoutSeconds: 17
        })
        Assert.Equal([]string{"--offline", "--stdio", "--framing", "ndjson", "--data-dir", data,
            "--config-source", configs[0], "--config-source", configs[1], "--secret-store", "memory",
            "--proxy-mode", "ambient", "--log-level", "warning", "--session-idle-timeout", "17"},
            SdkLaunchArguments.Build(configured.Configuration))
    }

    @Fact
    public func TestingReplayAddsOnlySpawnArguments() {
        let data = AppContext.BaseDirectory
        let file = Path.Combine(data, "fixture with spaces and 🐈.galaxy-replay.yaml")
        let replay = GalaxyReplayOptions{File: file, Mode: ReplayMode.Replay}
        let testing = GalaxyTestingOptions{Replay: replay}
        let env = Dictionary[string, string]()
        env.Add("TEST_ENV", "unchanged")
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data, Env: env, Testing: testing})
        let baseline = GalaxyClient(GalaxyClientOptions{DataDirectory: data, Env: env})
        replay.Mode = ReplayMode.Record
        replay.File = "relative"
        let plan = SdkStdioLaunch.Prepare(client.Configuration, bundledRuntime: Path.Combine(data, "runtime"))
        Assert.Equal([]string{"--stdio", "--framing", "content-length", "--data-dir", data, "--secret-store", "memory",
            "--replay", file, "--replay-mode", "replay"}, SdkLaunchArguments.Build(client.Configuration))
        let same = SdkStdioLaunch.Prepare(baseline.Configuration, bundledRuntime: Path.Combine(data, "runtime"))
        Assert.Equal(same.StartInfo.Arguments + " --replay \"$file\" --replay-mode replay", plan.StartInfo.Arguments)
        Assert.Equal(same.StartInfo.FileName, plan.StartInfo.FileName)
        Assert.Equal(same.StartInfo.WorkingDirectory, plan.StartInfo.WorkingDirectory)
        let actualEnv = SdkStdioLaunch.BuildEnvironment(client.Configuration, OptionCollections.WindowsEnvironment, _ -> {})
        let defaultEnv = SdkStdioLaunch.BuildEnvironment(baseline.Configuration, OptionCollections.WindowsEnvironment, _ -> {})
        Assert.Equal(defaultEnv.Count, actualEnv.Count)
        for entry in defaultEnv { Assert.Equal(entry.Value, actualEnv[entry.Key]) }

        let tcp = GalaxyClient(GalaxyClientOptions{DataDirectory: data, Connection: RuntimeConnection.ForTcp(),
            Testing: GalaxyTestingOptions{Replay: GalaxyReplayOptions{File: file}}})
        Assert.Equal([]string{"--port", "0", "--framing", "content-length", "--data-dir", data, "--secret-store", "memory",
            "--replay", file}, SdkLaunchArguments.Build(tcp.Configuration))
    }

    @Fact
    public func TestingReplayValidatesOwnershipAndShapeWithoutIo() {
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{Connection: RuntimeConnection.ForUri("127.0.0.1:8080"),
                Testing: GalaxyTestingOptions{Replay: GalaxyReplayOptions{File: "relative", Mode: ReplayMode(99)}}})
        })
        Assert.Equal(3, error.Problems.Count)
        Assert.Contains(error.Problems, problem -> problem.StartsWith("Testing ", StringComparison.Ordinal))
        Assert.Contains(error.Problems, problem -> problem.StartsWith("Testing.Replay.File ", StringComparison.Ordinal))
        Assert.Contains(error.Problems, problem -> problem.StartsWith("Testing.Replay.Mode ", StringComparison.Ordinal))
    }

    @Fact
    public func TestingReplayRejectsAbsolutePathThatCannotRoundTripThroughUtf8() {
        let data = AppContext.BaseDirectory
        let file = Path.Combine(data, "invalid\uD800.galaxy-replay.yaml")
        let error = Assert.Throws[GalaxyClientOptionsException](() -> {
            let _ = GalaxyClient(GalaxyClientOptions{DataDirectory: data,
                Testing: GalaxyTestingOptions{Replay: GalaxyReplayOptions{File: file}}})
        })
        Assert.Equal("Testing.Replay.File must be representable as UTF-8.", Assert.Single(error.Problems))
    }

    @Fact
    public func SelectedFramingOverridesConflictingExtraArguments() {
        let data = AppContext.BaseDirectory
        let client = GalaxyClient(GalaxyClientOptions{
            DataDirectory: data,
            Connection: RuntimeConnection.ForStdio(args: []string{"--framing", "ndjson"}, framing: RuntimeFraming.ContentLength)
        })
        Assert.Equal([]string{"--framing", "ndjson", "--stdio", "--framing", "content-length", "--data-dir", data,
            "--secret-store", "memory"}, SdkLaunchArguments.Build(client.Configuration))
    }

    @Fact
    public func MapsSecretStoresWithoutKeyArguments() {
        let data = AppContext.BaseDirectory
        let rows = [](SecretStore, string){
            (SecretStore(SecretStoreKind.Memory), "memory"),
            (SecretStore(SecretStoreKind.File), "file"),
            (SecretStore(SecretStoreKind.OsKeychain), "os-keychain"),
            (SecretStore(SecretStoreKind.EncryptedFile, SecretStoreKey(SecretStoreKeyKind.File, file: Path.Combine(data, "key"))),
                "encrypted-file")
        }
        for (store, token) in rows {
            let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data, SecretStore: store})
            Assert.Equal([]string{"--stdio", "--framing", "content-length", "--data-dir", data, "--secret-store", token},
                SdkLaunchArguments.Build(client.Configuration))
        }
    }

    @Fact
    public func PrefersExplicitPathThenBundleAndUsesThreePipes() {
        let data = AppContext.BaseDirectory
        let explicitPath = Path.Combine(data, "parent", "..", "explicit")
        let bundle = Path.Combine(data, "bundle")
        let defaultClient = GalaxyClient(GalaxyClientOptions{DataDirectory: data})
        let explicitClient = GalaxyClient(GalaxyClientOptions{
            DataDirectory: data, Connection: RuntimeConnection.ForStdio(path: explicitPath)
        })
        let start = SdkStdioLaunch.Prepare(explicitClient.Configuration, bundledRuntime: bundle).StartInfo
        Assert.Equal(explicitPath, start.FileName)
        Assert.Equal(bundle, SdkStdioLaunch.Prepare(defaultClient.Configuration, bundledRuntime: bundle).StartInfo.FileName)
        Assert.Equal(Directory.GetCurrentDirectory(), start.WorkingDirectory)
        Assert.False(start.UseShellExecute)
        Assert.True(start.RedirectStandardInput && start.RedirectStandardOutput && start.RedirectStandardError)
    }

    @Fact
    public func BuildsTcpArgumentsAndOverridesTheEnvironmentToken() {
        let data = AppContext.BaseDirectory
        let environment = Dictionary[string, string]()
        environment.Add("GALAXY_CONNECTION_TOKEN", "stale")
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: data,
            Connection: RuntimeConnection.ForTcp(8080, args: []string{"--offline"}, env: environment)})
        let launch = SdkStdioLaunch.Prepare(client.Configuration, bundledRuntime: Path.Combine(data, "runtime"),
            tcpToken: "effective")
        Assert.Equal([]string{"--offline", "--port", "8080", "--framing", "content-length",
            "--data-dir", data, "--secret-store", "memory"}, SdkLaunchArguments.Build(client.Configuration))
        Assert.DoesNotContain("effective", launch.StartInfo.Arguments)
        let token = launch.WindowsEnvironment != nil ? launch.WindowsEnvironment!!["GALAXY_CONNECTION_TOKEN"] :
            launch.StartInfo.Environment["GALAXY_CONNECTION_TOKEN"]
        Assert.Equal("effective", token)
        Assert.Equal("stale", environment["GALAXY_CONNECTION_TOKEN"])
    }

    @Fact
    public func MissingRuntimeReportsTheRunningRid() {
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: AppContext.BaseDirectory})
        let error = Assert.Throws[GalaxyStartupException](() -> { using let _ = client.SpawnStdio() })
        let rid = RuntimeInformation.RuntimeIdentifier
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_029, []StringSlot{StringSlot("rid", rid)}), error.Message)
        Assert.Equal("No runtime executable is available for $rid; set the connection's path", error.Message)
        Assert.Null(error.InnerException)
    }

    @Fact
    public func FailingExplicitExecutableDoesNotFallBackToBundle() {
        let data = AppContext.BaseDirectory
        let client = GalaxyClient(GalaxyClientOptions{
            DataDirectory: data, Connection: RuntimeConnection.ForStdio(path: Path.Combine(data, "missing-" + Guid.NewGuid().ToString("N")))
        })
        let error = Assert.Throws[GalaxyStartupException](() -> {
            using let _ = SdkStdioLaunch.Spawn(client.Configuration, nil, bundledRuntime: Environment.ProcessPath!!)
        })
        Assert.Equal(2, Assert.IsType[Win32Exception](error.InnerException).NativeErrorCode)
    }

    @Fact
    public func MissingAndNonDirectoryCwdFailBeforeSpawn() {
        let cwd = AppContext.BaseDirectory
        for invalid in []string{Path.Combine(cwd, "missing-" + Guid.NewGuid().ToString("N")), typeof(GalaxyClient).Assembly.Location} {
            let client = ClientWithCwd(invalid)
            let error = Assert.Throws[GalaxyStartupException](() -> { using let _ = client.SpawnStdio() })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_005, []StringSlot{StringSlot("path", invalid)}), error.Message)
            Assert.Equal("Working directory $invalid does not exist or is not a directory", error.Message)
        }
    }

    @OsFact(TestOs.Unix, "Uses Unix directory search permissions.")
    public func NonEnterableUnixCwdFailsBeforeSpawn() {
        if OperatingSystem.IsWindows() { return }
        // Root can enter directories without execute permission.
        if EffectiveUid() == 0 { return }
        let cwd = Path.Combine(AppContext.BaseDirectory, "cwd-" + Guid.NewGuid().ToString("N"))
        let _ = Directory.CreateDirectory(cwd)
        try {
            File.SetUnixFileMode(cwd, UnixFileMode.UserRead | UnixFileMode.UserWrite)
            let client = ClientWithCwd(cwd)
            let error = Assert.Throws[GalaxyStartupException](() -> { using let _ = client.SpawnStdio() })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S16_006, []StringSlot{StringSlot("path", cwd)}), error.Message)
            Assert.Equal("Working directory $cwd cannot be entered", error.Message)
        } finally {
            File.SetUnixFileMode(cwd, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
            Directory.Delete(cwd)
        }
    }

    @Fact
    public func WindowsKeepsOrdinalFirstInheritedValueAndWarnsOnce() {
        let client = GalaxyClient(GalaxyClientOptions{DataDirectory: AppContext.BaseDirectory})
        let warnings = List[string]()
        let parent = Dictionary[string, string](StringComparer.Ordinal)
        parent.Add("Path", "losing-canary")
        parent.Add("PATH", "winning-canary")
        parent.Add("path", "also-losing-canary")
        parent.Add("café", "lower-accent")
        parent.Add("cafÉ", "upper-accent")
        parent.Add("gALAXY_ASKPASS_ENDPOINT", "removed-canary")
        let environment = SdkStdioLaunch.BuildEnvironment(client.Configuration, true, warnings.Add, parent)
        Assert.Equal("winning-canary", environment["PATH"])
        Assert.False(environment.ContainsKey("Path"))
        Assert.Equal("lower-accent", environment["CAFé"])
        Assert.Equal("upper-accent", environment["CAFÉ"])
        Assert.False(environment.ContainsKey("GALAXY_ASKPASS_ENDPOINT"))
        Assert.Equal("PATH", Assert.Single(warnings))
    }

    private func ClientWithCwd(cwd string) GalaxyClient -> GalaxyClient(GalaxyClientOptions{
        WorkingDirectory: cwd, DataDirectory: AppContext.BaseDirectory,
        Connection: RuntimeConnection.ForStdio(path: Path.Combine(AppContext.BaseDirectory, "unused-runtime"))
    })

    shared {
        @DllImport("libc", EntryPoint: "geteuid")
        private func EffectiveUid() uint32;
    }
}
