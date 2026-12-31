package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Runtime
import Galaxy.Testing.Common
import System
import System.ComponentModel
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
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
        let candidate = await FindStagedSeamHost(builtHost)
        let image = await SelectJitImage(candidate, () -> FixtureTools.Build("SeamHost", directory.ChildPath("jit")))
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

    @Theory
    @InlineData("Galaxy.Runtime.dll")
    @InlineData("Galaxy.Runtime.Core.dll")
    public async func StagedSeamHostWithDifferentDependencyUsesFreshBuild(dependency string) Task {
        using let directory = TestTempDirectory("seam-host-mismatch")
        let image = directory.ChildPath("SeamHost.dll")
        File.Copy(typeof(NativeCatalogTests).Assembly.Location, image)
        for assembly in []string{"Galaxy.Runtime.dll", "Galaxy.Runtime.Core.dll"} {
            File.Copy(Path.Combine(AppContext.BaseDirectory, assembly), directory.ChildPath(assembly))
        }
        let fresh = directory.ChildPath("fresh")
        Assert.Equal(image, await SelectJitImage(image, () -> Task.FromResult(fresh)))
        File.Copy(image, directory.ChildPath(dependency), true)
        Assert.Equal(Path.Combine(fresh, "SeamHost.dll"), await SelectJitImage(image, () -> Task.FromResult(fresh)))
    }

    private async func FindStagedSeamHost(manifest string) Task[string?] {
        try {
            if !File.Exists(manifest) { return nil }
            let lines = File.ReadAllLines(manifest)
            if lines.Length != 2 || !Path.IsPathFullyQualified(lines[0]) { return nil }
            let git = await FixtureTools.RunAllowFailure("git", []string{"status", "--porcelain=v2", "--branch", "--untracked-files=normal"})
            if git.ExitCode != 0 { return nil }
            let status = git.StdoutUtf8.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            return if status.Contains(lines[1]) &&
                lines[1].StartsWith("# branch.oid ", StringComparison.Ordinal) &&
                status.All(line -> line.StartsWith("# ", StringComparison.Ordinal)) { lines[0] } else { nil }
        } catch (IOException) {
            return nil
        } catch (UnauthorizedAccessException) {
            return nil
        } catch (Win32Exception) {
            return nil
        }
    }

    private async func SelectJitImage(candidate string?, build Func[Task[string]]) Task[string] {
        if let image = candidate {
            if HasMatchingDependencies(image) {
                output.WriteLine("SeamHost JIT: reused the verified Release build.")
                return image
            }
        }
        output.WriteLine("SeamHost JIT: building a fresh isolated fixture.")
        return Path.Combine(await build(), "SeamHost.dll")
    }

    private func HasMatchingDependencies(image string) bool {
        if !File.Exists(image) { return false }
        try {
            let hostDirectory = Path.GetDirectoryName(image)!!
            let runtime = ReadMvid(Path.Combine(hostDirectory, "Galaxy.Runtime.dll"))
            if runtime != typeof(FeatureRegistrationCatalog).Assembly.ManifestModule.ModuleVersionId { return false }
            for staged in Directory.EnumerateFiles(hostDirectory, "Galaxy.*.dll") {
                let expected = Path.Combine(AppContext.BaseDirectory, Path.GetFileName(staged))
                if File.Exists(expected) {
                    let mvid = ReadMvid(staged)
                    if mvid == Guid.Empty || mvid != ReadMvid(expected) { return false }
                }
            }
            return true
        } catch (IOException) {
            return false
        } catch (UnauthorizedAccessException) {
            return false
        } catch (BadImageFormatException) {
            return false
        }
    }

    private func ReadMvid(path string) Guid {
        using let stream = File.OpenRead(path)
        using let reader = PEReader(stream, PEStreamOptions.LeaveOpen)
        if !reader.HasMetadata { return Guid.Empty }
        let metadata = reader.GetMetadataReader()
        return metadata.GetGuid(metadata.GetModuleDefinition().Mvid)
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
