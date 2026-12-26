package Galaxy.Base.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Threading.Tasks
import Xunit

public class OsAttributeTests {
    @OsFact(TestOs.Linux, "Runs only on Linux to verify OS-gated execution on Linux.")
    public func LinuxOnlyFact_RunsOnlyOnLinux() {
        Assert.True(OperatingSystem.IsLinux())
    }

    @OsFact(TestOs.MacOS, "Runs only on macOS to verify OS-gated execution on macOS.")
    public func MacOsOnlyFact_RunsOnlyOnMacOs() {
        Assert.True(OperatingSystem.IsMacOS())
    }

    @OsFact(TestOs.Windows, "Runs only on Windows to verify OS-gated execution on Windows.")
    public func WindowsOnlyFact_RunsOnlyOnWindows() {
        Assert.True(OperatingSystem.IsWindows())
    }

    @OsTheory(TestOs.Unix, "Runs only on Linux and macOS to verify OsTheory execution on Unix.")
    @InlineData(1)
    @InlineData(2)
    public func UnixOnlyTheory_RunsOnUnixWithInlineData(value int32) {
        Assert.True(value > 0)
        Assert.True(OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
    }

    @Fact
    public func OsFactAttribute_RejectsWhitespaceSkipReasonAtRuntime() {
        let _ = Assert.Throws[ArgumentException](() -> OsFactAttribute(TestOs.Linux, "   "))
    }

    @Fact
    @Trait("Cost", "BuildContract")
    public async func OsAttributeWithoutSkipReason_FailsCompilation() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixtureProject = Path.Combine(
            root,
            "test",
            "Fixtures",
            "InvalidOsAttributeFixture",
            "InvalidOsAttributeFixture.gsproj"
        )
        using let temp = TestTempDirectory("invalid-os-attr")
        let artifactsDir = temp.ChildPath("artifacts")

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("build")
        options.Arguments.Add(fixtureProject)
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8

        Assert.NotEqual(0, result.ExitCode)
        Assert.Contains("OsFactAttribute", combined, StringComparison.Ordinal)
    }
}
