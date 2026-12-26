package Galaxy.Base.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Security.Cryptography
import System.Threading.Tasks
import Xunit

public class BuildAndAnalyzerTests {
    @Fact
    @Trait("Cost", "CleanBuild")
    public async func TwoCleanBuilds_ProduceByteIdenticalAssemblies() Task {
        let root = RepoPaths.FindRepoRoot()
        let hostProject = Path.Combine(root, "src", "galaxy-runtime", "galaxy-runtime.gsproj")
        let cliProject = Path.Combine(root, "src", "Galaxy.Cli", "Galaxy.Cli.gsproj")

        using let temp = TestTempDirectory("determinism")
        let artifactsDir = temp.ChildPath("clean-build")

        let expectedAssemblies = []string{
            "Galaxy.Base.dll",
            "Galaxy.Runtime.Core.dll",
            "Galaxy.Runtime.dll",
            "galaxy-runtime.dll",
            "galaxy.dll"
        }

        await BuildProjectAsync(root, hostProject, artifactsDir)
        await BuildProjectAsync(root, cliProject, artifactsDir)

        let firstHashes = [expectedAssemblies.Length]string
        for i in 0 ... expectedAssemblies.Length {
            let path = FindSingleFile(Path.Combine(artifactsDir, "bin"), expectedAssemblies[i])
            firstHashes[i] = Sha256Hex(path)
        }

        Directory.Delete(artifactsDir, true)
        Assert.False(Directory.Exists(artifactsDir))

        await BuildProjectAsync(root, hostProject, artifactsDir)
        await BuildProjectAsync(root, cliProject, artifactsDir)

        for i in 0 ... expectedAssemblies.Length {
            let path = FindSingleFile(Path.Combine(artifactsDir, "bin"), expectedAssemblies[i])
            let secondHash = Sha256Hex(path)
            Assert.Equal(firstHashes[i], secondHash)
        }
    }

    @Theory
    @InlineData("ReflectionJsonFixture")
    @InlineData("ContainmentFixture")
    public async func OptedInFixture_InheritsProductAnalyzerPropertiesFromDirectoryBuildProps(fixture string) Task {
        let root = RepoPaths.FindRepoRoot()
        let fixtureProject = Path.Combine(
            root,
            "test",
            "Fixtures",
            fixture,
            "$fixture.gsproj"
        )

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("msbuild")
        options.Arguments.Add(fixtureProject)
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-getProperty:IsAotCompatible,IsTrimmable,EnableTrimAnalyzer,EnableAotAnalyzer,EnableSingleFileAnalyzer,JsonSerializerIsReflectionEnabledByDefault")

        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "MSBuild property query failed:\n${result.StdoutUtf8}\n${result.StderrUtf8}")

        let output = result.StdoutUtf8
        Assert.Contains("\"IsAotCompatible\": \"true\"", output, StringComparison.Ordinal)
        Assert.Contains("\"IsTrimmable\": \"true\"", output, StringComparison.Ordinal)
        Assert.Contains("\"EnableTrimAnalyzer\": \"true\"", output, StringComparison.Ordinal)
        Assert.Contains("\"EnableAotAnalyzer\": \"true\"", output, StringComparison.Ordinal)
        Assert.Contains("\"EnableSingleFileAnalyzer\": \"true\"", output, StringComparison.Ordinal)
        Assert.Contains("\"JsonSerializerIsReflectionEnabledByDefault\": \"false\"", output, StringComparison.Ordinal)
    }

    @Fact
    @Trait("Cost", "BuildContract")
    public async func ReflectionJsonFixture_FailsTrimAndAotAnalysisWithIL2026AndIL3050() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixtureProject = Path.Combine(
            root,
            "test",
            "Fixtures",
            "ReflectionJsonFixture",
            "ReflectionJsonFixture.gsproj"
        )
        let rid = RepoPaths.GetCurrentPortableRid()

        using let temp = TestTempDirectory("reflection-json-aot")

        // 1. NativeAOT IL analysis (IlcCompile) must fail with BOTH IL2026 and IL3050.
        let aotArtifacts = temp.ChildPath("aot")
        let restoreAot = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        restoreAot.WorkingDirectory = root
        restoreAot.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        restoreAot.Arguments.Add("restore")
        restoreAot.Arguments.Add(fixtureProject)
        restoreAot.Arguments.Add("-r")
        restoreAot.Arguments.Add(rid)
        restoreAot.Arguments.Add("-nr:false")
        restoreAot.Arguments.Add("-p:PublishAot=true")
        restoreAot.Arguments.Add("-p:UseArtifactsOutput=true")
        restoreAot.Arguments.Add("-p:ArtifactsPath=$aotArtifacts")
        restoreAot.Arguments.Add("--nologo")
        let restoreResult = await ChildProcessRunner.RunAsync(restoreAot)
        Assert.True(restoreResult.ExitCode == 0, "AOT restore failed:\n${restoreResult.StdoutUtf8}\n${restoreResult.StderrUtf8}")

        let ilcOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        ilcOptions.WorkingDirectory = root
        ilcOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        ilcOptions.Arguments.Add("msbuild")
        ilcOptions.Arguments.Add(fixtureProject)
        ilcOptions.Arguments.Add("-t:IlcCompile")
        ilcOptions.Arguments.Add("-nr:false")
        ilcOptions.Arguments.Add("-p:Configuration=Release")
        ilcOptions.Arguments.Add("-p:RuntimeIdentifier=$rid")
        ilcOptions.Arguments.Add("-p:PublishAot=true")
        ilcOptions.Arguments.Add("-p:SelfContained=true")
        ilcOptions.Arguments.Add("-p:IlcUseEnvironmentalTools=true")
        ilcOptions.Arguments.Add("-p:UseArtifactsOutput=true")
        ilcOptions.Arguments.Add("-p:ArtifactsPath=$aotArtifacts")
        ilcOptions.Arguments.Add("--nologo")
        let ilcResult = await ChildProcessRunner.RunAsync(ilcOptions)
        let ilcOutput = ilcResult.StdoutUtf8 + "\n" + ilcResult.StderrUtf8

        Assert.NotEqual(0, ilcResult.ExitCode)
        Assert.Contains("IL2026", ilcOutput, StringComparison.Ordinal)
        Assert.Contains("IL3050", ilcOutput, StringComparison.Ordinal)

        // 2. ILLink trimmed publish (with ILLinkWarningLevel=5 from Directory.Build.props) must fail with IL2026.
        let trimArtifacts = temp.ChildPath("trim")
        let trimOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        trimOptions.WorkingDirectory = root
        trimOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        trimOptions.Arguments.Add("publish")
        trimOptions.Arguments.Add(fixtureProject)
        trimOptions.Arguments.Add("-c")
        trimOptions.Arguments.Add("Release")
        trimOptions.Arguments.Add("-r")
        trimOptions.Arguments.Add(rid)
        trimOptions.Arguments.Add("--self-contained")
        trimOptions.Arguments.Add("true")
        trimOptions.Arguments.Add("-nr:false")
        trimOptions.Arguments.Add("-p:PublishTrimmed=true")
        trimOptions.Arguments.Add("-p:UseArtifactsOutput=true")
        trimOptions.Arguments.Add("-p:ArtifactsPath=$trimArtifacts")
        trimOptions.Arguments.Add("--nologo")
        let trimResult = await ChildProcessRunner.RunAsync(trimOptions)
        let trimOutput = trimResult.StdoutUtf8 + "\n" + trimResult.StderrUtf8

        Assert.NotEqual(0, trimResult.ExitCode)
        Assert.Contains("IL2026", trimOutput, StringComparison.Ordinal)
    }

    @Fact
    public async func ZeroTestsFixture_FailsDotnetTestRun() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixtureProject = Path.Combine(
            root,
            "test",
            "Fixtures",
            "ZeroTestsFixture",
            "ZeroTestsFixture.gsproj"
        )
        using let temp = TestTempDirectory("zero-tests")
        let artifactsDir = temp.ChildPath("artifacts")

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("test")
        options.Arguments.Add(fixtureProject)
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")

        let result = await ChildProcessRunner.RunAsync(options)
        let combined = result.StdoutUtf8 + "\n" + result.StderrUtf8

        Assert.NotEqual(0, result.ExitCode)
        Assert.Contains("No test is available", combined, StringComparison.OrdinalIgnoreCase)
    }

    private async func BuildProjectAsync(repoRoot string, projectPath string, artifactsDir string) Task {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = repoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("build")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-c")
        options.Arguments.Add("Release")
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("-p:ContinuousIntegrationBuild=true")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")
        options.Arguments.Add("--nologo")

        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(
            result.ExitCode == 0,
            "Build failed for '$projectPath':\n${result.StdoutUtf8}\n${result.StderrUtf8}"
        )
    }

    private func FindSingleFile(rootDir string, fileName string) string {
        let matches = Directory.GetFiles(rootDir, fileName, SearchOption.AllDirectories)
        Assert.True(matches.Length > 0, "Expected to find '$fileName' under '$rootDir'.")
        return matches[0]
    }

    private func Sha256Hex(filePath string) string {
        let bytes = File.ReadAllBytes(filePath)
        let hash = SHA256.HashData(bytes)
        return Convert.ToHexString(hash)
    }
}
