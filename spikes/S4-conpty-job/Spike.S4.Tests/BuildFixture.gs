package Spike.S4.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public class BuildFixture : IAsyncLifetime {
    private const Project string = "Spike.S4.ConPtyJob/Spike.S4.ConPtyJob.gsproj"
    private const Name string = "Spike.S4.ConPtyJob"
    private let root string = Path.Combine(RepoPaths.FindRepoRoot(), "spikes", "S4-conpty-job")
    private let rid string = RepoPaths.GetCurrentPortableRid()
    private let artifacts string
    private let work string

    public init() {
        artifacts = Path.Combine(root, "obj", Guid.NewGuid().ToString("N"))
        work = Path.Combine(artifacts, "child cwd Ω")
    }

    public async func InitializeAsync() Task {
        let _ = Directory.CreateDirectory(work)
        await BuildAsync("jit")
        await BuildAsync("aot")
    }

    private async func BuildAsync(mode string) Task {
        let dir = Path.Combine(artifacts, mode)
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Timeout = TimeSpan.FromMinutes(10)
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        if mode == "aot" && !OperatingSystem.IsWindows() {
            options.Arguments.AddRange([]string{
                "msbuild", Project, "-restore", "-t:IlcCompile",
                "-p:Configuration=Release", "-p:RuntimeIdentifier=$rid", "-p:SelfContained=true",
                "-p:PublishAot=true", "-p:IlcUseEnvironmentalTools=true"
            })
        } else {
            options.Arguments.AddRange([]string{
                "publish", Project, "-c", "Release", "-r", rid, "--self-contained", "true",
                if mode == "aot" { "-p:PublishAot=true" } else { "-p:PublishTrimmed=true" },
                "-o", Path.Combine(dir, "out")
            })
        }
        options.Arguments.AddRange([]string{
            "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=$dir", "-nr:false", "--nologo"
        })
        let log = await RunCheckedAsync(options)
        Assert.False(Regex.IsMatch(log, "\\bIL[23][0-9]{3}\\b"), log)
        Assert.DoesNotContain("will always throw", log, StringComparison.OrdinalIgnoreCase)
    }

    public func CheckArtifacts() {
        let linked = Directory.GetFiles(Path.Combine(artifacts, "jit", "obj"), "$Name.dll", SearchOption.AllDirectories)
        Assert.Contains(linked, file -> Path.GetFileName(Path.GetDirectoryName(file)) == "linked")
        if OperatingSystem.IsWindows() {
            Assert.True(File.Exists(Path.Combine(artifacts, "jit", "out", "$Name.exe")))
            Assert.True(File.Exists(Path.Combine(artifacts, "aot", "out", "$Name.exe")))
        } else {
            let objects = Directory.GetFiles(Path.Combine(artifacts, "aot", "obj"), "$Name.o", SearchOption.AllDirectories)
            Assert.Single(objects)
            Assert.True(FileInfo(objects[0]).Length > 0L)
        }
    }

    public async func VerifyBothAsync(scenario string) Task {
        for mode in []string{"jit", "aot"} {
            let options = ChildProcessOptions(Path.Combine(artifacts, mode, "out", "$Name.exe"))
            options.WorkingDirectory = root
            options.Timeout = TimeSpan.FromMinutes(3)
            if scenario == "handles" && mode == "jit" {
                // Keep background tier promotion out of the exact process-wide handle measurement.
                options.EnvironmentVariables["DOTNET_TieredCompilation"] = "0"
            }
            options.Arguments.AddRange([]string{scenario, work})
            let log = await RunCheckedAsync(options)
            let arch = rid.Substring("win-".Length)
            Assert.Contains("PASS $scenario $mode $arch", log, StringComparison.OrdinalIgnoreCase)
            if scenario == "shells" {
                Assert.DoesNotContain("CMD-S4", log)
                Assert.DoesNotContain("STDERR-S4", log)
            }
        }
    }

    private async func RunCheckedAsync(options ChildProcessOptions) Task[string] {
        let result = await ChildProcessRunner.RunAsync(options)
        let log = result.StdoutUtf8 + "\n" + result.StderrUtf8
        Assert.True(!result.TimedOut && result.ExitCode == 0,
                    "${options.FileName} failed (${result.ExitCode}, timeout=${result.TimedOut}):\n$log")
        return log
    }

    public func DisposeAsync() Task {
        if Directory.Exists(artifacts) {
            Directory.Delete(artifacts, true)
        }
        return Task.CompletedTask
    }
}
