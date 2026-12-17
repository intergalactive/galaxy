package Galaxy.Spikes.S5.Tests

import Galaxy.Testing.Common
import System
import System.Text
import System.Threading.Tasks
import Xunit

@Collection("SpikeS5Keychain")
public class WindowsKeychainTests {
    private let fixture KeychainBinaryFixture

    public init(fixture KeychainBinaryFixture) {
        this.fixture = fixture
    }

    @OsFact(TestOs.Windows, "Case-only target differences require native Credential Manager.")
    public async func Windows_CaseDistinctServiceAndAccount_AreIndependent_JitAndNativeAot() Task {
        let binaries = await fixture.EnsureBuiltAsync()
        for useAot in []bool{false, true} {
            using let dataDir = TestTempDirectory("s5-win-case")
            let token = Guid.NewGuid().ToString("N")
            let targets = [](string, string, string){
                ("svc.$token", "alice", "lowercase"),
                ("svc.$token", "Alice", "different-account"),
                ("Svc.$token", "alice", "different-service")
            }
            try {
                for (service, account, secret) in targets {
                    let put = await RunActionAsync(binaries, useAot, dataDir.Path, "put", service, account, secret)
                    Assert.True(put.ExitCode == 0, put.StderrUtf8)
                }
                // Each remaining target must retain its own value after deletion of the preceding target.
                for (service, account, secret) in targets {
                    let read = await RunActionAsync(binaries, useAot, dataDir.Path, "get", service, account, nil)
                    Assert.True(read.ExitCode == 0, read.StderrUtf8)
                    Assert.Equal(secret, read.StdoutUtf8)
                    let deleted = await RunActionAsync(binaries, useAot, dataDir.Path, "delete", service, account, nil)
                    Assert.True(deleted.ExitCode == 0, deleted.StderrUtf8)
                    let miss = await RunActionAsync(binaries, useAot, dataDir.Path, "get", service, account, nil)
                    Assert.Equal(6, miss.ExitCode)
                }
            } finally {
                for target in targets {
                    let _ = await RunActionAsync(binaries, useAot, dataDir.Path, "delete", target.Item1, target.Item2, nil)
                }
            }
            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
        }
    }

    private func RunActionAsync(
        binaries BuiltKeychainBinaries,
        useAot bool,
        dataDir string,
        action string,
        service string,
        account string,
        secret string?
    ) Task[ChildProcessResult] {
        let options = fixture.CreateInvocationOptions(
            binaries,
            useAot,
            []string{"--mode", "os-keychain", "--data-dir", dataDir, "--action", action, "--service", service, "--account", account},
            secret
        )
        if secret != nil {
            options.Arguments.Add("--secret-stdin")
        }
        return ChildProcessRunner.RunAsync(options)
    }

    @OsFact(TestOs.Windows, "Windows Credential Manager round-trip and 2560-byte blob-limit test runs only on Windows.")
    public async func Windows_CredentialManager_RoundTripAnd4KiBBlobLimit_JitAndNativeAot() Task {
        let binaries = await fixture.EnsureBuiltAsync()
        let fourKiB = S5TestSecrets.BuildFourKiBSecret()

        for useAot in []bool{false, true} {
            let modeLabel = if useAot { "aot" } else { "jit" }
            let runToken = Guid.NewGuid().ToString("N")
            using let dataDir = TestTempDirectory("s5-win-data-$modeLabel")

            // 1. Probe
            let probeRes = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{"--mode", "os-keychain", "--data-dir", dataDir.Path, "--action", "probe"},
                    nil
                )
            )
            Assert.True(probeRes.ExitCode == 0, "Windows probe ($modeLabel) failed:\n${probeRes.StdoutUtf8}\n${probeRes.StderrUtf8}")
            Assert.Contains("STATUS=available", probeRes.StdoutUtf8, StringComparison.Ordinal)

            // 2. ASCII + non-ASCII UTF-8 round-trip, overwrite, and delete -> miss
            await VerifySingleRoundTripAsync(binaries, useAot, dataDir.Path, "galaxy.s5.$modeLabel.ascii.$runToken", "acct-ascii", S5TestSecrets.AsciiSecret)
            await VerifySingleRoundTripAsync(binaries, useAot, dataDir.Path, "galaxy.s5.$modeLabel.utf8.$runToken", "acct-utf8", S5TestSecrets.Utf8Secret)

            // 3. Exact 2560-byte UTF-16LE max boundary (1280 ASCII chars = 2560 bytes) succeeds
            let maxBoundarySecret = String('K', 1280)
            await VerifySingleRoundTripAsync(binaries, useAot, dataDir.Path, "galaxy.s5.$modeLabel.max2560.$runToken", "acct-max", maxBoundarySecret)

            // 4. 4 KiB secret (8192 bytes UTF-16LE) exceeds WinCred's 2560-byte CRED_MAX_CREDENTIAL_BLOB_SIZE
            //    and surfaces secret_too_large (Win32 160, 87, or 1783) cleanly without writing fallback files.
            let largeService = "galaxy.s5.$modeLabel.4k.$runToken"
            let largeAccount = "acct-4k"
            try {
                let putLargeRes = await ChildProcessRunner.RunAsync(
                    fixture.CreateInvocationOptions(
                        binaries,
                        useAot,
                        []string{
                            "--mode", "os-keychain",
                            "--data-dir", dataDir.Path,
                            "--action", "put",
                            "--service", largeService,
                            "--account", largeAccount,
                            "--secret-stdin"
                        },
                        fourKiB
                    )
                )
                Assert.True(
                    putLargeRes.ExitCode == 5,
                    "Expected exit code 5 (secret_too_large) for 4 KiB WinCred put ($modeLabel), got ${putLargeRes.ExitCode}.\n" +
                    "STDOUT:\n${putLargeRes.StdoutUtf8}\nSTDERR:\n${putLargeRes.StderrUtf8}"
                )
                Assert.Contains("STATUS=secret_too_large", putLargeRes.StderrUtf8, StringComparison.Ordinal)
                Assert.Contains("2560", putLargeRes.StderrUtf8, StringComparison.Ordinal)
                let hasExpectedCode =
                    (putLargeRes.StderrUtf8.Contains("CODE=160", StringComparison.Ordinal) &&
                     putLargeRes.StderrUtf8.Contains("ERROR_BAD_ARGUMENTS", StringComparison.Ordinal)) ||
                    (putLargeRes.StderrUtf8.Contains("CODE=87", StringComparison.Ordinal) &&
                     putLargeRes.StderrUtf8.Contains("ERROR_INVALID_PARAMETER", StringComparison.Ordinal)) ||
                    (putLargeRes.StderrUtf8.Contains("CODE=1783", StringComparison.Ordinal) &&
                     putLargeRes.StderrUtf8.Contains("RPC_X_BAD_STUB_DATA", StringComparison.Ordinal))
                Assert.True(
                    hasExpectedCode,
                    "Expected Windows CredMan oversized-blob Win32 error code (160/87/1783) in stderr ($modeLabel):\n${putLargeRes.StderrUtf8}"
                )
            } finally {
                let _ = await ChildProcessRunner.RunAsync(
                    fixture.CreateInvocationOptions(
                        binaries,
                        useAot,
                        []string{
                            "--mode", "os-keychain",
                            "--data-dir", dataDir.Path,
                            "--action", "delete",
                            "--service", largeService,
                            "--account", largeAccount
                        },
                        nil
                    )
                )
            }

            S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
        }
    }

    private async func VerifySingleRoundTripAsync(
        binaries BuiltKeychainBinaries,
        useAot bool,
        dataDir string,
        service string,
        account string,
        secret string
    ) Task {
        try {
            let putRes = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{
                        "--mode", "os-keychain",
                        "--data-dir", dataDir,
                        "--action", "put",
                        "--service", service,
                        "--account", account,
                        "--secret-stdin"
                    },
                    secret
                )
            )
            Assert.True(putRes.ExitCode == 0, "WinCred put failed:\n${putRes.StdoutUtf8}\n${putRes.StderrUtf8}")
            Assert.Contains("STATUS=ok", putRes.StdoutUtf8, StringComparison.Ordinal)

            let getRes = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{
                        "--mode", "os-keychain",
                        "--data-dir", dataDir,
                        "--action", "get",
                        "--service", service,
                        "--account", account
                    },
                    nil
                )
            )
            Assert.True(getRes.ExitCode == 0, "WinCred get failed:\n${getRes.StderrUtf8}")
            Assert.Equal(secret, getRes.StdoutUtf8)

            // Overwrite existing credential and confirm updated value
            let updated = "updated-$account"
            let overwriteRes = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{
                        "--mode", "os-keychain",
                        "--data-dir", dataDir,
                        "--action", "put",
                        "--service", service,
                        "--account", account,
                        "--secret-stdin"
                    },
                    updated
                )
            )
            Assert.True(overwriteRes.ExitCode == 0, "WinCred overwrite failed:\n${overwriteRes.StderrUtf8}")

            let getUpdatedRes = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{
                        "--mode", "os-keychain",
                        "--data-dir", dataDir,
                        "--action", "get",
                        "--service", service,
                        "--account", account
                    },
                    nil
                )
            )
            Assert.True(getUpdatedRes.ExitCode == 0)
            Assert.Equal(updated, getUpdatedRes.StdoutUtf8)

            // Delete -> subsequent get is a miss
            let delRes = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{
                        "--mode", "os-keychain",
                        "--data-dir", dataDir,
                        "--action", "delete",
                        "--service", service,
                        "--account", account
                    },
                    nil
                )
            )
            Assert.True(delRes.ExitCode == 0, "WinCred delete failed:\n${delRes.StderrUtf8}")
            Assert.Contains("STATUS=deleted", delRes.StdoutUtf8, StringComparison.Ordinal)

            let missRes = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{
                        "--mode", "os-keychain",
                        "--data-dir", dataDir,
                        "--action", "get",
                        "--service", service,
                        "--account", account
                    },
                    nil
                )
            )
            Assert.Equal(6, missRes.ExitCode)
            Assert.Contains("STATUS=not_found", missRes.StderrUtf8, StringComparison.Ordinal)
        } finally {
            let _ = await ChildProcessRunner.RunAsync(
                fixture.CreateInvocationOptions(
                    binaries,
                    useAot,
                    []string{
                        "--mode", "os-keychain",
                        "--data-dir", dataDir,
                        "--action", "delete",
                        "--service", service,
                        "--account", account
                    },
                    nil
                )
            )
        }
    }
}
