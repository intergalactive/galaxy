package Galaxy.Architecture.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Threading.Tasks
import Xunit

internal shared class FixtureTools {
    internal func Project(name string) string {
        return Path.Combine(RepoPaths.FindRepoRoot(), "test", "Fixtures", "Architecture", name, "$name.gsproj")
    }

    internal async func RunAllowFailure(executable string, arguments []string) Task[ChildProcessResult] {
        let options = ChildProcessOptions(executable)
        options.WorkingDirectory = RepoPaths.FindRepoRoot()
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.AddRange(arguments)
        return await ChildProcessRunner.RunAsync(options)
    }

    internal async func Run(executable string, arguments []string) Task[string] {
        let result = await RunAllowFailure(executable, arguments)
        Assert.True(result.ExitCode == 0, "$executable ${string.Join(" ", arguments)}\n${result.StdoutUtf8}\n${result.StderrUtf8}")
        return result.StdoutUtf8 + result.StderrUtf8
    }

    internal async func TryBuild(project string, artifacts string) Task[ChildProcessResult] {
        return await RunAllowFailure(RepoPaths.ResolveDotnetPath(), []string{
            "build", Project(project), "-c", "Release", "-nr:false",
            "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=$artifacts"
        })
    }

    internal async func Build(project string, artifacts string) Task[string] {
        let _ = await Run(RepoPaths.ResolveDotnetPath(), []string{
            "build", Project(project), "-c", "Release", "-nr:false",
            "-p:UseArtifactsOutput=true", "-p:ArtifactsPath=$artifacts"
        })
        return Path.Combine(artifacts, "bin", project, "release")
    }
}
