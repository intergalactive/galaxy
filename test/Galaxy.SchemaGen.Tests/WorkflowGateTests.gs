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

        let onBlock = ExtractTopSection(lines, "on:")
        Assert.Contains(onBlock, l -> l.Trim() == "- main")
        Assert.Contains(onBlock, l -> l.Trim() == "tags:")
        Assert.Contains(onBlock, l -> l.Trim() == "types: [opened, synchronize, reopened, labeled, unlabeled]")
        Assert.Contains(onBlock, l -> l.Trim() == "merge_group:")

        // Release tags skip the product matrix; Alpine configures git for the host-owned mount.
        let buildJob = ExtractJobSection(lines, "build-and-test")
        Assert.NotEmpty(buildJob)
        let buildIf = buildJob.FirstOrDefault(l -> l.TrimStart().StartsWith("if:", StringComparison.Ordinal))
        Assert.NotNull(buildIf)
        Assert.Contains("refs/tags/", buildIf!!, StringComparison.Ordinal)
        Assert.Contains(buildJob, l -> l.Trim() == "uses: ./.github/workflows/ci-target.yml")
        let targetPath = Path.Combine(Path.GetDirectoryName(ciPath)!!, "ci-target.yml")
        Assert.Contains("git config --global --add safe.directory /work", File.ReadAllText(targetPath), StringComparison.Ordinal)

        let gateJob = ExtractJobSection(lines, "schema-gates")
        Assert.Contains(gateJob, l -> l.Trim() == "uses: ./.github/workflows/schema-recheck.yml")
        let schemaPath = Path.Combine(Path.GetDirectoryName(ciPath)!!, "schema-recheck.yml")
        let schema = File.ReadAllText(schemaPath).Replace("\r\n", "\n").Split('\n')
        let schemaTriggers = ExtractTopSection(schema, "on:")
        Assert.Contains(schemaTriggers, l -> l.Trim() == "types: [labeled, unlabeled]")
        Assert.Contains(schemaTriggers, l -> l.Trim() == "workflow_call:")
        let gateText = string.Join("\n", ExtractJobSection(schema, "schema-checks"))
        Assert.Contains("runs-on: ubuntu-24.04", gateText, StringComparison.Ordinal)
        Assert.Contains("if: $" + "{{ inputs.checkpoint ||", gateText, StringComparison.Ordinal)
        Assert.Contains("group: schema-$" + "{{ !inputs.checkpoint &&", gateText, StringComparison.Ordinal)

        Assert.Contains("needs.changes.outputs.run_product_matrix", string.Join("\n", gateJob), StringComparison.Ordinal)
        Assert.Contains("python3 ci/classify_changes.py --schema-paths", gateText, StringComparison.Ordinal)

        // Must run lint, compat (with merge-base on PRs, github.event.before on main, prior v* tag on tags),
        // exact label membership (never CSV join spoofing), and golden --check.
        Assert.Contains("lint --schema-dir schema", gateText, StringComparison.Ordinal)
        Assert.Contains("compat --base-git", gateText, StringComparison.Ordinal)
        Assert.DoesNotContain("compat --base-dir", gateText, StringComparison.Ordinal)
        Assert.Contains("git merge-base", gateText, StringComparison.Ordinal)
        Assert.Contains("github.event.before", gateText, StringComparison.Ordinal)
        Assert.Contains("git describe --tags --abbrev=0 --match 'v*'", gateText, StringComparison.Ordinal)
        Assert.DoesNotContain("base_ref=HEAD", gateText, StringComparison.Ordinal)
        Assert.Contains("gh api", gateText, StringComparison.Ordinal)
        Assert.Contains("[.labels[].name] | index(\"schema-break-ok\") != null", gateText, StringComparison.Ordinal)
        Assert.DoesNotContain("GITHUB_EVENT_PATH", gateText, StringComparison.Ordinal)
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
