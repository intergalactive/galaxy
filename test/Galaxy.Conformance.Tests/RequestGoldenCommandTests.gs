package Galaxy.Conformance.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text
import System.Threading.Tasks
import Xunit

public class RequestGoldenCommandTests {
    @Theory
    @InlineData("CI", "false")
    @InlineData("CI", "")
    @InlineData("GITHUB_ACTIONS", "false")
    @InlineData("TF_BUILD", "false")
    @InlineData("JENKINS_URL", "false")
    @InlineData("BUILDKITE", "false")
    @InlineData("GITLAB_CI", "false")
    @InlineData("TEAMCITY_VERSION", "false")
    @InlineData("", "")
    public async func UpdateRequiresALocalCommandAndPreservesCaptureBytes(ciVariable string, value string) Task {
        using let work = TestTempDirectory("request-golden")
        let capture = work.ChildPath("capture.json")
        let golden = work.ChildPath("test.request.golden.json")
        let original = Encoding.UTF8.GetBytes("{\"messages\":[]}\n")
        let updated = Encoding.UTF8.GetBytes("{\"messages\":[]}\r\n")
        File.WriteAllBytes(capture, updated)
        File.WriteAllBytes(golden, original)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.Timeout = TimeSpan.FromSeconds(30)
        for variable in []string{"CI", "GITHUB_ACTIONS", "TF_BUILD", "JENKINS_URL", "BUILDKITE", "GITLAB_CI", "TEAMCITY_VERSION"} {
            options.EnvironmentVariables[variable] = nil
        }
        if ciVariable.Length > 0 { options.EnvironmentVariables[ciVariable] = value }
        options.Arguments.AddRange([]string{
            Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll"), "golden", "--update", capture, golden
        })
        let result = await ChildProcessRunner.RunAsync(options)
        if ciVariable.Length > 0 {
            Assert.Equal(1, result.ExitCode)
            Assert.Contains("$ciVariable is set", result.StderrUtf8)
            Assert.Equal[uint8](original, File.ReadAllBytes(golden))
        } else {
            Assert.True(result.ExitCode == 0, result.StderrUtf8)
            Assert.Equal[uint8](updated, File.ReadAllBytes(golden))
        }
    }
}
