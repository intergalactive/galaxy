package Galaxy.Runtime.Replay.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Replay
import System
import System.Text.Json.Nodes
import Xunit

public class CatalogRecognizerTests {
    private func JsonString(value string) string -> JsonValue.Create(value).ToJsonString()

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InterruptionCatalogAliasAndRecognizerMatchExactText() {
        // Verify S03-001 is an alias sharing one catalog resource with S18-019.
        Assert.Same(InterfaceStrings.Resolve(StringKeys.S03_001), InterfaceStrings.Resolve(StringKeys.S18_019))
        let expectedText = "The execution of this tool, or a previous tool was interrupted."
        Assert.Equal(expectedText, InterfaceStrings.Format(StringKeys.S03_001))
        Assert.Equal(expectedText, InterfaceStrings.Format(StringKeys.S18_019))

        let canonicalRequest = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(InterfaceStrings.Format(StringKeys.S03_001))}}]}"
        )
        let sessionAborted = InterfaceStrings.Format(StringKeys.S05_033)
        let interruptionForms = []string{
            InterfaceStrings.Format(StringKeys.S18_019),
            sessionAborted,
            InterfaceStrings.Format(StringKeys.S08_164),
            InterfaceStrings.Format(StringKeys.S05_006, 0),
            InterfaceStrings.Format(StringKeys.S05_006, 1),
            InterfaceStrings.Format(StringKeys.S08_012, 0, []StringSlot{
                StringSlot("tool", "view"), StringSlot("json", "{\"path\":\"a.gs\"}"),
                StringSlot("message value", sessionAborted)
            }),
            HandlerFailure("{\n  \"note\": \"é due to error: Error: $sessionAborted\"\n}", sessionAborted),
            HandlerFailure(" \t{}\r\n", sessionAborted)
        }
        for form in interruptionForms {
            let candidate = ReplayRequestNormalizer.NormalizeJson(
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c99\",\"content\":${JsonString(form)}}]}"
            )
            let diff = ReplayRequestComparer.Compare(canonicalRequest, candidate)
            Assert.True(diff.IsEqual, "Expected interruption form '$form' to match canonical text.\n${diff.FormatReport()}")
        }
    }

    private func HandlerFailure(arguments string, cause string) string ->
        InterfaceStrings.Format(StringKeys.S08_012, 0, []StringSlot{
            StringSlot("tool", "view"), StringSlot("json", arguments), StringSlot("message value", cause)
        })

    @Fact
    @Trait("CiScope", "PrPortable")
    public func UnlistedInterruptionFormsStayDistinct() {
        let aborted = InterfaceStrings.Format(StringKeys.S05_033)
        let handler = HandlerFailure("{}", aborted)
        let log = InterfaceStrings.Format(StringKeys.S08_012, 1, []StringSlot{
            StringSlot("tool", "view"), StringSlot("json", "{}")
        })
        let canonical = InterfaceStrings.Format(StringKeys.S18_019)
        let negatives = []string{
            "$aborted.", "session aborted", "Error: $aborted", " $aborted", "$aborted\n", canonical + " ",
            InterfaceStrings.Format(StringKeys.S05_006, 0).TrimEnd('.'),
            handler.Replace("due to error: Error: ", "due to error: ", StringComparison.Ordinal),
            handler.Replace("Failed to execute", "failed to execute", StringComparison.Ordinal),
            handler + "\n", "prefix $handler", "<error>$handler</error>", log,
            HandlerFailure("{}", InterfaceStrings.Format(StringKeys.S05_006, 0)),
            HandlerFailure("{}", "Permission denied due to error: Error: $aborted"),
            HandlerFailure("not JSON", aborted),
            HandlerFailure("{} {}", aborted),
            "Cannot run command while shell context is reconfiguring.",
            "shellId: 42 not found or was never created. Please supply a valid shell ID.",
            "Unknown attached-shell handle: sh-9",
            "{\"resultType\":\"success\",\"textResultForLlm\":${JsonString(aborted)}}"
        }
        for text in negatives {
            let request = ReplayRequestNormalizer.NormalizeJson(
                "{\"messages\":[{\"role\":\"tool\",\"content\":${JsonString(text)}}]}"
            )
            Assert.Equal(text, request.Messages[0]!!["content"]!!.GetValue[string]())
        }
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func InterruptionRequiresTheEntireToolResult() {
        let part = "{\"type\":\"text\",\"text\":\"Session aborted\"}"
        let second = "{\"type\":\"text\",\"text\":\"Useful output\"}"
        let mixed = "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}"
        let structured = "{\"error\":\"Session aborted\"}"
        let input = "{\"messages\":[{\"role\":\"tool\",\"content\":[$part]}," +
            "{\"role\":\"tool\",\"content\":[$part,$second]},{\"role\":\"tool\",\"content\":[$part,$mixed]}," +
            "{\"role\":\"tool\",\"content\":${JsonString(structured)}}]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(input)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S18_019), normalized.Messages[0]!!["content"]!![0]!!["text"]!!.GetValue[string]())
        Assert.Equal("Session aborted", normalized.Messages[1]!!["content"]!![0]!!["text"]!!.GetValue[string]())
        Assert.Equal("Session aborted", normalized.Messages[2]!!["content"]!![0]!!["text"]!!.GetValue[string]())
        Assert.Equal(structured, normalized.Messages[3]!!["content"]!!.GetValue[string]())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func UnknownToolCatalogTextsAndRecognizerNormalizeEqual() {
        Assert.Equal("Tool '<tool name>' does not exist.", InterfaceStrings.Resolve(StringKeys.S05_001).Pattern)
        Assert.Equal(
            "Tool '<name>' does not exist. Available tools that can be called are <names joined by \", \">.",
            InterfaceStrings.Resolve(StringKeys.S08_001).Pattern
        )
        let withoutList = InterfaceStrings.Format(StringKeys.S05_001, []StringSlot{
            StringSlot("tool name", "ghost_tool")
        })
        let withList = InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", "ghost_tool"),
            StringSlot("joined names", "bash, view, edit")
        })
        Assert.Equal("Tool 'ghost_tool' does not exist.", withoutList)
        Assert.Equal("Tool 'ghost_tool' does not exist. Available tools that can be called are bash, view, edit.", withList)

        let recorded = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(withoutList)}}]}"
        )
        let live = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":${JsonString(withList)}}]}"
        )
        let equalDiff = ReplayRequestComparer.Compare(recorded, live)
        Assert.True(equalDiff.IsEqual, equalDiff.FormatReport())

        let differentTool = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c3\",\"content\":${JsonString(InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{StringSlot("name value", "other_tool"), StringSlot("joined names", "bash, view")}))}}]}"
        )
        let mismatch = ReplayRequestComparer.Compare(recorded, differentTool)
        Assert.False(mismatch.IsEqual)

        let dotted = InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", "ghost_tool"), StringSlot("joined names", "server.v2.build, view")
        })
        let empty = InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
            StringSlot("name value", "ghost_tool"), StringSlot("joined names", "")
        })
        let quoted = "Log entry: " + dotted
        let incomplete = dotted.TrimEnd('.')
        let appended = dotted + " Try again with different arguments."
        let normalized = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"tool\",\"content\":${JsonString(dotted)}},{\"role\":\"tool\",\"content\":${JsonString(quoted)}}," +
            "{\"role\":\"tool\",\"content\":${JsonString(incomplete)}},{\"role\":\"tool\",\"content\":${JsonString(appended)}}," +
            "{\"role\":\"tool\",\"content\":${JsonString(empty)}}]}"
        )
        Assert.Equal(withoutList, normalized.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal(quoted, normalized.Messages[1]!!["content"]!!.GetValue[string]())
        Assert.Equal(incomplete, normalized.Messages[2]!!["content"]!!.GetValue[string]())
        Assert.Equal(withoutList, normalized.Messages[4]!!["content"]!!.GetValue[string]())
        Assert.Equal(appended, normalized.Messages[3]!!["content"]!!.GetValue[string]())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func CompactionPromptOpeningAndRecognizerMatchCatalogText() {
        let literalOpening = "Please create a detailed summary of the conversation so far. The history is being compacted"
        Assert.Equal(literalOpening + "{contract}", InterfaceStrings.Resolve(StringKeys.S07_001).Pattern)
        let formatted = InterfaceStrings.Format(StringKeys.S07_001)
        Assert.StartsWith(literalOpening, formatted, StringComparison.Ordinal)

        let fullPrompt = formatted + "\n\n## Section Guidelines\nInclude key files."
        let normalized = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(fullPrompt)}}]}"
        )
        let expected = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"${ReplayPlaceholders.CompactionPrompt}\"}]}"
        )
        let diff = ReplayRequestComparer.Compare(expected, normalized)
        Assert.True(diff.IsEqual, diff.FormatReport())

        // A custom compaction prompt without the S07-001 opening is compared literally.
        let customPrompt = "Summarize the current conversation into three bullet points."
        let customNormalized = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(customPrompt)}}]}"
        )
        let customMismatch = ReplayRequestComparer.Compare(expected, customNormalized)
        Assert.False(customMismatch.IsEqual)
        Assert.Contains(customPrompt, customNormalized.ToJson(), StringComparison.Ordinal)

        // Quoting S07-001 mid-prompt must NOT trigger compaction replacement.
        let quotedMidPrompt = "Translate this literal: " + formatted
        let quotedNormalized = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(quotedMidPrompt)}}]}"
        )
        Assert.False(ReplayRequestComparer.Compare(expected, quotedNormalized).IsEqual)
        Assert.Equal(quotedMidPrompt, quotedNormalized.Messages[0]!!["content"]!!.GetValue[string]())

        let joined = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":[\"Translate:\",${JsonString(formatted)}]}," +
            "{\"role\":\"user\",\"content\":[${JsonString(formatted)},\"Remaining instructions\"]}]}"
        )
        Assert.Equal("Translate:\n" + formatted.Trim(), joined.Messages[0]!!["content"]!!.GetValue[string]())
        Assert.Equal(ReplayPlaceholders.CompactionPrompt, joined.Messages[1]!!["content"]!!.GetValue[string]())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func AgentNotificationCatalogTextsAndRecognizerPreserveStatesAndTails() {
        Assert.Equal(
            "Agent \"<display name>\" (<agent type>) has completed successfully.",
            InterfaceStrings.Resolve(StringKeys.S11_027).Patterns[0]
        )
        Assert.Equal(
            "Agent \"<display name>\" (<agent type>) has failed.",
            InterfaceStrings.Resolve(StringKeys.S11_027).Patterns[1]
        )
        Assert.Equal(
            "Agent \"<display name>\" (<agent type>) has finished processing and is now idle.",
            InterfaceStrings.Resolve(StringKeys.S11_028).Pattern
        )
        Assert.Equal(
            " Use read_agent with agent_id \"<agent id>\" to retrieve the full results.",
            InterfaceStrings.Resolve(StringKeys.S11_029).Pattern
        )
        Assert.Equal(
            " Use read_agent with agent_id \"<agent id>\" to read the results. <S11-020> <S11-021>",
            InterfaceStrings.Resolve(StringKeys.S11_030).Pattern
        )

        let slots = []StringSlot{
            StringSlot("display name", "worker"),
            StringSlot("agent type", "explore")
        }
        let completedSentence = InterfaceStrings.Format(StringKeys.S11_027, 0, slots)
        let failedSentence = InterfaceStrings.Format(StringKeys.S11_027, 1, slots)
        let idleSentence = InterfaceStrings.Format(StringKeys.S11_028, slots)
        let completedTail = InterfaceStrings.Format(StringKeys.S11_029, []StringSlot{
            StringSlot("agent id", "ag-1")
        })
        let idleTail = InterfaceStrings.Format(StringKeys.S11_030, []StringSlot{
            StringSlot("agent id", "ag-1"),
            StringSlot("S11-020", "Use write_agent only for same-task follow-ups where retained context is useful."),
            StringSlot("S11-021", "For unrelated work or the next independent batch item, use a fresh task when available rather than repurposing an existing agent.")
        })

        Assert.Equal("Agent \"worker\" (explore) has completed successfully.", completedSentence)
        Assert.Equal("Agent \"worker\" (explore) has failed.", failedSentence)
        Assert.Equal("Agent \"worker\" (explore) has finished processing and is now idle.", idleSentence)
        Assert.Equal(" Use read_agent with agent_id \"ag-1\" to retrieve the full results.", completedTail)

        let normCompleted = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(completedSentence)}}]}"
        )
        let normFailed = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(failedSentence)}}]}"
        )
        let normIdle = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(idleSentence)}}]}"
        )

        Assert.Contains(ReplayPlaceholders.AgentCompleted, normCompleted.ToJson(), StringComparison.Ordinal)
        Assert.Contains(ReplayPlaceholders.AgentFailed, normFailed.ToJson(), StringComparison.Ordinal)
        Assert.Contains(ReplayPlaceholders.AgentIdle, normIdle.ToJson(), StringComparison.Ordinal)

        // All three canonical states must remain strictly distinct.
        Assert.False(ReplayRequestComparer.Compare(normCompleted, normFailed).IsEqual)
        Assert.False(ReplayRequestComparer.Compare(normCompleted, normIdle).IsEqual)
        Assert.False(ReplayRequestComparer.Compare(normFailed, normIdle).IsEqual)

        // Notifications with S11-029 / S11-030 tails preserve literal tails and detect tail changes.
        let completedWithTail = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString("<system_notification>\n" + completedSentence + completedTail + "\n</system_notification>")}}]}"
        )
        let completedWithChangedTail = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString("<system_notification>\n" + completedSentence + " Use read_agent with agent_id \"ag-1\" to inspect partial output.\n</system_notification>")}}]}"
        )
        Assert.Contains(ReplayPlaceholders.AgentCompleted, completedWithTail.ToJson(), StringComparison.Ordinal)
        Assert.False(ReplayRequestComparer.Compare(completedWithTail, completedWithChangedTail).IsEqual)

        let idleWithTail = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(idleSentence + idleTail)}}]}"
        )
        let idleWithChangedTail = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"user\",\"content\":${JsonString(idleSentence + InterfaceStrings.Format(StringKeys.S11_030, []StringSlot{StringSlot("agent id", "ag-1"), StringSlot("S11-020", "Changed guidance."), StringSlot("S11-021", "Different task.")}))}}]}"
        )
        Assert.Contains(ReplayPlaceholders.AgentIdle, idleWithTail.ToJson(), StringComparison.Ordinal)
        Assert.False(ReplayRequestComparer.Compare(idleWithTail, idleWithChangedTail).IsEqual)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func BackgroundStartCatalogTextsAndRecognizerSupportNamesWithSpaces() {
        let expectedSentence = "Agent started in background with agent_id: <agent id>. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified."
        Assert.Equal(expectedSentence, InterfaceStrings.Resolve(StringKeys.S18_029).Pattern)
        Assert.Equal(
            "Agent started in background with agent_id: <id>. You'll be notified when it completes. Tell the user you're waiting and end your response, or continue unrelated work until notified.",
            InterfaceStrings.Resolve(StringKeys.S11_006).Patterns[0]
        )
        Assert.Equal(
            " The agent supports multi-turn conversations. <S11-020> <S11-021>",
            InterfaceStrings.Resolve(StringKeys.S11_006).Patterns[1]
        )

        let startWithExtra = InterfaceStrings.Format(StringKeys.S11_006, 0, []StringSlot{
            StringSlot("id", "ag-uuid-7")
        }) + InterfaceStrings.Format(StringKeys.S11_006, 1, []StringSlot{
            StringSlot("S11-020", "Use write_agent for follow-ups."),
            StringSlot("S11-021", "Use task for unrelated work.")
        })
        let expectedWithSpaceName = InterfaceStrings.Format(StringKeys.S18_029, []StringSlot{
            StringSlot("agent id", "Code Reviewer")
        })

        let request = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"task\",\"arguments\":\"{\\\"name\\\":\\\"Code Reviewer\\\",\\\"mode\\\":\\\"background\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(startWithExtra)}}" +
        "]}"
        let normalized = ReplayRequestNormalizer.NormalizeJson(request)
        Assert.Equal(expectedWithSpaceName, normalized.Messages[1]!!["content"]!!.GetValue[string]())
        let second = ReplayRequestNormalizer.NormalizeJson(normalized.ToJson())
        Assert.Equal(normalized.ToJson(), second.ToJson())
        Assert.False(second.Mappings.AgentIds.ContainsKey("Code"))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func ReadAgentStatusCatalogTextsAndRecognizerPreserveResponseBodies() {
        let entry = InterfaceStrings.Resolve(StringKeys.SX_045)
        Assert.Equal("Agent is idle (waiting for messages). <status_text>", entry.Patterns[4])
        Assert.Equal(" <n> message(s) queued.", entry.Patterns[5])
        Assert.Equal("Agent completed. <status_text>", entry.Patterns[6])

        let description = "Scan status: idle, model: original, elapsed: 99s, total_turns: 99, duration: 99s; preserve this"
        let idleHeader = InterfaceStrings.Format(StringKeys.SX_045, 4, []StringSlot{
            StringSlot("status_text", "agent_id: ext-1, agent_type: explore, status: idle, description: $description, elapsed: 14s, total_turns: 2, model: claude-sonnet-4.6, duration: 14s")
        }) + InterfaceStrings.Format(StringKeys.SX_045, 5, []StringSlot{
            StringSlot("n", "1")
        })
        let completedHeader = InterfaceStrings.Format(StringKeys.SX_045, 6, []StringSlot{
            StringSlot("status_text", "agent_id: ext-2, agent_type: explore, status: completed, description: $description, elapsed: 3s, total_turns: 1, model: gpt-5.4, duration: 3s")
        })

        let idleAlpha = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ext-1\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(idleHeader + "\n\n[Turn 0]\nUse model: alpha")}}" +
        "]}"
        let completedAlpha = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ext-2\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(completedHeader + "\n\n[Turn 0]\nUse model: alpha")}}" +
        "]}"
        let completedBeta = "{\"messages\":[" +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"read_agent\",\"arguments\":\"{\\\"agent_id\\\":\\\"ext-2\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(completedHeader + "\n\n[Turn 0]\nUse model: beta")}}" +
        "]}"

        let nIdleAlpha = ReplayRequestNormalizer.NormalizeJson(idleAlpha)
        let nCompletedAlpha = ReplayRequestNormalizer.NormalizeJson(completedAlpha)
        let nCompletedBeta = ReplayRequestNormalizer.NormalizeJson(completedBeta)

        Assert.True(ReplayRequestComparer.Compare(nIdleAlpha, nCompletedAlpha).IsEqual)
        Assert.Contains("description: $description, elapsed: 0s, total_turns: 0, duration: 0s", nIdleAlpha.Messages[1]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        Assert.Contains("Use model: alpha", nIdleAlpha.Messages[1]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        Assert.Contains("Use model: beta", nCompletedBeta.Messages[1]!!["content"]!!.GetValue[string](), StringComparison.Ordinal)
        Assert.False(ReplayRequestComparer.Compare(nCompletedAlpha, nCompletedBeta).IsEqual)
    }
}
