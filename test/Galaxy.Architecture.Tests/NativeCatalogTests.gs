package Galaxy.Architecture.Tests

import Galaxy.Runtime
import Galaxy.Testing.Common
import System
import System.IO
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit

public class NativeCatalogTests {
    @Fact
    public async func FullyTrimmedNativeHostEnumeratesSameRegistrationsAsJit() Task {
        using let directory = TestTempDirectory("seam-host")
        let sdk = RepoPaths.ResolveDotnetPath()
        let managed = await FixtureTools.Build("SeamHost", directory.ChildPath("jit"))
        let jit = await FixtureTools.Run(sdk, []string{Path.Combine(managed, "SeamHost.dll")})
        let router = await FixtureTools.Run(sdk, []string{Path.Combine(managed, "SeamHost.dll"), "--router"})
        Assert.Contains("protocol router passed", router, StringComparison.Ordinal)
        let registrations = FeatureRegistrationCatalog.CreateRegistry().Registrations()
        Assert.NotEmpty(registrations)
        Assert.Equal(string.Join(Environment.NewLine, registrations) + Environment.NewLine, jit)

        let output = directory.ChildPath("published")
        let log = await FixtureTools.Run(sdk, []string{
            "publish", FixtureTools.Project("SeamHost"), "-c", "Release", "-r", RepoPaths.GetCurrentPortableRid(),
            "-p:PublishAot=true", "-p:TrimMode=full", "-p:UseArtifactsOutput=true",
            "-p:ArtifactsPath=${directory.ChildPath("aot")}",
            "-o", output, "-nr:false"
        })
        Assert.False(Regex.IsMatch(log, "\\bIL[23][0-9]{3}\\b"), log)
        let executable = if OperatingSystem.IsWindows() { "SeamHost.exe" } else { "SeamHost" }
        let native = await FixtureTools.Run(Path.Combine(output, executable), Array.Empty[string]())
        Assert.Equal(jit, native)
        let nativeRouter = await FixtureTools.Run(Path.Combine(output, executable), []string{"--router"})
        Assert.Equal(router, nativeRouter)
    }
}
