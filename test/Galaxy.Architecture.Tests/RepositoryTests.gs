package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Base.Strings
import Galaxy.Testing.Common
import Galaxy.Tools.StringCatalog
import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Text.RegularExpressions
import System.Xml.Linq
import Xunit

public class RepositoryTests {
    private let root string = RepoPaths.FindRepoRoot()

    @Fact
    public func SolutionProductAssembliesRespectLayeringAndStringOwnership() {
        let solution = XDocument.Load(Path.Combine(root, "Galaxy.slnx"))
        let index = CatalogIndex.Read(File.ReadAllText(Path.Combine(root, "strings", "strings.index.json")))
        let lint = LiteralLint(index, InterfaceStrings.Entries, File.ReadLines(Path.Combine(root, "strings", "literal-lint-allowlist.txt")))
        let products = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for project in solution.Descendants("Project") {
            let path = project.Attribute("Path")!!.Value.Replace('\\', '/')
            if !path.StartsWith("src/", StringComparison.OrdinalIgnoreCase) {
                continue
            }
            let doc = XDocument.Load(Path.Combine(root, path))
            var name = Path.GetFileNameWithoutExtension(path)
            for element in doc.Descendants("AssemblyName") {
                name = element.Value
            }
            using let assembly = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "$name.dll"))
            Assert.Equal(name, assembly.Name)
            Assert.True(products.Add(name), "Duplicate product: $name")
            Assert.True(LayeringRules.Classify(name) != Tier.External, "No tier mapped for $name")
            Assert.Empty(LayeringRules.Check(assembly))
            lint.Check(assembly)
        }
        for required in []string{"Galaxy.Base", "Galaxy.Contracts", "Galaxy.Runtime.Core", "Galaxy.Runtime.Tools",
                                 "Galaxy.Runtime", "galaxy-runtime", "galaxy"} {
            Assert.Contains(required, products)
        }
    }

    @Fact
    public func SourceRuntimeAssembliesRespectConfigurationAndHostBoundaries() {
        let products = Directory.GetFiles(Path.Combine(root, "src"), "*.gsproj", SearchOption.AllDirectories)
        let builtPaths = List[string](Directory.EnumerateFiles(AppContext.BaseDirectory, "*.dll"))
        let scanned = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for path in products {
            let bin = Path.Combine(Path.GetDirectoryName(path)!!, "bin")
            if Directory.Exists(bin) {
                builtPaths.AddRange(Directory.EnumerateFiles(bin, "*.dll", SearchOption.AllDirectories))
            }
            let doc = XDocument.Load(path)
            var name = Path.GetFileNameWithoutExtension(path)
            for element in doc.Descendants("AssemblyName") {
                name = element.Value
            }
            if !ExplicitConfigurationGuard.AppliesTo(name) {
                continue
            }
            using let assembly = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "$name.dll"))
            Assert.Equal(name, assembly.Name)
            Assert.True(scanned.Add(name), "Duplicate runtime product: $name")
            let violations = ExplicitConfigurationGuard.Check(assembly)
            Assert.True(violations.Length == 0, string.Join("\n", violations))
            Assert.Empty(HostCallbackGuard.Check(assembly))
        }
        for required in []string{"Galaxy.Base", "Galaxy.Runtime.Core", "Galaxy.Runtime", "galaxy-runtime"} {
            Assert.Contains(required, scanned)
        }
        let omitted = FindUnscannedRuntimeAssemblies(scanned, builtPaths)
        Assert.True(omitted.Length == 0, "Runtime assemblies missing from environment guard scan: ${string.Join(", ", omitted)}")
    }

    @Fact
    public func InventoryCheckReportsABuiltRuntimeAssemblyOmittedFromTheScan() {
        let scanned = HashSet[string](StringComparer.OrdinalIgnoreCase){"Galaxy.Runtime.Core"}
        let paths = []string{
            Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Core.dll"),
            Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.dll"),
            Path.Combine(AppContext.BaseDirectory, "galaxy.dll")
        }
        Assert.Equal([]string{"Galaxy.Runtime"}, FindUnscannedRuntimeAssemblies(scanned, paths))
        let _ = scanned.Add("Galaxy.Runtime")
        Assert.Empty(FindUnscannedRuntimeAssemblies(scanned, paths))
    }

    private func FindUnscannedRuntimeAssemblies(scanned HashSet[string], builtPaths IEnumerable[string]) []string {
        let omitted = SortedSet[string](StringComparer.OrdinalIgnoreCase)
        for path in builtPaths {
            try {
                if let name = AssemblyName.GetAssemblyName(path).Name {
                    if ExplicitConfigurationGuard.AppliesTo(name) && !scanned.Contains(name) {
                        let _ = omitted.Add(name)
                    }
                }
            } catch (BadImageFormatException) {
                // Native DLLs can be present in publish output.
            }
        }
        return List[string](omitted).ToArray()
    }

    @Fact
    public func SolutionProductAssembliesRespectAsyncDisciplineAndNullableComparisonRules() {
        let allowlistPath = Path.Combine(root, "test", "Galaxy.Architecture.Tests", "async-blocking-allowlist.txt")
        Assert.True(File.Exists(allowlistPath), "Missing blocking allowlist: $allowlistPath")
        let rawText = File.ReadAllText(allowlistPath)
        Assert.DoesNotContain("\r", rawText, StringComparison.Ordinal)
        Assert.True(rawText.EndsWith("\n", StringComparison.Ordinal), "Allowlist must be LF-terminated.")

        let lines = File.ReadAllLines(allowlistPath)
        let activeLines = List[string]()
        for line in lines {
            let trimmed = line.Trim()
            if trimmed.Length > 0 && !trimmed.StartsWith("#", StringComparison.Ordinal) {
                activeLines.Add(trimmed)
            }
        }
        let sortedActive = List[string](activeLines)
        sortedActive.Sort(StringComparer.Ordinal)
        Assert.Equal(sortedActive, activeLines)

        let allowlist = BlockingAllowlist.Parse(lines)
        Assert.Empty(allowlist.FormatErrors)

        let solution = XDocument.Load(Path.Combine(root, "Galaxy.slnx"))
        let assemblies = List[ManagedAssembly]()
        let products = HashSet[string](StringComparer.OrdinalIgnoreCase)
        try {
            for project in solution.Descendants("Project") {
                let path = project.Attribute("Path")!!.Value.Replace('\\', '/')
                if !path.StartsWith("src/", StringComparison.OrdinalIgnoreCase) &&
                   !path.StartsWith("conformance/", StringComparison.OrdinalIgnoreCase) {
                    continue
                }
                let doc = XDocument.Load(Path.Combine(root, path))
                var name = Path.GetFileNameWithoutExtension(path)
                for element in doc.Descendants("AssemblyName") {
                    name = element.Value
                }
                let assembly = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "$name.dll"))
                assemblies.Add(assembly)
                Assert.True(products.Add(name), "Duplicate product: $name")
            }
            for required in []string{"Galaxy.Base", "Galaxy.Contracts", "Galaxy.Runtime.Core", "Galaxy.Runtime", "galaxy-runtime", "galaxy",
                                     "Galaxy.Conformance.Runner", "Galaxy.Conformance.Patterns", "Galaxy.Conformance.Protocol",
                                     "galaxy-conformance-dotnet", "galaxy-conformance-peer", "galaxy-conformance-selftest-driver"} {
                Assert.Contains(required, products)
            }
            let suppressionPath = Path.Combine(root, "test", "Galaxy.Architecture.Tests", "async-discipline-suppressions.txt")
            let diagnostics = AsyncDiscipline.CheckDiagnostics(assemblies.ToArray(), allowlist)
            let suppressions = File.ReadAllLines(suppressionPath)
            if Environment.GetEnvironmentVariable("GALAXY_REGENERATE_ASYNC_SUPPRESSIONS") == "1" {
                let artifacts = Path.Combine(root, "artifacts")
                let _ = Directory.CreateDirectory(artifacts)
                let candidate = AsyncSuppressions.Candidate(diagnostics, suppressions)
                File.WriteAllText(Path.Combine(artifacts, "async-discipline-suppressions.candidate.txt"),
                    string.Join("\n", candidate) + "\n")
            }
            let violations = AsyncSuppressions.Apply(diagnostics, suppressions)
            let findings = List[string](violations)
            for assembly in assemblies {
                findings.AddRange(NullableCompareGuard.Check(assembly))
            }
            for path in File.ReadLines(Path.Combine(AppContext.BaseDirectory, "nullable-guard-alternate-outputs.txt")) {
                if !File.Exists(path) {
                    findings.Add("Missing product assembly for nullable comparison scan: $path. Build Galaxy.slnx for all target frameworks before running this test.")
                    continue
                }
                using let assembly = ManagedAssembly(path)
                for finding in NullableCompareGuard.Check(assembly) {
                    findings.Add("$finding [$path]")
                }
            }
            Assert.True(findings.Count == 0, string.Join("\n", findings))
        } finally {
            for assembly in assemblies {
                assembly.Dispose()
            }
        }
    }

    @Fact
    public func ExposedCoreMatchesReviewedAllowlist() {
        using let assembly = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Core.dll"))
        let path = Path.Combine(root, "test", "Galaxy.Architecture.Tests", "core-exposed.txt")
        let lines = File.ReadAllLines(path)
        let sorted = SortedSet[string](lines, StringComparer.Ordinal)
        Assert.Equal(string.Join("\n", sorted) + "\n", File.ReadAllText(path))
        let errors = CoreExposure(assembly).Check(lines)
        Assert.True(errors.Length == 0, string.Join("\n", errors))
    }

    @Fact
    public func AdrFilesCarryNumberTitleStatusAndDate() {
        let numbered = Regex("^(\\d{4})-[a-z0-9]+(-[a-z0-9]+)*\\.md$", RegexOptions.CultureInvariant)
        let status = Regex("^- \\*\\*Status:\\*\\* (Proposed|Accepted|Deprecated|Superseded by (ADR-\\d{4}|\\[ADR-\\d{4}\\]\\(\\d{4}-[a-z0-9-]+\\.md\\)))(; .+)?$",
            RegexOptions.CultureInvariant | RegexOptions.Multiline)
        let date = Regex("^- \\*\\*Date:\\*\\* \\d{4}-\\d{2}-\\d{2}$", RegexOptions.CultureInvariant | RegexOptions.Multiline)
        let seen = HashSet[string](StringComparer.Ordinal)
        let errors = List[string]()
        for path in Directory.GetFiles(Path.Combine(root, "docs", "adr"), "*.md") {
            let name = Path.GetFileName(path)
            if name == "README.md" { continue }
            let match = numbered.Match(name)
            if !match.Success {
                errors.Add("$name: expected NNNN-kebab-case-title.md")
                continue
            }
            let number = match.Groups[1].Value
            if !seen.Add(number) { errors.Add("$name: duplicate ADR number $number") }
            let lines = File.ReadAllLines(path)
            if lines.Length == 0 || !lines[0].StartsWith("# ADR-$number: ", StringComparison.Ordinal) {
                errors.Add("$name: first line must be '# ADR-$number: Title'")
            }
            let header = string.Join("\n", ArraySegment[string](lines, 0, Math.Min(lines.Length, 8)))
            if !status.IsMatch(header) { errors.Add("$name: missing or invalid Status line") }
            if !date.IsMatch(header) { errors.Add("$name: missing or invalid Date line") }
        }
        Assert.True(seen.Count > 0)
        Assert.True(errors.Count == 0, string.Join("\n", errors))
    }

    @Fact
    public func PullRequestTemplateRequiresR3ChoiceAndRationale() {
        let path = Path.Combine(root, ".github", "pull_request_template.md")
        Assert.True(File.Exists(path), "Missing pull request template: $path")
        Assert.True(HasR3Checklist(File.ReadAllText(path)), "Missing R3 checklist with ordered options and rationale.")
    }

    @Fact
    public func MentionOfR3WithoutChecklistDoesNotPass() {
        let path = Path.Combine(root, "test", "Fixtures", "Architecture", "missing-r3.md")
        Assert.False(HasR3Checklist(File.ReadAllText(path)))
    }

    private func HasR3Checklist(text string) bool {
        let pattern = "(?im)^- \\[ \\] .*\\bR3\\b.*\\boption\\b.*\\bwhy\\b.*\n" +
                      " +1\\. .*Core or a base.*\n" +
                      " +2\\. .*leaf.*existing dispatch table.*\n" +
                      " +3\\. .*last resort.*registration seam.*leaf.*Core"
        return Regex.IsMatch(text, pattern, RegexOptions.CultureInvariant)
    }
}
