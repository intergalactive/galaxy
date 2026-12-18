package Spike.S1.Tests

import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Text.RegularExpressions
import System.Threading
import System.Threading.Tasks
import Xunit

public enum TransportRuntimeMode {
    Jit,
    NativeAot
}

public data class TransportInvocation(
    FileName string,
    Arguments []string
)

@CollectionDefinition("Spike.S1.Transport")
public class TransportArtifactCollection : ICollectionFixture[TransportArtifactsFixture] { }

public class TransportArtifactsFixture : IAsyncLifetime {
    private let tempDir TestTempDirectory = TestTempDirectory("spike-s1-artifacts")
    private let ilWarningRegex Regex = Regex("\\bIL[23][0-9]{3}\\b", RegexOptions.CultureInvariant)

    public prop RepoRoot string
    public prop CurrentRid string
    public prop JitReleaseDll string
    public prop JitDebugHooksDll string
    public prop AotReleaseExe string
    public prop AotDebugHooksExe string

    public init() {
        RepoRoot = ""
        CurrentRid = ""
        JitReleaseDll = ""
        JitDebugHooksDll = ""
        AotReleaseExe = ""
        AotDebugHooksExe = ""
    }

    public async func InitializeAsync() Task {
        RepoRoot = RepoPaths.FindRepoRoot()
        CurrentRid = RepoPaths.GetCurrentPortableRid()
        let transportProj = Path.Combine(
            RepoRoot,
            "spikes",
            "S1-transport",
            "Spike.S1.Transport",
            "Spike.S1.Transport.gsproj"
        )

        JitReleaseDll = await BuildJitAsync(transportProj, tempDir.ChildPath("jit-release"), "Release", false)
        JitDebugHooksDll = await BuildJitAsync(transportProj, tempDir.ChildPath("jit-debug-hooks"), "Debug", true)
        AotReleaseExe = await PublishNativeAotAsync(transportProj, tempDir.ChildPath("aot-release"), "Release", false)
        AotDebugHooksExe = await PublishNativeAotAsync(transportProj, tempDir.ChildPath("aot-debug-hooks"), "Debug", true)
    }

    public func DisposeAsync() Task {
        tempDir.Dispose()
        return Task.CompletedTask
    }

    public func GetReleaseInvocation(mode TransportRuntimeMode) TransportInvocation {
        if mode == TransportRuntimeMode.Jit {
            return TransportInvocation(RepoPaths.ResolveDotnetPath(), []string{JitReleaseDll})
        }
        return TransportInvocation(AotReleaseExe, Array.Empty[string]())
    }

    public func GetClockHookInvocation(mode TransportRuntimeMode) TransportInvocation {
        if mode == TransportRuntimeMode.Jit {
            return TransportInvocation(RepoPaths.ResolveDotnetPath(), []string{JitDebugHooksDll})
        }
        return TransportInvocation(AotDebugHooksExe, Array.Empty[string]())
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
            Path.Combine(artifactsDir, "bin", "Spike.S1.Transport"),
            "Spike.S1.Transport.dll",
            SearchOption.AllDirectories
        )
        Assert.True(matches.Length > 0, "Could not locate built Spike.S1.Transport.dll under '$artifactsDir'.")
        return matches[0]
    }

    private async func PublishNativeAotAsync(
        projectPath string,
        artifactsDir string,
        configuration string,
        enableClockHooks bool
    ) Task[string] {
        let outDir = Path.Combine(artifactsDir, "out")
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = RepoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("publish")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-c")
        options.Arguments.Add(configuration)
        options.Arguments.Add("-r")
        options.Arguments.Add(CurrentRid)
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-p:PublishAot=true")
        options.Arguments.Add("-p:GalaxyBuildRid=$CurrentRid")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")
        options.Arguments.Add("-o")
        options.Arguments.Add(outDir)
        if enableClockHooks {
            options.Arguments.Add("-p:GalaxyTestHooks=true")
        }

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(
            result.ExitCode == 0,
            "NativeAOT publish ($configuration, rid=$CurrentRid, hooks=$enableClockHooks) failed (exit ${result.ExitCode}):\n$combined"
        )
        AssertNoIlWarnings(combined, "NativeAOT publish ($configuration, rid=$CurrentRid, hooks=$enableClockHooks)")

        let exeName = if OperatingSystem.IsWindows() {
            "Spike.S1.Transport.exe"
        } else {
            "Spike.S1.Transport"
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
