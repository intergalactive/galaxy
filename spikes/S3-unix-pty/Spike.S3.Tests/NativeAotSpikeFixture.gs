package Spike.S3.Tests

import Galaxy.Testing.Common
import Spike.S3.UnixPty
import System
import System.IO
import System.Threading.Tasks
import Xunit

public class NativeAotSpikeFixture : IAsyncLifetime {
    private var tempDir TestTempDirectory? = nil
    private var executablePath string? = nil
    private var publishLog string = ""
    private var posixSpawnProbeOutput string = ""

    public prop ExecutablePath string -> executablePath ?? throw InvalidOperationException("NativeAOT binary was not published.")
    public prop PublishLog string -> publishLog
    public prop PosixSpawnProbeOutput string -> posixSpawnProbeOutput

    public async func InitializeAsync() Task {
        if !UnixPtySession.IsSupported {
            return
        }

        let repoRoot = RepoPaths.FindRepoRoot()
        let projectPath = Path.Combine(
            repoRoot,
            "spikes",
            "S3-unix-pty",
            "Spike.S3.UnixPty",
            "Spike.S3.UnixPty.gsproj"
        )
        let rid = RepoPaths.GetCurrentPortableRid()

        let dir = TestTempDirectory("spike-s3-aot")
        tempDir = dir
        let artifactsPath = dir.ChildPath("artifacts")
        let outDir = dir.ChildPath("out")

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = repoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Timeout = TimeSpan.FromMinutes(5)
        options.Arguments.Add("publish")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-c")
        options.Arguments.Add("Release")
        options.Arguments.Add("-r")
        options.Arguments.Add(rid)
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("-p:PublishAot=true")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsPath")
        options.Arguments.Add("-o")
        options.Arguments.Add(outDir)
        options.Arguments.Add("--nologo")

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8
        publishLog = combined

        Assert.True(
            result.ExitCode == 0,
            "NativeAOT publish failed for '$rid' (exit=${result.ExitCode}):\n$combined"
        )
        Assert.DoesNotContain("warning IL2", combined, StringComparison.Ordinal)
        Assert.DoesNotContain("warning IL3", combined, StringComparison.Ordinal)

        let exe = Path.Combine(outDir, "Spike.S3.UnixPty")
        Assert.True(File.Exists(exe), "Expected NativeAOT executable at '$exe'.")
        executablePath = exe

        let runtimeInfo = await RunAotCommandAsync("--runtime-info", dir.Path)
        Assert.Contains("IsDynamicCodeSupported=False", runtimeInfo.StdoutUtf8, StringComparison.Ordinal)

        let probe = await RunAotCommandAsync("--probe-posix-spawn", dir.Path)
        posixSpawnProbeOutput = probe.StdoutUtf8.Trim()
        Console.Error.WriteLine("[Spike.S3][$rid] NativeAOT published cleanly; ${posixSpawnProbeOutput}")
    }

    public async func RunAotCommandAsync(command string, workDir string) Task[ChildProcessResult] {
        let options = ChildProcessOptions(ExecutablePath)
        options.WorkingDirectory = workDir
        options.Timeout = TimeSpan.FromSeconds(60)
        options.Arguments.Add(command)
        options.Arguments.Add(workDir)

        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(
            result.ExitCode == 0,
            "NativeAOT command '$command' failed (exit=${result.ExitCode}):\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
        )
        return result
    }

    public func DisposeAsync() Task {
        tempDir?.Dispose()
        tempDir = nil
        return Task.CompletedTask
    }
}
