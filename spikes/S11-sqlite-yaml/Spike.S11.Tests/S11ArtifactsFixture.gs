package Spike.S11.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Security.Cryptography
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public enum S11RuntimeMode {
    Jit,
    NativeAot
}

public data class S11ExeInvocation(
    FileName string,
    Arguments []string
)

@CollectionDefinition("Spike.S11.SqliteYaml")
public class S11ArtifactCollection : ICollectionFixture[S11ArtifactsFixture] { }

public class S11ArtifactsFixture : IAsyncLifetime {
    private let tempDir TestTempDirectory = TestTempDirectory("spike-s11-artifacts")
    private let ilWarningRegex Regex = Regex("\\bIL[23][0-9]{3}\\b", RegexOptions.CultureInvariant)

    public prop RepoRoot string
    public prop InputsRoot string
    public prop GoldensRoot string
    public prop CurrentRid string
    public prop JitReleaseDll string
    public prop JitDebugHooksDll string
    public prop AotReleaseExe string
    public prop AotDebugHooksExe string
    public prop AotBinarySizeBytes int64
    public prop NativeSqliteLibrarySizeBytes int64

    public init() {
        RepoRoot = ""
        InputsRoot = ""
        GoldensRoot = ""
        CurrentRid = ""
        JitReleaseDll = ""
        JitDebugHooksDll = ""
        AotReleaseExe = ""
        AotDebugHooksExe = ""
        AotBinarySizeBytes = 0L
        NativeSqliteLibrarySizeBytes = 0L
    }

    public async func InitializeAsync() Task {
        RepoRoot = RepoPaths.FindRepoRoot()
        InputsRoot = Path.Combine(RepoRoot, "spikes", "S11-sqlite-yaml", "inputs")
        GoldensRoot = Path.Combine(RepoRoot, "spikes", "S11-sqlite-yaml", "goldens")
        CurrentRid = RepoPaths.GetCurrentPortableRid()

        let spikeProj = Path.Combine(
            RepoRoot,
            "spikes",
            "S11-sqlite-yaml",
            "Spike.S11.SqliteYaml",
            "Spike.S11.SqliteYaml.gsproj"
        )

        JitReleaseDll = await BuildJitAsync(spikeProj, tempDir.ChildPath("jit-release"), "Release", false)
        JitDebugHooksDll = await BuildJitAsync(spikeProj, tempDir.ChildPath("jit-debug-hooks"), "Debug", true)
        AotReleaseExe = await PublishNativeAotAsync(spikeProj, tempDir.ChildPath("aot-release"), "Release", false)
        AotDebugHooksExe = await PublishNativeAotAsync(spikeProj, tempDir.ChildPath("aot-debug-hooks"), "Debug", true)

        AotBinarySizeBytes = FileInfo(AotReleaseExe).Length
        let nativeLibName = if OperatingSystem.IsWindows() {
            "e_sqlite3.dll"
        } else if OperatingSystem.IsMacOS() {
            "libe_sqlite3.dylib"
        } else {
            "libe_sqlite3.so"
        }
        let aotOutDir = Path.GetDirectoryName(AotReleaseExe) ?? ""
        let nativeLibPath = Path.Combine(aotOutDir, nativeLibName)
        Assert.True(File.Exists(nativeLibPath), "Expected bundled native SQLite library at '$nativeLibPath'.")
        NativeSqliteLibrarySizeBytes = FileInfo(nativeLibPath).Length
    }

    public func DisposeAsync() Task {
        tempDir.Dispose()
        return Task.CompletedTask
    }

    public func GetReleaseInvocation(mode S11RuntimeMode) S11ExeInvocation {
        if mode == S11RuntimeMode.Jit {
            return S11ExeInvocation(RepoPaths.ResolveDotnetPath(), []string{JitReleaseDll})
        }
        return S11ExeInvocation(AotReleaseExe, Array.Empty[string]())
    }

    public func GetClockHookInvocation(mode S11RuntimeMode) S11ExeInvocation {
        if mode == S11RuntimeMode.Jit {
            return S11ExeInvocation(RepoPaths.ResolveDotnetPath(), []string{JitDebugHooksDll})
        }
        return S11ExeInvocation(AotDebugHooksExe, Array.Empty[string]())
    }

    public func InputPath(category string, fileName string) string {
        return Path.Combine(InputsRoot, category, fileName)
    }

    public func ExpectedGoldenPath(category string, fileName string) string {
        if !fileName.EndsWith(".expected.json", StringComparison.Ordinal) {
            throw ArgumentException("Golden output file name must end with '.expected.json': '$fileName'.", "fileName")
        }
        return Path.Combine(GoldensRoot, category, fileName)
    }

    private async func BuildJitAsync(
        projectPath string,
        artifactsDir string,
        configuration string,
        enableClockHooks bool
    ) Task[string] {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = RepoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("build")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-c")
        options.Arguments.Add(configuration)
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")
        if enableClockHooks {
            options.Arguments.Add("-p:GalaxyTestHooks=true")
        }

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(
            result.ExitCode == 0,
            "JIT build ($configuration, hooks=$enableClockHooks) failed (exit ${result.ExitCode}):\n$combined"
        )
        AssertNoIlWarnings(combined, "JIT build ($configuration, hooks=$enableClockHooks)")

        let matches = Directory.GetFiles(
            Path.Combine(artifactsDir, "bin", "Spike.S11.SqliteYaml"),
            "Spike.S11.SqliteYaml.dll",
            SearchOption.AllDirectories
        )
        Assert.True(matches.Length > 0, "Could not locate built Spike.S11.SqliteYaml.dll under '$artifactsDir'.")
        return matches[0]
    }

    private async func PublishNativeAotAsync(
        projectPath string,
        artifactsDir string,
        configuration string,
        enableClockHooks bool
    ) Task[string] {
        // On the S7 workflow, exercise the composed Release publish instead of publishing twice.
        let evidenceDir = if configuration == "Release" && !enableClockHooks {
            Environment.GetEnvironmentVariable("S11_RELEASE_AOT_EVIDENCE")
        } else { nil }
        let outDir = if evidenceDir != nil {
            Directory.CreateDirectory(evidenceDir)
            let publishDir = Path.Combine(evidenceDir, "aot")
            Assert.False(Directory.Exists(publishDir) || File.Exists(Path.Combine(evidenceDir, "aot-manifest.json")),
                "S7 NativeAOT handoff requires a fresh publish directory.")
            publishDir
        } else {
            Path.Combine(artifactsDir, "out")
        }
        let projectToPublish = if evidenceDir == nil { projectPath } else {
            Path.Combine(RepoRoot, "spikes", "S7-build-form", "Spike.S7.Combined", "Spike.S7.Combined.gsproj")
        }
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = RepoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("publish")
        options.Arguments.Add(projectToPublish)
        options.Arguments.Add("-c")
        options.Arguments.Add(configuration)
        options.Arguments.Add("-r")
        options.Arguments.Add(CurrentRid)
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-p:PublishAot=true")
        options.Arguments.Add("-p:TrimMode=full")
        options.Arguments.Add("-p:GalaxyBuildRid=$CurrentRid")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")
        options.Arguments.Add("-o")
        options.Arguments.Add(outDir)
        if let evidence = evidenceDir {
            options.Arguments.Add("-p:S9NativeArtifactsPath=${Path.Combine(evidence, "s9-native")}")
        }
        if enableClockHooks {
            options.Arguments.Add("-p:GalaxyTestHooks=true")
        }

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        if let evidence = evidenceDir {
            File.WriteAllText(Path.Combine(evidence, "aot-publish.log"), combined)
        }
        Assert.True(
            result.ExitCode == 0,
            "NativeAOT publish ($configuration, TrimMode=full, rid=$CurrentRid, hooks=$enableClockHooks) failed (exit ${result.ExitCode}):\n$combined"
        )
        AssertNoIlWarnings(combined, "NativeAOT publish ($configuration, TrimMode=full, rid=$CurrentRid, hooks=$enableClockHooks)")

        let assemblyName = if evidenceDir == nil { "Spike.S11.SqliteYaml" } else { "Spike.S7.Combined" }
        let exeName = if OperatingSystem.IsWindows() { assemblyName + ".exe" } else { assemblyName }
        let exePath = Path.Combine(outDir, exeName)
        Assert.True(File.Exists(exePath), "Expected NativeAOT executable at '$exePath'.")
        if let evidence = evidenceDir {
            await WriteAotManifestAsync(evidence, exePath)
        }
        return exePath
    }

    private async func WriteAotManifestAsync(evidenceDir string, executable string) Task {
        var commit = Environment.GetEnvironmentVariable("GITHUB_SHA")
        if string.IsNullOrWhiteSpace(commit) {
            let git = ChildProcessOptions("git")
            git.WorkingDirectory = RepoRoot
            git.Arguments.Add("rev-parse")
            git.Arguments.Add("HEAD")
            let result = await ChildProcessRunner.RunAsync(git)
            Assert.True(result.ExitCode == 0, "Could not resolve the commit for the S7 NativeAOT publish: ${result.StderrUtf8}")
            commit = result.StdoutUtf8.Trim()
        }
        Assert.False(string.IsNullOrWhiteSpace(commit), "Expected a commit for the S7 NativeAOT publish.")
        let pending = Path.Combine(evidenceDir, "aot-manifest.pending")
        WriteAotManifest(pending, commit, executable)
        File.Move(pending, Path.Combine(evidenceDir, "aot-manifest.json"))
    }

    private func WriteAotManifest(path string, commit string, executable string) {
        let publishDir = Path.GetDirectoryName(executable)!!
        let files = Directory.GetFiles(publishDir, "*", SearchOption.AllDirectories)
        Array.Sort(files, StringComparer.Ordinal)
        var executableHash string? = nil
        using let output = File.Create(path)
        using let writer = Utf8JsonWriter(output)
        writer.WriteStartObject()
        writer.WriteString("commit", commit)
        writer.WriteString("rid", CurrentRid)
        writer.WriteString("form", "aot")
        writer.WriteStartArray("files")
        for file in files {
            using let stream = File.OpenRead(file)
            let hash = Convert.ToHexStringLower(SHA256.HashData(stream))
            writer.WriteStartObject()
            writer.WriteString("path", Path.GetRelativePath(publishDir, file).Replace(Path.DirectorySeparatorChar, '/'))
            writer.WriteNumber("bytes", stream.Length)
            writer.WriteString("sha256", hash)
            writer.WriteEndObject()
            if file == executable {
                executableHash = hash
            }
        }
        writer.WriteEndArray()
        Assert.NotNull(executableHash)
        writer.WriteString("executableSha256", executableHash)
        writer.WriteEndObject()
    }

    private func AssertNoIlWarnings(buildOutput string, context string) {
        let m = ilWarningRegex.Match(buildOutput)
        Assert.False(
            m.Success,
            "$context emitted trim/AOT diagnostic '${m.Value}':\n$buildOutput"
        )
    }
}
