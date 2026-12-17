package Galaxy.Runtime.Replay.Tests

import Galaxy.Runtime.Replay
import System
import System.Collections.Generic
import System.Text.Json.Nodes
import Xunit

public class ReplayNormalizationBehaviorTests {
    private func BuildParallelTurn(
        ids []string,
        resultOrder []int32
    ) string {
        let payloads = []string{"alpha", "beta", "gamma"}
        let results = List[string]()
        for idx in resultOrder {
            results.Add("{\"role\":\"tool\",\"tool_call_id\":\"${ids[idx]}\",\"content\":\"${payloads[idx]}\"}")
        }
        return "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"${ids[0]}\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"n\\\":0}\"}}," +
                "{\"id\":\"${ids[1]}\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"n\\\":1}\"}}," +
                "{\"id\":\"${ids[2]}\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"n\\\":2}\"}}" +
            "]}," +
            string.Join(",", results) +
        "]}"
    }

    @Fact
    public func ParallelToolResultsInEveryPermutationNormalizeEqualWithSequentialCallIds() {
        let permutations = [][]int32{
            []int32{0, 1, 2},
            []int32{0, 2, 1},
            []int32{1, 0, 2},
            []int32{1, 2, 0},
            []int32{2, 0, 1},
            []int32{2, 1, 0}
        }
        let baseline = ReplayRequestNormalizer.NormalizeJson(
            BuildParallelTurn([]string{"call_a", "call_b", "call_c"}, permutations[0])
        )
        Assert.Equal("toolcall_0", baseline.Mappings.ToolCallIds["call_a"])
        Assert.Equal("toolcall_1", baseline.Mappings.ToolCallIds["call_b"])
        Assert.Equal("toolcall_2", baseline.Mappings.ToolCallIds["call_c"])

        for p in 1 ... permutations.Length {
            let candidate = ReplayRequestNormalizer.NormalizeJson(
                BuildParallelTurn([]string{"run${p}_x", "run${p}_y", "run${p}_z"}, permutations[p])
            )
            let diff = ReplayRequestComparer.Compare(baseline, candidate)
            Assert.True(diff.IsEqual, "Permutation $p diverged:\n${diff.FormatReport()}")
        }
    }

    @Fact
    public func WindowsAndUnixWorkingDirectoriesNormalizeIdenticallyAcrossAllOsLegs() {
        let windowsOpts = ReplayNormalizationOptions(workingDirectory: "C:\\Users\\Alice\\Work\\Repo\\")
        let unixOpts = ReplayNormalizationOptions(workingDirectory: "/home/alice/work/repo")

        let windowsReq = "{" +
            "\"messages\":[" +
                "{\"role\":\"user\",\"content\":\"Check c:\\\\users\\\\ALICE\\\\Work\\\\Repo\\\\src\\\\Main.gs and src\\\\util\\\\Helper.gs while leaving C:\\\\Users\\\\Alice\\\\Work\\\\Repo-Other\\\\x.gs alone\"}," +
                "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                    "{\"id\":\"w1\",\"type\":\"function\",\"function\":{\"name\":\"powershell\",\"arguments\":\"{\\\"command\\\":\\\"type C:\\\\\\\\Users\\\\\\\\Alice\\\\\\\\Work\\\\\\\\Repo\\\\\\\\README.md\\\",\\\"cwd\\\":\\\"c:\\\\\\\\users\\\\\\\\alice\\\\\\\\work\\\\\\\\repo\\\"}\"}}," +
                    "{\"id\":\"w2\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":\"*** Begin Patch\\n*** Update File: C:\\\\Users\\\\Alice\\\\Work\\\\Repo\\\\src\\\\Main.gs\\n*** Move to: C:\\\\Users\\\\Alice\\\\Work\\\\Repo\\\\src\\\\Renamed.gs\\n*** End Patch\"}}" +
                "]}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"w1\",\"content\":\"Found C:/Users/Alice/Work/Repo/src\\\\Main.gs\\n<shellId: 7 completed with exit code 0>\"}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"w2\",\"content\":\"Modified 1 file(s): C:\\\\Users\\\\Alice\\\\Work\\\\Repo\\\\src\\\\Renamed.gs\"}" +
            "]}"

        let unixReq = "{" +
            "\"messages\":[" +
                "{\"role\":\"user\",\"content\":\"Check /home/alice/work/repo/src/Main.gs and src/util/Helper.gs while leaving C:\\\\Users\\\\Alice\\\\Work\\\\Repo-Other\\\\x.gs alone\"}," +
                "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                    "{\"id\":\"u1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"type /home/alice/work/repo/README.md\\\",\\\"cwd\\\":\\\"/home/alice/work/repo\\\"}\"}}," +
                    "{\"id\":\"u2\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":\"*** Begin Patch\\n*** Update File: /home/alice/work/repo/src/Main.gs\\n*** Move to: /home/alice/work/repo/src/Renamed.gs\\n*** End Patch\"}}" +
                "]}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"u1\",\"content\":\"Found /home/alice/work/repo/src/Main.gs\\n<shellId: 99 completed with exit code 0>\"}," +
                "{\"role\":\"tool\",\"tool_call_id\":\"u2\",\"content\":\"Modified 1 file(s): /home/alice/work/repo/src/Renamed.gs\"}" +
            "]}"

        let normalizedWin = ReplayRequestNormalizer.NormalizeJson(windowsReq, windowsOpts)
        let normalizedUnix = ReplayRequestNormalizer.NormalizeJson(unixReq, unixOpts)
        let diff = ReplayRequestComparer.Compare(normalizedUnix, normalizedWin)
        Assert.True(diff.IsEqual, diff.FormatReport())
        Assert.Contains(ReplayPlaceholders.Workdir + "/src/Main.gs", normalizedWin.ToJson(), StringComparison.Ordinal)
        // Sibling directory sharing a string prefix must not be rewritten to ${workdir}-Other.
        Assert.DoesNotContain(ReplayPlaceholders.Workdir + "-Other", normalizedWin.ToJson(), StringComparison.Ordinal)
    }

    @Fact
    public func ResponseFormatFlatteningMatchesAcrossWrapperStylesAndPreservesDifferences() {
        let chatShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"strict\":true,\"name\":\"out\",\"schema\":{\"properties\":{\"b\":{\"type\":\"string\"},\"a\":{\"type\":\"integer\"}},\"type\":\"object\"}}}}"
        let responsesShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"name\":\"out\",\"schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"integer\"},\"b\":{\"type\":\"string\"}}},\"strict\":true,\"type\":\"json_schema\"}}"
        let camelShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"type\":\"json_schema\",\"jsonSchema\":{\"name\":\"out\",\"strict\":true,\"schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"integer\"},\"b\":{\"type\":\"string\"}}}}}}"
        let differentShape = "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"type\":\"json_schema\",\"name\":\"out\",\"strict\":false,\"schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"integer\"},\"b\":{\"type\":\"string\"}}}}}"

        let n1 = ReplayRequestNormalizer.NormalizeJson(chatShape)
        let n2 = ReplayRequestNormalizer.NormalizeJson(responsesShape)
        let n3 = ReplayRequestNormalizer.NormalizeJson(camelShape)
        let n4 = ReplayRequestNormalizer.NormalizeJson(differentShape)

        Assert.True(ReplayRequestComparer.Compare(n1, n2).IsEqual)
        Assert.True(ReplayRequestComparer.Compare(n1, n3).IsEqual)
        let mismatch = ReplayRequestComparer.Compare(n1, n4)
        Assert.False(mismatch.IsEqual)
        Assert.Contains("response_format.strict", mismatch.FormatReport(), StringComparison.Ordinal)
    }

    @Fact
    public func ToolCallArgumentsPreserveKeyOrderWhileIgnoringWhitespace() {
        let pretty = "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{\\n  \\\"b\\\": 1,\\n  \\\"a\\\": 2\\n}\"}}]}]}"
        let compact = "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c9\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{\\\"b\\\":1,\\\"a\\\":2}\"}}]}]}"
        let reordered = "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c9\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{\\\"a\\\":2,\\\"b\\\":1}\"}}]}]}"

        Assert.True(ReplayRequestComparer.CompareRaw(pretty, compact).IsEqual)
        let diff = ReplayRequestComparer.CompareRaw(pretty, reordered)
        Assert.False(diff.IsEqual)
        Assert.Contains("messages[0].tool_calls[0].function.arguments", diff.FormatReport(), StringComparison.Ordinal)
    }

    @Fact
    public func UnnamedAndExternalBackgroundAgentIdsAllocateSequentialStableNames() {
        let run1 = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"mode\\\":\\\"background\\\"}\"}}," +
                "{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"mode\\\":\\\"background\\\"}\"}}" +
            "]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Agent started in background with agent_id: rand-a1. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified. Extra tail.\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"Agent started in background with agent_id: rand-a2. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified.\"}," +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"c3\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ext-x1\\\"}\"}}," +
                "{\"id\":\"c4\",\"type\":\"function\",\"function\":{\"name\":\"write_agent\",\"arguments\":\"{\\\"agent_ids\\\":[\\\"rand-a2\\\",\\\"ext-x2\\\"],\\\"message\\\":\\\"go\\\"}\"}}" +
            "]}" +
        "]}"
        let run2 = run1
            .Replace("rand-a1", "other-b1")
            .Replace("rand-a2", "other-b2")
            .Replace("ext-x1", "other-y1")
            .Replace("ext-x2", "other-y2")

        let n1 = ReplayRequestNormalizer.NormalizeJson(run1)
        let n2 = ReplayRequestNormalizer.NormalizeJson(run2)
        Assert.True(ReplayRequestComparer.Compare(n1, n2).IsEqual)
        Assert.Equal("background-agent", n1.Mappings.AgentIds["rand-a1"])
        Assert.Equal("background-agent-1", n1.Mappings.AgentIds["rand-a2"])
        Assert.Equal("api-agent", n1.Mappings.AgentIds["ext-x1"])
        Assert.Equal("api-agent-1", n1.Mappings.AgentIds["ext-x2"])
    }

    @Fact
    public func PerTestExtraNormalizersRunStrictlyAfterAllBuiltInRules() {
        let observed = List[string]()
        let options = ReplayNormalizationOptions(
            workingDirectory: "/work/repo",
            extraToolNormalizers: []ReplayToolResultNormalizer{
                ReplayToolResultNormalizer.ForTool("shell-custom", ReplayPlaceholders.Shell, text -> {
                    observed.Add("shell:" + text)
                    return text.Replace("nonce=1234", "nonce=FIXED")
                }),
                ReplayToolResultNormalizer.ForAllTools("all-tools-custom", text -> {
                    observed.Add("all:" + text)
                    return text.Replace("token=ABCD", "token=FIXED")
                })
            }
        )
        let request = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[" +
                "{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"run\\\"}\"}}," +
                "{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}" +
            "]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"{\\\"resultType\\\":\\\"success\\\",\\\"textResultForLlm\\\":\\\"dir=/work/repo nonce=1234 token=ABCD\\\\n<shellId: 5 completed with exit code 0>\\\"}\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"dir=/work/repo token=ABCD\"}" +
        "]}"

        let normalized = ReplayRequestNormalizer.NormalizeJson(request, options)
        // Verify shell extra normalizer received already-unwrapped, workdir-normalized, exit-code-normalized text.
        Assert.Equal(3, observed.Count)
        Assert.Equal("shell:dir=${ReplayPlaceholders.Workdir} nonce=1234 token=ABCD\n<exited with exit code 0>", observed[0])
        Assert.Equal("all:dir=${ReplayPlaceholders.Workdir} nonce=FIXED token=ABCD\n<exited with exit code 0>", observed[1])
        Assert.Equal("all:dir=${ReplayPlaceholders.Workdir} token=ABCD", observed[2])
        Assert.Contains("nonce=FIXED token=FIXED", normalized.ToJson(), StringComparison.Ordinal)
        Assert.DoesNotContain("nonce=1234", normalized.ToJson(), StringComparison.Ordinal)
        Assert.DoesNotContain("token=ABCD", normalized.ToJson(), StringComparison.Ordinal)
    }

    @Fact
    public func DeepComparisonDiagnosticsReportExactPathsAndKindsOnDivergence() {
        let left = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"},{\"role\":\"assistant\",\"content\":\"world\"}]}"
        )
        let right = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"},{\"role\":\"assistant\",\"content\":\"planet\"},{\"role\":\"user\",\"content\":\"extra\"}]}"
        )

        let result = ReplayRequestComparer.Compare(left, right)
        Assert.False(result.IsEqual)
        Assert.Equal(3, result.Differences.Count)
        Assert.Equal("$" + ".messages[1].content", result.Differences[0].Path)
        Assert.Equal(ReplayDifferenceKind.ValueMismatch, result.Differences[0].Kind)
        Assert.Equal("$" + ".messages.length", result.Differences[1].Path)
        Assert.Equal(ReplayDifferenceKind.ArrayLengthMismatch, result.Differences[1].Kind)
        Assert.Equal("$" + ".messages[2]", result.Differences[2].Path)
        Assert.Equal(ReplayDifferenceKind.UnexpectedMessage, result.Differences[2].Kind)

        let report = result.FormatReport()
        Assert.Contains("3 difference(s)", report, StringComparison.Ordinal)
        Assert.Contains("messages[1].content", report, StringComparison.Ordinal)
        Assert.Contains("\"world\"", report, StringComparison.Ordinal)
        Assert.Contains("\"planet\"", report, StringComparison.Ordinal)
    }

    @Fact
    public func GhAuthActionsAndLocalFormsNormalizeEqual() {
        let tokenExpr = "$" + "{{ github.token }}"
        let actions = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"gh: To use GitHub CLI in a GitHub Actions workflow, set the GH_TOKEN environment variable. Example:\\n  env:\\n    GH_TOKEN: $tokenExpr\"}]}"
        let local = "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"To get started with GitHub CLI, please run:  gh auth login\\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\"}]}"
        let diff = ReplayRequestComparer.CompareRaw(actions, local)
        Assert.True(diff.IsEqual, diff.FormatReport())
    }

    @Fact
    public func SpillAndClearedResultPathsNormalizeEvenWhenNestedInsideWorkingDirectory() {
        let opts = ReplayNormalizationOptions(workingDirectory: "/work/test")
        let req = "{\"messages\":[" +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Saved to: /work/test/session-state/temp/1735999-galaxy-tool-output-deadbeef.txt\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"<cleared_tool_result tool=\\\"view\\\" size=\\\"10.0 KB\\\">\\nSaved at /work/test/session-state/sess-99/cleared-results/0004-view.txt; ok\\n</cleared_tool_result>\"}" +
        "]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(req, opts)
        Assert.Contains("Saved to: " + ReplayPlaceholders.SpillFilePath, normalized.ToJson(), StringComparison.Ordinal)
        Assert.Contains("Saved at /session-state/cleared-results/0004-view.txt; ok", normalized.ToJson(), StringComparison.Ordinal)

        // Counter prefix difference inside <cleared_tool_result> must still be caught.
        let differentCounter = req.Replace("0004-view.txt", "0005-view.txt")
        let diff = ReplayRequestComparer.CompareRaw(req, differentCounter, opts)
        Assert.False(diff.IsEqual)
    }

    @Fact
    public func LeadingPlanMarkerRemovedOnlyAtStartOfMultiPartUserMessage() {
        let req = "{\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"<reminder>note</reminder>\"},{\"type\":\"text\",\"text\":\"[[PLAN]] First part\"},{\"type\":\"text\",\"text\":\"[[PLAN]] Keep literal later marker\"}]}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(req)
        let msg = normalized.Messages[0]
        Assert.NotNull(msg)
        Assert.Equal("First part\n[[PLAN]] Keep literal later marker", msg!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func BackgroundTaskIdStabilizesIntoLaterNotificationTail() {
        let run1 = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"indexer\\\",\\\"mode\\\":\\\"background\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Agent started in background with agent_id: ag-run1. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified.\"}," +
            "{\"role\":\"user\",\"content\":\"<system_notification>\\nAgent \\\"indexer\\\" (explore) has completed successfully. Use read_agent with agent_id \\\"ag-run1\\\" to retrieve the full results.\\n</system_notification>\"}" +
        "]}"
        let run2 = run1.Replace("ag-run1", "ag-run2")
        let diff = ReplayRequestComparer.CompareRaw(run1, run2)
        Assert.True(diff.IsEqual, diff.FormatReport())
    }
}
