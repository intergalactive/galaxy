package Galaxy.Runtime.Replay.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Replay
import System
import System.Text.Json.Nodes
import Xunit

public class CatalogRecognizerTests {
    private func JsonString(value string) string -> JsonValue.Create(value).ToJsonString()

    @Fact
    public func InterruptionCatalogAliasAndRecognizerMatchExactText() {
        // Verify S03-001 is an alias sharing one catalog resource with S18-019.
        Assert.Same(InterfaceStrings.Resolve(StringKeys.S03_001), InterfaceStrings.Resolve(StringKeys.S18_019))
        let expectedText = "The execution of this tool, or a previous tool was interrupted."
        Assert.Equal(expectedText, InterfaceStrings.Format(StringKeys.S03_001))
        Assert.Equal(expectedText, InterfaceStrings.Format(StringKeys.S18_019))

        let canonicalRequest = ReplayRequestNormalizer.NormalizeJson(
            "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":${JsonString(InterfaceStrings.Format(StringKeys.S03_001))}}]}"
        )
        let interruptionForms = []string{
            InterfaceStrings.Format(StringKeys.S18_019),
            "Session aborted",
            "Error: Session aborted.",
            "Failed to execute `view` tool with arguments: {\"path\":\"a.gs\"} due to error: Error: Session aborted",
            "Cannot run command while shell context is reconfiguring.",
            "shellId: 42 not found or was never created. Please supply a valid shell ID.",
            "Unknown attached-shell handle: sh-9"
        }
        for form in interruptionForms {
            let candidate = ReplayRequestNormalizer.NormalizeJson(
                "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c99\",\"content\":${JsonString(form)}}]}"
            )
            let diff = ReplayRequestComparer.Compare(canonicalRequest, candidate)
            Assert.True(diff.IsEqual, "Expected interruption form '$form' to match canonical text.\n${diff.FormatReport()}")
        }
    }

    @Fact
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
            StringSlot("tool name", "ghost_tool"),
            StringSlot("available tools", "bash, view, edit")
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
            "{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"c3\",\"content\":${JsonString(InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{StringSlot("tool name", "other_tool"), StringSlot("available tools", "bash, view")}))}}]}"
        )
        let mismatch = ReplayRequestComparer.Compare(recorded, differentTool)
        Assert.False(mismatch.IsEqual)
    }

    @Fact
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
    }

    @Fact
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
}
