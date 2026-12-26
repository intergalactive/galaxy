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

    @Theory
    @InlineData(42.0, "42")
    @InlineData(-0.0, "-0")
    @InlineData(1e20, "100000000000000000000")
    @InlineData(0.5, "0.5")
    @InlineData(0.00042, "0.00042")
    @InlineData(0.30000000000000004, "0.30000000000000004")
    @InlineData(1e-5, "1e-5")
    @InlineData(double.Epsilon, "5e-324")
    public func RecordingDecimalsRoundTripAsPlainScalars(number float64, expected string) {
        let text = YamlNumbers.FormatDecimal(number)
        Assert.Equal(expected, text)
        let node = YamlNodeReader.Parse(text, 512, YamlConstructs.Recordings)
        Assert.True(YamlNumbers.TryGetDecimal(node, out let read))
        Assert.Equal(BitConverter.DoubleToInt64Bits(number), BitConverter.DoubleToInt64Bits(read))
    }

    @Theory
    @InlineData("0.5", "5e-1", "0.5")
    @InlineData("1e-3", "+.0010", "0.001")
    @InlineData("1.", "001e0", "1")
    public func EquivalentResponseFormatNumbersHaveTheSameCanonicalText(left string, right string, expected string) {
        let first = YamlNodeReader.Parse("responseFormat: {minimum: $left}", 256, YamlConstructs.Recordings)
        let second = YamlNodeReader.Parse("responseFormat: {minimum: $right}", 256, YamlConstructs.Recordings)
        Assert.True(YamlNumbers.TryGetDecimal(first.Mapping!![0].Value.Mapping!![0].Value, out let a))
        Assert.True(YamlNumbers.TryGetDecimal(second.Mapping!![0].Value.Mapping!![0].Value, out let b))
        Assert.Equal(expected, YamlNumbers.FormatDecimal(a))
        Assert.Equal(expected, YamlNumbers.FormatDecimal(b))
    }

    @Theory
    @InlineData("\"0.5\"", "0.5")
    @InlineData("'1e-3'", "1e-3")
    @InlineData("\".inf\"", ".inf")
    public func QuotedRecordingScalarsNeverReadAsNumbers(text string, expected string) {
        let node = YamlNodeReader.Parse("retryAfter: $text", 256, YamlConstructs.Recordings).Mapping!![0].Value
        Assert.Equal(YamlScalarKind.String, node.ScalarKind)
        Assert.Equal(expected, node.Value)
        Assert.False(YamlNumbers.TryGetDecimal(node, out _))
    }

    @Fact
    public func OnlyExactYamlSpecialSpellingsAreNonFiniteNumbers() {
        let general = YamlConstructs.Recordings | YamlConstructs.NonFiniteFloatingPoint
        for text in []string{".nan", ".NaN", ".NAN", ".inf", ".Inf", ".INF",
            "+.inf", "+.Inf", "+.INF", "-.inf", "-.Inf", "-.INF"} {
            Assert.Equal(YamlScalarKind.Float, YamlNodeReader.Parse(text, 256, general).ScalarKind)
            let error = Assert.Throws[YamlParseException](() -> {
                let _ = YamlNodeReader.Parse("value: $text", 256, YamlConstructs.Recordings)
            })
            Assert.Equal(YamlErrorKind.UnsupportedConstruct, error.Kind)
            Assert.Equal(8, error.Column)
        }
        for text in []string{".iNf", "-.iNf", "+.iNf", ".nAn", "+.nan", "-.NaN", "NaN", "Infinity"} {
            let node = YamlNodeReader.Parse(text, 256, YamlConstructs.Recordings)
            Assert.Equal(YamlScalarKind.String, node.ScalarKind)
            Assert.Equal(text, node.Value)
        }
    }

    @Theory
    @InlineData(double.NaN)
    @InlineData(double.PositiveInfinity)
    @InlineData(double.NegativeInfinity)
    public func RecordingDecimalWriterRejectsNonFiniteValues(number float64) {
        Assert.Throws[ArgumentOutOfRangeException](() -> { let _ = YamlNumbers.FormatDecimal(number) })
    }

    @SkippableFact
    @Trait("Cost", "NativeParity")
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
