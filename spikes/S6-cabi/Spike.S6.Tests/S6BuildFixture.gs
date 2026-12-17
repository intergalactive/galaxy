package Galaxy.Spikes.S6.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Threading.Tasks
import Xunit

public class S6BuildFixture : IAsyncLifetime {
    private let temp TestTempDirectory = TestTempDirectory("spike-s6")

    public var RepoRoot string = ""
    public var TargetRid string = ""
    public var ReleaseLibraryPath string = ""
    public var TestHooksLibraryPath string = ""
    public var HarnessExecutablePath string = ""
    public var ScratchDirectory string = ""

    public async func InitializeAsync() Task {
        RepoRoot = RepoPaths.FindRepoRoot()
        TargetRid = RepoPaths.GetCurrentPortableRid()
        ScratchDirectory = temp.ChildPath("work")
        let _ = Directory.CreateDirectory(ScratchDirectory)

        let cabiProject = Path.Combine(RepoRoot, "spikes", "S6-cabi", "Spike.S6.Cabi", "Spike.S6.Cabi.gsproj")
        let harnessSource = Path.Combine(RepoRoot, "spikes", "S6-cabi", "harness.c")

        ReleaseLibraryPath = await PublishNativeAotSharedLibAsync(cabiProject, "Release", false, "aot-release")
        TestHooksLibraryPath = await PublishNativeAotSharedLibAsync(cabiProject, "Debug", true, "aot-testhooks")

        let harnessName = if OperatingSystem.IsWindows() { "s6-harness.exe" } else { "s6-harness" }
        HarnessExecutablePath = Path.Combine(ScratchDirectory, harnessName)
        await NativeToolchain.CompileHarnessAsync(harnessSource, HarnessExecutablePath, ScratchDirectory)
    }

    public func DisposeAsync() Task {
        temp.Dispose()
        return Task.CompletedTask
    }

    private async func PublishNativeAotSharedLibAsync(
        projectPath string,
        configuration string,
        enableTestHooks bool,
        tag string
    ) Task[string] {
        let artifactsRoot = temp.ChildPath("$tag-artifacts")
        let outDir = temp.ChildPath("$tag-out")

        let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        opts.WorkingDirectory = RepoRoot
        opts.Timeout = TimeSpan.FromMinutes(10)
        opts.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        opts.Arguments.Add("publish")
        opts.Arguments.Add(projectPath)
        opts.Arguments.Add("-c")
        opts.Arguments.Add(configuration)
        opts.Arguments.Add("-r")
        opts.Arguments.Add(TargetRid)
        opts.Arguments.Add("-nr:false")
        opts.Arguments.Add("-p:PublishAot=true")
        opts.Arguments.Add("-p:NativeLib=Shared")
        opts.Arguments.Add("-p:GalaxyBuildRid=$TargetRid")
        opts.Arguments.Add("-p:UseArtifactsOutput=true")
        opts.Arguments.Add("-p:ArtifactsPath=$artifactsRoot")
        if enableTestHooks {
            opts.Arguments.Add("-p:GalaxyTestHooks=true")
        }
        for extra in NativeToolchain.GetExtraNativeAotPublishArgs() {
            opts.Arguments.Add(extra)
        }
        opts.Arguments.Add("-o")
        opts.Arguments.Add(outDir)
        opts.Arguments.Add("--nologo")

        let result = await ChildProcessRunner.RunAsync(opts)
        if result.ExitCode != 0 {
            throw InvalidOperationException(
                "NativeAOT shared library publish ($configuration, testHooks=$enableTestHooks, rid=$TargetRid) failed " +
                "(exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
            )
        }

        return NativeToolchain.FindPublishedSharedLibrary(outDir, "Spike.S6.Cabi")
    }
}
