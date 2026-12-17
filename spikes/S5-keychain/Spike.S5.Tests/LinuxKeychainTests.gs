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
    public async func Linux_UnsetAndUnreachableDbus_AllFourActionsReturnUnavailableAndWriteNoFiles_JitAndNativeAot() Task {
        let binaries = await fixture.EnsureBuiltAsync()

        for useAot in []bool{false, true} {
            using let dataDir = TestTempDirectory("s5-linux-unavail-data")

            // 1. All 4 actions (probe, put, get, delete) with DBUS_SESSION_BUS_ADDRESS unset
            await AssertAllFourActionsUnavailableAsync(
                binaries,
                useAot,
                dataDir.Path,
                nil,
                nil,
                nil,
                nil,
                nil
            )
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)

            // 2. All 4 actions (probe, put, get, delete) with an unreachable D-Bus socket path
            let missingSocket = "unix:path=${dataDir.Path}/missing-bus.sock"
            await AssertAllFourActionsUnavailableAsync(
                binaries,
                useAot,
                dataDir.Path,
                missingSocket,
                nil,
                nil,
                nil,
                nil
            )
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
        }
    }

    @OsFact(TestOs.Linux, "Linux libsecret file-backed fallback rejection check runs only on Linux.")
    public async func Linux_UnreachableDbusWithFileFallbackEnvOverrides_StaysUnavailableAndCreatesZeroFiles_JitAndNativeAot() Task {
        let binaries = await fixture.EnsureBuiltAsync()

        for useAot in []bool{false, true} {
            using let dataDir = TestTempDirectory("s5-linux-filefb-data")
            using let xdgDataHome = TestTempDirectory("s5-linux-filefb-xdg")
            using let fileBackendDir = TestTempDirectory("s5-linux-filefb-dir")

            let missingSocket = "unix:path=${dataDir.Path}/missing-bus.sock"
            let fileTestPath = Path.Combine(fileBackendDir.Path, "fallback.keyring")

            // Case A: unreachable D-Bus + XDG_DATA_HOME set (no SECRET_FILE_TEST_PATH) -> all 4 actions stay unavailable, 0 files/dirs created
            await AssertAllFourActionsUnavailableAsync(
                binaries,
                useAot,
                dataDir.Path,
                missingSocket,
                xdgDataHome.Path,
                nil,
                nil,
                nil
            )
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(xdgDataHome.Path)

            // Case B: unreachable D-Bus + SECRET_FILE_TEST_PATH + XDG_DATA_HOME -> rejected as unavailable, 0 files/dirs created
            await AssertAllFourActionsUnavailableAsync(
                binaries,
                useAot,
                dataDir.Path,
                missingSocket,
                xdgDataHome.Path,
                fileTestPath,
                nil,
                nil
            )
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(xdgDataHome.Path)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(fileBackendDir.Path)

            // Case C: unreachable D-Bus + SECRET_BACKEND=file + SECRET_FILE_TEST_PATH + SECRET_FILE_TEST_PASSWORD + XDG_DATA_HOME
            await AssertAllFourActionsUnavailableAsync(
                binaries,
                useAot,
                dataDir.Path,
                missingSocket,
                xdgDataHome.Path,
                fileTestPath,
                "fallback-test-password",
                "file"
            )
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(xdgDataHome.Path)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(fileBackendDir.Path)
        }
    }

    @OsFact(TestOs.Linux, "Linux libsecret round-trip requires Linux with D-Bus and Secret Service daemon.")
    public async func Linux_IsolatedDbusGnomeKeyring_RoundTripInteropSandboxRefusalAndLockedDelete_JitAndNativeAot() Task {
        let dbusRunSession = S5TestSecrets.FindOnPath("dbus-run-session")
        let gnomeKeyring = S5TestSecrets.FindOnPath("gnome-keyring-daemon")
        let gdbus = S5TestSecrets.FindOnPath("gdbus")
        let requireSecretTool = Environment.GetEnvironmentVariable("GALAXY_S5_REQUIRE_SECRET_TOOL") == "1"

        // Never silently skip/pass when required Linux keyring daemon tools are absent.
        Assert.True(
            dbusRunSession != nil && gnomeKeyring != nil && gdbus != nil,
            "Linux Secret Service round-trip requires 'dbus-run-session', 'gnome-keyring-daemon' and 'gdbus' on PATH. " +
            "Install dbus-x11/dbus, gnome-keyring and libglib2.0-bin/glib."
        )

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

        let options = ChildProcessOptions(dbusRunSession!!)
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
        Assert.Contains("SANDBOX_NO_FALLBACK_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("LOCKED_DELETE_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("LINUX_S5_ALL_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
        if secretTool != nil {
            Assert.Contains("SECRET_TOOL_LOOKUP_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
            Assert.Contains("SECRET_TOOL_STORE_INTEROP_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
        }
        S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir)
    }

    private async func AssertAllFourActionsUnavailableAsync(
        binaries BuiltKeychainBinaries,
        useAot bool,
        dataDir string,
        dbusAddress string?,
        xdgDataHome string?,
        secretFileTestPath string?,
        secretFileTestPassword string?,
        secretBackend string?
    ) Task {
        let actionArgSets = [][]string{
            []string{"--mode", "os-keychain", "--data-dir", dataDir, "--action", "probe"},
            []string{
                "--mode", "os-keychain", "--data-dir", dataDir, "--action", "put",
                "--service", "s5.no-fallback", "--account", "user", "--secret", "must-never-touch-disk"
            },
            []string{
                "--mode", "os-keychain", "--data-dir", dataDir, "--action", "get",
                "--service", "s5.no-fallback", "--account", "user"
            },
            []string{
                "--mode", "os-keychain", "--data-dir", dataDir, "--action", "delete",
                "--service", "s5.no-fallback", "--account", "user"
            }
        }

        for argSet in actionArgSets {
            let opts = fixture.CreateInvocationOptions(binaries, useAot, argSet, nil)
            opts.EnvironmentVariables["DBUS_SESSION_BUS_ADDRESS"] = dbusAddress
            if xdgDataHome != nil {
                opts.EnvironmentVariables["XDG_DATA_HOME"] = xdgDataHome
            }
            opts.EnvironmentVariables["SECRET_FILE_TEST_PATH"] = secretFileTestPath
            opts.EnvironmentVariables["SECRET_FILE_TEST_PASSWORD"] = secretFileTestPassword
            opts.EnvironmentVariables["SECRET_BACKEND"] = secretBackend

            let res = await ChildProcessRunner.RunAsync(opts)
            Assert.True(
                res.ExitCode == 3,
                "Expected exit code 3 (unavailable) for '${string.Join(" ", argSet)}' (aot=$useAot), " +
                "got ${res.ExitCode}.\nSTDOUT: ${res.StdoutUtf8}\nSTDERR: ${res.StderrUtf8}"
            )
            Assert.Contains("STATUS=unavailable", res.StderrUtf8, StringComparison.Ordinal)
        }
    }
}
