package Galaxy.Base.Tests

import Galaxy.Conformance.Patterns
import System.IO
import System.Linq
import System.Text.Json
import Xunit

public class EventOrderGoldenTests {
    @Fact
    public func IgnoresDynamicIdsAndTimestampsButRetainsPayload() {
        let expected = JsonElement.Parse("[{\"type\":\"assistant.message\",\"id\":\"one\",\"timestamp\":\"then\",\"parentId\":\"old\",\"data\":{\"messageId\":\"a\",\"content\":\"hello\"}}]")
        let actual = Events("[{\"type\":\"assistant.message\",\"id\":\"two\",\"timestamp\":\"now\",\"parentId\":\"new\",\"data\":{\"messageId\":\"b\",\"content\":\"hello\"}}]")
        EventOrderGolden.Matches("volatile fields", expected, actual)
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed content", expected,
            Events("[{\"type\":\"assistant.message\",\"data\":{\"content\":\"goodbye\"}}]")))

        let calls = "[{\"type\":\"assistant.message\",\"data\":{\"apiCallId\":\"api-1\",\"toolRequests\":[{\"toolCallId\":\"tool-1\",\"arguments\":{\"toolCallId\":\"argument-tool\",\"apiCallId\":\"argument-api\"}}]}}," +
            "{\"type\":\"session.usage_record\",\"data\":{\"usage\":{\"apiCallId\":\"api-1\",\"providerCallId\":\"provider-1\",\"inputTokens\":10}}}]"
        let newCalls = calls.Replace("api-1", "api-2").Replace("tool-1", "tool-2").Replace("provider-1", "provider-2")
        EventOrderGolden.Matches("call ids", JsonElement.Parse(calls), Events(newCalls))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed tool arguments",
            JsonElement.Parse(calls), Events(newCalls.Replace("argument-tool", "different-argument"))))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("changed token count",
            JsonElement.Parse(calls), Events(newCalls.Replace("\"inputTokens\":10", "\"inputTokens\":11"))))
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
        let expected = JsonElement.Parse("[{\"type\":\"start\"},{\"optional\":[{\"type\":\"delta\"},{\"type\":\"delta_end\"}]},{\"type\":\"delta\"}]")
        EventOrderGolden.Matches("absent", expected, Events("[{\"type\":\"start\"},{\"type\":\"delta\"}]"))
        EventOrderGolden.Matches("present", expected,
            Events("[{\"type\":\"start\"},{\"type\":\"delta\"},{\"type\":\"delta_end\"},{\"type\":\"delta\"}]"))
        Assert.Throws[InvalidDataException](() -> EventOrderGolden.Matches("partial", expected,
            Events("[{\"type\":\"start\"},{\"type\":\"delta\"},{\"type\":\"delta\"}]")))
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
