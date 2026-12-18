package Galaxy.SchemaGen.Tests

import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import Xunit

public class WorkflowGateTests {
    @Fact
    public func CiWorkflowTriggersLintCompatAndGoldenOnSchemaChangesWithoutRedundantMatrixRuns() {
        let ciPath = Path.Combine(RepoPaths.FindRepoRoot(), ".github", "workflows", "ci.yml")
        Assert.True(File.Exists(ciPath), "Expected CI workflow at '$ciPath'.")
        let lines = File.ReadAllText(ciPath).Replace("\r\n", "\n").Split('\n')

        // Verify triggers include push (main + tags) and pull_request (including labeled/unlabeled).
        let onBlock = ExtractTopSection(lines, "on:")
        Assert.Contains(onBlock, l -> l.Trim() == "- main")
        Assert.Contains(onBlock, l -> l.Trim() == "tags:")
        Assert.Contains(onBlock, l -> l.Contains("labeled", StringComparison.Ordinal) && l.Contains("unlabeled", StringComparison.Ordinal))

        // Verify build-and-test skips labeled/unlabeled PR events and release tags (CI minute discipline),
        // and Alpine container configures git safe.directory for host-owned /work.
        let buildJob = ExtractJobSection(lines, "build-and-test")
        Assert.NotEmpty(buildJob)
        let buildIf = buildJob.FirstOrDefault(l -> l.TrimStart().StartsWith("if:", StringComparison.Ordinal))
        Assert.NotNull(buildIf)
        Assert.Contains("labeled", buildIf!!, StringComparison.Ordinal)
        Assert.Contains("unlabeled", buildIf!!, StringComparison.Ordinal)
        Assert.Contains("refs/tags/", buildIf!!, StringComparison.Ordinal)
        let buildText = string.Join("\n", buildJob)
        Assert.Contains("git config --global --add safe.directory /work", buildText, StringComparison.Ordinal)

        // Verify lightweight schema-gates job on ubuntu-24.04 runs lint, compat, and golden --check.
        let gateJob = ExtractJobSection(lines, "schema-gates")
        Assert.NotEmpty(gateJob)
        Assert.Contains(gateJob, l -> l.Trim() == "runs-on: ubuntu-24.04")
        let gateText = string.Join("\n", gateJob)

        // Must detect schema/, tools/Galaxy.SchemaGen/, and committed goldens changes.
        Assert.Contains("schema/", gateText, StringComparison.Ordinal)
        Assert.Contains("tools/Galaxy.SchemaGen/", gateText, StringComparison.Ordinal)
        Assert.Contains("src/Galaxy.Contracts/Generated/", gateText, StringComparison.Ordinal)

        // Must run lint, compat (with merge-base on PRs, github.event.before on main, prior v* tag on tags),
        // exact label membership (never CSV join spoofing), and golden --check.
        Assert.Contains("lint --schema-dir schema", gateText, StringComparison.Ordinal)
        Assert.Contains("compat --base-git", gateText, StringComparison.Ordinal)
        Assert.DoesNotContain("compat --base-dir", gateText, StringComparison.Ordinal)
        Assert.Contains("git merge-base", gateText, StringComparison.Ordinal)
        Assert.Contains("github.event.before", gateText, StringComparison.Ordinal)
        Assert.Contains("git describe --tags --abbrev=0 --match 'v*'", gateText, StringComparison.Ordinal)
        Assert.DoesNotContain("base_ref=HEAD", gateText, StringComparison.Ordinal)
        Assert.Contains("[.pull_request.labels[].name] | index(\"schema-break-ok\") != null", gateText, StringComparison.Ordinal)
        Assert.DoesNotContain("join(github.event.pull_request.labels", gateText, StringComparison.Ordinal)
        Assert.Contains("--waive-experimental", gateText, StringComparison.Ordinal)
        Assert.Contains("golden --check", gateText, StringComparison.Ordinal)
        Assert.Contains("fetch-depth: 0", gateText, StringComparison.Ordinal)
    }

    private func ExtractTopSection(lines []string, header string) []string {
        let result = List[string]()
        var inSection = false
        for line in lines {
            if !inSection {
                if line.TrimEnd() == header {
                    inSection = true
                }
                continue
            }
            if line.Length > 0 && !char.IsWhiteSpace(line[0]) && !line.StartsWith('#') {
                break
            }
            result.Add(line)
        }
        return result.ToArray()
    }

    private func ExtractJobSection(lines []string, jobName string) []string {
        let result = List[string]()
        var inJobs = false
        var inJob = false
        var jobIndent int32 = -1
        for line in lines {
            let trimmed = line.Trim()
            if !inJobs {
                if trimmed == "jobs:" {
                    inJobs = true
                }
                continue
            }
            if line.Length > 0 && !char.IsWhiteSpace(line[0]) && !line.StartsWith('#') {
                break
            }
            let indent = CountLeadingSpaces(line)
            if !inJob {
                if trimmed == "$jobName:" {
                    inJob = true
                    jobIndent = indent
                    result.Add(line)
                }
                continue
            }
            if trimmed.Length > 0 && !trimmed.StartsWith('#') && indent <= jobIndent {
                break
            }
            result.Add(line)
        }
        return result.ToArray()
    }

    private func CountLeadingSpaces(line string) int32 {
        var count = 0
        while count < line.Length && line[count] == ' ' {
            count++
        }
        return count
    }
}
