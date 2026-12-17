package Galaxy.Spikes.S5.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text
import System.Threading.Tasks
import Xunit

@Collection("SpikeS5Keychain")
public class LinuxKeychainTests {
    private let fixture KeychainBinaryFixture

    public init(fixture KeychainBinaryFixture) {
        this.fixture = fixture
    }

    @OsFact(TestOs.Linux, "Linux D-Bus / libsecret unavailable no-fallback check runs only on Linux.")
    public async func Linux_UnsetDbus_ExitsNonZeroReportsUnavailableAndWritesNoFallbackFiles_JitAndNativeAot() Task {
        let binaries = await fixture.EnsureBuiltAsync()

        for useAot in []bool{false, true} {
            using let dataDir = TestTempDirectory("s5-linux-unavail-data")

            // 1. Probe with DBUS_SESSION_BUS_ADDRESS unset
            let probeOpts = fixture.CreateInvocationOptions(
                binaries,
                useAot,
                []string{"--mode", "os-keychain", "--data-dir", dataDir.Path, "--action", "probe"},
                nil
            )
            probeOpts.EnvironmentVariables["DBUS_SESSION_BUS_ADDRESS"] = nil

            let probeRes = await ChildProcessRunner.RunAsync(probeOpts)
            Assert.NotEqual(0, probeRes.ExitCode)
            Assert.Equal(3, probeRes.ExitCode)
            Assert.Contains("STATUS=unavailable", probeRes.StderrUtf8, StringComparison.Ordinal)
            Assert.Contains("DBUS_SESSION_BUS_ADDRESS", probeRes.StderrUtf8, StringComparison.Ordinal)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)

            // 2. Put with DBUS_SESSION_BUS_ADDRESS unset must also fail closed and write nothing to data-dir
            let putOpts = fixture.CreateInvocationOptions(
                binaries,
                useAot,
                []string{
                    "--mode", "os-keychain",
                    "--data-dir", dataDir.Path,
                    "--action", "put",
                    "--service", "s5.no-fallback",
                    "--account", "user",
                    "--secret", "must-never-touch-disk"
                },
                nil
            )
            putOpts.EnvironmentVariables["DBUS_SESSION_BUS_ADDRESS"] = nil

            let putRes = await ChildProcessRunner.RunAsync(putOpts)
            Assert.NotEqual(0, putRes.ExitCode)
            Assert.Equal(3, putRes.ExitCode)
            Assert.Contains("STATUS=unavailable", putRes.StderrUtf8, StringComparison.Ordinal)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)

            // 3. Probe with bogus D-Bus socket path fails closed cleanly without writing fallback files
            let badBusOpts = fixture.CreateInvocationOptions(
                binaries,
                useAot,
                []string{"--mode", "os-keychain", "--data-dir", dataDir.Path, "--action", "probe"},
                nil
            )
            badBusOpts.EnvironmentVariables["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=${dataDir.Path}/missing-bus.sock"

            let badBusRes = await ChildProcessRunner.RunAsync(badBusOpts)
            Assert.NotEqual(0, badBusRes.ExitCode)
            Assert.Contains("STATUS=unavailable", badBusRes.StderrUtf8, StringComparison.Ordinal)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
        }
    }

    @OsFact(TestOs.Linux, "Linux libsecret round-trip requires Linux with D-Bus and Secret Service daemon.")
    public async func Linux_IsolatedDbusGnomeKeyring_RoundTripAttributesAndSecretToolInterop_JitAndNativeAot() Task {
        let dbusRunSession = S5TestSecrets.FindOnPath("dbus-run-session")
        let gnomeKeyring = S5TestSecrets.FindOnPath("gnome-keyring-daemon")
        let requireKeyring = Environment.GetEnvironmentVariable("GALAXY_S5_REQUIRE_KEYRING_DAEMON") == "1"
        let requireSecretTool = Environment.GetEnvironmentVariable("GALAXY_S5_REQUIRE_SECRET_TOOL") == "1"

        if dbusRunSession == nil || gnomeKeyring == nil {
            if requireKeyring {
                Assert.Fail(
                    "GALAXY_S5_REQUIRE_KEYRING_DAEMON=1 was set, but required tools are missing " +
                    "(dbus-run-session=${dbusRunSession ?? "<missing>"}, gnome-keyring-daemon=${gnomeKeyring ?? "<missing>"})."
                )
            }
            return
        }

        let secretTool = S5TestSecrets.FindOnPath("secret-tool")
        if requireSecretTool && secretTool == nil {
            Assert.Fail("GALAXY_S5_REQUIRE_SECRET_TOOL=1 was set, but 'secret-tool' was not found on PATH.")
        }

        let binaries = await fixture.EnsureBuiltAsync()
        let fourKiB = S5TestSecrets.BuildFourKiBSecret()

        using let sandbox = TestTempDirectory("s5-linux-keyring")
        let kHome = sandbox.ChildPath("home")
        let kData = sandbox.ChildPath("data")
        let kCfg = sandbox.ChildPath("config")
        let kRun = sandbox.ChildPath("runtime")
        let dataDir = sandbox.ChildPath("app-data-dir")
        let _ = Directory.CreateDirectory(kHome)
        let _ = Directory.CreateDirectory(kData)
        let _ = Directory.CreateDirectory(kCfg)
        let _ = Directory.CreateDirectory(kRun)
        let _ = Directory.CreateDirectory(dataDir)
        File.SetUnixFileMode(kRun, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)

        // Write test payloads to files inside the isolated sandbox so bash passes exact UTF-8 bytes without escaping ambiguity.
        let asciiFile = sandbox.ChildPath("secret-ascii.txt")
        let utf8File = sandbox.ChildPath("secret-utf8.txt")
        let fourKFile = sandbox.ChildPath("secret-4k.txt")
        let utf8NoBom = UTF8Encoding(false)
        File.WriteAllText(asciiFile, S5TestSecrets.AsciiSecret, utf8NoBom)
        File.WriteAllText(utf8File, S5TestSecrets.Utf8Secret, utf8NoBom)
        File.WriteAllText(fourKFile, fourKiB, utf8NoBom)

        let scriptPath = Path.Combine(
            fixture.RepoRoot,
            "spikes",
            "S5-keychain",
            "Spike.S5.Tests",
            "scripts",
            "linux-keyring-roundtrip.sh"
        )
        Assert.True(File.Exists(scriptPath), "Expected helper script at '$scriptPath'.")

        let options = ChildProcessOptions(dbusRunSession)
        options.WorkingDirectory = fixture.RepoRoot
        options.Timeout = TimeSpan.FromSeconds(60)
        options.EnvironmentVariables["HOME"] = kHome
        options.EnvironmentVariables["XDG_DATA_HOME"] = kData
        options.EnvironmentVariables["XDG_CONFIG_HOME"] = kCfg
        options.EnvironmentVariables["XDG_RUNTIME_DIR"] = kRun
        options.EnvironmentVariables["S5_DOTNET"] = RepoPaths.ResolveDotnetPath()
        options.EnvironmentVariables["S5_JIT_DLL"] = binaries.JitDllPath
        options.EnvironmentVariables["S5_AOT_EXE"] = binaries.NativeAotExePath
        options.EnvironmentVariables["S5_DATA_DIR"] = dataDir
        options.EnvironmentVariables["S5_SANDBOX"] = sandbox.Path
        options.EnvironmentVariables["S5_ASCII_FILE"] = asciiFile
        options.EnvironmentVariables["S5_UTF8_FILE"] = utf8File
        options.EnvironmentVariables["S5_4K_FILE"] = fourKFile
        options.Arguments.Add("--")
        options.Arguments.Add("bash")
        options.Arguments.Add(scriptPath)

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(result.ExitCode == 0, "Linux libsecret round-trip failed (exit=${result.ExitCode}):\n$combined")
        Assert.Contains("LINUX_S5_ALL_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
        if secretTool != nil {
            Assert.Contains("SECRET_TOOL_LOOKUP_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
            Assert.Contains("SECRET_TOOL_STORE_INTEROP_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
        }
        S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir)
    }
}
