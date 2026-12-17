package Galaxy.Spikes.S5.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text
import System.Threading.Tasks
import Xunit

@Collection("SpikeS5Keychain")
public class MacOsKeychainTests {
    private let fixture KeychainBinaryFixture

    public init(fixture KeychainBinaryFixture) {
        this.fixture = fixture
    }

    @OsFact(TestOs.MacOS, "macOS empty-HOME unavailable no-fallback check runs only on macOS.")
    public async func MacOs_EmptyHomeDirectory_ExitsNonZeroReportsUnavailableAndWritesNoFallbackFiles_JitAndNativeAot() Task {
        let binaries = await fixture.EnsureBuiltAsync()

        for useAot in []bool{false, true} {
            using let emptyHome = TestTempDirectory("s5-macos-empty-home")
            using let dataDir = TestTempDirectory("s5-macos-unavail-data")

            let probeOpts = fixture.CreateInvocationOptions(
                binaries,
                useAot,
                []string{"--mode", "os-keychain", "--data-dir", dataDir.Path, "--action", "probe"},
                nil
            )
            probeOpts.EnvironmentVariables["HOME"] = emptyHome.Path

            let probeRes = await ChildProcessRunner.RunAsync(probeOpts)
            Assert.NotEqual(0, probeRes.ExitCode)
            Assert.Equal(3, probeRes.ExitCode)
            Assert.Contains("STATUS=unavailable", probeRes.StderrUtf8, StringComparison.Ordinal)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(emptyHome.Path)

            let putOpts = fixture.CreateInvocationOptions(
                binaries,
                useAot,
                []string{
                    "--mode", "os-keychain",
                    "--data-dir", dataDir.Path,
                    "--action", "put",
                    "--service", "galaxy.s5.macos.unavail",
                    "--account", "acct",
                    "--secret", "must-not-write"
                },
                nil
            )
            putOpts.EnvironmentVariables["HOME"] = emptyHome.Path

            let putRes = await ChildProcessRunner.RunAsync(putOpts)
            Assert.NotEqual(0, putRes.ExitCode)
            Assert.Equal(3, putRes.ExitCode)
            Assert.Contains("STATUS=unavailable", putRes.StderrUtf8, StringComparison.Ordinal)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
            S5TestSecrets.AssertDirectoryCompletelyEmpty(emptyHome.Path)
        }
    }

    @OsFact(TestOs.MacOS, "macOS Security.framework keychain round-trip runs only on macOS.")
    public async func MacOs_TemporaryUnlockedKeychain_RoundTrip_JitAndNativeAot() Task {
        let binaries = await fixture.EnsureBuiltAsync()
        let fourKiB = S5TestSecrets.BuildFourKiBSecret()

        using let sandbox = TestTempDirectory("s5-macos-kc")
        let dataDir = sandbox.ChildPath("app-data-dir")
        let _ = Directory.CreateDirectory(dataDir)

        let asciiFile = sandbox.ChildPath("secret-ascii.txt")
        let utf8File = sandbox.ChildPath("secret-utf8.txt")
        let fourKFile = sandbox.ChildPath("secret-4k.txt")
        let utf8NoBom = UTF8Encoding(false)
        File.WriteAllText(asciiFile, S5TestSecrets.AsciiSecret, utf8NoBom)
        File.WriteAllText(utf8File, S5TestSecrets.Utf8Secret, utf8NoBom)
        File.WriteAllText(fourKFile, fourKiB, utf8NoBom)

        let kcPath = sandbox.ChildPath("s5-test.keychain-db")
        let scriptPath = Path.Combine(
            fixture.RepoRoot,
            "spikes",
            "S5-keychain",
            "Spike.S5.Tests",
            "scripts",
            "macos-keychain-roundtrip.sh"
        )
        Assert.True(File.Exists(scriptPath), "Expected helper script at '$scriptPath'.")

        let options = ChildProcessOptions("bash")
        options.WorkingDirectory = fixture.RepoRoot
        options.Timeout = TimeSpan.FromSeconds(60)
        options.EnvironmentVariables["S5_KC_PATH"] = kcPath
        options.EnvironmentVariables["S5_DOTNET"] = RepoPaths.ResolveDotnetPath()
        options.EnvironmentVariables["S5_JIT_DLL"] = binaries.JitDllPath
        options.EnvironmentVariables["S5_AOT_EXE"] = binaries.NativeAotExePath
        options.EnvironmentVariables["S5_DATA_DIR"] = dataDir
        options.EnvironmentVariables["S5_SANDBOX"] = sandbox.Path
        options.EnvironmentVariables["S5_ASCII_FILE"] = asciiFile
        options.EnvironmentVariables["S5_UTF8_FILE"] = utf8File
        options.EnvironmentVariables["S5_4K_FILE"] = fourKFile
        options.Arguments.Add(scriptPath)

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(result.ExitCode == 0, "macOS Security keychain round-trip failed (exit=${result.ExitCode}):\n$combined")
        Assert.Contains("MACOS_S5_ALL_OK=true", result.StdoutUtf8, StringComparison.Ordinal)
        S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir)
    }
}
