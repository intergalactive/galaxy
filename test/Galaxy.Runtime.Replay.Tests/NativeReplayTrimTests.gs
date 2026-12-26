package Galaxy.Runtime.Replay.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public class NativeReplayTrimTests {
    @Fact
    @Trait("Cost", "NativeParity")
    public async func FullyTrimmedNativeAotReplayHostMatchesJitWithZeroTrimOrAotWarnings() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixture = Path.Combine(root, "test", "Fixtures", "ReplayAotHost", "ReplayAotHost.gsproj")
        let scratchRoot = Path.Combine(root, "out", "replay-aot-test-${Guid.NewGuid():N}")
        let _ = Directory.CreateDirectory(scratchRoot)
        try {
            let sdk = RepoPaths.ResolveDotnetPath()
            let jitArtifacts = Path.Combine(scratchRoot, "jit")
            let _ = await Run(root, sdk, []string{
                "build", fixture, "-c", "Release", "-nr:false",
                "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=$jitArtifacts"
            })
            let jitDll = Path.Combine(jitArtifacts, "bin", "ReplayAotHost", "release", "ReplayAotHost.dll")
            let jitOutput = await Run(root, sdk, []string{jitDll})
            Assert.Contains("rules=49;equal=True", jitOutput, StringComparison.Ordinal)
            Assert.Contains("tokens=13", jitOutput, StringComparison.Ordinal)

            let aotArtifacts = Path.Combine(scratchRoot, "aot")
            let aotOutputDir = Path.Combine(scratchRoot, "published")
            let publishLog = await Run(root, sdk, []string{
                "publish", fixture, "-c", "Release", "-r", RepoPaths.GetCurrentPortableRid(),
                "-p:PublishAot=true", "-p:TrimMode=full", "-p:UseArtifactsOutput=true",
                "-p:ArtifactsPath=$aotArtifacts", "-o", aotOutputDir, "-nr:false"
            })
            Assert.False(Regex.IsMatch(publishLog, "\\bIL[23][0-9]{3}\\b"), publishLog)

            let exeName = if OperatingSystem.IsWindows() { "ReplayAotHost.exe" } else { "ReplayAotHost" }
            let nativeOutput = await Run(root, Path.Combine(aotOutputDir, exeName), Array.Empty[string]())
            Assert.Equal(jitOutput, nativeOutput)
        } finally {
            if Directory.Exists(scratchRoot) {
                Directory.Delete(scratchRoot, true)
            }
        }
    }

    private async func Run(root string, executable string, arguments []string) Task[string] {
        let options = ChildProcessOptions(executable)
        options.WorkingDirectory = root
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.AddRange(arguments)
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "$executable ${string.Join(" ", arguments)}\n${result.StdoutUtf8}\n${result.StderrUtf8}")
        return result.StdoutUtf8 + result.StderrUtf8
    }
}
