package Galaxy.Runtime.Replay.Tests

import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Base.Strings
import Galaxy.Runtime.Replay
import System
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
    public func FormatsPreferCanonicalEqualityAndDoNotMatchWhenOmitted() {
        let matcher = Create(
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: plain}]\n" +
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: formatted}]\n" +
            "    responseFormat: {type: json_schema, schema: {threshold: 0.5, enabled: true}}\n" +
            "  - messages: [{role: user, content: format-only}, {role: assistant, content: unreachable}]\n" +
            "    responseFormat: {type: json_object}\n")
        let prompt = "{\"role\":\"user\",\"content\":\"prompt\"}"
        let equalFormat = ",\"model\":\"another-model\",\"response_format\":{\"json_schema\":{\"schema\":{\"enabled\":true,\"threshold\":5e-1}},\"type\":\"json_schema\"}"
        Assert.Equal("formatted", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt, equalFormat)).Reply.Content)
        let differentFormat = equalFormat.Replace("5e-1", "\"0.5\"")
        Assert.Equal("plain", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt, differentFormat)).Reply.Content)
        Assert.Equal("plain", Assert.IsType[ReplayMatchedReply](Match(matcher, prompt)).Reply.Content)
        let formatOnly = "{\"role\":\"user\",\"content\":\"format-only\"}"
        let miss = Assert.IsType[ReplayMatchMiss](Match(matcher, formatOnly))
        Assert.Equal(2, miss.Closest!!.Conversation)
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
        let miss = Assert.IsType[ReplayMatchMiss](Match(matcher, "{\"role\":\"user\",\"content\":\"one\\n\\ntwo\"}"))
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
        let shorter = Assert.IsType[ReplayMatchMiss](Match(Create(
            "  - messages: [{role: user, content: prompt}, {role: assistant, content: previous}]\n" +
            "    responseFormat: {type: json_object}\n"), first))
        Assert.Null(shorter.Closest!!.Actual)
        Assert.Equal("previous", shorter.Closest!!.Expected!!["content"]!!.GetValue[string]())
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
    public func DropsViewedImageOnlyWhenNotCarried() {
        let viewed = InterfaceStrings.Format("S08-035")
        let recording = "  - messages:\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: view, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: '$viewed'}\n" +
            "      - {role: user, content: \"A picture\\n[image]\"}\n" +
            "      - {role: user, content: continue}\n" +
            "      - {role: assistant, content: done}\n"
        let matcher = Create(recording)
        let past = "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"view-id\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"view-id\",\"content\":\"$viewed\"},"
        let continuation = "{\"role\":\"user\",\"content\":\"continue\"}"
        let withImage = "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"A picture\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}]},"
        Assert.Equal(4, Assert.IsType[ReplayMatchedReply](Match(matcher, past + continuation)).ReplyIndex)
        Assert.IsType[ReplayMatchedReply](Match(matcher, past + withImage + continuation))
        Assert.IsType[ReplayMatchMiss](Match(matcher, past + withImage.Replace("A picture", "Another picture") + continuation))
        Assert.IsType[ReplayMatchMiss](Match(Create(recording.Replace(viewed, "ordinary result")),
            past.Replace(viewed, "ordinary result") + continuation))
        Assert.IsType[ReplayMatchMiss](Match(Create(recording.Replace("name: view,", "name: different,")),
            past.Replace("\"name\":\"view\"", "\"name\":\"different\"") + continuation))
        let withAttachment = Create(recording.Replace("      - {role: user, content: continue}",
            "      - {role: user, content: \"An attachment\\n[image]\"}\n      - {role: user, content: continue}"))
        Assert.IsType[ReplayMatchedReply](Match(withAttachment,
            past + withImage.Replace("A picture", "An attachment") + continuation))
        let merged = recording.Replace("A picture\\n[image]\"}\n      - {role: user, content: continue}",
            "A picture\\n[image]\\n\\n\\ncontinue\"}")
        Assert.IsType[ReplayMatchMiss](Match(Create(merged), past + continuation))
    }

    shared {
        private func Parse(conversations string) RecordingIndex ->
            RecordingIndex(RecordingReader.Parse(Encoding.UTF8.GetBytes("format: 1\nruntimeVersion: test\n" +
                (if conversations == "" { "conversations: []\n" } else { "conversations:\n" + conversations }))))

        private func Create(conversations string, filter RedactionFilter? = nil) ReplayMatcher ->
            ReplayMatcher(Parse(conversations), filter ?? RedactionFilter(TimeProvider.System))

        private func Match(matcher ReplayMatcher, messages string, fields string = "",
                           workdir string = "", shell string = "bash") ReplayMatch ->
            matcher.Match(JsonNode.Parse("{\"messages\":[$messages]$fields}")!!.AsObject(),
                ReplayNormalizationOptions(workingDirectory: workdir), shell)
    }
}
