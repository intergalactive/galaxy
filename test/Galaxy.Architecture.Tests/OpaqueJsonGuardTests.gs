package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import Xunit
import Xunit.Abstractions

public class OpaqueJsonGuardTests {
    private let output ITestOutputHelper

    public init(output ITestOutputHelper) {
        this.output = output
    }

    shared {
        private let fixtureOwners IReadOnlySet[string] = HashSet[string](StringComparer.Ordinal) { "OpaqueJsonFixture.OpaqueCopy" }

        private func FixtureFindings() []OpaqueJsonFinding {
            using let image = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "OpaqueJsonFixture.dll"))
            return OpaqueJsonGuard.Check(image, fixtureOwners)
        }

        private func Single(findings []OpaqueJsonFinding, method string) OpaqueJsonFinding ->
            Assert.Single(findings, finding -> finding.Location.Contains("::$method calls", StringComparison.Ordinal))
    }

    @Fact
    public func ProductAssembliesMatchReviewedSuppressions() {
        let root = RepoPaths.FindRepoRoot()
        let timer = Stopwatch.StartNew()
        let findings = List[OpaqueJsonFinding]()
        let scanned = HashSet[string](StringComparer.Ordinal)
        let types = HashSet[string](StringComparer.Ordinal)
        for path in File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "registration-guard-products.txt")) {
            using let image = ManagedAssembly(path)
            Assert.True(scanned.Add(image.Name), "Duplicate product: ${image.Name}")
            for handle in image.Metadata.TypeDefinitions {
                let _ = types.Add(image.TypeName(image.Metadata.GetTypeDefinition(handle)))
            }
            findings.AddRange(OpaqueJsonGuard.Check(image, OpaqueJsonGuard.ProductOpaqueOwners))
        }
        output.WriteLine("Scanned ${scanned.Count} product assemblies with ${findings.Count} findings in ${timer.ElapsedMilliseconds} ms.")
        for required in []string{"Galaxy.Base", "Galaxy.Contracts", "Galaxy.Runtime.Core", "Galaxy.Runtime.Tools", "Galaxy.Runtime"} {
            Assert.Contains(required, scanned)
        }
        for owner in OpaqueJsonGuard.ProductOpaqueOwners {
            Assert.True(types.Contains(owner), "Opaque owner is not a product type: $owner")
        }

        let path = Path.Combine(root, "test", "Galaxy.Architecture.Tests", "opaque-json-suppressions.txt")
        let text = File.ReadAllText(path)
        Assert.DoesNotContain("\r", text, StringComparison.Ordinal)
        Assert.True(text.EndsWith("\n", StringComparison.Ordinal), "Suppressions must be LF-terminated.")
        let lines = File.ReadAllLines(path)
        if Environment.GetEnvironmentVariable("GALAXY_REGENERATE_OPAQUE_JSON_SUPPRESSIONS") == "1" {
            let artifacts = Path.Combine(root, "artifacts")
            let _ = Directory.CreateDirectory(artifacts)
            File.WriteAllText(Path.Combine(artifacts, "opaque-json-suppressions.candidate.txt"),
                string.Join("\n", OpaqueJsonSuppressions.Candidate(findings.ToArray(), lines)) + "\n")
        }
        let remaining = OpaqueJsonSuppressions.Apply(findings.ToArray(), lines)
        Assert.True(remaining.Length == 0, string.Join("\n", remaining))
    }

    @Fact
    public func FixtureRejectsDefaultDepthAndOpaqueDecoding() {
        let findings = FixtureFindings()
        let depth = []string{"DocumentDefault", "ElementDefault", "NodeDefault", "ReaderDefault", "StateWithoutDepth",
                             "OptionsWithoutDepth", "MoveNext", "Suppressed"}
        for method in depth {
            Assert.Equal(OpaqueJsonGuard.DefaultParseDepth, Single(findings, method).Rule)
        }
        let asyncFinding = Single(findings, "MoveNext")
        Assert.StartsWith("DefaultParseDepth|OpaqueJsonFixture|OpaqueJsonFixture.DepthCases|DocumentDefaultAsync(", asyncFinding.Key)
        Assert.EndsWith("|System.Text.Json.JsonDocument::ParseAsync(System.IO.Stream, System.Text.Json.JsonDocumentOptions, " +
            "System.Threading.CancellationToken):System.Threading.Tasks.Task`1<System.Text.Json.JsonDocument>#1", asyncFinding.Key)
        let opaque = findings.Where(finding -> finding.Rule == OpaqueJsonGuard.DecodesOpaqueJson).ToArray()
        Assert.Equal(5, opaque.Length)
        Assert.All(opaque, finding -> Assert.Contains("OpaqueJsonFixture.OpaqueCopy", finding.Location))
        Assert.Contains(opaque, finding -> finding.Location.Contains("::Name calls System.Text.Json.JsonProperty::get_Name"))
        Assert.Contains(opaque, finding -> finding.Location.Contains("::Text calls System.Text.Json.JsonElement::GetString"))
        Assert.Contains(opaque, finding -> finding.Location.Contains("::Copy calls System.Text.Json.JsonElement::WriteTo"))
        Assert.Contains(opaque, finding -> finding.Location.Contains("::CopyProperty calls System.Text.Json.JsonProperty::WriteTo"))
        Assert.Contains(opaque, finding -> finding.Location.Contains("OpaqueJsonFixture.OpaqueCopy+") &&
            finding.Location.Contains("calls System.Text.Json.JsonElement::GetString"))
        Assert.Equal(depth.Length + opaque.Length, findings.Length)
    }

    @Fact
    public func SuppressionsRequireExactReviewedFindings() {
        let findings = FixtureFindings()
        let suppressed = Single(findings, "Suppressed")
        let stale = "DefaultParseDepth|OpaqueJsonFixture|OpaqueJsonFixture.DepthCases|Removed():Void|" +
            "System.Text.Json.JsonElement::Parse(String, System.Text.Json.JsonDocumentOptions):System.Text.Json.JsonElement#1"
        let remaining = OpaqueJsonSuppressions.Apply(findings, []string{
            "# comment", "$stale | Fixture: removed call.", "${suppressed.Key} | tracked by #391: Fixture known violation."
        })
        Assert.DoesNotContain(suppressed.Report(), remaining)
        Assert.Contains("StaleOpaqueJsonSuppression: $stale", remaining)
        Assert.Equal(findings.Length, remaining.Length)

        let invalid = OpaqueJsonSuppressions.Apply([]OpaqueJsonFinding{suppressed}, []string{
            "z | Fixture: later.", "${suppressed.Key} | ", "a | Fixture.", "a | Fixture again.", "no separator",
            "b | TODO(#issue-1): placeholder.", "c | tracked by #x: not a number.", "d | tracked by #708: "
        })
        let placeholder = "reason must not be a placeholder; use 'tracked by #<number>: <reason>' for a known violation"
        Assert.Contains("Opaque JSON suppression line 6: $placeholder", invalid)
        Assert.Contains("Opaque JSON suppression line 7: $placeholder", invalid)
        Assert.Contains("Opaque JSON suppression line 8: $placeholder", invalid)
        Assert.Contains("Opaque JSON suppression line 2: key and reason are required", invalid)
        Assert.Contains("Opaque JSON suppression line 4: duplicate key 'a'", invalid)
        Assert.Contains("Opaque JSON suppression line 5: expected '<suppression key> | <reason>'", invalid)
        Assert.Contains("Opaque JSON suppressions must be sorted by key (ordinal).", invalid)
        Assert.Contains(suppressed.Report(), invalid)

        let twice = []OpaqueJsonFinding{suppressed, suppressed}
        let ambiguous = OpaqueJsonSuppressions.Apply(twice, []string{"${suppressed.Key} | Fixture: reviewed."})
        Assert.Contains("AmbiguousOpaqueJsonSuppression: ${suppressed.Key} matches 2 findings", ambiguous)
    }

    @Fact
    public func CandidateKeepsReviewedReasonsAndLeavesNewFindingsBlank() {
        let findings = FixtureFindings()
        let suppressed = Single(findings, "Suppressed")
        let candidate = OpaqueJsonSuppressions.Candidate(findings, []string{
            "${suppressed.Key} | Fixture: reviewed.", "stale | Fixture: removed."
        })
        Assert.Equal(OpaqueJsonSuppressions.Header, candidate.Take(OpaqueJsonSuppressions.Header.Length))
        let entries = candidate.Skip(OpaqueJsonSuppressions.Header.Length).ToArray()
        Assert.Equal(findings.Length, entries.Length)
        Assert.Contains("${suppressed.Key} | Fixture: reviewed.", entries)
        Assert.DoesNotContain(entries, entry -> entry.StartsWith("stale", StringComparison.Ordinal))
        Assert.Equal(findings.Length - 1, entries.Count(entry -> entry.EndsWith(" | ", StringComparison.Ordinal)))
        Assert.Equal(entries.OrderBy(entry -> entry, StringComparer.Ordinal), entries)
    }
}
