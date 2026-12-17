package Spike.S8.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public class ParserFixture : IAsyncLifetime {
    public let SpikeDir string = Path.Combine(RepoPaths.FindRepoRoot(), "spikes", "S8-tree-sitter")
    private let artifacts string
    private let executable string

    public init() {
        artifacts = Path.Combine(SpikeDir, "obj", Guid.NewGuid().ToString("N"))
        let filename = if OperatingSystem.IsWindows() { "Spike.S8.TreeSitter.exe" } else { "Spike.S8.TreeSitter" }
        executable = Path.Combine(artifacts, "out", filename)
    }

    public async func InitializeAsync() Task {
        let output = Path.Combine(artifacts, "out")
        let rid = RepoPaths.GetCurrentPortableRid()
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = SpikeDir
        options.Timeout = TimeSpan.FromMinutes(8)
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.AddRange([]string{
            "publish", "Spike.S8.TreeSitter/Spike.S8.TreeSitter.gsproj", "-c", "Release", "-r", rid,
            "-p:PublishAot=true", "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=$artifacts",
            "-o", output, "-nr:false", "--nologo"
        })
        let result = await RunCheckedAsync(options)
        let log = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.False(Regex.IsMatch(log, "\\bIL[23][0-9]{3}\\b"), log)
        Assert.True(File.Exists(executable), "Missing NativeAOT binary: $executable")
        Assert.Empty(Directory.GetFiles(output, "*s8_tree_sitter*"))
        Console.WriteLine("S8 $rid NativeAOT binary: ${FileInfo(executable).Length} bytes")
    }

    public async func InvokeAsync(aot bool, args []string) Task[string] {
        let options = ChildProcessOptions(if aot { executable } else { RepoPaths.ResolveDotnetPath() })
        if !aot {
            options.Arguments.Add(Path.Combine(AppContext.BaseDirectory, "Spike.S8.TreeSitter.dll"))
        }
        options.Arguments.AddRange(args)
        options.WorkingDirectory = SpikeDir
        options.Timeout = TimeSpan.FromSeconds(90)
        let result = await RunCheckedAsync(options)
        return result.StdoutUtf8
    }

    private async func RunCheckedAsync(options ChildProcessOptions) Task[ChildProcessResult] {
        let result = await ChildProcessRunner.RunAsync(options)
        let log = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(!result.TimedOut && result.ExitCode == 0, "${options.FileName} failed (${result.ExitCode}):\n$log")
        return result
    }

    public func DisposeAsync() Task {
        if Directory.Exists(artifacts) {
            Directory.Delete(artifacts, true)
        }
        return Task.CompletedTask
    }
}
