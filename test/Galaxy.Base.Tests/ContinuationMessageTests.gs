package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Agent
import Galaxy.Runtime.Core.Prompts
import Galaxy.Testing.Common
import System
import Xunit

public class ContinuationMessageTests {
    @Theory
    @InlineData(true, "thinking-exhausted-continuation")
    @InlineData(false, "reasoning-only-continuation")
    public func OrdinaryNudgesUseExactCatalogText(thinkingExhausted bool, source string) {
        let nudge = if thinkingExhausted { ContinuationNudge.ThinkingExhausted("interaction") }
                    else { ContinuationNudge.ReasoningOnly("interaction") }
        let key = StringKeys.S18_024
        let expected = "Please continue from where you left off."
        Assert.Equal(expected, InterfaceStrings.Format(key))
        Assert.Equal("session.context_message", nudge.Type)
        Assert.Equal("continuationNudge", nudge.Data.GetProperty("kind").GetString())
        Assert.Equal("user", nudge.Data.GetProperty("role").GetString())
        Assert.Equal(source, nudge.Data.GetProperty("source").GetString())
        Assert.Equal(expected, nudge.Data.GetProperty("content").GetString())
        Assert.Equal("interaction", nudge.Data.GetProperty("interactionId").GetString())
        Assert.False(nudge.Data.TryGetProperty("replacesLastAssistant", out _))
    }

    @Fact
    public func ExhaustedReasoningNudgeUsesExactContractAndRequestsReplacement() {
        let nudge = ContinuationNudge.ReplaceExhaustedReasoning()
        let text = nudge.Data.GetProperty("content").GetString()!!
        let continuation = InterfaceStrings.Format(StringKeys.S18_024)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S18_025), text)
        Assert.Equal("Your previous response used up its output-token budget while reasoning, before you could reply or call a tool. " +
            "That reasoning was dropped from the conversation because of its length. " +
            "You must reason briefly this time. " +
            "Then act on that reasoning by making the next tool call or writing the answer. " + continuation, text)
        PromptContractCheck.Matches(text, PromptContract(63, []PromptDirective{
            PromptDirective("exhaustion before a reply or tool call", (s string) ->
                s.Contains("used up its output-token budget while reasoning, before you could reply or call a tool")),
            PromptDirective("reasoning dropped due to length", (s string) -> s.Contains("dropped from the conversation because of its length")),
            PromptDirective("reason briefly and then act", (s string) ->
                s.Contains("must reason briefly") && s.Contains("by making the next tool call or writing the answer")),
            PromptDirective("exact final sentence", (s string) -> s.EndsWith(" " + continuation, StringComparison.Ordinal))
        }))
        Assert.Equal("thinking-exhausted-continuation", nudge.Data.GetProperty("source").GetString())
        Assert.True(nudge.Data.GetProperty("replacesLastAssistant").GetBoolean())
    }

    @Theory
    @InlineData("full", 500, "Output", "output", "grep", 1023L, "1023 bytes")
    @InlineData("lean", 200, "Command", "command", "rg", 1536L, "1.5 KB")
    @InlineData("full", 500, "Output", "output", "rg", 1572864L, "1.5 MB")
    public func LargeOutputMessageKeepsExactEnvelopeAndInspectionContract(profile string, length int32,
        kind string, lowerKind string, grep string, bytes int64, size string) {
        let path = "/spills/output.txt"
        let head = String('x', length - 2) + "🙂"
        let output = head + "not in the preview"
        let text = if kind == "Output" { LargeOutputMessage.Build(output, bytes, path, grep, profile) }
                   else { LargeOutputMessage.Build(output, bytes, path, grep, profile, kind) }
        let key = StringKeys.S18_027
        let lines = text.Split('\n')
        Assert.Equal(5, lines.Length)
        Assert.Equal("$kind too large to read at once ($size). Saved to: $path", lines[0])
        PromptContractCheck.Matches(lines[1], PromptContract(27, []PromptDirective{
            PromptDirective("search tool and its purpose", (s string) -> s.Contains("$grep (search)")),
            PromptDirective("head/tail and its purpose", (s string) -> s.Contains("head/tail (beginning or end)")),
            PromptDirective("view_range and its purpose", (s string) -> s.Contains("view with view_range (selected sections)")),
            PromptDirective("jq and its purpose", (s string) -> s.Contains("jq (JSON)")),
            PromptDirective("$key: inspect only portions and end in the lower-case kind", (s string) ->
                s.EndsWith("inspect only parts of the saved $lowerKind", StringComparison.Ordinal))
        }))
        Assert.Equal("", lines[2])
        Assert.Equal("Preview (first $length chars):", lines[3])
        Assert.Equal(head, lines[4])
    }
}
