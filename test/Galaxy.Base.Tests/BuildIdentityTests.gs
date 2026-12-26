package Galaxy.Base.Tests

import Galaxy.Base
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Text.Json
import System.Threading.Tasks
import System.Xml.Linq
import Xunit

internal shared class EarlyBuildIdentityConsumer {
    public let CapturedOrganizationName string = BuildIdentity.OrganizationName
    public let CapturedPackageName string = BuildIdentity.PackageName
    public let CapturedVersionPrefix string = BuildIdentity.VersionPrefix
    public let CapturedVersion string = BuildIdentity.Version
    public let CapturedCommit string = BuildIdentity.Commit
    public let CapturedRid string = BuildIdentity.Rid
    public let CapturedBuildForm string = BuildIdentity.BuildForm
    public let CapturedCiRunId string = BuildIdentity.CiRunId
}

public class BuildIdentityTests {
    @Fact
    public async func BuildIdentity_MatchesVersionPropsGitHeadAndCiRunId() Task {
        let root = RepoPaths.FindRepoRoot()
        let versionPropsPath = Path.Combine(root, "version.props")
        Assert.True(File.Exists(versionPropsPath), "Expected central version source at '$versionPropsPath'.")

        let doc = XDocument.Load(versionPropsPath)
        let expectedVersionPrefix = doc.Descendants("VersionPrefix").FirstOrDefault()?.Value?.Trim()
        Assert.False(string.IsNullOrWhiteSpace(expectedVersionPrefix))

        let expectedCommit = await ResolveExpectedCommitAsync(root)
        Assert.False(string.IsNullOrWhiteSpace(expectedCommit))

        let expectedCiRunId = ResolveExpectedCiRunId()
        let expectedVersionOverride = Environment.GetEnvironmentVariable("GALAXY_EXPECTED_VERSION")

        Assert.Equal("intergalactive", BuildIdentity.OrganizationName)
        Assert.Equal("Galaxy", BuildIdentity.PackageName)
        Assert.Equal(expectedVersionPrefix, BuildIdentity.VersionPrefix)
        if !string.IsNullOrWhiteSpace(expectedVersionOverride) {
            Assert.Equal(expectedVersionOverride.Trim(), BuildIdentity.Version)
        } else {
            Assert.StartsWith(expectedVersionPrefix, BuildIdentity.Version, StringComparison.Ordinal)
        }
        Assert.Equal(expectedCommit, BuildIdentity.Commit)
        Assert.Equal(expectedCiRunId, BuildIdentity.CiRunId)
        Assert.False(string.IsNullOrWhiteSpace(BuildIdentity.Rid))
        Assert.False(string.IsNullOrWhiteSpace(BuildIdentity.BuildForm))
    }

    private async func ResolveExpectedCommitAsync(repoRoot string) Task[string] {
        let explicitCommit = Environment.GetEnvironmentVariable("GalaxyGitCommit")
        if !string.IsNullOrWhiteSpace(explicitCommit) {
            return explicitCommit.Trim()
        }
        let githubSha = Environment.GetEnvironmentVariable("GITHUB_SHA")
        if !string.IsNullOrWhiteSpace(githubSha) {
            return githubSha.Trim()
        }
        let gitResult = await RunGitRevParseHeadAsync(repoRoot)
        if gitResult.ExitCode == 0 && !string.IsNullOrWhiteSpace(gitResult.StdoutUtf8) {
            return gitResult.StdoutUtf8.Trim()
        }
        return "unknown"
    }

    private func ResolveExpectedCiRunId() string {
        let explicitExpected = Environment.GetEnvironmentVariable("GALAXY_EXPECTED_CI_RUN_ID")
        if !string.IsNullOrWhiteSpace(explicitExpected) {
            return explicitExpected.Trim()
        }
        let galaxyCiRunId = Environment.GetEnvironmentVariable("GalaxyCiRunId")
        if !string.IsNullOrWhiteSpace(galaxyCiRunId) {
            return galaxyCiRunId.Trim()
        }
        let galaxyBuildRunId = Environment.GetEnvironmentVariable("GalaxyBuildRunId")
        if !string.IsNullOrWhiteSpace(galaxyBuildRunId) {
            return galaxyBuildRunId.Trim()
        }
        let githubRunId = Environment.GetEnvironmentVariable("GITHUB_RUN_ID")
        if !string.IsNullOrWhiteSpace(githubRunId) {
            return githubRunId.Trim()
        }
        return "local"
    }

    @Fact
    public func StaticInitializer_ReadsShippedBuildIdentityWithoutUninitializedDefaults() {
        Assert.Equal(BuildIdentity.OrganizationName, EarlyBuildIdentityConsumer.CapturedOrganizationName)
        Assert.Equal(BuildIdentity.PackageName, EarlyBuildIdentityConsumer.CapturedPackageName)
        Assert.Equal(BuildIdentity.VersionPrefix, EarlyBuildIdentityConsumer.CapturedVersionPrefix)
        Assert.Equal(BuildIdentity.Version, EarlyBuildIdentityConsumer.CapturedVersion)
        Assert.Equal(BuildIdentity.Commit, EarlyBuildIdentityConsumer.CapturedCommit)
        Assert.Equal(BuildIdentity.Rid, EarlyBuildIdentityConsumer.CapturedRid)
        Assert.Equal(BuildIdentity.BuildForm, EarlyBuildIdentityConsumer.CapturedBuildForm)
        Assert.Equal(BuildIdentity.CiRunId, EarlyBuildIdentityConsumer.CapturedCiRunId)

        Assert.Equal("intergalactive", EarlyBuildIdentityConsumer.CapturedOrganizationName)
        Assert.Equal("Galaxy", EarlyBuildIdentityConsumer.CapturedPackageName)
        Assert.False(string.IsNullOrWhiteSpace(EarlyBuildIdentityConsumer.CapturedVersionPrefix))
        Assert.False(string.IsNullOrWhiteSpace(EarlyBuildIdentityConsumer.CapturedCommit))
    }

    @Fact
    public func BuildIdentityFormatting_ProducesConsistentJsonAndKeyValues() {
        let json = BuildIdentityFormatting.ToJson()
        using let doc = JsonDocument.Parse(json)
        let root = doc.RootElement

        Assert.Equal(BuildIdentity.OrganizationName, root.GetProperty("organizationName").GetString())
        Assert.Equal(BuildIdentity.PackageName, root.GetProperty("packageName").GetString())
        Assert.Equal(BuildIdentity.VersionPrefix, root.GetProperty("versionPrefix").GetString())
        Assert.Equal(BuildIdentity.Version, root.GetProperty("version").GetString())
        Assert.Equal(BuildIdentity.Commit, root.GetProperty("commit").GetString())
        Assert.Equal(BuildIdentity.Rid, root.GetProperty("rid").GetString())
        Assert.Equal(BuildIdentity.BuildForm, root.GetProperty("buildForm").GetString())
        Assert.Equal(BuildIdentity.CiRunId, root.GetProperty("ciRunId").GetString())

        let kv = BuildIdentityFormatting.ToKeyValues()
        Assert.Contains("organizationName=${BuildIdentity.OrganizationName}", kv, StringComparison.Ordinal)
        Assert.Contains("version=${BuildIdentity.Version}", kv, StringComparison.Ordinal)
        Assert.Contains("commit=${BuildIdentity.Commit}", kv, StringComparison.Ordinal)
    }

    @Fact
    @Trait("Cost", "BuildContract")
    public async func IdentityProbe_EmbedsOverriddenVersionSuffixRidFormCommitAndRunId() Task {
        let root = RepoPaths.FindRepoRoot()
        let probeProject = Path.Combine(root, "tools", "IdentityProbe", "IdentityProbe.gsproj")
        let fakeCommit = "0123456789abcdef0123456789abcdef01234567"

        using let temp = TestTempDirectory("identity-probe")
        let artifactsDir = temp.ChildPath("artifacts")

        let build = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        build.WorkingDirectory = root
        build.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        build.EnvironmentVariables["Version"] = nil
        build.EnvironmentVariables["VersionSuffix"] = nil
        build.Arguments.Add("build")
        build.Arguments.Add(probeProject)
        build.Arguments.Add("-c")
        build.Arguments.Add("Release")
        build.Arguments.Add("-nr:false")
        build.Arguments.Add("--nologo")
        build.Arguments.Add("-p:GalaxyVersionSuffix=ci.77")
        build.Arguments.Add("-p:GalaxyGitCommit=$fakeCommit")
        build.Arguments.Add("-p:GalaxyBuildRid=linux-x64")
        build.Arguments.Add("-p:GalaxyBuildForm=aot")
        build.Arguments.Add("-p:GalaxyCiRunId=555123")
        build.Arguments.Add("-p:UseArtifactsOutput=true")
        build.Arguments.Add("-p:ArtifactsPath=$artifactsDir")

        let buildResult = await ChildProcessRunner.RunAsync(build)
        Assert.True(buildResult.ExitCode == 0, "IdentityProbe build failed:\n${buildResult.StdoutUtf8}\n${buildResult.StderrUtf8}")

        let dllMatches = Directory.GetFiles(Path.Combine(artifactsDir, "bin"), "IdentityProbe.dll", SearchOption.AllDirectories)
        Assert.NotEmpty(dllMatches)

        let run = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        run.WorkingDirectory = root
        run.Arguments.Add(dllMatches[0])
        let runResult = await ChildProcessRunner.RunAsync(run)
        Assert.True(runResult.ExitCode == 0, "IdentityProbe run failed:\n${runResult.StdoutUtf8}\n${runResult.StderrUtf8}")

        using let doc = JsonDocument.Parse(runResult.StdoutUtf8.Trim())
        let jsonRoot = doc.RootElement
        Assert.Equal("intergalactive", jsonRoot.GetProperty("organizationName").GetString())
        Assert.Equal("Galaxy", jsonRoot.GetProperty("packageName").GetString())
        Assert.Equal(BuildIdentity.VersionPrefix, jsonRoot.GetProperty("versionPrefix").GetString())
        Assert.Equal("${BuildIdentity.VersionPrefix}-ci.77", jsonRoot.GetProperty("version").GetString())
        Assert.Equal(fakeCommit, jsonRoot.GetProperty("commit").GetString())
        Assert.Equal("linux-x64", jsonRoot.GetProperty("rid").GetString())
        Assert.Equal("aot", jsonRoot.GetProperty("buildForm").GetString())
        Assert.Equal("555123", jsonRoot.GetProperty("ciRunId").GetString())
    }

    @Fact
    @Trait("Cost", "BuildContract")
    public async func IdentityProbe_EmbedsExplicitVersionOverride() Task {
        let root = RepoPaths.FindRepoRoot()
        let probeProject = Path.Combine(root, "tools", "IdentityProbe", "IdentityProbe.gsproj")

        using let temp = TestTempDirectory("identity-probe-version")
        let artifactsDir = temp.ChildPath("artifacts")

        let build = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        build.WorkingDirectory = root
        build.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        build.Arguments.Add("build")
        build.Arguments.Add(probeProject)
        build.Arguments.Add("-c")
        build.Arguments.Add("Release")
        build.Arguments.Add("-nr:false")
        build.Arguments.Add("--nologo")
        build.Arguments.Add("-p:Version=0.1.0-preview.7")
        build.Arguments.Add("-p:UseArtifactsOutput=true")
        build.Arguments.Add("-p:ArtifactsPath=$artifactsDir")

        let buildResult = await ChildProcessRunner.RunAsync(build)
        Assert.True(buildResult.ExitCode == 0, "IdentityProbe build failed:\n${buildResult.StdoutUtf8}\n${buildResult.StderrUtf8}")

        let dllMatches = Directory.GetFiles(Path.Combine(artifactsDir, "bin"), "IdentityProbe.dll", SearchOption.AllDirectories)
        Assert.NotEmpty(dllMatches)

        let run = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        run.WorkingDirectory = root
        run.Arguments.Add(dllMatches[0])
        let runResult = await ChildProcessRunner.RunAsync(run)
        Assert.True(runResult.ExitCode == 0, "IdentityProbe run failed:\n${runResult.StdoutUtf8}\n${runResult.StderrUtf8}")

        using let doc = JsonDocument.Parse(runResult.StdoutUtf8.Trim())
        let jsonRoot = doc.RootElement
        Assert.Equal(BuildIdentity.VersionPrefix, jsonRoot.GetProperty("versionPrefix").GetString())
        Assert.Equal("0.1.0-preview.7", jsonRoot.GetProperty("version").GetString())
    }

    @Fact
    public async func ToolsProjects_InheritProductAotAndTrimAnalyzersFromDirectoryBuildProps() Task {
        let root = RepoPaths.FindRepoRoot()
        let probeProject = Path.Combine(root, "tools", "IdentityProbe", "IdentityProbe.gsproj")

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("msbuild")
        options.Arguments.Add(probeProject)
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-getProperty:IsAotCompatible,IsTrimmable,JsonSerializerIsReflectionEnabledByDefault")

        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "MSBuild property query failed:\n${result.StdoutUtf8}\n${result.StderrUtf8}")

        Assert.Contains("\"IsAotCompatible\": \"true\"", result.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("\"IsTrimmable\": \"true\"", result.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("\"JsonSerializerIsReflectionEnabledByDefault\": \"false\"", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @Fact
    @Trait("Cost", "BuildContract")
    public async func GalaxyBase_PartitionsIntermediateAndOutputPathsByBuildIdentity() Task {
        let root = RepoPaths.FindRepoRoot()
        let baseProject = Path.Combine(root, "src", "Galaxy.Base", "Galaxy.Base.gsproj")

        // 1. Default layout (UseArtifactsOutput=false): distinct OutputPath and IntermediateOutputPath, shared BaseIntermediateOutputPath.
        let (defaultInt, defaultOut, defaultBaseInt) = await QueryOutputPathsAsync(root, baseProject, []string{"-p:Configuration=Release"})
        let (aotInt, aotOut, aotBaseInt) = await QueryOutputPathsAsync(
            root,
            baseProject,
            []string{"-p:Configuration=Release", "-p:GalaxyBuildRid=linux-x64", "-p:GalaxyBuildForm=aot"}
        )

        Assert.Equal(defaultBaseInt, aotBaseInt)
        Assert.NotEqual(defaultInt, aotInt)
        Assert.NotEqual(defaultOut, aotOut)
        Assert.Contains("id-linux-x64-aot", aotInt, StringComparison.Ordinal)
        Assert.Contains("id-linux-x64-aot", aotOut, StringComparison.Ordinal)

        // 2. Artifacts layout (UseArtifactsOutput=true): building both identities against the same ArtifactsPath
        // keeps both BuildIdentity.g.gs and both Galaxy.Base.dll files separate without overwriting either.
        using let temp = TestTempDirectory("identity-partition")
        let sharedArtifacts = temp.ChildPath("shared-artifacts")

        let (artDefInt, artDefOut, artDefBaseInt) = await QueryOutputPathsAsync(
            root,
            baseProject,
            []string{"-p:Configuration=Release", "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=$sharedArtifacts"}
        )
        let (artAotInt, artAotOut, artAotBaseInt) = await QueryOutputPathsAsync(
            root,
            baseProject,
            []string{
                "-p:Configuration=Release",
                "-p:UseArtifactsOutput=true",
                "-p:ArtifactsPath=$sharedArtifacts",
                "-p:GalaxyBuildRid=linux-x64",
                "-p:GalaxyBuildForm=aot"
            }
        )

        Assert.Equal(artDefBaseInt, artAotBaseInt)
        Assert.NotEqual(artDefInt, artAotInt)
        Assert.NotEqual(artDefOut, artAotOut)

        await BuildGalaxyBaseAsync(root, baseProject, sharedArtifacts, Array.Empty[string]())
        await BuildGalaxyBaseAsync(
            root,
            baseProject,
            sharedArtifacts,
            []string{"-p:GalaxyBuildRid=linux-x64", "-p:GalaxyBuildForm=aot"}
        )

        let defaultGenerated = Path.Combine(artDefInt, "BuildIdentity.g.gs")
        let aotGenerated = Path.Combine(artAotInt, "BuildIdentity.g.gs")
        Assert.True(File.Exists(defaultGenerated), "Expected default BuildIdentity.g.gs at '$defaultGenerated'.")
        Assert.True(File.Exists(aotGenerated), "Expected AOT BuildIdentity.g.gs at '$aotGenerated'.")

        let defaultSource = File.ReadAllText(defaultGenerated)
        let aotSource = File.ReadAllText(aotGenerated)
        Assert.Contains("public const Rid string = \"portable\"", defaultSource, StringComparison.Ordinal)
        Assert.Contains("public const BuildForm string = \"jit\"", defaultSource, StringComparison.Ordinal)
        Assert.Contains("public const Rid string = \"linux-x64\"", aotSource, StringComparison.Ordinal)
        Assert.Contains("public const BuildForm string = \"aot\"", aotSource, StringComparison.Ordinal)

        Assert.True(File.Exists(Path.Combine(artDefOut, "Galaxy.Base.dll")))
        Assert.True(File.Exists(Path.Combine(artAotOut, "Galaxy.Base.dll")))
    }

    private async func QueryOutputPathsAsync(
        repoRoot string,
        projectPath string,
        extraArgs []string
    ) Task[(string, string, string)] {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = repoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("msbuild")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-p:TargetFramework=net11.0")
        for arg in extraArgs {
            options.Arguments.Add(arg)
        }
        options.Arguments.Add("-getProperty:IntermediateOutputPath,OutputPath,BaseIntermediateOutputPath")

        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "MSBuild query failed:\n${result.StdoutUtf8}\n${result.StderrUtf8}")

        using let doc = JsonDocument.Parse(result.StdoutUtf8)
        let props = doc.RootElement.GetProperty("Properties")
        let intPath = props.GetProperty("IntermediateOutputPath").GetString() ?? ""
        let outPath = props.GetProperty("OutputPath").GetString() ?? ""
        let baseIntPath = props.GetProperty("BaseIntermediateOutputPath").GetString() ?? ""
        return (intPath, outPath, baseIntPath)
    }

    private async func BuildGalaxyBaseAsync(
        repoRoot string,
        projectPath string,
        artifactsDir string,
        extraArgs []string
    ) Task {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = repoRoot
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.Add("build")
        options.Arguments.Add(projectPath)
        options.Arguments.Add("-c")
        options.Arguments.Add("Release")
        options.Arguments.Add("-f")
        options.Arguments.Add("net11.0")
        options.Arguments.Add("-nr:false")
        options.Arguments.Add("--nologo")
        options.Arguments.Add("-p:UseArtifactsOutput=true")
        options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")
        for arg in extraArgs {
            options.Arguments.Add(arg)
        }

        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "Galaxy.Base build failed:\n${result.StdoutUtf8}\n${result.StderrUtf8}")
    }

    private async func RunGitRevParseHeadAsync(repoRoot string) ChildProcessResult {
        let options = ChildProcessOptions("git")
        options.WorkingDirectory = repoRoot
        options.Arguments.Add("-c")
        options.Arguments.Add("safe.directory=*")
        options.Arguments.Add("rev-parse")
        options.Arguments.Add("HEAD")
        return await ChildProcessRunner.RunAsync(options)
    }
}
