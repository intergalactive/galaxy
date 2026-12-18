package Galaxy.Spikes.S9.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Threading.Tasks
import Xunit

public class S9BuildFixture : IAsyncLifetime {
    private let root string = RepoPaths.FindRepoRoot()
    private let rid string = RepoPaths.GetCurrentPortableRid()
    private prop Spike string -> Path.Combine(root, "spikes", "S9-quickjs")
    private prop Artifacts string -> Path.Combine(Spike, "Spike.S9.Tests", "obj", "hosts", rid)

    public async func InitializeAsync() Task {
        for form in []string{"jit", "aot"} {
            let opts = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            opts.WorkingDirectory = root
            opts.Timeout = TimeSpan.FromMinutes(10)
            opts.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
            let aot = form == "aot"
            opts.Arguments.AddRange([]string{
                "publish", Path.Combine(Spike, "Spike.S9.QuickJs", "Spike.S9.QuickJs.gsproj"),
                "-c", "Release", "-r", rid, "-p:PublishAot=$aot", "--self-contained", aot.ToString(),
                "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=$Artifacts",
                "--nologo", "-nr:false", "-o", Path.Combine(Artifacts, form)
            })
            let result = await ChildProcessRunner.RunAsync(opts)
            Assert.True(!result.TimedOut && result.ExitCode == 0,
                "$form publish failed: ${result.StdoutUtf8}\n${result.StderrUtf8}")
            let library = if OperatingSystem.IsWindows() { "s9_quickjs.dll" }
                          else if OperatingSystem.IsMacOS() { "libs9_quickjs.dylib" }
                          else { "libs9_quickjs.so" }
            Assert.Equal(!aot, File.Exists(Path.Combine(Artifacts, form, library)))
            Assert.Equal(!aot, File.Exists(Path.Combine(Artifacts, form, "Spike.S9.QuickJs.dll")))
        }
    }

    public func DisposeAsync() Task -> Task.CompletedTask

    public async func Run(form string, args []string) Task[ChildProcessResult] {
        let exe = if OperatingSystem.IsWindows() { "Spike.S9.QuickJs.exe" } else { "Spike.S9.QuickJs" }
        let dir = Path.Combine(Artifacts, form)
        let opts = ChildProcessOptions(Path.Combine(dir, exe))
        opts.WorkingDirectory = dir
        opts.Timeout = TimeSpan.FromSeconds(30)
        opts.Arguments.AddRange(args)
        let result = await ChildProcessRunner.RunAsync(opts)
        Assert.True(!result.TimedOut && result.ExitCode == 0,
            "$form host failed (exit ${result.ExitCode}): ${result.StdoutUtf8}\n${result.StderrUtf8}")
        return result
    }
}
