package Galaxy.Base.Tests

import Galaxy.Base.Yaml
import Galaxy.Testing.Common
import Galaxy.Testing.Yaml
import System
import System.Collections.Generic
import System.IO
import System.Threading.Tasks
import Xunit

public class YamlReaderTests {
    @Fact
    public func RecordingAndConsumerProfilesProduceExpectedTreesAndErrors() {
        let _ = EvaluateFixtures()
    }

    @Fact
    public func StringInputRejectsLoneSurrogates() {
        let error = Assert.Throws[YamlParseException](() -> {
            let _ = YamlNodeReader.Parse("key: a\uD800b\n", 64, YamlConstructs.Recordings)
        })
        Assert.Equal(YamlErrorKind.Encoding, error.Kind)
    }

    @SkippableFact
    public async func FullyTrimmedNativeAotYamlProbeMatchesJit() Task {
        let ciRid = Environment.GetEnvironmentVariable("TARGET_RID")
        Skip.If(Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true" && ciRid != "linux-x64",
            "The Linux x64 matrix leg runs the shared YAML probe.")

        let expected = EvaluateFixtures()
        let root = RepoPaths.FindRepoRoot()
        let fixture = Path.Combine(root, "test", "Fixtures", "ConnectionTokenProbe", "ConnectionTokenProbe.gsproj")
        let scratch = Path.Combine(root, "out", "yaml-aot-test-${Guid.NewGuid():N}")
        let artifacts = Path.Combine(scratch, "artifacts")
        let published = Path.Combine(scratch, "published")
        try {
            let _ = await Run(root, RepoPaths.ResolveDotnetPath(), []string{
                "publish", fixture, "-c", "Release", "-r", RepoPaths.GetCurrentPortableRid(),
                "-p:PublishAot=true", "-p:TrimMode=full", "-p:YamlProbeOnly=true", "--artifacts-path", artifacts,
                "-o", published, "-warnaserror", "-nr:false"
            })
            let exe = if OperatingSystem.IsWindows() { "ConnectionTokenProbe.exe" } else { "ConnectionTokenProbe" }
            let actual = await Run(root, Path.Combine(published, exe), Array.Empty[string]())
            Assert.Equal(expected, actual.Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries))
        } finally {
            if Directory.Exists(scratch) {
                Directory.Delete(scratch, true)
            }
        }
    }

    private func EvaluateFixtures() []string {
        let results = List[string]()
        for fixture in YamlReaderFixtures.All() {
            let actual = YamlReaderFixtures.Evaluate(fixture)
            Assert.True(actual == fixture.Expected, "${fixture.Name}\nExpected: ${fixture.Expected}\nActual:   $actual")
            results.Add("${fixture.Name}:$actual")
        }
        return results.ToArray()
    }

    private async func Run(root string, executable string, arguments []string) Task[string] {
        let options = ChildProcessOptions(executable)
        options.WorkingDirectory = root
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.AddRange(arguments)
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, "$executable ${string.Join(" ", arguments)}\n${result.StdoutUtf8}\n${result.StderrUtf8}")
        return result.StdoutUtf8
    }
}
