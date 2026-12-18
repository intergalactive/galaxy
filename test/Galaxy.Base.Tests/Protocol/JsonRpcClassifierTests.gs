package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Protocol
import System
import System.Buffers
import System.Linq
import System.Text
import System.Text.Json
import Xunit

public class JsonRpcClassifierTests {
    @Theory
    @InlineData("[]")
    @InlineData("[{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":1}]")
    @InlineData("{\"jsonrpc\":\"1.0\",\"method\":\"m\",\"id\":13}")
    @InlineData("{\"jsonrpc\":2.0,\"method\":\"m\"}")
    @InlineData("{\"jsonrpc\":null,\"method\":\"m\"}")
    @InlineData("{\"method\":\"m\",\"id\":13}")
    @InlineData("{\"jsonrpc\":\"1.0\",\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":1}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"\\u006asonrpc\":\"2.0\",\"method\":\"m\",\"id\":1}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":null}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":{}}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":1.5}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":9223372036854775807.1}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":1e-1}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":false}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":0.0e2}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"result\":null}")
    public func InvalidEnvelopeHasNullReplyId(body string) {
        let invalid = Assert.IsType[InvalidRequest](Classify(body))
        Assert.Equal(-32600, invalid.Failure.Code)
        Assert.Equal(JsonValueKind.Null, invalid.Failure.Id.ValueKind)
    }

    @Theory
    @InlineData("[", "]")
    @InlineData("{\"result\":[", "],\"jsonrpc\":\"1.0\",\"id\":1}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":[", "]}")
    public func RejectedLargeBodiesDoNotAllocateAJsonTree(prefix string, suffix string) {
        let head = Encoding.UTF8.GetBytes(prefix)
        let tail = Encoding.UTF8.GetBytes(suffix)
        let count = 1024 * 1024
        let bytes = [head.Length + 2 * count + 1 + tail.Length]uint8
        head.CopyTo(bytes, 0)
        for i in 0 ... count {
            bytes[head.Length + 2 * i] = uint8('0')
            bytes[head.Length + 2 * i + 1] = uint8(',')
        }
        bytes[head.Length + 2 * count] = uint8('0')
        tail.CopyTo(bytes, head.Length + 2 * count + 1)

        let small = Assert.IsType[InvalidRequest](Classify(prefix + "0" + suffix))
        let before = GC.GetAllocatedBytesForCurrentThread()
        let classified = JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](bytes))
        let allocated = GC.GetAllocatedBytesForCurrentThread() - before
        Assert.Same(small, classified)
        Assert.InRange(allocated, 0L, 128L * 1024L)
    }

    @Fact
    public func AcceptedBodyRetainsOneOwnedUtf8Snapshot() {
        let head = Encoding.UTF8.GetBytes(" \n{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"unknown\":\"")
        let tail = Encoding.UTF8.GetBytes("\"}\r\n")
        let length = 2 * 1024 * 1024
        let bytes = [head.Length + length + tail.Length]uint8
        head.CopyTo(bytes, 0)
        bytes.AsSpan(head.Length, length).Fill(uint8('x'))
        tail.CopyTo(bytes, head.Length + length)

        // Warm the metadata pool so the budget measures backing buffers, not cold rentals.
        {
            using let warm = JsonDocument.Parse(ReadOnlyMemory[uint8](bytes))
            let _ = warm.RootElement.ValueKind
        }
        let before = GC.GetAllocatedBytesForCurrentThread()
        let classified = JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](bytes))
        let allocated = GC.GetAllocatedBytesForCurrentThread() - before
        using let message = Assert.IsType[Notification](classified).Message
        Assert.InRange(allocated, 0L, int64(bytes.Length) + 128L * 1024L)
        Assert.Equal(bytes.Length, message.RawUtf8.Length)
        Assert.True(message.RawUtf8.Span.SequenceEqual(ReadOnlySpan[uint8](bytes)))
        bytes[head.Length] = uint8('y')
        Assert.Equal(uint8('x'), message.RawUtf8.Span[head.Length])
        Assert.Equal(JsonValueKind.String, message.Body.GetProperty("unknown").ValueKind)
    }

    @Fact
    public func InvalidJsonAndInvalidUtf8AreParseErrors() {
        let malformed = Assert.IsType[ParseError](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"\\uD800\""))
        Assert.Equal(-32700, malformed.Failure.Code)
        Assert.Equal(JsonValueKind.Null, malformed.Failure.Id.ValueKind)
        Assert.IsType[ParseError](Classify("[0,"))
        Assert.IsType[ParseError](Classify("{\"jsonrpc\":\"1.0\"} garbage"))

        let bytes = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"unknown\":\"X\"}")
        bytes[Array.IndexOf[uint8](bytes, uint8('X'))] = 0xff
        let invalidUtf8 = Assert.IsType[ParseError](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](bytes)))
        Assert.Equal(-32700, invalidUtf8.Failure.Code)
        Assert.Equal(JsonValueKind.Null, invalidUtf8.Failure.Id.ValueKind)
    }

    @Fact
    public func LoneEscapesAreReplacedForTypedDecodingButOriginalBodyRemainsExact() {
        let body = "{\"jsonrpc\":\"2\\u002e0\",\"j\\uD800srpc\":0,\"meth\\u006fd\":\"\\uD800\",\"id\":\"id\\uDfff\",\"params\":{\"\\uD8a0\":\"\\uDc00\",\"pair\":\"\\uD83D\\uDE00\",\"literal\":\"\\\\uD800\"}}"
        let request = Assert.IsType[Request](Classify(body))
        using let message = request.Message
        Assert.Equal("�", request.Method)
        Assert.Equal("id�", message.Id.GetString())
        let parameters = message.Parameters.Value
        Assert.Equal("�", parameters.GetProperty("�").GetString())
        Assert.Equal("😀", parameters.GetProperty("pair").GetString())
        Assert.Equal("\\uD800", parameters.GetProperty("literal").GetString())
        Assert.Equal(body, Encoding.UTF8.GetString(message.RawUtf8.Span))
        EchoesOriginalId(message, "\"id\\uDfff\"")
    }

    @Fact
    public func IntegerBitsPropertyOrderAndNullSurviveRoundTrip() {
        let body = "{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":1152921504606846976,\"params\":{\"z\":9223372036854775807,\"b\":-9223372036854775808,\"a\":18446744073709551615,\"n\":null}}"
        let bytes = Encoding.UTF8.GetBytes(body)
        using let message = Assert.IsType[Request](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](bytes))).Message
        Array.Clear(bytes)
        Assert.Equal(1L << 60, message.Id.GetInt64())
        Assert.Equal("1152921504606846976", message.Id.GetRawText())
        let parameters = message.Parameters.Value
        Assert.Equal(int64.MaxValue, parameters.GetProperty("z").GetInt64())
        Assert.Equal(int64.MinValue, parameters.GetProperty("b").GetInt64())
        Assert.Equal(uint64.MaxValue, parameters.GetProperty("a").GetUInt64())
        Assert.True(parameters.TryGetProperty("n", out let explicitNull))
        Assert.Equal(JsonValueKind.Null, explicitNull.ValueKind)
        Assert.False(parameters.TryGetProperty("missing", out _))
        Assert.Equal([]string{"z", "b", "a", "n"}, parameters.EnumerateObject().Select(p -> p.Name).ToArray())
        Assert.Equal(body, message.Body.GetRawText())
        Assert.Equal(body, Encoding.UTF8.GetString(message.RawUtf8.Span))
    }

    @Theory
    @InlineData("9223372036854775807")
    @InlineData("18446744073709551615")
    @InlineData("1152921504606846976")
    @InlineData("92233720368547758070e-1")
    @InlineData("1.20e1")
    @InlineData("1e99999")
    public func ExactIntegerIdsKeepTheirWireSpelling(id string) {
        using let message = Assert.IsType[Request](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":" + id + "}")).Message
        Assert.Equal(id, message.Id.GetRawText())
        EchoesOriginalId(message, id)
    }

    @Fact
    public func AbsentAndNullParamsHaveTheSameDispatchValue() {
        let absent = Assert.IsType[Notification](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\"}"))
        let explicit = Assert.IsType[Notification](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"params\":null}"))
        using let absentMessage = absent.Message
        using let explicitMessage = explicit.Message
        Assert.Equal(absent.Method, explicit.Method)
        Assert.False(absentMessage.Parameters.HasValue)
        Assert.False(explicitMessage.Parameters.HasValue)
        Assert.False(absentMessage.Body.TryGetProperty("params", out _))
        Assert.Equal(JsonValueKind.Null, explicitMessage.Body.GetProperty("params").ValueKind)

        using let positional = Assert.IsType[Request](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":\"x\",\"params\":[]}")).Message
        Assert.Equal(JsonValueKind.Array, positional.Parameters.Value.ValueKind)
    }

    @Fact
    public func RuntimeIdsStartAtOneAndOnlyMatchingOutstandingResponsesAreDelivered() {
        let ids = RuntimeRequestIds()
        Assert.Equal(1L, ids.Allocate())
        Assert.Equal(2L, ids.Allocate())
        Assert.Equal(1L, RuntimeRequestIds().Allocate())
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":14,\"result\":null}", ids.TryAcceptResponse))
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":null}", ids.TryAcceptResponse))
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-1,\"message\":\"failure\"}}", ids.TryAcceptResponse))

        let result = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}"
        using let response = Assert.IsType[Response](Classify(result, ids.TryAcceptResponse)).Message
        Assert.Equal(JsonValueKind.Null, response.Body.GetProperty("result").ValueKind)
        Assert.IsType[Unknown](Classify(result, ids.TryAcceptResponse))

        using let error = Assert.IsType[ErrorResponse](Classify(
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"data\":{\"nested\":[null]},\"code\":-1,\"message\":\"failure\"}}",
            ids.TryAcceptResponse)).Message
        Assert.Equal(2L, error.Id.GetInt64())
        Assert.Equal(-1, error.Body.GetProperty("error").GetProperty("code").GetInt32())
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"other\":0}"))

        let removed = ids.Allocate()
        Assert.Equal(3L, removed)
        Assert.True(ids.TryRemove(removed))
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":null}", ids.TryAcceptResponse))
    }

    @Theory
    @InlineData("\"result\":null,\"error\":{\"code\":-1,\"message\":\"failure\"}")
    @InlineData("\"result\":null,\"error\":null")
    @InlineData("\"error\":{\"code\":-1}")
    @InlineData("\"error\":{\"code\":-1.5,\"message\":\"failure\"}")
    @InlineData("\"error\":{\"code\":-1,\"message\":null}")
    @InlineData("\"method\":\"m\",\"result\":null")
    @InlineData("\"method\":\"m\",\"error\":{\"code\":-1,\"message\":\"failure\"}")
    public func MalformedResponseDoesNotClaimItsPendingId(replyFields string) {
        let ids = RuntimeRequestIds()
        Assert.Equal(1L, ids.Allocate())
        let invalid = Assert.IsType[InvalidRequest](Classify(
            "{\"jsonrpc\":\"2.0\",\"id\":1," + replyFields + "}", ids.TryAcceptResponse))
        Assert.Equal(-32600, invalid.Failure.Code)
        Assert.Equal(JsonValueKind.Null, invalid.Failure.Id.ValueKind)

        using let response = Assert.IsType[Response](Classify(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"ok\"}", ids.TryAcceptResponse)).Message
        Assert.Equal("ok", response.Body.GetProperty("result").GetString())
        Assert.False(ids.TryRemove(1L))
    }

    @Theory
    @InlineData("1.0")
    @InlineData("1e0")
    @InlineData("0.001e3")
    @InlineData("1000e-3")
    public func ExactIntegerNumericSpellingClaimsRuntimeIdOnce(id string) {
        let ids = RuntimeRequestIds()
        Assert.Equal(1L, ids.Allocate())
        let body = "{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":true}"
        using let response = Assert.IsType[Response](Classify(body, ids.TryAcceptResponse)).Message
        EchoesOriginalId(response, id)
        Assert.IsType[Unknown](Classify(body, ids.TryAcceptResponse))
    }

    @Fact
    public func ScientificNotationClaimsTheExactPendingIdWithoutClamping() {
        let ids = RuntimeRequestIds()
        for i in 1 ... 100_001 {
            let id = ids.Allocate()
            if id != 10_000L && id != 100_000L { let _ = ids.TryRemove(id) }
        }
        using let response = Assert.IsType[Response](Classify(
            "{\"jsonrpc\":\"2.0\",\"id\":1e5,\"result\":true}", ids.TryAcceptResponse)).Message
        Assert.False(ids.TryRemove(100_000L))
        Assert.True(ids.TryRemove(10_000L))
    }

    @Theory
    @InlineData("1e20")
    @InlineData("1e99999")
    public func OutOfRangeExponentsNeverYieldAnInt64(id string) {
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":true}",
            token -> token.TryGetPositiveInt64(out _)))
    }

    @Fact
    public func CorrelationDoesNotRoundOrOverflowAndCanParseInt64Max() {
        let ids = RuntimeRequestIds()
        Assert.Equal(1L, ids.Allocate())
        for id in []string{"1.00000000000000000000000001", "18446744073709551617", "1e99999", "1e-99999", "\"1\""} {
            Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":" + id + ",\"result\":1}", ids.TryAcceptResponse))
        }
        Assert.True(ids.TryRemove(1L))
        using let response = Assert.IsType[Response](Classify(
            "{\"jsonrpc\":\"2.0\",\"id\":92233720368547758070e-1,\"result\":1}",
            token -> token.TryGetPositiveInt64(out let value) && value == int64.MaxValue)).Message
        Assert.Equal("92233720368547758070e-1", Encoding.UTF8.GetString(response.RawIdUtf8.Span))
    }

    @Fact
    public func AnUnmatchedLargeReplyDoesNotAllocateAnOwnedBodyOrDocument() {
        let ids = RuntimeRequestIds()
        let accept Func[JsonRpcIdToken, bool] = ids.TryAcceptResponse
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}", accept))
        let bytes = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"result\":\"" +
            "".PadLeft(8 * 1024 * 1024, 'x') + "\",\"id\":1}")
        let before = GC.GetAllocatedBytesForCurrentThread()
        let result = JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](bytes), accept)
        let allocated = GC.GetAllocatedBytesForCurrentThread() - before
        Assert.IsType[Unknown](result)
        Assert.InRange(allocated, 0L, 128L * 1024L)
    }

    @Fact
    public func EnforcesRawIdByteLimitBeforeCorrelation() {
        let id = "".PadLeft((Limits.MaxRawRequestIdBytes - 2) / 2, 'é')
        using let request = Assert.IsType[Request](Classify(
            "{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":  \"" + id + "\"   }")).Message
        Assert.Equal(Limits.MaxRawRequestIdBytes, request.RawIdUtf8.Length)
        CheckFatalLimit(Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":\"" + id + "x\"}"),
            "id", Limits.MaxRawRequestIdBytes)

        let ids = RuntimeRequestIds()
        Assert.Equal(1L, ids.Allocate())
        let oversized = "1" + "".PadLeft(Limits.MaxRawRequestIdBytes, '0') + "e-" + Limits.MaxRawRequestIdBytes.ToString()
        CheckFatalLimit(Classify("{\"jsonrpc\":\"2.0\",\"result\":0,\"id\":" + oversized + "}", ids.TryAcceptResponse),
            "id", Limits.MaxRawRequestIdBytes)
        Assert.True(ids.TryRemove(1L))
    }

    @Fact
    public func DepthIncludesTheRootAndIsCheckedInIgnoredAndErrorMembersBeforeCorrelation() {
        let atLimit = Limits.MaxJsonNestingDepth - 1
        let allowed = "".PadLeft(atLimit, '[') + "0" + "".PadLeft(atLimit, ']')
        let rejected = "[" + allowed + "]"
        using let notification = Assert.IsType[Notification](Classify(
            "{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"extra\":" + allowed + "}")).Message
        CheckFatalLimit(Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"extra\":" + rejected + "}"),
            "nesting", Limits.MaxJsonNestingDepth)
        CheckFatalLimit(Classify("[" + rejected + "]"), "nesting", Limits.MaxJsonNestingDepth)

        let ids = RuntimeRequestIds()
        Assert.Equal(1L, ids.Allocate())
        CheckFatalLimit(Classify("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":1,\"message\":\"m\",\"data\":" +
            allowed + "}}", ids.TryAcceptResponse), "nesting", Limits.MaxJsonNestingDepth)
        Assert.True(ids.TryRemove(1L))
    }

    private func CheckFatalLimit(result JsonRpcClassification, name string, maximum int32) {
        let fatal = Assert.IsType[FatalLimit](result)
        Assert.Equal(name, fatal.LimitName)
        Assert.Equal(maximum, fatal.Maximum)
        Assert.Equal(-32600, fatal.Failure.Code)
        Assert.Equal(JsonValueKind.Null, fatal.Failure.Id.ValueKind)
    }

    private func EchoesOriginalId(message JsonRpcMessage, expected string) {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WritePropertyName("id")
        message.WriteIdValue(writer)
        writer.WriteEndObject()
        writer.Flush()
        Assert.Equal("{\"id\":" + expected + "}", Encoding.UTF8.GetString(buffer.WrittenSpan))
    }

    private func Classify(body string, accept Func[JsonRpcIdToken, bool]? = nil) JsonRpcClassification ->
        JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(body)), accept)
}
