package Galaxy.Spikes.S5.Tests

import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public data class BuiltKeychainBinaries(
    JitDllPath string,
    NativeAotExePath string,
    AotPublishOutput string
)

public class KeychainBinaryFixture : IDisposable {
    private let buildLock SemaphoreSlim = SemaphoreSlim(1, 1)
    private var tempDir TestTempDirectory? = nil
    private var cached BuiltKeychainBinaries? = nil
    private var debugHookDll string? = nil

    public prop RepoRoot string -> RepoPaths.FindRepoRoot()
    public prop SpikeProjectPath string ->
        Path.Combine(RepoRoot, "spikes", "S5-keychain", "Spike.S5.Keychain", "Spike.S5.Keychain.gsproj")

    public async func EnsureBuiltAsync() Task[BuiltKeychainBinaries] {
        if let existing = cached {
            return existing
        }
        await buildLock.WaitAsync()
        try {
            if let existing = cached {
                return existing
            }
            let work = tempDir ?? TestTempDirectory("spike-s5-bins")
            tempDir = work

            let rid = RepoPaths.GetCurrentPortableRid()
            let jitArtifacts = work.ChildPath("jit-artifacts")
            let jitOut = work.ChildPath("jit-out")
            let aotArtifacts = work.ChildPath("aot-artifacts")
            let aotOut = work.ChildPath("aot-out")

            // 1. Build Release JIT binary
            let jitOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            jitOptions.WorkingDirectory = RepoRoot
            jitOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
            jitOptions.Timeout = TimeSpan.FromMinutes(3)
            jitOptions.Arguments.Add("build")
            jitOptions.Arguments.Add(SpikeProjectPath)
            jitOptions.Arguments.Add("-c")
            jitOptions.Arguments.Add("Release")
            jitOptions.Arguments.Add("-nr:false")
            jitOptions.Arguments.Add("-p:UseArtifactsOutput=true")
            jitOptions.Arguments.Add("-p:ArtifactsPath=$jitArtifacts")
            jitOptions.Arguments.Add("-o")
            jitOptions.Arguments.Add(jitOut)
            jitOptions.Arguments.Add("--nologo")

            let jitResult = await ChildProcessRunner.RunAsync(jitOptions)
            let jitCombined = jitResult.StdoutUtf8 + "\n" + jitResult.StderrUtf8
            Assert.True(jitResult.ExitCode == 0, "JIT build of Spike.S5.Keychain failed:\n$jitCombined")

            let jitDll = Path.Combine(jitOut, "Spike.S5.Keychain.dll")
            Assert.True(File.Exists(jitDll), "Expected JIT assembly at '$jitDll'.")

            // 2. Publish NativeAOT (PublishAot=true) binary with 0 IL2xxx/IL3xxx warnings
            let aotOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            aotOptions.WorkingDirectory = RepoRoot
            aotOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
            aotOptions.Timeout = TimeSpan.FromMinutes(5)
            aotOptions.Arguments.Add("publish")
            aotOptions.Arguments.Add(SpikeProjectPath)
            aotOptions.Arguments.Add("-c")
            aotOptions.Arguments.Add("Release")
            aotOptions.Arguments.Add("-r")
            aotOptions.Arguments.Add(rid)
            aotOptions.Arguments.Add("-nr:false")
            aotOptions.Arguments.Add("-p:PublishAot=true")
            aotOptions.Arguments.Add("-p:UseArtifactsOutput=true")
            aotOptions.Arguments.Add("-p:ArtifactsPath=$aotArtifacts")
            aotOptions.Arguments.Add("-o")
            aotOptions.Arguments.Add(aotOut)
            aotOptions.Arguments.Add("--nologo")

            let aotResult = await ChildProcessRunner.RunAsync(aotOptions)
            let aotCombined = aotResult.StdoutUtf8 + "\n" + aotResult.StderrUtf8
            Assert.True(aotResult.ExitCode == 0, "NativeAOT publish of Spike.S5.Keychain failed:\n$aotCombined")
            Assert.DoesNotContain("warning IL2", aotCombined, StringComparison.OrdinalIgnoreCase)
            Assert.DoesNotContain("warning IL3", aotCombined, StringComparison.OrdinalIgnoreCase)

            let exeName = if OperatingSystem.IsWindows() { "Spike.S5.Keychain.exe" } else { "Spike.S5.Keychain" }
            let aotExe = Path.Combine(aotOut, exeName)
            Assert.True(File.Exists(aotExe), "Expected NativeAOT executable at '$aotExe'.")

            let built = BuiltKeychainBinaries(jitDll, aotExe, aotCombined)
            cached = built
            return built
        } finally {
            let _ = buildLock.Release()
        }
    }

    public async func EnsureDebugTestHooksDllAsync() Task[string] {
        if let existing = debugHookDll {
            return existing
        }
        await buildLock.WaitAsync()
        try {
            if let existing = debugHookDll {
                return existing
            }
            let work = tempDir ?? TestTempDirectory("spike-s5-bins")
            tempDir = work

            let hookArtifacts = work.ChildPath("debug-hooks-artifacts")
            let hookOut = work.ChildPath("debug-hooks-out")

            let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            options.WorkingDirectory = RepoRoot
            options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
            options.Timeout = TimeSpan.FromMinutes(3)
            options.Arguments.Add("build")
            options.Arguments.Add(SpikeProjectPath)
            options.Arguments.Add("-c")
            options.Arguments.Add("Debug")
            options.Arguments.Add("-nr:false")
            options.Arguments.Add("-p:GalaxyTestHooks=true")
            options.Arguments.Add("-p:UseArtifactsOutput=true")
            options.Arguments.Add("-p:ArtifactsPath=$hookArtifacts")
            options.Arguments.Add("-o")
            options.Arguments.Add(hookOut)
            options.Arguments.Add("--nologo")

            let result = await ChildProcessRunner.RunAsync(options)
            let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
            Assert.True(result.ExitCode == 0, "Debug GalaxyTestHooks build failed:\n$combined")

            let dll = Path.Combine(hookOut, "Spike.S5.Keychain.dll")
            Assert.True(File.Exists(dll), "Expected Debug hooks DLL at '$dll'.")
            debugHookDll = dll
            return dll
        } finally {
            let _ = buildLock.Release()
        }
    }

    public func CreateInvocationOptions(
        binaries BuiltKeychainBinaries,
        useNativeAot bool,
        arguments []string,
        stdinSecret string?
    ) ChildProcessOptions {
        let options = if useNativeAot {
            ChildProcessOptions(binaries.NativeAotExePath)
        } else {
            let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            opts.Arguments.Add(binaries.JitDllPath)
            opts
        }
        options.WorkingDirectory = RepoRoot
        options.Timeout = TimeSpan.FromSeconds(30)
        for arg in arguments {
            options.Arguments.Add(arg)
        }
        if let secret = stdinSecret {
            options.StdinBytes = Encoding.UTF8.GetBytes(secret)
        }
        return options
    }

    public func Dispose() {
        tempDir?.Dispose()
        buildLock.Dispose()
    }
}

@CollectionDefinition("SpikeS5Keychain")
public class KeychainTestCollection : ICollectionFixture[KeychainBinaryFixture] { }

internal shared class S5TestSecrets {
    public const AsciiSecret string = "galaxy-s5-ascii-secret-0123456789-!@#%^&*()_+-="
    public const Utf8Secret string = "héllo-世界-🚀-clave-🔑-привет-π≈3.14159"

    public func BuildFourKiBSecret() string {
        let sb = StringBuilder(4096)
        let pattern = "S5-4KiB-Secret-Block-0123456789ABCDEF-"
        while sb.Length < 4096 {
            let remaining = 4096 - sb.Length
            if remaining >= pattern.Length {
                let _ = sb.Append(pattern)
            } else {
                let _ = sb.Append(pattern, 0, remaining)
            }
        }
        let result = sb.ToString()
        Assert.Equal(4096, Encoding.UTF8.GetByteCount(result))
        return result
    }

    public func AssertDirectoryCompletelyEmpty(dirPath string) {
        Assert.True(Directory.Exists(dirPath), "Expected directory '$dirPath' to exist.")
        let entries = Directory.GetFileSystemEntries(dirPath, "*", SearchOption.AllDirectories)
        Assert.True(
            entries.Length == 0,
            "Expected no fallback files in '$dirPath', found ${entries.Length}: ${string.Join(", ", entries)}"
        )
    }

    public func FindOnPath(executableName string) string? {
        let pathEnv = Environment.GetEnvironmentVariable("PATH")
        if pathEnv == nil || string.IsNullOrWhiteSpace(pathEnv) {
            return nil
        }
        for rawDir in pathEnv.Split(Path.PathSeparator) {
            let dir = rawDir.Trim()
            if dir.Length == 0 {
                continue
            }
            let candidate = Path.Combine(dir, executableName)
            if File.Exists(candidate) {
                return candidate
            }
        }
        return nil
    }
}
