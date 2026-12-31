package Galaxy.Runtime.Replay.Tests

import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Base.Strings
import Galaxy.Runtime.Replay
import System
import System.Collections.Generic
import System.Text
import System.Text.Json.Nodes
import Xunit

public class ReplayMatcherTests {
    @Fact
    public func ExactErrorAnswersOnceThenTheAssistantCanAnswerRepeatedly() {
        let matcher = Create(
            "  - messages: [{role: user, content: first}, {role: assistant, content: previous}, {role: user, content: retry}]\n" +
            "    error: {status: 429, code: limited, message: retry later, retryAfter: 0.5}\n" +
            "  - messages: [{role: user, content: first}, {role: assistant, content: previous}, {role: user, content: retry}, {role: assistant, content: done}]\n")
        let partial = Assert.IsType[ReplayMatchedReply](Match(matcher, "{\"role\":\"user\",\"content\":\"first\"}"))
        Assert.Equal("previous", partial.Reply.Content)
        let full = "{\"role\":\"user\",\"content\":\"first\"},{\"role\":\"assistant\",\"content\":\"previous\"},{\"role\":\"user\",\"content\":\"retry\"}"
        let error = Assert.IsType[ReplayMatchedError](Match(matcher, full))
        Assert.Equal(0, error.Conversation)
        Assert.Equal(429, error.Error.Status)
        Assert.Equal("limited", error.Error.Code)
        Assert.Equal("retry later", error.Error.Message)
        Assert.Equal(0.5, error.Error.RetryAfter!!)
        for _ in 0 ... 2 {
            let success = Assert.IsType[ReplayMatchedReply](Match(matcher, full))
            Assert.Equal(1, success.Conversation)
            Assert.Equal(3, success.ReplyIndex)
            Assert.Equal("done", success.Reply.Content)
        }
    }

    @Fact
    public func UnnormalizableLiveRequestMissesWithNoCountOrCandidate() {
        let matcher = Create("  - messages: [{role: user, content: first}, {role: assistant, content: done}]\n")
        for body in []string{"{\"model\":\"no-messages\"}", "{\"messages\":\"not an array\"}"} {
            let miss = Assert.IsType[ReplayMatchMiss](matcher.Match(JsonNode.Parse(body)!!.AsObject(),
                ReplayNormalizationOptions(workingDirectory: ""), "bash"))
            Assert.Equal(0, miss.Messages)
            Assert.Null(miss.Closest)
        }
        Assert.IsType[ReplayMatchedReply](Match(matcher, "{\"role\":\"user\",\"content\":\"first\"}"))
    }

    @Fact
    public func FormatsPreferCanonicalEqualityAndDoNotMatchWhenOmitted() {
        let matcher = Create(
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: plain}]\n" +
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: formatted}]\n" +
            "    responseFormat: {type: json_schema, schema: {threshold: 0.1, values: [0.5, 9007199254740993], enabled: true}}\n" +
            "  - messages: [{role: user, content: format-only}, {role: assistant, content: unreachable}]\n" +
            "    responseFormat: {type: json_object}\n")
        let prompt = "{\"role\":\"user\",\"content\":\"prompt\"}"
        let equalFormat = ",\"model\":\"another-model\",\"response_format\":{\"json_schema\":{\"schema\":{\"enabled\":true," +
            "\"threshold\":0.10000000000000001,\"values\":[5e-1,9007199254740993]}},\"type\":\"json_schema\"}"
        Assert.Equal("formatted", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt, equalFormat)).Reply.Content)
        let differentFormat = equalFormat.Replace("0.10000000000000001", "\"0.1\"")
        Assert.Equal("plain", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt, differentFormat)).Reply.Content)
        let differentInteger = equalFormat.Replace("9007199254740993", "9007199254740992")
        Assert.Equal("plain", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt, differentInteger)).Reply.Content)
        Assert.Equal("plain", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt)).Reply.Content)
        let formatOnly = "{\"role\":\"user\",\"content\":\"format-only\"}"
        let miss = Assert.IsType[ReplayMatchMiss](Match(matcher, formatOnly))
        Assert.Equal(2, miss.Closest!!.Conversation)
    }

    @Theory
    @InlineData("9007199254740993e0")
    @InlineData("9007199254740993.0")
    @InlineData("9.007199254740993e15")
    public func IntegralResponseFormatNumbersKeepExactValueInEitherNotation(spelling string) {
        let matcher = Create(
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: plain}]\n" +
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: exact}]\n" +
            "    responseFormat: {type: json_schema, schema: {const: $spelling}}\n")
        let prompt = "{\"role\":\"user\",\"content\":\"prompt\"}"
        let format = ",\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"schema\":{\"const\":$spelling}}}"
        Assert.Equal("exact", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt, format)).Reply.Content)
        let rounded = format.Replace(spelling, "9007199254740992")
        Assert.Equal("plain", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt, rounded)).Reply.Content)
    }

    @Fact
    public func ConsecutiveUserMessagesMergeOnBothSides() {
        let matcher = Create(
            "  - messages: [{role: user, content: one}, {role: user, content: two}, {role: assistant, content: split}]\n" +
            "  - messages: [{role: user, content: \"three\\n\\n\\nfour\"}, {role: assistant, content: joined}]\n")
        Assert.Equal("split", Assert.IsType[ReplayMatchedReply](Match(matcher,
            "{\"role\":\"user\",\"content\":\"one\\n\\n\\ntwo\"}")).Reply.Content)
        Assert.Equal("joined", Assert.IsType[ReplayMatchedReply](Match(matcher,
            "{\"role\":\"user\",\"content\":\"three\"},{\"role\":\"user\",\"content\":\"four\"}")).Reply.Content)
        let miss = Assert.IsType[ReplayMatchMiss](Match(matcher,
            "{\"role\":\"user\",\"content\":\"three\"},{\"role\":\"user\",\"content\":\"different\"}"))
        Assert.Equal(2, miss.Messages)
        Assert.Equal(0, miss.Closest!!.Position)
    }

    @Fact
    public func RedactsBothBodiesBeforeMatchingOrReportingAMiss() {
        let filter = RedactionFilter(TimeProvider.System)
        let secret = "synthetic-replay-canary"
        using let lease = filter.Register(secret)
        let encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(secret))
        let matcher = Create("  - messages: [{role: user, content: 'token $secret'}, {role: assistant, content: done}]\n", filter)
        Assert.IsType[ReplayMatchedReply](Match(matcher, "{\"role\":\"user\",\"content\":\"token $encoded\"}"))
        let miss = Assert.IsType[ReplayMatchMiss](Match(matcher, "{\"role\":\"user\",\"content\":\"changed $encoded\"}"))
        Assert.Equal("token ******", miss.Closest!!.Expected!!["content"]!!.GetValue[string]())
        Assert.Equal("changed ******", miss.Closest!!.Actual!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func HoldAnswersOncePerRunWithoutConsumingTheRecording() {
        let index = Parse("  - messages: [{role: user, content: wait}]\n" +
            "    hold: true\n" +
            "  - messages: [{role: user, content: wait}, {role: assistant, content: done}]\n")
        let filter = RedactionFilter(TimeProvider.System)
        let matcher = ReplayMatcher(index, filter)
        let prompt = "{\"role\":\"user\",\"content\":\"wait\"}"
        Assert.IsType[ReplayMatchedHold](Match(matcher, prompt))
        Assert.IsType[ReplayMatchedReply](Match(matcher, prompt))
        Assert.IsType[ReplayMatchedHold](Match(ReplayMatcher(index, filter), prompt))
    }

    @Fact
    public func MissReportsLongestPrefixThenFileOrderAndTheEndOfEitherSide() {
        let matcher = Create(
            "  - messages: [{role: user, content: other}]\n" +
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: previous}]\n" +
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: previous}, {role: user, content: different}]\n")
        let first = "{\"role\":\"user\",\"content\":\"prompt\"}"
        let full = first + ",{\"role\":\"assistant\",\"content\":\"previous\"},{\"role\":\"user\",\"content\":\"continuation\"}"
        let miss = Assert.IsType[ReplayMatchMiss](Match(matcher, full))
        Assert.Equal(3, miss.Messages)
        Assert.Equal(1, miss.Closest!!.Conversation)
        Assert.Equal(2, miss.Closest!!.Position)
        Assert.Null(miss.Closest!!.Expected)
        Assert.Equal("continuation", miss.Closest!!.Actual!!["content"]!!.GetValue[string]())
        let filter = RedactionFilter(TimeProvider.System)
        let secret = "synthetic-recorded-canary"
        using let lease = filter.Register(secret)
        let shorter = Assert.IsType[ReplayMatchMiss](Match(Create(
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: 'previous $secret'}]\n" +
            "    responseFormat: {type: json_object}\n", filter), first))
        Assert.Null(shorter.Closest!!.Actual)
        Assert.Equal("previous ******", shorter.Closest!!.Expected!!["content"]!!.GetValue[string]())
        Assert.Null(Assert.IsType[ReplayMatchMiss](Match(Create(""), first)).Closest)
    }

    @Fact
    public func KeepsLiveMappingsAndTheRecordedReplyPayload() {
        let matcher = Create(
            "  - messages:\n" +
            "      - {role: user, content: 'inspect ${ReplayPlaceholders.Workdir}/file'}\n" +
            "      - role: assistant\n" +
            "        toolCalls: [{id: toolcall_0, name: '${ReplayPlaceholders.Shell}', arguments: '{\"cwd\":\"${ReplayPlaceholders.Workdir}\"}'}]\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: result}\n" +
            "      - {role: assistant, content: done, reasoning: summary, usage: {costUsd: 0.00042}}\n")
        let body = "{\"role\":\"user\",\"content\":\"inspect /session/project/file\"}," +
            "{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[{\"id\":\"live-1\",\"type\":\"function\"," +
            "\"function\":{\"name\":\"powershell\",\"arguments\":\"{\\\"cwd\\\": \\\"/session/project\\\"}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"live-1\",\"content\":\"result\"}"
        let reply = Assert.IsType[ReplayMatchedReply](Match(matcher, body, workdir: "/session/project", shell: "powershell"))
        Assert.Equal("/session/project", reply.Mappings.WorkingDirectory)
        Assert.Equal("powershell", reply.Mappings.ShellToolName)
        Assert.Equal("read_powershell", reply.Mappings.ReadShellToolName)
        Assert.Equal("toolcall_0", reply.Mappings.Normalization.ToolCallIds["live-1"])
        Assert.Equal("summary", reply.Reply.Reasoning)
        Assert.Equal(0.00042, reply.Reply.Usage!!.CostUsd!!)
    }

    @Fact
    public func UsageOnANonFinalTurnStillMatchesTheLiveHistory() {
        let matcher = Create(
            "  - messages:\n" +
            "      - {role: user, content: weather}\n" +
            "      - role: assistant\n" +
            "        toolCalls: [{id: toolcall_0, name: lookup, arguments: '{}'}]\n" +
            "        usage: {inputTokens: 20, outputTokens: 7}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: sunny}\n" +
            "      - {role: assistant, content: done, usage: {inputTokens: 30, outputTokens: 4}}\n")
        // Canonical history stamps runtime-only fields that the model never sees.
        let body = "{\"role\":\"user\",\"content\":\"weather\",\"apiCallId\":\"call-1\",\"synthetic\":false}," +
            "{\"role\":\"assistant\",\"content\":null,\"apiCallId\":\"call-1\",\"outputTokens\":7,\"tool_calls\":[{\"id\":\"live-1\"," +
            "\"type\":\"function\",\"function\":{\"name\":\"lookup\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"live-1\",\"content\":\"sunny\",\"truncatorLatestUserPrompt\":\"weather\"}"
        let reply = Assert.IsType[ReplayMatchedReply](Match(matcher, body))
        Assert.Equal("done", reply.Reply.Content)
        for name in RuntimeMessageFields.Names {
            let extra = "{\"role\":\"user\",\"content\":\"weather\",\"$name\":1}"
            Assert.IsType[ReplayMatchedReply](Match(Create("  - messages: [{role: user, content: weather}, {role: assistant, content: ok}]\n"), extra))
        }
    }

    @Fact
    public func AnInterruptedTurnSeparatorStillMatchesTheLiveHistory() {
        let matcher = Create(
            "  - messages:\n" +
            "      - {role: user, content: first}\n" +
            "      - {role: assistant, content: Only three}\n" +
            "      - {role: user, content: continue}\n" +
            "      - {role: assistant, content: done}\n")
        let body = "{\"role\":\"user\",\"content\":\"first\"}," +
            "{\"role\":\"assistant\",\"content\":\"Only three\",\"galaxyInterruptedSeparator\":\"  \\n\"}," +
            "{\"role\":\"user\",\"content\":\"continue\"}"
        Assert.Equal("done", Assert.IsType[ReplayMatchedReply](Match(matcher, body)).Reply.Content)
    }

    @Fact
    public func KeepsRelocationAtTheSameOriginAndComparesNormalizedContent() {
        let matcher = Create(ViewRecording(
            "      - {role: user, content: \"A picture\\n\\n\\nMore detail\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 2}}\n"))
        Assert.Equal(4, Assert.IsType[ReplayMatchedReply](Match(matcher, viewEcho + continuation)).ReplyIndex)
        let origins = Dictionary[int32, RelocatedImageOrigin]()
        origins.Add(3, RelocatedImageOrigin(0, 2))
        let notice = "{\"role\":\"user\",\"content\":\"<current_datetime>ignored</current_datetime>\"},"
        let image = Image("A picture\n\n\nMore detail")
        Assert.IsType[ReplayMatchedReply](Match(matcher, notice + viewEcho + image + continuation, origins: origins))
        Assert.IsType[ReplayMatchMiss](Match(matcher, notice + viewEcho + Image("Another picture") + continuation, origins: origins))
        Assert.IsType[ReplayMatchMiss](Match(matcher, notice + viewEcho + notice + continuation, origins: origins))
        origins[3] = RelocatedImageOrigin(0, 0)
        Assert.IsType[ReplayMatchMiss](Match(matcher, notice + viewEcho + image + continuation, origins: origins))
    }

    @Fact
    public func IdenticalRelocatedImageDoesNotConsumeRequiredAttachment() {
        let matcher = Create(ViewRecording(
            "      - {role: user, content: \"A picture\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 0}}\n" +
            "      - {role: user, content: \"A picture\\n[image]\"}\n"))
        let image = Image("A picture")
        let origins = Dictionary[int32, RelocatedImageOrigin]()
        origins.Add(2, RelocatedImageOrigin(0, 0))
        Assert.IsType[ReplayMatchedReply](Match(matcher, viewEcho + image + continuation))
        Assert.IsType[ReplayMatchedReply](Match(matcher, viewEcho + image + image + continuation, origins: origins))
        Assert.IsType[ReplayMatchMiss](Match(matcher, viewEcho + image + continuation, origins: origins))
        origins[2] = RelocatedImageOrigin(0, 1)
        Assert.IsType[ReplayMatchMiss](Match(matcher, viewEcho + image + continuation, origins: origins))
        Assert.IsType[ReplayMatchMiss](Match(matcher, viewEcho + image + image + continuation))
        Assert.IsType[ReplayMatchMiss](Match(matcher, viewEcho + Image("Another image") + continuation))
    }

    @Fact
    public func SwappingOriginsDoesNotMatchIdenticalFoldedText() {
        let matcher = Create(ViewRecording(
            "      - {role: user, content: \"First picture\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 0}}\n" +
            "      - {role: user, content: \"Second picture\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 1}}\n"))
        let origins = Dictionary[int32, RelocatedImageOrigin]{[2] = RelocatedImageOrigin(0, 0), [3] = RelocatedImageOrigin(0, 1)}
        let live = viewEcho + Image("First picture") + Image("Second picture") + continuation
        Assert.IsType[ReplayMatchedReply](Match(matcher, live, origins: origins))
        origins[2] = RelocatedImageOrigin(0, 1)
        origins[3] = RelocatedImageOrigin(0, 0)
        Assert.IsType[ReplayMatchMiss](Match(matcher, live, origins: origins))
    }

    @Fact
    public func SimilarTextAndRawMessageFieldsDoNotEstablishOrigin() {
        let matcher = Create(ViewRecording(
            "      - {role: user, content: \"A picture\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 0}}\n"))
        let image = Image("A picture")
        let spoofed = image.Replace("\"role\":\"user\",", "\"role\":\"user\",\"relocatedImage\":{\"resultIndex\":0,\"imageIndex\":0},")
        Assert.IsType[ReplayMatchMiss](Match(matcher, viewEcho + image + continuation))
        Assert.IsType[ReplayMatchMiss](Match(matcher, viewEcho + spoofed + continuation))
        Assert.IsType[ReplayMatchMiss](Match(matcher,
            viewEcho + "{\"role\":\"user\",\"content\":\"A picture\\n[image]\\n\\n\\ncontinue\"}"))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func PreservesLegacyAttachmentAfterView(merged bool) {
        let text = if merged { "An attachment\n[image]\n\n\ncontinue" } else { "An attachment\n[image]" }
        let matcher = Create(ViewRecording(
            "      - {role: user, content: ${JsonString(text)}, relocatedToolImage: true}\n",
            separateContinuation: !merged).Replace(", sourceImageCount: 3", ""))
        Assert.IsType[ReplayMatchedReply](Match(matcher, viewEcho + Image("An attachment") + continuation))
        let miss = Assert.IsType[ReplayMatchMiss](Match(matcher, viewEcho + continuation))
        Assert.Equal(2, miss.Closest!!.Position)
        Assert.Equal("An attachment\n[image]\n\n\ncontinue", miss.Closest!!.Expected!!["content"]!!.GetValue[string]())
    }

    @Fact
    public func ResultOriginsUseCallOrderAndDistinguishRepeatedIdsByOccurrence() {
        let matcher = Create(
            "  - messages:\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: view, arguments: '{}'}, " +
            "{id: toolcall_1, name: view, arguments: '{}'}, {id: toolcall_0, name: view, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: first, sourceImageCount: 1}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: last, sourceImageCount: 1}\n" +
            "      - {role: tool, toolCallId: toolcall_1, content: middle, sourceImageCount: 0}\n" +
            "      - {role: user, content: \"First picture\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 0}}\n" +
            "      - {role: user, content: \"Last picture\\n[image]\", relocatedImage: {resultIndex: 2, imageIndex: 0}}\n" +
            "      - {role: user, content: continue}\n" +
            "      - {role: assistant, content: done}\n")
        let first = "{\"id\":\"a\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}"
        let middle = first.Replace("\"a\"", "\"b\"")
        let live = "{\"role\":\"assistant\",\"tool_calls\":[$first,$middle,$first]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":\"first\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":\"last\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"b\",\"content\":\"middle\"},"
        let origins = Dictionary[int32, RelocatedImageOrigin]()
        origins.Add(4, RelocatedImageOrigin(2, 0))
        Assert.IsType[ReplayMatchedReply](Match(matcher, live + Image("Last picture") + continuation, origins: origins))
    }

    @Fact
    public func NestedToolEnvelopeRoundTripsWithoutASecondUnwrap() {
        let inner = "{\"resultType\":\"success\",\"textResultForLlm\":\"nested\"}"
        let outer = "{\"resultType\":\"success\",\"textResultForLlm\":$inner}"
        let echo = "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"live-id\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}"
        let tool = "{\"role\":\"tool\",\"tool_call_id\":\"live-id\",\"content\":${JsonString(outer)}}"
        let live = echo + "," + tool
        let normalized = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[$live]}")
        let recordedResult = normalized.Messages[1]!!["content"]!!.GetValue[string]()
        Assert.Equal(inner, recordedResult)
        let matcher = Create(
            "  - messages:\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: read, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: '$recordedResult'}\n" +
            "      - {role: assistant, content: done}\n")
        Assert.Equal("done", Assert.IsType[ReplayMatchedReply](Match(matcher, live)).Reply.Content)
    }

    @Fact
    public func RecordedToolResultDoesNotRepeatPerTestNormalization() {
        var invocations = 0
        let extra = ReplayToolResultNormalizer.ForTool("check", "read", text -> {
            invocations++
            return text + " checked"
        })
        let options = ReplayNormalizationOptions(workingDirectory: "/workspace", extraToolNormalizers: []ReplayToolResultNormalizer{extra})
        let live = "{\"messages\":[{\"role\":\"user\",\"content\":\"read /workspace/file\"}," +
            "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"live-id\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"live-id\",\"content\":\"result\"}]}"
        let result = ReplayRequestNormalizer.NormalizeJson(live, options).Messages[2]!!["content"]!!.GetValue[string]()
        Assert.Equal("result checked", result)
        let matcher = Create(
            "  - messages:\n" +
            "      - {role: user, content: 'read /workspace/file'}\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: read, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: '$result'}\n" +
            "      - {role: assistant, content: done}\n")
        invocations = 0
        let reply = Assert.IsType[ReplayMatchedReply](matcher.Match(JsonNode.Parse(live)!!.AsObject(), options, "bash"))
        Assert.Equal("done", reply.Reply.Content)
        Assert.Equal(1, invocations)
    }

    @Theory
    @InlineData(" ")
    @InlineData(" /workspace/literal\n<skill-context source=\"mcp\" server-id=\"srv\">literal</skill-context>")
    public func RecordedToolTextPreservesFinalCallbackOutput(suffix string) {
        let extra = ReplayToolResultNormalizer.ForTool("pad", "read", text -> " " + text + suffix)
        let options = ReplayNormalizationOptions(workingDirectory: "/workspace", extraToolNormalizers: []ReplayToolResultNormalizer{extra})
        let body = JsonNode.Parse("{\"messages\":[$readEcho,${ReadResult(JsonString("result"))}]}")!!.AsObject()
        let normalized = ReplayRequestNormalizer.NormalizeJson(body.ToJsonString(), options)
        let result = normalized.Messages[1]!!["content"]!!.GetValue[string]()
        Assert.Equal(" result" + suffix, result)
        let matcher = Create(ReadRecording(result))
        Assert.Equal("done", Assert.IsType[ReplayMatchedReply](matcher.Match(body, options, "bash")).Reply.Content)
    }

    @Fact
    public func RecordedInterruptionProvenanceOverridesCallbackText() {
        let sentinel = InterfaceStrings.Format(StringKeys.S18_019)
        let extra = ReplayToolResultNormalizer.ForTool("interruption-collision", "read", _ -> sentinel)
        let options = ReplayNormalizationOptions(extraToolNormalizers: []ReplayToolResultNormalizer{extra})
        let ordinary = JsonNode.Parse("{\"messages\":[$readEcho,${ReadResult(JsonString("ordinary"))}]}")!!.AsObject()
        let interrupted = JsonNode.Parse("{\"messages\":[$readEcho,${ReadResult(JsonString(sentinel))}]}")!!.AsObject()
        let explicit = Create(ReadRecording(sentinel, ", toolInterrupted: false"))
        Assert.IsType[ReplayMatchedReply](explicit.Match(ordinary, options, "bash"))
        Assert.IsType[ReplayMatchMiss](explicit.Match(interrupted, options, "bash"))

        let legacy = Create(ReadRecording(sentinel))
        Assert.IsType[ReplayMatchedReply](legacy.Match(interrupted, options, "bash"))
        Assert.IsType[ReplayMatchMiss](legacy.Match(ordinary, options, "bash"))

        let replace = ReplayToolResultNormalizer.ForTool("replace-interruption", "read", _ -> "replacement")
        let replaceOptions = ReplayNormalizationOptions(extraToolNormalizers: []ReplayToolResultNormalizer{replace})
        let recordedInterrupted = Create(ReadRecording("replacement", ", toolInterrupted: true"))
        Assert.IsType[ReplayMatchedReply](recordedInterrupted.Match(interrupted, replaceOptions, "bash"))
        Assert.IsType[ReplayMatchMiss](recordedInterrupted.Match(ordinary, replaceOptions, "bash"))
    }

    @Fact
    public func TextOnlyToolPartsMatchRecordedTextWithoutDroppingOtherParts() {
        let matcher = Create(ReadRecording("result"))
        let text = "{\"type\":\"text\",\"text\":\" result \"}"
        Assert.IsType[ReplayMatchedReply](Match(matcher, "$readEcho,${ReadResult("[$text]")}"))
        let mixed = "[$text,{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}]"
        Assert.IsType[ReplayMatchMiss](Match(matcher, "$readEcho,${ReadResult(mixed)}"))

        let multiline = Create(ReadRecording("result\nnext"))
        let parts = "[$text,{\"type\":\"text\",\"text\":\"next\"}]"
        Assert.IsType[ReplayMatchedReply](Match(multiline, "$readEcho,${ReadResult(parts)}"))
    }

    @Fact
    public func CustomToolContinuationPreservesKindAndRawInput() {
        let payload = " {\"z\": 2, \"a\": 1} "
        let matcher = Create(
            "  - messages:\n" +
            "      - {role: user, content: run}\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: run_edit, arguments: '{}', type: custom, input: '$payload'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: edited}\n" +
            "      - {role: assistant, content: done}\n")
        let prompt = "{\"role\":\"user\",\"content\":\"run\"}"
        let previous = Assert.IsType[ReplayMatchedReply](Match(matcher, prompt)).Reply.ToolCalls[0]
        Assert.Equal(RecordedToolCallKind.Custom, previous.Kind)
        Assert.Equal(payload, previous.Payload)
        let echo = "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"live-id\",\"type\":\"custom\"," +
            "\"custom\":{\"name\":\"run_edit\",\"input\":${JsonString(payload)}}}]}"
        let result = "{\"role\":\"tool\",\"tool_call_id\":\"live-id\",\"content\":\"edited\"}"
        Assert.Equal("done", Assert.IsType[ReplayMatchedReply](Match(matcher, "$prompt,$echo,$result")).Reply.Content)
        let changed = echo.Replace(JsonString(payload), JsonString(payload.Trim()))
        Assert.IsType[ReplayMatchMiss](Match(matcher, "$prompt,$changed,$result"))
        let function = echo.Replace("\"custom\"", "\"function\"").Replace("\"input\"", "\"arguments\"")
        Assert.IsType[ReplayMatchMiss](Match(matcher, "$prompt,$function,$result"))
    }

    shared {
        private const readEcho string = "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"live-id\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}"
        private let viewEcho string = "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"view-id\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"view-id\",\"content\":\"Viewed image file successfully.\"},"
        private const continuation string = "{\"role\":\"user\",\"content\":\"continue\"}"

        private func Image(description string) string ->
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":${JsonString(description)}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}]},"

        private func ViewRecording(users string, separateContinuation bool = true) string ->
            "  - messages:\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: view, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: 'Viewed image file successfully.', sourceImageCount: 3}\n" +
            users + (if separateContinuation { "      - {role: user, content: continue}\n" } else { "" }) +
            "      - {role: assistant, content: done}\n"

        private func JsonString(text string) string -> ReplayJson.WriteCompact(JsonValue.Create(text))

        private func ReadResult(content string) string ->
            "{\"role\":\"tool\",\"tool_call_id\":\"live-id\",\"content\":$content}"

        private func ReadRecording(text string, metadata string = "") string ->
            "  - messages:\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: read, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: ${JsonString(text)}$metadata}\n" +
            "      - {role: assistant, content: done}\n"

        private func Parse(conversations string) RecordingIndex ->
            RecordingIndex(RecordingReader.Parse(Encoding.UTF8.GetBytes("format: 1\nruntimeVersion: test\n" +
                (if conversations == "" { "conversations: []\n" } else { "conversations:\n" + conversations }))))

        private func Create(conversations string, filter RedactionFilter? = nil) ReplayMatcher ->
            ReplayMatcher(Parse(conversations), filter ?? RedactionFilter(TimeProvider.System))

        private func Match(matcher ReplayMatcher, messages string, fields string = "",
                           workdir string = "", shell string = "bash",
                           origins IReadOnlyDictionary[int32, RelocatedImageOrigin]? = nil) ReplayMatch ->
            matcher.Match(JsonNode.Parse("{\"messages\":[$messages]$fields}")!!.AsObject(),
                ReplayNormalizationOptions(workingDirectory: workdir), shell, origins)
    }
}
