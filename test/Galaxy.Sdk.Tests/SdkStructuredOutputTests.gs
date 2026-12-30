package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Sdk
import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.Text.Json
import Xunit

// 16 §9.2: the reply is parsed, validated against the schema generated for the result type, then converted with the
// same serializer options. Every failure is S16-023 with the raw content and its problems.
public class SdkStructuredOutputTests {
    private let options JsonSerializerOptions = AIJsonUtilities.DefaultOptions

    @Fact
    public func AConformingReplyConvertsWithTheSameOptions() {
        let report = Read("{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"score\":3,\"tags\":[\"a\"]},\"count\":2}")
        Assert.Equal("t", report.Title)
        Assert.Equal(StrictLevel.High, report.Level)
        Assert.Equal(3, report.Detail!!.Score)
        Assert.Equal("a", Assert.Single(report.Detail!!.Tags!!))
        Assert.Equal(2, report.Count)
    }

    @Fact
    public func AMissingRequiredPropertyIsRejectedBeforeConversion() {
        let failure = Fail("{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"score\":3,\"tags\":[]}}")
        Assert.Contains(failure.Problems, problem -> problem.Contains("\"count\"", StringComparison.Ordinal))
    }

    @Fact
    public func ANestedRequiredPropertyIsRejected() {
        let failure = Fail("{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"tags\":[]},\"count\":1}")
        Assert.Contains(failure.Problems, problem -> problem.StartsWith("#/detail:", StringComparison.Ordinal) &&
            problem.Contains("\"score\"", StringComparison.Ordinal))
    }

    @Fact
    public func AnAdditionalPropertyIsRejectedAtAnyDepth() {
        Assert.Contains(Fail("{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"score\":3,\"tags\":[]},\"count\":1,\"extra\":1}").Problems,
            problem -> problem.StartsWith("#/extra:", StringComparison.Ordinal))
        Assert.Contains(Fail("{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"score\":3,\"tags\":[],\"extra\":1},\"count\":1}").Problems,
            problem -> problem.StartsWith("#/detail/extra:", StringComparison.Ordinal))
    }

    @Fact
    public func AValueOutsideTheEnumIsRejected() {
        Assert.Contains(Fail("{\"title\":\"t\",\"level\":\"Medium\",\"detail\":{\"score\":3,\"tags\":[]},\"count\":1}").Problems,
            problem -> problem.StartsWith("#/level:", StringComparison.Ordinal))
    }

    @Fact
    public func ANestedTypeMismatchIsRejected() {
        Assert.Contains(Fail("{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"score\":3,\"tags\":[1]},\"count\":1}").Problems,
            problem -> problem.StartsWith("#/detail/tags/0:", StringComparison.Ordinal))
        Assert.Contains(Fail("{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"score\":1.5,\"tags\":[]},\"count\":1}").Problems,
            problem -> problem.StartsWith("#/detail/score:", StringComparison.Ordinal))
    }

    @Fact
    public func AConversionFailureAfterValidationIsStructuredOutput() {
        // The schema allows any integer; the result type cannot hold this one.
        let content = "{\"title\":\"t\",\"level\":\"High\",\"detail\":{\"score\":3,\"tags\":[]},\"count\":99999999999}"
        let failure = Fail(content)
        Assert.IsType[JsonException](failure.InnerException)
    }

    @Fact
    public func ANullOrUnparsableReplyIsStructuredOutput() {
        let _ = Fail("null")
        let parse = Fail("{\"title\":")
        Assert.IsAssignableFrom[JsonException](parse.InnerException)
        Assert.Null(Assert.Throws[StructuredOutputException](() -> {
            let _ = SdkSendAndWait.ReadContent[StrictAnswerBox]("null", JsonElement.Parse("true"), options)
        }).InnerException)
    }

    @Fact
    public func AnEscapedLoneSurrogateIsStructuredOutput() {
        let failure = Fail("{\"title\":\"\\uD800\",\"level\":\"High\",\"detail\":{\"score\":3,\"tags\":[]},\"count\":1}")
        Assert.IsType[InvalidOperationException](failure.InnerException)
    }

    @Fact
    public func NoQualifyingMessageUsesTheExactFirstProblem() {
        let failure = Assert.Throws[StructuredOutputException](() -> {
            let _ = SdkSendAndWait.ReadResult[StrictReport](nil, Schema[StrictReport](), options)
        })
        Assert.Null(failure.RawContent)
        Assert.Equal("the run completed without a qualifying assistant message", failure.Problems[0])
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_023,
            []StringSlot{StringSlot("first problem", "the run completed without a qualifying assistant message")}), failure.Message)
    }

    private func Read(content string) StrictReport -> SdkSendAndWait.ReadContent[StrictReport](content, Schema[StrictReport](), options)

    private func Fail(content string) StructuredOutputException {
        let failure = Assert.Throws[StructuredOutputException](() -> { let _ = Read(content) })
        Assert.Equal(content, failure.RawContent)
        Assert.NotEmpty(failure.Problems)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_023, []StringSlot{StringSlot("first problem", failure.Problems[0])}),
            failure.Message)
        return failure
    }

    private func Schema[T]() JsonElement -> SdkSendAndWait.ResponseSchema(typeof(T), options)
}

public enum StrictLevel { Low, High }

public class StrictDetail {
    public prop Score int32
    public prop Tags List[string]?
}

public class StrictReport {
    public prop Title string?
    public prop Level StrictLevel
    public prop Detail StrictDetail?
    public prop Count int32
}

public class StrictAnswerBox {
    public prop Value string?
}
