package Galaxy.Conformance.Tests

import Galaxy.Conformance
import Galaxy.Testing.Common
import System
import System.IO
import System.Text.Json
import System.Threading.Tasks
import System.Xml
import Xunit

internal class SuiteFixture : IDisposable {
    private let directory TestTempDirectory = TestTempDirectory("conformance-suite")
    internal prop Root string -> directory.Path
    internal prop FileName string -> directory.ChildPath("scenarios/options/options-002.json")

    internal init() {
        let source = Path.Combine(RepoPaths.FindRepoRoot(), "conformance")
        for dir in []string{"schema", "manifests", "recordings", "scenarios/options", "coverage", "spec-tables"} {
            let _ = Directory.CreateDirectory(directory.ChildPath(dir))
        }
        for file in []string{"spec-tables/baseline.json", "schema/scenario.schema.json", "schema/manifest.schema.json"} {
            File.Copy(Path.Combine(source, file), directory.ChildPath(file))
        }
        for sdk in []string{"dotnet", "python", "typescript"} {
            Write("manifests/$sdk.json", "{\"skip\":[]}")
        }
        Write("retired-ids.json", "[]")
        Scenario("{\"op\":\"client.ping\"}", "")
    }

    internal func Scenario(steps string, fields string) {
        File.WriteAllText(FileName, "{\"id\":\"options-002\",\"title\":\"fixture\",\"tier\":\"wire\"," +
                          "\"covers\":[\"16 §4.2\"],\"steps\":[$steps]$fields}")
    }

    internal func Write(file string, text string) {
        File.WriteAllText(directory.ChildPath(file), text)
    }

    internal func Replace(from string, to string) {
        File.WriteAllText(FileName, File.ReadAllText(FileName).Replace(from, to))
    }

    internal func Reject(message string) {
        let ex = Assert.Throws[InvalidDataException](() -> ConformanceSuite(Root))
        Assert.Contains(message, ex.Message, StringComparison.Ordinal)
    }

    public func Dispose() {
        directory.Dispose()
    }
}

public class SuiteTests {
    @Fact
    public func RepositoryScenariosManifestsAndCoveragePass() {
        let suite = ConformanceSuite(Path.Combine(RepoPaths.FindRepoRoot(), "conformance"))
        suite.CheckCoverage(false, false)
    }

    @Fact
    public func CoverageRegenerationPreservesUnitReferencesButNotStaleScenarios() {
        using let fixture = SuiteFixture()
        let reference = "\"01-2-U999\":[\"xunit:Example.ProviderTests.ValidatesConfig\"]"
        fixture.Write("coverage/existing.json", "{$reference,\"SDK options validation\":[\"stale-999\"]}")
        ConformanceSuite(fixture.Root).CheckCoverage(true, false, "new.json")
        let path = Path.Combine(fixture.Root, "coverage", "existing.json")
        let result = SuiteJson.Read(path)
        Assert.Equal("xunit:Example.ProviderTests.ValidatesConfig", result.GetProperty("01-2-U999")[0].GetString())
        Assert.DoesNotContain("stale-999", result.GetRawText())
        let added = SuiteJson.Read(Path.Combine(fixture.Root, "coverage", "new.json"))
        Assert.False(added.TryGetProperty("01-2-U999", out _))
        Assert.Equal("options-002", added.GetProperty("16 §4.2")[0].GetString())
    }

    @Fact
    public func CoverageAndSpecTablesMergeAcrossFragments() {
        using let fixture = SuiteFixture()
        fixture.Write("spec-tables/P03.40.json", "{\"testCoverage\":{\"01-U999@P03\":[\"slice-test\"]}}")
        fixture.Write("coverage/P03.40.json", "{\"01-U999@P03\":[\"slice-test\"]}")
        fixture.Write("coverage/P03.41.json", "{\"01-2-U999\":[\"xunit:Example.ProviderTests.ValidatesConfig\"]}")
        let suite = ConformanceSuite(fixture.Root)
        suite.CheckCoverage(true, false, "fixture.json")
        suite.CheckCoverage(false, false)
        let result = SuiteJson.Read(Path.Combine(fixture.Root, "coverage", "P03.40.json"))
        Assert.Equal("slice-test", result.GetProperty("01-U999@P03")[0].GetString())
        let unit = SuiteJson.Read(Path.Combine(fixture.Root, "coverage", "P03.41.json"))
        Assert.Equal("xunit:Example.ProviderTests.ValidatesConfig", unit.GetProperty("01-2-U999")[0].GetString())
    }

    @Theory
    @InlineData("coverage", "{\"01-U999\":[]}", "01-U999")
    @InlineData("spec-tables", "{\"testCoverage\":{\"01-U999@P03\":[]}}", "01-U999@P03")
    @InlineData("spec-tables", "{\"requiredSections\":[\"section-999\"]}", "section-999")
    public func DuplicateFragmentKeysNameBothFiles(dir string, fragment string, key string) {
        using let fixture = SuiteFixture()
        fixture.Write("$dir/Z.json", fragment)
        fixture.Write("$dir/A.json", fragment)
        let ex = Assert.Throws[InvalidDataException](() -> ConformanceSuite(fixture.Root))
        Assert.Contains("duplicate key '$key'", ex.Message, StringComparison.Ordinal)
        Assert.StartsWith(Path.Combine(fixture.Root, dir, "Z.json"), ex.Message, StringComparison.Ordinal)
        Assert.Contains(Path.Combine(fixture.Root, dir, "A.json"), ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public func RequiredSectionsFollowOrdinalFragmentOrder() {
        using let fixture = SuiteFixture()
        fixture.Write("spec-tables/a.json", "{\"requiredSections\":[\"a-section\"]}")
        fixture.Write("spec-tables/Z.json", "{\"requiredSections\":[\"z-section-2\",\"z-section-1\"]}")
        let suite = ConformanceSuite(fixture.Root)
        Assert.Equal("z-section-2", suite.Missing[0])
        Assert.Equal("z-section-1", suite.Missing[1])
        Assert.Equal("a-section", suite.Missing[2])
    }

    @Theory
    @InlineData("coverage", "{", "invalid JSON")
    @InlineData("coverage", "[]", "expected JSON Object")
    @InlineData("coverage", "{\"01-U999\":[false]}", "expected JSON String")
    @InlineData("spec-tables", "{\"testCoverage\":[]}", "expected JSON Object")
    public func MalformedFragmentsNameTheSource(dir string, fragment string, diagnostic string) {
        using let fixture = SuiteFixture()
        fixture.Write("$dir/invalid.json", fragment)
        let ex = Assert.Throws[InvalidDataException](() -> ConformanceSuite(fixture.Root))
        Assert.Contains(Path.Combine(fixture.Root, dir, "invalid.json"), ex.Message, StringComparison.Ordinal)
        Assert.Contains(diagnostic, ex.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{}", "")
    @InlineData("{\"op\":\"unknown\"}", "")
    @InlineData("{\"op\":\"client.new\",\"expect\":{\"error\":{\"kind\":\"other\"}}}", "")
    @InlineData("{\"op\":\"client.new\",\"expect\":{\"result\":1,\"error\":{\"kind\":\"timeout\"}}}", "")
    @InlineData("{\"op\":\"client.new\",\"args\":{\"hooks\":{\"onPreToolUse\":{\"delayMs\":10}}}}", "")
    @InlineData("{\"op\":\"client.new\",\"args\":{\"onPermissionRequest\":{\"sequence\":[]}}}", "")
    @InlineData("{\"op\":\"client.new\",\"args\":{\"onUserInputRequest\":{\"sequence\":[{\"noResult\":true}]}}}", "")
    @InlineData("{\"op\":\"client.new\",\"args\":{\"onPermissionRequest\":{\"delayMs\":1,\"then\":{\"store\":\"memory\"}}}}", "")
    @InlineData("{\"op\":\"observe\",\"args\":{\"expect\":[{}],\"withinMs\":-1}}", "")
    @InlineData("{\"op\":\"observe\",\"args\":{\"expect\":[{}]},\"async\":true}", "")
    @InlineData("{\"op\":\"observe\",\"args\":{\"expect\":[{}]},\"expect\":{\"result\":null}}", "")
    @InlineData("{\"op\":\"observe\",\"args\":{\"expect\":[{}]},\"expectFor\":{\"python\":{\"divergence\":\"Cancelling a call (§5.1)\",\"expect\":{\"result\":null}}}}", "")
    @InlineData("{\"op\":\"client.ping\",\"id\":\"s\",\"async\":true},{\"op\":\"await\",\"args\":{\"step\":\"s\"},\"async\":true}", "")
    @InlineData("{\"op\":\"client.ping\",\"id\":\"s\",\"async\":true},{\"op\":\"cancel\",\"args\":{\"step\":\"s\"},\"async\":true}", "")
    @InlineData("{\"op\":\"cancel\"}", "")
    @InlineData("{\"op\":\"rpc\",\"args\":{\"method\":\"ping\"}}", "")
    @InlineData("{\"op\":\"client.start\"}", ",\"peer\":[{\"anyOrder\":[{\"exit\":{\"code\":1}}]}]")
    @InlineData("{\"op\":\"client.start\"}", ",\"peer\":[{\"reply\":{\"to\":\"a\",\"result\":{},\"error\":{}}}]")
    @InlineData("{\"op\":\"client.start\"}", ",\"peer\":[{\"wait\":{\"step\":\"a\",\"ms\":1}}]")
    @InlineData("{\"op\":\"client.start\"}", ",\"recording\":\"wrong-tier\"")
    public func SchemaRejectsInvalidStepsAndScripts(step string, extra string) {
        using let fixture = SuiteFixture()
        fixture.Scenario(step, extra)
        fixture.Reject("schema validation")
    }

    @Fact
    public func SuiteAcceptsExponentSpellingOfAnIntegralObservationDeadline() {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"observe\",\"args\":{\"expect\":[{}],\"withinMs\":50e-1}}", "")
        let suite = ConformanceSuite(fixture.Root)
        Assert.Single(suite.Scenarios)
    }

    @Theory
    @InlineData("0e-1000", true)
    @InlineData("1e-1000", false)
    public func SuiteValidatesExactPeerAndExpectedErrorIntegers(number string, valid bool) {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.ping\",\"expect\":{\"error\":{\"kind\":\"rpcError\",\"code\":0e-1000}}}",
            ",\"peer\":{\"incarnations\":[[{\"wait\":{\"ms\":0e-1000}},{\"quiet\":{\"ms\":0e-1000}},{\"exit\":{\"code\":$number}}]]}")
        if valid {
            let scenario = ConformanceSuite(fixture.Root).Scenarios["options-002"]
            let script = scenario.GetProperty("peer").GetProperty("incarnations")[0]
            Assert.Equal(number, script[2].GetProperty("exit").GetProperty("code").GetRawText())
        } else {
            fixture.Reject("/peer/incarnations/0/2/exit/code: code must be an integer")
        }
    }

    @Theory
    @InlineData("5.5")
    @InlineData("5.00000000000000000000000000001")
    @InlineData("21474836480e-1")
    public func SuiteRejectsNonIntegralAndOutOfRangeObservationDeadlines(deadline string) {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"observe\",\"args\":{\"expect\":[{}],\"withinMs\":$deadline}}", "")
        fixture.Reject("/steps/0/args/withinMs: withinMs must be an integer from 0 through 2147483647")
    }

    @Fact
    public func SynchronousControlsAcceptPendingCallAndExplicitErrorProblems() {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.new\",\"id\":\"s\",\"async\":true}," +
                         "{\"op\":\"cancel\",\"async\":false,\"args\":{\"step\":\"s\"}}," +
                         "{\"op\":\"await\",\"async\":false,\"args\":{\"step\":\"s\"}," +
                         "\"expect\":{\"error\":{\"kind\":\"optionsError\",\"problems\":[\"invalid option\"]}}}," +
                         "{\"op\":\"observe\",\"async\":false,\"args\":{\"expect\":[{}],\"withinMs\":0}}", "")
        let _ = ConformanceSuite(fixture.Root)
    }

    @Fact
    public func SchemaAcceptsNestedBehaviorsAndPeerIncarnations() {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.createSession\",\"args\":{\"as\":\"s\",\"config\":{" +
            "\"onPermissionRequest\":{\"sequence\":[{\"noResult\":true},{\"delayMs\":2,\"then\":{\"return\":null}}]}," +
            "\"hooks\":{\"onPreToolUse\":{\"throw\":\"bad\"}}," +
            "\"tools\":[{\"name\":\"tool\",\"handler\":{\"waitForCancel\":true}}]," +
            "\"createSessionFsProvider\":{\"store\":\"memory\"}}}}",
            ",\"peer\":{\"incarnations\":[[" +
            "{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}},{\"reply\":{\"to\":\"p\",\"result\":null}}," +
            "{\"send\":{\"method\":\"ask\",\"params\":{},\"as\":\"q\"}},{\"expectResponse\":{\"to\":\"q\",\"error\":{}}}," +
            "{\"anyOrder\":[{\"expect\":{\"method\":\"another\"}}]},{\"expectCancel\":{\"to\":\"p\"}}," +
            "{\"wait\":{\"ms\":1}},{\"stderr\":{\"text\":\"notice\"}},{\"stdout\":{\"text\":\"ready\"}}," +
            "{\"quiet\":{\"ms\":1}},{\"closeTransport\":{}},{\"exit\":{\"code\":0}}],[]]}")
        let _ = ConformanceSuite(fixture.Root)
    }

    @Fact
    public func WrongFormDuplicateMisplacedAndRetiredIdsAreRejected() {
        using let fixture = SuiteFixture()
        fixture.Replace("options-002", "options-02")
        fixture.Reject("schema validation")
        fixture.Replace("options-02", "unknown-123")
        fixture.Reject("expected scenarios/")
        fixture.Replace("unknown-123", "options-002")
        let duplicate = Path.Combine(fixture.Root, "scenarios", "options", "options-003.json")
        File.Copy(fixture.FileName, duplicate)
        fixture.Reject("duplicate scenario id")
        File.Delete(duplicate)
        fixture.Write("retired-ids.json", "[\"options-002\"]")
        fixture.Reject("retired id")
    }

    @Theory
    @InlineData("missing.yaml", "recording")
    @InlineData("../retired-ids.json", "schema validation")
    @InlineData("..\\\\retired-ids.json", "schema validation")
    @InlineData("C:outside", "schema validation")
    @InlineData("/absolute", "schema validation")
    public func RecordingMustExistAndStayUnderRecordings(file string, diagnostic string) {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.new\"}", ",\"recording\":\"$file\"")
        fixture.Replace("\"wire\"", "\"runtime\"")
        fixture.Reject(diagnostic)
    }

    @Fact
    public func RuntimeRecordingAcceptsFileButNotSymlink() {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.new\"}", ",\"recording\":\"fixture.yaml\"")
        fixture.Replace("\"wire\"", "\"runtime\"")
        fixture.Write("recordings/fixture.yaml", "version: 1")
        let _ = ConformanceSuite(fixture.Root)
        if !OperatingSystem.IsWindows() {
            let path = Path.Combine(fixture.Root, "recordings", "fixture.yaml")
            File.Delete(path)
            let _ = File.CreateSymbolicLink(path, "../retired-ids.json")
            fixture.Reject("recording")
        }
    }

    @Fact
    public func RuntimeGoldenAcceptsTheSpecEventTypeArray() {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.new\"}", ",\"golden\":[\"user.message\",\"session.idle\"]")
        fixture.Replace("\"wire\"", "\"runtime\"")
        let _ = ConformanceSuite(fixture.Root)
    }

    @Fact
    public func RuntimeGoldenMustBeAFileInTheGoldensDirectory() {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"rpc\",\"id\":\"create\",\"args\":{\"method\":\"session.create\",\"params\":{}}}," +
            "{\"op\":\"rpc\",\"id\":\"send\",\"args\":{\"method\":\"session.send\",\"params\":{}}}",
            ",\"eventGolden\":{\"file\":\"turn.events.golden.json\",\"through\":\"session.run_settled\"," +
            "\"afterStep\":\"send\",\"sessionFrom\":\"create\"}")
        fixture.Replace("\"wire\"", "\"runtime\"")
        fixture.Reject("eventGolden must name an existing file under goldens/")
        let _ = Directory.CreateDirectory(Path.Combine(fixture.Root, "goldens"))
        fixture.Write("goldens/turn.events.golden.json", "[]")
        let _ = ConformanceSuite(fixture.Root)
        fixture.Replace("\"afterStep\":\"send\"", "\"afterStep\":\"unknown\"")
        fixture.Reject("eventGolden.afterStep must name a scenario step")
        fixture.Replace("turn.events.golden.json", "../turn.events.golden.json")
        fixture.Reject("schema validation")
    }

    @Fact
    public func OnlyLaterAndNotPlannedCellsForThisSdkCanSkip() {
        using let fixture = SuiteFixture()
        let skip = "{\"skip\":[{\"id\":\"options-002\",\"feature\":\"inprocess (§5.5)\",\"reason\":\"not yet available\"}]}"
        fixture.Write("manifests/python.json", skip)
        let suite = ConformanceSuite(fixture.Root)
        Assert.True(suite.Skips["python"].ContainsKey("options-002"))
        fixture.Write("manifests/dotnet.json", skip)
        fixture.Reject("cannot justify")
        fixture.Write("manifests/dotnet.json", skip.Replace("inprocess (§5.5)", "Constructor validation (§4.2)"))
        fixture.Reject("cannot justify")
        // No v1 cell currently says "not planned"; exercise that status on a private copy.
        let path = Path.Combine(fixture.Root, "spec-tables", "baseline.json")
        fixture.Write("spec-tables/baseline.json", File.ReadAllText(path).Replace("\"later\"", "\"not planned\""))
        fixture.Write("manifests/dotnet.json", skip.Replace("inprocess (§5.5)", "MessagePack (§5.7)"))
        let _ = ConformanceSuite(fixture.Root)
    }

    @Fact
    public func DivergencesRequireExactRowAndSdk() {
        using let fixture = SuiteFixture()
        fixture.Scenario("{\"op\":\"client.ping\",\"expectFor\":{\"python\":{\"divergence\":\"Cancelling a call (§5.1)\"," +
                         "\"expect\":{\"error\":{\"kind\":\"cancelled\"}}}}}", "")
        let _ = ConformanceSuite(fixture.Root)
        fixture.Replace("python", "typescript")
        fixture.Reject("no divergence")
        fixture.Replace("typescript", "python")
        fixture.Replace("Cancelling a call (§5.1)", "Async model")
        fixture.Reject("no divergence")
    }

    @Fact
    public func DriftFailsEvenWhenStrictCoverageIsOff() {
        using let fixture = SuiteFixture()
        let suite = ConformanceSuite(fixture.Root)
        suite.CheckCoverage(true, false, "fixture.json")
        suite.CheckCoverage(false, false)
        File.AppendAllText(Path.Combine(fixture.Root, "coverage", "fixture.json"), "\n")
        let ex = Assert.Throws[InvalidDataException](() -> suite.CheckCoverage(false, false))
        Assert.Contains("fixture.json differs", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public func StrictGateFailsWhenOnlyCoveringScenarioRemoved() {
        using let fixture = SuiteFixture()
        let required = SuiteJson.Read(Path.Combine(fixture.Root, "spec-tables", "baseline.json")).GetProperty("requiredSections")
        fixture.Replace("[\"16 §4.2\"]", required.GetRawText())
        ConformanceSuite(fixture.Root).CheckCoverage(true, true, "fixture.json")
        fixture.Replace("\"16 §5.1\",", "")
        let suite = ConformanceSuite(fixture.Root)
        suite.CheckCoverage(true, false)
        let ex = Assert.Throws[InvalidDataException](() -> suite.CheckCoverage(false, true))
        Assert.Contains("16 §5.1", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func CommandLineLaunchesFixtureAndPropagatesDriverFailure() Task {
        using let fixture = SuiteFixture()
        using let runner = TestTempDirectory("conformance-dll-only")
        for path in Directory.EnumerateFiles(AppContext.BaseDirectory, "*.dll") {
            File.Copy(path, runner.ChildPath(Path.GetFileName(path)))
        }
        for extension in []string{"runtimeconfig.json", "deps.json"} {
            let file = "Galaxy.Conformance.Runner.$extension"
            File.Copy(Path.Combine(AppContext.BaseDirectory, file), runner.ChildPath(file))
        }
        ConformanceSuite(fixture.Root).CheckCoverage(true, false, "fixture.json")
        let driver = if OperatingSystem.IsWindows() { "ConformanceDriver.exe" } else { "ConformanceDriver" }
        let report = Path.Combine(fixture.Root, "report.xml")
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = fixture.Root
        options.Timeout = TimeSpan.FromSeconds(30)
        options.Arguments.AddRange([]string{
            runner.ChildPath("Galaxy.Conformance.Runner.dll"), "run",
            "--sdk", "dotnet", "--driver", Path.Combine(AppContext.BaseDirectory, driver),
            "--junit", report, "--root", fixture.Root
        })
        let first = await ChildProcessRunner.RunAsync(options)
        Assert.True(first.ExitCode == 0, first.StderrUtf8)
        fixture.Scenario("{\"op\":\"client.stop\"}", "")
        let second = await ChildProcessRunner.RunAsync(options)
        Assert.Equal(1, second.ExitCode)
        let doc = XmlDocument()
        doc.Load(report)
        Assert.Equal(1, doc.SelectNodes("//testcase/failure")!!.Count)
    }
}
