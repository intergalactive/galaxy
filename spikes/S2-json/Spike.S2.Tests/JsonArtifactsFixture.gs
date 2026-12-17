package Spike.S2.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public enum JsonRuntimeMode {
    Jit,
    NativeAot
}

public data class JsonExeInvocation(
    FileName string,
    Arguments []string
)

@CollectionDefinition("Spike.S2.Json")
public class JsonArtifactCollection : ICollectionFixture[JsonArtifactsFixture] { }

public class JsonArtifactsFixture : IAsyncLifetime {
    private let tempDir TestTempDirectory = TestTempDirectory("spike-s2-artifacts")
    private let ilWarningRegex Regex = Regex("\\bIL[23][0-9]{3}\\b", RegexOptions.CultureInvariant)

    public prop RepoRoot string
    public prop InputsRoot string
    public prop GoldensRoot string
    public prop CurrentRid string
    public prop JitArtifactsDir string
    public prop AotArtifactsDir string
    public prop JitReleaseDll string
    public prop AotReleaseExe string
    public prop AotBinarySizeBytes int64

    public init() {
        RepoRoot = ""
        InputsRoot = ""
        GoldensRoot = ""
        CurrentRid = ""
        JitArtifactsDir = ""
        AotArtifactsDir = ""
        JitReleaseDll = ""
        AotReleaseExe = ""
        AotBinarySizeBytes = 0L
    }

    public async func InitializeAsync() Task {
        RepoRoot = RepoPaths.FindRepoRoot()
        InputsRoot = Path.Combine(RepoRoot, "spikes", "S2-json", "inputs")
        GoldensRoot = Path.Combine(RepoRoot, "spikes", "S2-json", "goldens")
        CurrentRid = RepoPaths.GetCurrentPortableRid()

        let spikeProj = Path.Combine(
            RepoRoot,
            "spikes",
            "S2-json",
            "Spike.S2.Json",
            "Spike.S2.Json.gsproj"
        )

        JitArtifactsDir = tempDir.ChildPath("jit-release")
        AotArtifactsDir = tempDir.ChildPath("aot-release")

        JitReleaseDll = await BuildJitAsync(spikeProj, JitArtifactsDir)
        AotReleaseExe = await PublishNativeAotAsync(spikeProj, AotArtifactsDir)
        AotBinarySizeBytes = FileInfo(AotReleaseExe).Length
    }

    public func DisposeAsync() Task {
        tempDir.Dispose()
        return Task.CompletedTask
    }

    public func GetInvocation(mode JsonRuntimeMode) JsonExeInvocation {
        if mode == JsonRuntimeMode.Jit {
            return JsonExeInvocation(RepoPaths.ResolveDotnetPath(), []string{JitReleaseDll})
        }
        return JsonExeInvocation(AotReleaseExe, Array.Empty[string]())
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

    private async func BuildJitAsync(projectPath string, artifactsDir string) Task[string] {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = RepoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("build")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-c")
        options.Arguments.Add("Release")
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(
            result.ExitCode == 0,
            "JIT Release build failed (exit ${result.ExitCode}):\n$combined"
        )
        AssertNoIlWarnings(combined, "JIT Release build")

        let matches = Directory.GetFiles(
            Path.Combine(artifactsDir, "bin", "Spike.S2.Json"),
            "Spike.S2.Json.dll",
            SearchOption.AllDirectories
        )
        Assert.True(matches.Length > 0, "Could not locate built Spike.S2.Json.dll under '$artifactsDir'.")
        return matches[0]
    }

    private async func PublishNativeAotAsync(projectPath string, artifactsDir string) Task[string] {
        let outDir = Path.Combine(artifactsDir, "out")
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = RepoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("publish")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-c")
        options.Arguments.Add("Release")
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

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(
            result.ExitCode == 0,
            "NativeAOT publish (Release, TrimMode=full, rid=$CurrentRid) failed (exit ${result.ExitCode}):\n$combined"
        )
        AssertNoIlWarnings(combined, "NativeAOT publish (Release, TrimMode=full, rid=$CurrentRid)")

        let exeName = if OperatingSystem.IsWindows() {
            "Spike.S2.Json.exe"
        } else {
            "Spike.S2.Json"
        }
        let exePath = Path.Combine(outDir, exeName)
        Assert.True(File.Exists(exePath), "Expected NativeAOT executable at '$exePath'.")
        return exePath
    }

    private func AssertNoIlWarnings(buildOutput string, context string) {
        let m = ilWarningRegex.Match(buildOutput)
        Assert.False(
            m.Success,
            "$context emitted trim/AOT diagnostic '${m.Value}':\n$buildOutput"
        )
    }
}
