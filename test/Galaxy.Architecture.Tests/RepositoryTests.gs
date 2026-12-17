package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Text.RegularExpressions
import System.Xml.Linq
import Xunit

public class RepositoryTests {
    private let root string = RepoPaths.FindRepoRoot()

    @Fact
    public func SolutionProductAssembliesRespectLayering() {
        let solution = XDocument.Load(Path.Combine(root, "Galaxy.slnx"))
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
        }
        for required in []string{"Galaxy.Base", "Galaxy.Runtime.Core", "Galaxy.Runtime", "galaxy-runtime", "galaxy"} {
            Assert.Contains(required, products)
        }
    }

    @Fact
    public func SolutionProductAssembliesRespectAsyncDiscipline() {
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
                if !path.StartsWith("src/", StringComparison.OrdinalIgnoreCase) {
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
            for required in []string{"Galaxy.Base", "Galaxy.Runtime.Core", "Galaxy.Runtime", "galaxy-runtime", "galaxy"} {
                Assert.Contains(required, products)
            }
            let violations = AsyncDiscipline.CheckAssemblies(assemblies.ToArray(), allowlist)
            Assert.True(violations.Length == 0, string.Join("\n", violations))
        } finally {
            for assembly in assemblies {
                assembly.Dispose()
            }
        }
    }

    @Fact
    public func SolutionRuntimeAssembliesRespectExplicitConfigurationGuard() {
        let solution = XDocument.Load(Path.Combine(root, "Galaxy.slnx"))
        let assemblies = List[ManagedAssembly]()
        let scanned = HashSet[string](StringComparer.OrdinalIgnoreCase)
        try {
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
                if !ExplicitConfigurationGuard.IsRuntimeAssembly(name) {
                    continue
                }
                let assembly = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "$name.dll"))
                assemblies.Add(assembly)
                Assert.True(scanned.Add(name), "Duplicate runtime product: $name")
            }
            for required in []string{"Galaxy.Base", "Galaxy.Runtime.Core", "Galaxy.Runtime", "galaxy-runtime"} {
                Assert.Contains(required, scanned)
            }
            Assert.DoesNotContain("galaxy", scanned)
            let violations = ExplicitConfigurationGuard.CheckAssemblies(assemblies.ToArray())
            Assert.True(violations.Length == 0, string.Join("\n", violations))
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
