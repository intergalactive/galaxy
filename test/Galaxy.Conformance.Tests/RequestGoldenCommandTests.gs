package Galaxy.Conformance.Tests

import Galaxy.Testing.Common
import System
import System.IO
import System.Text
import System.Threading.Tasks
import Xunit

public class RequestGoldenCommandTests {
    @Theory
    @InlineData("CI")
    @InlineData("GITHUB_ACTIONS")
    @InlineData("")
    public async func UpdateRequiresALocalCommandAndPreservesCaptureBytes(ciVariable string) Task {
        using let work = TestTempDirectory("request-golden")
        let capture = work.ChildPath("capture.json")
        let golden = work.ChildPath("test.request.golden.json")
        let original = Encoding.UTF8.GetBytes("{\"messages\":[]}\n")
        let updated = Encoding.UTF8.GetBytes("{\"messages\":[]}\r\n")
        File.WriteAllBytes(capture, updated)
        File.WriteAllBytes(golden, original)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.Timeout = TimeSpan.FromSeconds(30)
        options.EnvironmentVariables["CI"] = nil
        options.EnvironmentVariables["GITHUB_ACTIONS"] = nil
        if ciVariable.Length > 0 { options.EnvironmentVariables[ciVariable] = "true" }
        options.Arguments.AddRange([]string{
            Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll"), "golden", "--update", capture, golden
        })
        let result = await ChildProcessRunner.RunAsync(options)
        if ciVariable.Length > 0 {
            Assert.Equal(1, result.ExitCode)
            Assert.Contains("can only be updated locally", result.StderrUtf8)
            Assert.Equal[uint8](original, File.ReadAllBytes(golden))
        } else {
            Assert.True(result.ExitCode == 0, result.StderrUtf8)
            Assert.Equal[uint8](updated, File.ReadAllBytes(golden))
        }
    }
}
