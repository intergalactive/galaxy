package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Runtime
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading.Tasks
import Xunit
import Xunit.Abstractions

public class NativeCatalogTests {
    private let output ITestOutputHelper

    public init(output ITestOutputHelper) {
        this.output = output
    }

    @Theory
    @InlineData("src", "galaxy-runtime", "linux-x64", "RuntimeIdentifiers")
    @InlineData("src", "galaxy-runtime", "win-arm64", "RuntimeIdentifier")
    @InlineData("src", "Galaxy.Cli", "linux-x64", "RuntimeIdentifiers")
    @InlineData("src", "Galaxy.Cli", "win-arm64", "RuntimeIdentifier")
    @InlineData("tools", "IdentityProbe", "linux-x64", "RuntimeIdentifiers")
    @InlineData("tools", "IdentityProbe", "win-arm64", "RuntimeIdentifier")
    public async func NativeEntryPointRidRestoreOnlyIncludesNet11BaseAssets(group string, name string, rid string, ridProperty string) Task {
        using let directory = TestTempDirectory("native-restore-graph")
        let projectFile = Path.Combine(RepoPaths.FindRepoRoot(), group, name, "$name.gsproj")
        let graphPath = directory.ChildPath("restore.json")
        let _ = await FixtureTools.Run(RepoPaths.ResolveDotnetPath(), []string{
            "msbuild", projectFile, "-t:GenerateRestoreGraphFile", "-nr:false",
            "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=${directory.Path}",
            "-p:RestoreGraphOutputPath=$graphPath", "-p:${ridProperty}=$rid", "-p:PublishAot=true"
        })
        using let graph = JsonDocument.Parse(File.ReadAllText(graphPath))
        let projects = graph.RootElement.GetProperty("projects")
        for library in []string{"Galaxy.Base", "Galaxy.Base.Strings"} {
            let project = projects.EnumerateObject().Single(entry -> Path.GetFileNameWithoutExtension(entry.Name) == library).Value
            Assert.Equal("net11.0", project.GetProperty("frameworks").EnumerateObject().Single().Name)
            Assert.True(project.GetProperty("runtimes").TryGetProperty(rid, out _))
        }
        if name == "galaxy-runtime" {
            let tool = projects.EnumerateObject().Single(entry -> Path.GetFileNameWithoutExtension(entry.Name) == "Galaxy.SchemaGen").Value
            let hostFramework = tool.GetProperty("restore").GetProperty("frameworks").EnumerateObject().Single().Value
            Assert.Empty(hostFramework.GetProperty("projectReferences").EnumerateObject().ToArray())
        }
    }

    @Fact
    @Trait("Cost", "NativeParity")
    public async func FullyTrimmedNativeHostEnumeratesSameRegistrationsAsJit() Task {
        using let directory = TestTempDirectory("seam-host")
        let sdk = RepoPaths.ResolveDotnetPath()
        let builtHost = Path.Combine(AppContext.BaseDirectory, "seam-host-path.txt")
        let image = if File.Exists(builtHost) {
            Assert.Single(File.ReadAllLines(builtHost))
        } else {
            let managed = await FixtureTools.Build("SeamHost", directory.ChildPath("jit"))
            Path.Combine(managed, "SeamHost.dll")
        }
        let jit = await FixtureTools.Run(sdk, []string{image})
        let registrations = FeatureRegistrationCatalog.CreateRegistry().Registrations()
        Assert.NotEmpty(registrations)
        Assert.Equal(string.Join(Environment.NewLine, registrations) + Environment.NewLine, jit)

        let publishDir = directory.ChildPath("published")
        let log = await FixtureTools.Run(sdk, []string{
            "publish", FixtureTools.Project("SeamHost"), "-c", "Release", "-r", RepoPaths.GetCurrentPortableRid(),
            "-p:PublishAot=true", "-p:TrimMode=full", "-p:UseArtifactsOutput=true",
            "-p:ArtifactsPath=${directory.ChildPath("aot")}",
            "-o", publishDir, "-nr:false"
        })
        Assert.False(Regex.IsMatch(log, "\\bIL[23][0-9]{3}\\b"), log)
        let executable = if OperatingSystem.IsWindows() { "SeamHost.exe" } else { "SeamHost" }
        let nativePath = Path.Combine(publishDir, executable)
        let native = await FixtureTools.Run(nativePath, Array.Empty[string]())
        Assert.Equal(jit, native)

        let eventJit = await FixtureTools.Run(sdk, []string{image, "--event-envelope"})
        let eventNative = await FixtureTools.Run(nativePath, []string{"--event-envelope"})
        Assert.Equal("event envelope passed" + Environment.NewLine, eventJit)
        Assert.Equal(eventJit, eventNative)

        let routerJit = await FixtureTools.Run(sdk, []string{image, "--router"})
        let routerNative = await FixtureTools.Run(nativePath, []string{"--router"})
        Assert.Equal("native router passed" + Environment.NewLine, routerJit)
        Assert.Equal(routerJit, routerNative)

        let flagsJit = await FixtureTools.Run(sdk, []string{image, "--feature-flags"})
        let flagsNative = await FixtureTools.Run(nativePath, []string{"--feature-flags"})
        Assert.Equal("STABLE_MODE_TOOLS:Off:galaxy_stable_mode_tools" + Environment.NewLine, flagsJit)
        Assert.Equal(flagsJit, flagsNative)

        let regexJit = await FixtureTools.Run(sdk, []string{image, "--ecma-regex"})
        let regexNative = await FixtureTools.Run(nativePath, []string{"--ecma-regex"})
        Assert.Contains("named capture and backreference: Match", regexJit, StringComparison.Ordinal)
        Assert.Equal(regexJit, regexNative)

        await CompareDispatch(image, nativePath, sdk)
    }

    private async func CompareDispatch(image string, nativePath string, sdk string) Task {
        using let assembly = ManagedAssembly(image)
        let exposure = CoreExposure(assembly)
        let candidates = exposure.Check(exposure.Entries.ToArray())
        let routes = []string{
            "OverloadBase`1", "ExplicitDispatchBase", "InheritedDispatch",
            "NarrowSource", "NarrowerSource", "ReusedSource",
            "ForwardedExplicit", "ForwardedObserver", "ForwardedOverride"
        }
        Assert.True(candidates.Length == routes.Length, string.Join(Environment.NewLine, candidates))
        // Match by receiver route, not merely by the set of bodies across all calls.
        let expected = string.Join(Environment.NewLine, routes.Select(route -> Candidate(candidates, route))) + Environment.NewLine

        let jit = await FixtureTools.Run(sdk, []string{image, "--dispatch"})
        let native = await FixtureTools.Run(nativePath, []string{"--dispatch"})
        output.WriteLine("Dispatch on ${RepoPaths.GetCurrentPortableRid()}\nAnalyzer:\n$expected\nJIT:\n$jit\nNativeAOT:\n$native")
        Assert.Equal(expected, jit)
        Assert.Equal(expected, native)
    }

    private func Candidate(candidates []string, name string) string {
        let prefix = "ProcessGlobalMutator: "
        let candidate = Assert.Single(candidates.Where(line -> line.Contains(" SeamHost.$name::", StringComparison.Ordinal)))
        Assert.StartsWith(prefix, candidate, StringComparison.Ordinal)
        let entry = candidate.Substring(prefix.Length)
        // Method markers omit the entry kind; property markers keep it.
        return if entry.StartsWith("method ", StringComparison.Ordinal) { entry.Substring("method ".Length) } else { entry }
    }
}
