package Galaxy.Runtime.Replay.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Replay
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json.Nodes
import Xunit

public class RuleGoldenCase {
    public let RuleId string
    public let Label string
    public let BeforeJson string
    public let ExpectedAfterJson string
    public let Options ReplayNormalizationOptions
    public let Headers IReadOnlyDictionary[string, string]?
    public let Endpoint string?

    public init(
        ruleId string,
        label string,
        beforeJson string,
        expectedAfterJson string,
        options ReplayNormalizationOptions? = nil,
        headers IReadOnlyDictionary[string, string]? = nil,
        endpoint string? = nil
    ) {
        RuleId = ruleId
        Label = label
        BeforeJson = beforeJson
        ExpectedAfterJson = expectedAfterJson
        Options = options ?? ReplayNormalizationOptions.Default
        Headers = headers
        Endpoint = endpoint
    }
}

public class RuleCoverageAndGoldenTests {
    shared {
        private func JsonString(value string) string -> JsonValue.Create(value).ToJsonString()

        private func BuildGoldenCases() []RuleGoldenCase {
        let workdirOpts = ReplayNormalizationOptions(workingDirectory: "C:\\Users\\Dev\\Project")
        let unixWorkdirOpts = ReplayNormalizationOptions(workingDirectory: "/home/dev/project")
        let uncWorkdirOpts = ReplayNormalizationOptions(workingDirectory: "\\\\HOST\\Share\\repo")
        let uncPath = "\\\\host\\SHARE\\Repo\\src\\App.gs"
        let uncOtherPath = "//host/SHARE/Repo-other/src/App.gs"
        let uncUrl = "https://host/share/repo/src/App.gs"
        let uncArguments = "{\"path\":${JsonString(uncPath)}}"
        let uncPatch = "*** Begin Patch\r\n*** Update File: //HOST/share/REPO/src/App.gs\r\n*** End Patch"
        let sessionOpts = ReplayNormalizationOptions(sessionDirectory: "/var/data/session-state/sess-42")
        let extraOpts = ReplayNormalizationOptions(extraToolNormalizers: []ReplayToolResultNormalizer{
            ReplayToolResultNormalizer.ForTool("strip-port", "custom_probe", s -> s.Replace("port=9443", "port=PORT"))
        })

        let compactionText = InterfaceStrings.Format(StringKeys.S07_001) + "\n1. Goal\n2. Details"
        let completedNotification = InterfaceStrings.Format(StringKeys.S11_027, 0, []StringSlot{
            StringSlot("display name", "researcher"),
            StringSlot("agent type", "explore")
        })
        let unknownToolWithList = InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", "missing_tool"),
            StringSlot("joined names", "bash, view")
        })
        let unknownToolWithoutList = InterfaceStrings.Format(StringKeys.S05_001, []StringSlot{
            StringSlot("tool name", "missing_tool")
        })
        let interruptedText = InterfaceStrings.Format(StringKeys.S18_019)
        let spillText = InterfaceStrings.Format("S18-027", []StringSlot{
            StringSlot("Kind", "Output"),
            StringSlot("kind", "output"),
            StringSlot("size", "48.2 KB"),
            StringSlot("path", "C:\\Users\\Jane Doe\\.galaxy\\session-state\\temp\\1735000001-galaxy-tool-output-abc123.txt"),
            StringSlot("grep tool name", "grep"),
            StringSlot("n", "12"),
            StringSlot("preview", "hello world!")
        })
        let expectedSpillNormalized = InterfaceStrings.Format("S18-027", []StringSlot{
            StringSlot("Kind", "Output"),
            StringSlot("kind", "output"),
            StringSlot("size", "48.2 KB"),
            StringSlot("path", ReplayPlaceholders.SpillFilePath),
            StringSlot("grep tool name", "grep"),
            StringSlot("n", "12"),
            StringSlot("preview", "hello world!")
        })
        let nativePayload = "{\"opaque\":\"token-123\",\"version\":1}"
        let payloadDigest = "sha256:4978811710c0b0cd9c788b17b285f25002355ed022ed473372d07d2fa76625de"
        let mcpBody = "\nKeep srv-uuid-1234 and 9f8e7d6c5b4a in these instructions.\n</skill-context>\n"
        let mcpHeader = "<skill-context source=\"mcp\" name=\"docs:guide-9f8e7d6c5b4a\" server-id=\"srv-uuid-1234\" server-name=\"srv-uuid-1234\" " +
            "uri=\"mcp://srv-uuid-1234/work/guide-9f8e7d6c5b4a/guide-9f8e7d6c5b4a/SKILL.md?ref=9f8e7d6c5b4a#srv-uuid-1234\" root-uri=\"mcp://srv-uuid-1234/work/guide-9f8e7d6c5b4a/\" manifest=\"abcdef0123456789\">"
        let mcpExpectedHeader = "<skill-context source=\"mcp\" name=\"docs:guide-mcp-hash-0\" server-id=\"mcp-server-0\" server-name=\"srv-uuid-1234\" " +
            "uri=\"mcp://mcp-server-0/work/guide-mcp-hash-0/guide-9f8e7d6c5b4a/SKILL.md?ref=9f8e7d6c5b4a#srv-uuid-1234\" root-uri=\"mcp://mcp-server-0/work/guide-mcp-hash-0/\" manifest=\"mcp-manifest-0\">"
        let mcpIdentity = "<skill-context source=\"mcp\" name=\"docs:guide-9f8e7d6c5b4a\" server-id=\"srv-uuid-1234\""
        let mcpExpectedIdentity = "<skill-context source=\"mcp\" name=\"docs:guide-mcp-hash-0\" server-id=\"mcp-server-0\""
        let skillRoot = " root-uri=\"mcp://srv-uuid-1234/work/guide-9f8e7d6c5b4a/\">"
        let expectedSkillRoot = " root-uri=\"mcp://mcp-server-0/work/guide-mcp-hash-0/\">"
        let wrongAuthority = " uri=\"mcp://other-server/work/guide-9f8e7d6c5b4a/SKILL.md\""
        let wrongScheme = " uri=\"https://srv-uuid-1234/work/guide-9f8e7d6c5b4a/SKILL.md\""
        let outsideRoot = " uri=\"mcp://srv-uuid-1234/other/guide-9f8e7d6c5b4a/SKILL.md\""
        let innerJson = "{\"z\":1,\"a\":{\"b\":2,\"a\":3}}"
        let sortedInnerJson = "{\"a\":{\"a\":3,\"b\":2},\"z\":1}"
        let successJson = "{\"resultType\":\"success\",\"textResultForLlm\":${JsonString(innerJson)}}"
        let authHeaders = Dictionary[string, string](StringComparer.Ordinal)
        authHeaders["Authorization"] = "Bearer ignored-token"
        authHeaders["X-Request-Id"] = "req-999"

        return []RuleGoldenCase{
            // §1 Request-level comparison and canonicalization (6 rows)
            RuleGoldenCase(
                "S1.01",
                "messages array preserved for element-wise comparison",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}"
            ),
            RuleGoldenCase(
                "S1.02",
                "response_format json_schema wrapper flattened and keys sorted",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"strict\":true,\"schema\":{\"properties\":{\"z\":{\"type\":\"string\"},\"a\":{\"type\":\"number\"}},\"type\":\"object\"},\"name\":\"answer\"}}}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"response_format\":{\"name\":\"answer\",\"schema\":{\"properties\":{\"a\":{\"type\":\"number\"},\"z\":{\"type\":\"string\"}},\"type\":\"object\"},\"strict\":true,\"type\":\"json_schema\"}}"
            ),
            RuleGoldenCase(
                "S1.03",
                "model field ignored for matching",
                "{\"model\":\"gpt-5.3-codex\",\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}"
            ),
            RuleGoldenCase(
                "S1.04",
                "request headers ignored",
                "{\"headers\":{\"X-Trace\":\"abc\"},\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}",
                nil,
                authHeaders,
                nil
            ),
            RuleGoldenCase(
                "S1.05",
                "tools, tool_choice, sampling, limits, reasoning, cache markers, and stream ignored",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}],\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"view\"}}],\"tool_choice\":\"auto\",\"temperature\":0.2,\"max_tokens\":4096,\"reasoning_effort\":\"high\",\"cache_control\":{\"type\":\"ephemeral\"},\"stream\":true}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}"
            ),
            RuleGoldenCase(
                "S1.06",
                "endpoint and wire metadata ignored on canonical Chat Completions body",
                "{\"endpoint\":\"/v1/messages\",\"wire\":\"anthropic\",\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}",
                nil,
                nil,
                "interactions"
            ),

            // §2 Message-level normalizations (24 rows)
            RuleGoldenCase(
                "S2.01",
                "every system-role message content becomes placeholder",
                "{\"messages\":[{\"role\":\"system\",\"content\":\"Detailed system prompt\"},{\"role\":\"user\",\"content\":\"hello\"}]}",
                "{\"messages\":[{\"role\":\"system\",\"content\":\"${ReplayPlaceholders.System}\"},{\"role\":\"user\",\"content\":\"hello\"}]}"
            ),
            RuleGoldenCase(
                "S2.02",
                "user content parts join normalized text parts with newline and replace images with [image]",
                "{\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Inspect this:\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}},{\"type\":\"text\",\"text\":\"Thanks\"}]}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Inspect this:\\n[image]\\nThanks\"}]}"
            ),
            RuleGoldenCase(
                "S2.03",
                "current_datetime block removed from user message",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<current_datetime>2026-12-17T03:00:00Z</current_datetime>\\nHello\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Hello\"}]}"
            ),
            RuleGoldenCase(
                "S2.04",
                "reminder block removed from user message",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Before\\n<reminder>ephemeral note</reminder>\\nAfter\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Before\\nAfter\"}]}"
            ),
            RuleGoldenCase(
                "S2.05",
                "system_reminder block including environment_limitations removed",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<system_reminder><environment_limitations>sandboxed</environment_limitations></system_reminder>\\nRun tests\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Run tests\"}]}"
            ),
            RuleGoldenCase(
                "S2.06",
                "agent_instructions block removed from user message",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<agent_instructions>custom instructions</agent_instructions>\\nSolve task\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Solve task\"}]}"
            ),
            RuleGoldenCase(
                "S2.07",
                "mode_changed_notice block removed from user message",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<mode_changed_notice>Plan mode active</mode_changed_notice>\\nContinue\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Continue\"}]}"
            ),
            RuleGoldenCase(
                "S2.08",
                "github_status block removed from user message",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<github_status>Branch: main\\nPR: #12</github_status>\\nCheck diff\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Check diff\"}]}"
            ),
            RuleGoldenCase(
                "S2.09",
                "leading [[PLAN]] marker and trailing whitespace removed",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"[[PLAN]]   Design the cache\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Design the cache\"}]}"
            ),
            RuleGoldenCase(
                "S2.10",
                "memories block compared verbatim while memory id metadata is ignored",
                "{\"messages\":[{\"role\":\"system\",\"content\":\"sys\",\"memoryIds\":[\"m-1\"]},{\"role\":\"user\",\"content\":\"<memories>\\n- use UTC\\n</memories>\\nHi\",\"memorySnapshotId\":\"snap-9\"}]}",
                "{\"messages\":[{\"role\":\"system\",\"content\":\"${ReplayPlaceholders.System}\"},{\"role\":\"user\",\"content\":\"<memories>\\n- use UTC\\n</memories>\\nHi\"}]}"
            ),
            RuleGoldenCase(
                "S2.11",
                "native compaction hashes raw payloads and preserves canonical SHA-256 digests",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<summary>kept verbatim</summary>\",\"__galaxyNativeCompaction\":$nativePayload},{\"role\":\"user\",\"content\":\"already digested\",\"__galaxyNativeCompaction\":\"$payloadDigest\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<summary>kept verbatim</summary>\",\"__galaxyNativeCompaction\":\"$payloadDigest\"},{\"role\":\"user\",\"content\":\"already digested\",\"__galaxyNativeCompaction\":\"$payloadDigest\"}]}"
            ),
            RuleGoldenCase(
                "S2.12",
                "compaction prompt from S07-001 opening to end becomes placeholder",
                "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(compactionText)}}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"${ReplayPlaceholders.CompactionPrompt}\"}]}"
            ),
            RuleGoldenCase(
                "S2.13",
                "background agent notification state phrase replaced with distinct state placeholder",
                "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(completedNotification)}}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Agent \\\"researcher\\\" (explore) ${ReplayPlaceholders.AgentCompleted}.\"}]}"
            ),
            RuleGoldenCase(
                "S2.14",
                "YAML frontmatter right after base-directory line inside skill-context removed",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<skill-context name=\\\"pdf\\\">\\nBase directory for this skill: /skills/pdf\\n---\\nname: pdf\\nversion: 1\\n---\\nBody line\\n</skill-context>\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<skill-context name=\\\"pdf\\\">\\nBase directory for this skill: /skills/pdf\\nBody line\\n</skill-context>\"}]}"
            ),
            RuleGoldenCase(
                "S2.15",
                "additional skill files inside skill-context sorted",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<skill-context name=\\\"pdf\\\">\\nAdditional skill files available if needed:\\n  - /skills/pdf/z.md\\n  - /skills/pdf/a.md\\n  - /skills/pdf/m.md\\n</skill-context>\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<skill-context name=\\\"pdf\\\">\\nAdditional skill files available if needed:\\n  - /skills/pdf/a.md\\n  - /skills/pdf/m.md\\n  - /skills/pdf/z.md\\n</skill-context>\"}]}"
            ),
            RuleGoldenCase(
                "S2.16",
                "MCP aliases are limited to identity attributes and URI components, not instructions or URI queries and fragments",
                "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(mcpHeader + mcpBody + "<reminder>drop</reminder>\nPrompt")}}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(mcpExpectedHeader + mcpBody + "Prompt")}}]}"
            ),
            RuleGoldenCase(
                "S2.16",
                "MCP skill hashes do not change in URIs with a different authority, scheme, or root path",
                "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(mcpIdentity + wrongAuthority + skillRoot + mcpBody)}}," +
                   "{\"role\":\"user\",\"content\":${JsonString(mcpIdentity + wrongScheme + skillRoot + mcpBody)}}," +
                   "{\"role\":\"user\",\"content\":${JsonString(mcpIdentity + outsideRoot + skillRoot + mcpBody)}}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(mcpExpectedIdentity + wrongAuthority + expectedSkillRoot + mcpBody.TrimEnd())}}," +
                   "{\"role\":\"user\",\"content\":${JsonString(mcpExpectedIdentity + wrongScheme + expectedSkillRoot + mcpBody.TrimEnd())}}," +
                   "{\"role\":\"user\",\"content\":${JsonString(mcpExpectedIdentity + outsideRoot + expectedSkillRoot + mcpBody.TrimEnd())}}]}"
            ),
            RuleGoldenCase(
                "S2.17",
                "user message whitespace trimmed and notice-only empty user message dropped",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"<reminder>only notice</reminder>\"},{\"role\":\"user\",\"content\":\"   keep me   \"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"keep me\"}]}"
            ),
            RuleGoldenCase(
                "S2.18",
                "JSON inside string and object success envelopes is sorted in the unwrapping pass",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(successJson)}},{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":$successJson},{\"role\":\"tool\",\"tool_call_id\":\"c3\",\"content\":${JsonString(innerJson)}}]}",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":${JsonString(sortedInnerJson)}},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_1\",\"content\":${JsonString(sortedInnerJson)}},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_2\",\"content\":${JsonString(sortedInnerJson)}}]}"
            ),
            RuleGoldenCase(
                "S2.19",
                "non-JSON tool message surrounding whitespace trimmed",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"  plain output \\n \"}]}",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"plain output\"}]}"
            ),
            RuleGoldenCase(
                "S2.20",
                "consecutive tool messages sorted by assistant tool-call order",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"call_first\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"x\\\":1}\"}},{\"id\":\"call_second\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"x\\\":2}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"call_second\",\"content\":\"second\"},{\"role\":\"tool\",\"tool_call_id\":\"call_first\",\"content\":\"first\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"x\\\":1}\"}},{\"id\":\"toolcall_1\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{\\\"x\\\":2}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"first\"},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_1\",\"content\":\"second\"}]}"
            ),
            RuleGoldenCase(
                "S2.21",
                "assistant tool call ids normalized sequentially and tool results re-keyed",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"call_rand_99\",\"type\":\"function\",\"function\":{\"name\":\"glob\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"call_rand_99\",\"content\":\"a.gs\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"glob\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"a.gs\"}]}"
            ),
            RuleGoldenCase(
                "S2.22",
                "assistant tool call arguments compacted keeping key order and empty becomes {}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{ \\\"z\\\" : 1 , \\\"a\\\" : 2 }\"}},{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"list\",\"arguments\":\"\"}}]}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"edit\",\"arguments\":\"{\\\"z\\\":1,\\\"a\\\":2}\"}},{\"id\":\"toolcall_1\",\"type\":\"function\",\"function\":{\"name\":\"list\",\"arguments\":\"{}\"}}]}]}"
            ),
            RuleGoldenCase(
                "S2.23",
                "assistant reasoning text and Anthropic thinking blocks ignored",
                "{\"messages\":[{\"role\":\"assistant\",\"reasoning_text\":\"private chain\",\"reasoning_content\":\"chain\",\"reasoningBlocks\":{\"provider\":\"anthropic-messages\",\"blocks\":[]},\"content\":[{\"type\":\"thinking\",\"thinking\":\"hmm\"},{\"type\":\"text\",\"text\":\"Final answer\"}]}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"Final answer\"}]}]}"
            ),
            RuleGoldenCase(
                "S2.24",
                "assistant visible content preserved verbatim",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"  Exact spacing preserved.  \"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"  Exact spacing preserved.  \"}]}"
            ),

            // §3 Environment-specific values (6 rows)
            RuleGoldenCase(
                "S3.01",
                "working directory replaced case-insensitively with forward slashes",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Open c:\\\\users\\\\dev\\\\project\\\\src\\\\App.gs\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Open ${ReplayPlaceholders.Workdir}/src/App.gs\"}]}",
                workdirOpts
            ),
            RuleGoldenCase(
                "S3.02",
                "relative Windows paths in message text converted to forward slashes",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Edit src\\\\runtime\\\\replay\\\\Rules.gs and .\\\\README.md\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Edit src/runtime/replay/Rules.gs and ./README.md\"}]}"
            ),
            RuleGoldenCase(
                "S3.03",
                "shell tool names bash and powershell normalized to placeholder",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"powershell\",\"arguments\":\"{\\\"command\\\":\\\"echo hi\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"hi\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"${ReplayPlaceholders.Shell}\",\"arguments\":\"{\\\"command\\\":\\\"echo hi\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"hi\"}]}"
            ),
            RuleGoldenCase(
                "S3.04",
                "read_bash and read_powershell normalized to placeholder",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"read_powershell\",\"arguments\":\"{\\\"shellId\\\":\\\"1\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Use read_bash later\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"${ReplayPlaceholders.ReadShell}\",\"arguments\":\"{\\\"shellId\\\":\\\"1\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"Use ${ReplayPlaceholders.ReadShell} later\"}]}"
            ),
            RuleGoldenCase(
                "S3.05",
                "background agent ids stabilized for task-started and unstarted api agents",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"scanner\\\",\\\"mode\\\":\\\"background\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Started agent_id: ag-99\"},{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ag-99\\\"}\"}},{\"id\":\"c3\",\"type\":\"function\",\"function\":{\"name\":\"write_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ext-7\\\",\\\"message\\\":\\\"hi\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"Agent completed. agent_id: ag-99, agent_type: explore, status: completed, description: Scan, elapsed: 3s, total_turns: 1\"},{\"role\":\"tool\",\"tool_call_id\":\"c3\",\"content\":\"sent to ext-7\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"scanner\\\",\\\"mode\\\":\\\"background\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"Started agent_id: scanner\"},{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_1\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"scanner\\\"}\"}},{\"id\":\"toolcall_2\",\"type\":\"function\",\"function\":{\"name\":\"write_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"api-agent\\\",\\\"message\\\":\\\"hi\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_1\",\"content\":\"Agent completed. agent_id: scanner, agent_type: explore, status: completed, description: Scan, elapsed: 0s, total_turns: 0\"},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_2\",\"content\":\"sent to api-agent\"}]}"
            ),
            RuleGoldenCase(
                "S3.06",
                "apply_patch headers preserve CRLF boundaries and path-like arguments normalize to forward slashes",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":\"*** Begin Patch\\r\\n*** Update File: C:\\\\Users\\\\Dev\\\\Project\\\\src\\\\A.gs\\r\\n*** Move to: src\\\\B.gs\\r\\n*** End Patch\"}},{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":\"{\\\"path\\\":\\\"C:\\\\\\\\Users\\\\\\\\Dev\\\\\\\\Project\\\\\\\\src\\\",\\\"paths\\\":[\\\"C:\\\\\\\\Users\\\\\\\\Dev\\\\\\\\Project\\\\\\\\a.gs\\\"],\\\"file_path\\\":\\\"C:\\\\\\\\Users\\\\\\\\Dev\\\\\\\\Project\\\\\\\\b.gs\\\",\\\"filePath\\\":\\\"C:\\\\\\\\Users\\\\\\\\Dev\\\\\\\\Project\\\\\\\\c.gs\\\",\\\"cwd\\\":\\\"C:\\\\\\\\Users\\\\\\\\Dev\\\\\\\\Project\\\",\\\"directory\\\":\\\"C:\\\\\\\\Users\\\\\\\\Dev\\\\\\\\Project\\\\\\\\dir\\\"}\"}}]}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":\"*** Begin Patch\\r\\n*** Update File: ${ReplayPlaceholders.Workdir}/src/A.gs\\r\\n*** Move to: src/B.gs\\r\\n*** End Patch\"}},{\"id\":\"toolcall_1\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":\"{\\\"path\\\":\\\"${ReplayPlaceholders.Workdir}/src\\\",\\\"paths\\\":[\\\"${ReplayPlaceholders.Workdir}/a.gs\\\"],\\\"file_path\\\":\\\"${ReplayPlaceholders.Workdir}/b.gs\\\",\\\"filePath\\\":\\\"${ReplayPlaceholders.Workdir}/c.gs\\\",\\\"cwd\\\":\\\"${ReplayPlaceholders.Workdir}\\\",\\\"directory\\\":\\\"${ReplayPlaceholders.Workdir}/dir\\\"}\"}}]}]}",
                workdirOpts
            ),

            // §4 Tool-result normalizers (13 rows)
            RuleGoldenCase(
                "S4.01",
                "large-output spill file names and session-state/temp paths replaced",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(spillText)}}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":${JsonString(expectedSpillNormalized)}}]}"
            ),
            RuleGoldenCase(
                "S4.02",
                "runtime interruption forms normalized to canonical S18-019 text",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Failed to execute `view` tool with arguments: {} due to error: Error: Session aborted\"}]}",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":${JsonString(interruptedText)}}]}"
            ),
            RuleGoldenCase(
                "S4.03",
                "unknown-tool available tools list suffix stripped to S05-001",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(unknownToolWithList)}}]}",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":${JsonString(unknownToolWithoutList)}}]}"
            ),
            RuleGoldenCase(
                "S4.04",
                "background-agent start sentence stabilizes id and drops trailing text after closing instruction",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"mode\\\":\\\"background\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Agent started in background with agent_id: ag-4411. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified. The agent supports multi-turn conversations.\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"mode\\\":\\\"background\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"Agent started in background with agent_id: background-agent. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified.\"}]}"
            ),
            RuleGoldenCase(
                "S4.05",
                "gh CLI not authenticated help text normalized to placeholder",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"To get started with GitHub CLI, please run:  gh auth login\\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\"}]}",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"${ReplayPlaceholders.GhAuthRequired}\"}]}"
            ),
            RuleGoldenCase(
                "S4.06",
                "cleared_tool_result saved-file path normalized preserving fileName counter prefix",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"<cleared_tool_result tool=\\\"view\\\" size=\\\"32.0 KB\\\">\\nThis output was removed from the context to save space. The full text is saved at /var/data/session-state/sess-42/cleared-results/0003-view.txt; read it with view or grep if you need it again.\\n</cleared_tool_result>\"}]}",
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"<cleared_tool_result tool=\\\"view\\\" size=\\\"32.0 KB\\\">\\nThis output was removed from the context to save space. The full text is saved at /session-state/cleared-results/0003-view.txt; read it with view or grep if you need it again.\\n</cleared_tool_result>\"}]}",
                sessionOpts
            ),
            RuleGoldenCase(
                "S4.07",
                "shell completed with exit code marker normalized",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"ls\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"ok\\n<shellId: 17 completed with exit code 0>\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"${ReplayPlaceholders.Shell}\",\"arguments\":\"{\\\"command\\\":\\\"ls\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"ok\\n<exited with exit code 0>\"}]}"
            ),
            RuleGoldenCase(
                "S4.08",
                "shell command started in background shellId normalized",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"sleep 5\\\",\\\"mode\\\":\\\"async\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"<command started in background with shellId: 842>\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"${ReplayPlaceholders.Shell}\",\"arguments\":\"{\\\"command\\\":\\\"sleep 5\\\",\\\"mode\\\":\\\"async\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"<command started in background with shellId: ${ReplayPlaceholders.ShellId}>\"}]}"
            ),
            RuleGoldenCase(
                "S4.09",
                "shell oversized spill output normalized to placeholder",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"bash\",\"arguments\":\"{\\\"command\\\":\\\"seq 1 9999\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(spillText)}}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"${ReplayPlaceholders.Shell}\",\"arguments\":\"{\\\"command\\\":\\\"seq 1 9999\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"${ReplayPlaceholders.ShellLargeOutputConfigResult}\"}]}"
            ),
            RuleGoldenCase(
                "S4.10",
                "read_shell oversized async output normalized to placeholder",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"read_bash\",\"arguments\":\"{\\\"shellId\\\":\\\"1\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(spillText)}}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"${ReplayPlaceholders.ReadShell}\",\"arguments\":\"{\\\"shellId\\\":\\\"1\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"${ReplayPlaceholders.AsyncLargeShellResult}\"}]}"
            ),
            RuleGoldenCase(
                "S4.11",
                "read_agent status canonicalized across idle, model, counters, and Turn separator",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ext-1\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"Agent is idle (waiting for messages). agent_id: ext-1, agent_type: explore, status: idle, description: Scan, elapsed: 14s, total_turns: 2, model: claude-sonnet-4.6, duration: 14s\\n\\n[Turn 0]\\nDone.\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"api-agent\\\"}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"Agent completed. agent_id: api-agent, agent_type: explore, status: completed, description: Scan, elapsed: 0s, total_turns: 0, duration: 0s\\n\\nDone.\"}]}"
            ),
            RuleGoldenCase(
                "S4.12",
                "test-specific fixture tool outputs normalized to placeholders",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"large_output_config\",\"arguments\":\"{}\"}},{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"invalid_mcp_image\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(spillText)}},{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"Invalid MCP image payload\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"large_output_config\",\"arguments\":\"{}\"}},{\"id\":\"toolcall_1\",\"type\":\"function\",\"function\":{\"name\":\"invalid_mcp_image\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"${ReplayPlaceholders.LargeOutputConfigResult}\"},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_1\",\"content\":\"${ReplayPlaceholders.InvalidMcpImageResult}\"}]}"
            ),
            RuleGoldenCase(
                "S4.13",
                "per-test extra normalizer runs after built-in rules",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"custom_probe\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":\"listening port=9443\"}]}",
                "{\"messages\":[{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"custom_probe\",\"arguments\":\"{}\"}}]},{\"role\":\"tool\",\"tool_call_id\":\"toolcall_0\",\"content\":\"listening port=PORT\"}]}",
                extraOpts
            ),
            RuleGoldenCase(
                "S3.01",
                "Unix working directory matches exact case in message text and tool path arguments",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Open /home/dev/project/a.gs and /HOME/dev/Project/a.gs\"},{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":\"{\\\"paths\\\":[\\\"/home/dev/project/a.gs\\\",\\\"/HOME/dev/Project/a.gs\\\"]}\"}}]}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Open ${ReplayPlaceholders.Workdir}/a.gs and /HOME/dev/Project/a.gs\"},{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":\"{\\\"paths\\\":[\\\"${ReplayPlaceholders.Workdir}/a.gs\\\",\\\"/HOME/dev/Project/a.gs\\\"]}\"}}]}]}",
                unixWorkdirOpts
            ),
            RuleGoldenCase(
                "S3.01",
                "Unix root workdir aliases absolute paths but preserves canonical paths and protocol tags",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Read /src/Main.gs and ${ReplayPlaceholders.Workdir}/other.gs\"}," +
                    "{\"role\":\"tool\",\"content\":\"Spilled to /home/dev/session-state/temp/1735000001-galaxy-tool-output-abc123.txt.\"}," +
                    "{\"role\":\"tool\",\"content\":\"<cleared_tool_result tool=\\\"view\\\">\\nSaved at /var/data/session-state/sess-42/cleared-results/0003-view.txt\\n</cleared_tool_result>\"}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Read ${ReplayPlaceholders.Workdir}/src/Main.gs and ${ReplayPlaceholders.Workdir}/other.gs\"}," +
                    "{\"role\":\"tool\",\"content\":\"Spilled to ${ReplayPlaceholders.SpillFilePath}.\"}," +
                    "{\"role\":\"tool\",\"content\":\"<cleared_tool_result tool=\\\"view\\\">\\nSaved at /session-state/cleared-results/0003-view.txt\\n</cleared_tool_result>\"}]}",
                ReplayNormalizationOptions(workingDirectory: "/")
            ),
            RuleGoldenCase(
                "S3.01",
                "UNC workdirs ignore case in free text, arguments, and patch headers without matching URLs or adjacent directories",
                "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString("Open $uncPath not $uncOtherPath or $uncUrl")}},{\"role\":\"assistant\",\"tool_calls\":[" +
                   "{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":${JsonString(uncArguments)}}}," +
                   "{\"id\":\"c2\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":${JsonString(uncPatch)}}}]}]}",
                "{\"messages\":[{\"role\":\"user\",\"content\":\"Open ${ReplayPlaceholders.Workdir}/src/App.gs not $uncOtherPath or $uncUrl\"},{\"role\":\"assistant\",\"tool_calls\":[" +
                   "{\"id\":\"toolcall_0\",\"type\":\"function\",\"function\":{\"name\":\"grep\",\"arguments\":\"{\\\"path\\\":\\\"${ReplayPlaceholders.Workdir}/src/App.gs\\\"}\"}}," +
                   "{\"id\":\"toolcall_1\",\"type\":\"custom\",\"custom\":{\"name\":\"apply_patch\",\"input\":\"*** Begin Patch\\r\\n*** Update File: ${ReplayPlaceholders.Workdir}/src/App.gs\\r\\n*** End Patch\"}}]}]}",
                uncWorkdirOpts
            )
        }
        }

        private let cases []RuleGoldenCase = BuildGoldenCases()

        public func GoldenCaseData() IEnumerable[[]object] {
            let rows = List[[]object]()
            for i in 0 ... cases.Length {
                rows.Add([]object{i, cases[i].RuleId, cases[i].Label})
            }
            return rows
        }
    }

    @Fact
    public func EveryRegisteredRuleHasGoldenCoverageAndMatchesSpecOrder() {
        let rules = ReplayRequestNormalizer.Rules
        Assert.Equal(49, rules.Count)
        let seenIds = HashSet[string](StringComparer.Ordinal)
        let seenNames = HashSet[string](StringComparer.Ordinal)
        for i in 0 ... rules.Count {
            Assert.Equal(i + 1, rules[i].Order)
            Assert.True(seenIds.Add(rules[i].Id), "Duplicate rule id: ${rules[i].Id}")
            Assert.True(seenNames.Add(rules[i].Name), "Duplicate rule name: ${rules[i].Name}")
        }

        AssertFullCoverage(rules, cases)

        // Verify the coverage check itself fails when any rule lacks a golden pair.
        let missingOne = cases.Where(c -> c.RuleId != "S4.13").ToArray()
        let error = Assert.Throws[InvalidOperationException](() -> AssertFullCoverage(rules, missingOne))
        Assert.Contains("S4.13", error.Message, StringComparison.Ordinal)

        let reordered = cases.Skip(1).Take(1).Concat(cases.Take(1)).Concat(cases.Skip(2)).ToArray()
        let orderError = Assert.Throws[InvalidOperationException](() -> AssertFullCoverage(rules, reordered))
        Assert.Contains("rule order", orderError.Message, StringComparison.Ordinal)
    }

    @Theory
    @MemberData("GoldenCaseData")
    public func GoldenPairMatchesExpectedNormalizedRequest(index int32, ruleId string, label string) {
        let testCase = cases[index]
        Assert.Equal(ruleId, testCase.RuleId)
        let actual = ReplayRequestNormalizer.NormalizeJson(
            testCase.BeforeJson,
            testCase.Options,
            testCase.Headers,
            testCase.Endpoint
        )
        let expectedNormalized = BuildExpectedFromRaw(testCase.ExpectedAfterJson, actual.Mappings)
        let comparison = ReplayRequestComparer.Compare(expectedNormalized, actual)
        Assert.True(comparison.IsEqual, "[$ruleId: $label]\n${comparison.FormatReport()}\nActual JSON: ${actual.ToJson()}")
        if ruleId == "S1.02" {
            Assert.Equal(ReplayJson.WriteCompact(expectedNormalized.ResponseFormat), ReplayJson.WriteCompact(actual.ResponseFormat))
        }
    }

    @Fact
    public func NormalizationIsIdempotentAcrossAllRuleGoldens() {
        for testCase in cases {
            let normalized = ReplayRequestNormalizer.NormalizeJson(testCase.BeforeJson, testCase.Options, testCase.Headers, testCase.Endpoint)
            ReplayRequestNormalizer.AssertFixedPoint(normalized, testCase.Options, "[${testCase.RuleId}: ${testCase.Label}]")
        }
    }

    @Fact
    public func UnclosedNoticesPreserveTheirTextWithOneForwardScan() {
        let malformed = string.Concat(Enumerable.Repeat("<reminder>", 4096))
        let prefix = "Lead\n\n<reminder kind=\"test\">drop</reminder>\n\nTail "
        for scale in []int32{1, 2} {
            let suffix = string.Concat(Enumerable.Repeat(malformed, scale))
            let input = prefix + suffix
            let output = MessageBlockHelper.StripXmlBlock(input, "reminder", out let scanned)
            Assert.Equal("Lead\n\nTail " + suffix, output)
            Assert.InRange(scanned, suffix.Length, input.Length)
        }
    }

    private func BuildExpectedFromRaw(expectedJson string, mappings ReplayNormalizationMappings) NormalizedReplayRequest {
        if JsonNode.Parse(expectedJson) is JsonObject root && root["messages"] is JsonArray messages {
            let hasResponseFormat = root.TryGetPropertyValue("response_format", out let rf)
            let interruptions = HashSet[int32]()
            let canonical = InterfaceStrings.Format(StringKeys.S18_019)
            for i in 0 ... messages.Count {
                if messages[i] is JsonObject msg && ReplayJson.GetStringOrEmpty(msg, "role") == "tool" &&
                   ReplayJson.TryGetString(msg["content"], out let text) && text == canonical {
                    let _ = interruptions.Add(i)
                }
            }
            return NormalizedReplayRequest(messages, rf, hasResponseFormat, mappings, interruptions)
        }
        throw InvalidOperationException("Expected golden must be a JSON object with messages.")
    }

    private func AssertFullCoverage(rules IReadOnlyList[IReplayNormalizationRule], goldenCases []RuleGoldenCase) {
        let registered = HashSet[string](rules.Select(r -> r.Id), StringComparer.Ordinal)
        let covered = HashSet[string](goldenCases.Select(c -> c.RuleId), StringComparer.Ordinal)
        for id in covered {
            if !registered.Contains(id) {
                throw InvalidOperationException("Golden case references unknown rule id: $id.")
            }
        }
        let missing = rules.Where(r -> !covered.Contains(r.Id)).Select(r -> "${r.Id} (${r.Name})").ToArray()
        if missing.Length > 0 {
            throw InvalidOperationException("Missing before/after golden pairs for rules: ${string.Join(", ", missing)}")
        }
        let expectedOrder = goldenCases.Select(c -> c.RuleId).Distinct(StringComparer.Ordinal)
        if !rules.Select(r -> r.Id).SequenceEqual(expectedOrder, StringComparer.Ordinal) {
            throw InvalidOperationException("Registered rule order differs from the golden rows.")
        }
    }
}
