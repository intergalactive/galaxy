package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Base.Strings
import Galaxy.Testing.Common
import Galaxy.Tools.StringCatalog
import System
import System.Collections.Generic
import System.IO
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
        for required in []string{"Galaxy.Base", "Galaxy.Contracts", "Galaxy.Runtime.Core", "Galaxy.Runtime", "galaxy-runtime", "galaxy"} {
            Assert.Contains(required, products)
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
