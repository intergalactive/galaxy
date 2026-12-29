package Galaxy.Base.Tests

import Galaxy.Conformance.Patterns
import System.IO
import System.Linq
import System.Text.Json
import Xunit

public class EventOrderGoldenTests {
    @Theory
    @InlineData("", true)
    @InlineData("origin", false)
    @InlineData("parent", false)
    @InlineData("chunk-link", false)
    @InlineData("unexpected", false)
    public func RuntimeWindowCoalescesOnlyEquivalentChunksAndChecksCorrelation(mutation string, matches bool) {
        let started = "{\"type\":\"user.message\",\"id\":\"root\",\"timestamp\":\"then\",\"parentId\":null,\"data\":{\"messageId\":\"user\"}}"
        let delta = "{\"type\":\"assistant.message_delta\",\"id\":\"chunk1\",\"ephemeral\":true,\"parentId\":\"root\",\"data\":{\"messageId\":\"reply\"}}"
        let finished = "{\"type\":\"assistant.message\",\"id\":\"end\",\"parentId\":\"root\",\"data\":{\"messageId\":\"reply\",\"originatingMessageId\":\"user\"}}"
        let expected = JsonElement.Parse("[$started,$delta,$finished]")
        let chunkId = if mutation == "chunk-link" { "wrong-reply" } else { "reply" }
        let extra = if mutation == "unexpected" { ",{\"type\":\"session.warning\",\"data\":{}}" } else { "" }
        let parent = if mutation == "parent" { "chunk1" } else { "root" }
        let origin = if mutation == "origin" { "wrong-user" } else { "user" }
        let actualEnd = "{\"type\":\"assistant.message\",\"id\":\"end\",\"parentId\":\"$parent\",\"data\":{\"messageId\":\"reply\",\"originatingMessageId\":\"$origin\"}}"
        let next = "{\"type\":\"assistant.message_delta\",\"id\":\"chunk2\",\"ephemeral\":true,\"parentId\":\"root\",\"data\":{\"messageId\":\"$chunkId\",\"deltaContent\":\"rest\"}}"
        let actual = Events("[${started.Replace("then", "now")},$delta,$next$extra,$actualEnd]")
        if matches {
            EventOrderGolden.Matches("runtime turn", expected, actual, runtime: true)
        } else {
            Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("runtime turn", expected, actual, runtime: true))
        }
    }

    @Theory
    @InlineData("root", "turn-a", false, true)
    @InlineData("child", "turn-a", false, false)
    @InlineData("root", "turn-b", false, false)
    @InlineData("root", "turn-a", true, false)
    public func ComparesLinksAndOrderAfterRenumbering(parent string, turn string, swap bool, matches bool) {
        let expected = JsonElement.Parse("[" +
            "{\"type\":\"assistant.turn_start\",\"id\":\"one\",\"timestamp\":\"then\",\"parentId\":null,\"data\":{\"turnId\":\"old-turn\"}}," +
            "{\"type\":\"assistant.turn_end\",\"id\":\"two\",\"timestamp\":\"later\",\"parentId\":\"one\",\"data\":{\"turnId\":\"old-turn\"}}]")
        let first = "{\"type\":\"assistant.turn_start\",\"id\":\"root\",\"parentId\":null,\"data\":{\"turnId\":\"turn-a\"}}"
        let second = "{\"type\":\"assistant.turn_end\",\"id\":\"child\",\"timestamp\":\"now\",\"parentId\":\"$parent\",\"data\":{\"turnId\":\"$turn\"}}"
        let actual = Events(if swap { "[$second,$first]" } else { "[$first,$second]" })
        if matches {
            EventOrderGolden.Matches("linked sequence", expected, actual)
        } else {
            Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("linked sequence", expected, actual))
        }
    }

    @Fact
    public func IgnoresDynamicIdsAndTimestampsButRetainsPayload() {
        let expected = JsonElement.Parse("[{\"type\":\"assistant.message\",\"id\":\"one\",\"timestamp\":\"then\",\"parentId\":\"old\",\"data\":{\"messageId\":\"a\",\"content\":\"hello\"}}]")
        let actual = Events("[{\"type\":\"assistant.message\",\"id\":\"two\",\"timestamp\":\"now\",\"parentId\":\"new\",\"data\":{\"messageId\":\"b\",\"content\":\"hello\"}}]")
        EventOrderGolden.Matches("volatile fields", expected, actual)
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed content", expected,
            Events("[{\"type\":\"assistant.message\",\"id\":\"two\",\"timestamp\":\"now\",\"parentId\":\"new\",\"data\":{\"messageId\":\"b\",\"content\":\"goodbye\"}}]")))

        let calls = "[{\"type\":\"assistant.message\",\"data\":{\"apiCallId\":\"api-1\",\"toolRequests\":[{\"toolCallId\":\"tool-1\",\"arguments\":{\"toolCallId\":\"argument-tool\",\"apiCallId\":\"argument-api\"}}]}}," +
            "{\"type\":\"assistant.usage\",\"data\":{\"parentToolCallId\":\"tool-1\",\"inputTokens\":10}}," +
            "{\"type\":\"session.usage_record\",\"data\":{\"usage\":{\"apiCallId\":\"api-1\",\"providerCallId\":\"provider-1\",\"parentToolCallId\":\"tool-1\",\"inputTokens\":10}}}," +
            "{\"type\":\"session.compaction_start\",\"data\":{\"compactionAttemptId\":\"attempt-1\",\"fromEventId\":\"anchor-1\"}}," +
            "{\"type\":\"session.compaction_summarized\",\"data\":{\"compactionAttemptId\":\"attempt-1\"}}," +
            "{\"type\":\"session.compaction_complete\",\"data\":{\"requestId\":\"request-1\",\"clientRequestId\":\"client-1\",\"compactionAttemptId\":\"attempt-1\",\"fromEventId\":\"anchor-1\",\"success\":true}}," +
            "{\"type\":\"session.start\",\"data\":{\"detachedFromSpawningParentSessionId\":\"parent-1\",\"providerId\":\"provider\"}}," +
            "{\"type\":\"session.shutdown\",\"data\":{\"toolUsageRequestIds\":[\"request-1\"]}}]"
        let newCalls = calls.Replace("-1\"", "-2\"")
        EventOrderGolden.Matches("call ids", JsonElement.Parse(calls), Events(newCalls))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed tool arguments",
            JsonElement.Parse(calls), Events(newCalls.Replace("argument-tool", "different-argument"))))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed token count",
            JsonElement.Parse(calls), Events(newCalls.Replace("\"inputTokens\":10", "\"inputTokens\":11"))))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed provider identity",
            JsonElement.Parse(calls), Events(newCalls.Replace("\"providerId\":\"provider\"", "\"providerId\":\"other\""))))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("missing compaction anchor",
            JsonElement.Parse(calls), Events(newCalls.Replace(",\"fromEventId\":\"anchor-2\",\"success\"", ",\"success\""))))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("different request count",
            JsonElement.Parse(calls), Events(newCalls.Replace("[\"request-2\"]", "[]"))))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("null compaction anchor",
            JsonElement.Parse(calls), Events(newCalls.Replace("\"fromEventId\":\"anchor-2\"", "\"fromEventId\":null"))))
    }

    @Fact
    public func RenumbersSharedInteractionIdsAcrossMessageTypesWithoutLosingTheirLinks() {
        let captured = "[" +
            "{\"type\":\"session.run_started\",\"data\":{\"interactionId\":\"original\"}}," +
            "{\"type\":\"user.message\",\"data\":{\"interactionId\":\"original\"}}," +
            "{\"type\":\"system.message\",\"data\":{\"interactionId\":\"original\"}}," +
            "{\"type\":\"assistant.turn_start\",\"data\":{\"interactionId\":\"original\"}}," +
            "{\"type\":\"assistant.message\",\"data\":{\"interactionId\":\"original\"}}]"
        let expected = JsonElement.Parse(captured)
        let renamed = captured.Replace("original", "renamed")
        EventOrderGolden.Matches("renamed interaction", expected, Events(renamed))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("broken interaction link", expected,
            Events(renamed.Replace("\"assistant.message\",\"data\":{\"interactionId\":\"renamed\"",
                "\"assistant.message\",\"data\":{\"interactionId\":\"unrelated\""))))
    }

    @Fact
    public func UnknownEventPayloadIdsRemainSignificant() {
        let expected = JsonElement.Parse("[{\"type\":\"custom.record\",\"id\":\"envelope-a\",\"data\":{\"id\":\"payload-a\"}}]")
        let actual = Events("[{\"type\":\"custom.record\",\"id\":\"envelope-b\",\"data\":{\"id\":\"payload-b\"}}]")
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed custom record id", expected, actual))
    }

    @Fact
    public func AReorderedPairReportsTheFirstDivergentEvent() {
        let expected = JsonElement.Parse("[{\"type\":\"assistant.idle\"},{\"type\":\"session.idle\"}]")
        let actual = Events("[{\"type\":\"session.idle\"},{\"type\":\"assistant.idle\"}]")
        let error = Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("reordered", expected, actual))
        Assert.Contains("at event 1", error.Message)
        Assert.Contains("- expected {\"type\":\"assistant.idle\"}", error.Message)
        Assert.Contains("+ actual   {\"type\":\"session.idle\"}", error.Message)
    }

    @Fact
    public func OptionalBracketsCanBeMissingOrPresentButNotPartial() {
        let expected = JsonElement.Parse("[{\"type\":\"start\",\"id\":\"a\"},{\"optional\":[" +
            "{\"type\":\"delta\",\"id\":\"b\",\"parentId\":\"a\"},{\"type\":\"delta_end\",\"id\":\"c\",\"parentId\":\"b\"}]}," +
            "{\"type\":\"delta\",\"id\":\"d\",\"parentId\":\"a\"}]")
        EventOrderGolden.Matches("absent", expected, Events("[{\"type\":\"start\",\"id\":\"1\"},{\"type\":\"delta\",\"id\":\"4\",\"parentId\":\"1\"}]"))
        EventOrderGolden.Matches("present", expected,
            Events("[{\"type\":\"start\",\"id\":\"1\"},{\"type\":\"delta\",\"id\":\"2\",\"parentId\":\"1\"}," +
                "{\"type\":\"delta_end\",\"id\":\"3\",\"parentId\":\"2\"},{\"type\":\"delta\",\"id\":\"4\",\"parentId\":\"1\"}]"))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("partial", expected,
            Events("[{\"type\":\"start\",\"id\":\"1\"},{\"type\":\"delta\",\"id\":\"2\",\"parentId\":\"1\"}," +
                "{\"type\":\"delta\",\"id\":\"4\",\"parentId\":\"1\"}]")))
    }

    @Fact
    public func IdenticalOptionalPathsCoalesceEvenWithBindings() {
        let bracket = "{\"optional\":[{\"type\":\"delta\",\"id\":\"expected\"}]}"
        let expected = JsonElement.Parse("[" + string.Join(",", Enumerable.Repeat(bracket, 22)) + "]")
        let actual = Events("[" + string.Join(",", Enumerable.Repeat("{\"type\":\"delta\",\"id\":\"actual\"}", 11)) + "]")
        EventOrderGolden.Matches("equivalent optional paths", expected, actual)
    }

    @Theory
    @InlineData("left")
    @InlineData("right")
    public func OptionalPathsAtTheSameIndexKeepDifferentParentBindings(parent string) {
        let expected = JsonElement.Parse("[" +
            "{\"optional\":[{\"type\":\"delta\",\"id\":\"left\"}]}," +
            "{\"optional\":[{\"type\":\"delta\",\"id\":\"right\"}]}," +
            "{\"type\":\"end\",\"id\":\"end\",\"parentId\":\"$parent\"}]")
        let actual = Events("[{\"type\":\"delta\",\"id\":\"root\"},{\"type\":\"end\",\"id\":\"tail\",\"parentId\":\"root\"}]")
        EventOrderGolden.Matches("different optional bindings", expected, actual)
    }

    @Fact
    public func AnUnexpectedEventFailsEvenAfterTheEntireExpectedPrefix() {
        let expected = JsonElement.Parse("[{\"type\":\"session.idle\"}]")
        let actual = Events("[{\"type\":\"session.idle\"},{\"type\":\"session.run_settled\"}]")
        let error = Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("extra", expected, actual))
        Assert.Contains("- expected <end of sequence>", error.Message)
        Assert.Contains("+ actual   {\"type\":\"session.run_settled\"}", error.Message)
    }

    private func Events(json string) []JsonElement -> JsonElement.Parse(json).EnumerateArray().ToArray()
}
