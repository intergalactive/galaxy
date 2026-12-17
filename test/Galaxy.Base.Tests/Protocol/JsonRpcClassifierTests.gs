package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Protocol
import System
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
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":null}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":{}}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":false}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":0.0e2}")
    @InlineData("{\"jsonrpc\":\"2.0\",\"result\":null}")
    public func InvalidEnvelopeHasNullReplyId(body string) {
        let invalid = Assert.IsType[InvalidRequest](Classify(body))
        Assert.Equal(-32600, invalid.Failure.Code)
        Assert.Equal(JsonValueKind.Null, invalid.Failure.Id.ValueKind)
    }

    @Fact
    public func InvalidJsonAndInvalidUtf8AreParseErrors() {
        let malformed = Assert.IsType[ParseError](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"\\uD800\""))
        Assert.Equal(-32700, malformed.Failure.Code)
        Assert.Equal(JsonValueKind.Null, malformed.Failure.Id.ValueKind)

        let bytes = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"unknown\":\"X\"}")
        bytes[Array.IndexOf[uint8](bytes, uint8('X'))] = 0xff
        let invalidUtf8 = Assert.IsType[ParseError](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](bytes)))
        Assert.Equal(-32700, invalidUtf8.Failure.Code)
        Assert.Equal(JsonValueKind.Null, invalidUtf8.Failure.Id.ValueKind)
    }

    @Fact
    public func LoneEscapesAreReplacedForTypedDecodingButOriginalBodyRemainsExact() {
        let body = "{\"jsonrpc\":\"2.0\",\"method\":\"\\uD800\",\"id\":\"id\\uDfff\",\"params\":{\"\\uD8a0\":\"\\uDc00\",\"pair\":\"\\uD83D\\uDE00\",\"literal\":\"\\\\uD800\"}}"
        let request = Assert.IsType[Request](Classify(body))
        Assert.Equal("�", request.Method)
        Assert.Equal("id�", request.Message.Id.GetString())
        let parameters = request.Message.Parameters.Value
        Assert.Equal("�", parameters.GetProperty("�").GetString())
        Assert.Equal("😀", parameters.GetProperty("pair").GetString())
        Assert.Equal("\\uD800", parameters.GetProperty("literal").GetString())
        Assert.Equal(body, Encoding.UTF8.GetString(request.Message.RawUtf8.Span))
    }

    @Fact
    public func IntegerBitsPropertyOrderAndNullSurviveRoundTrip() {
        let body = "{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":1152921504606846976,\"params\":{\"z\":9223372036854775807,\"b\":-9223372036854775808,\"a\":18446744073709551615,\"n\":null}}"
        let bytes = Encoding.UTF8.GetBytes(body)
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](bytes)))
        Array.Clear(bytes)
        Assert.Equal(1L << 60, request.Message.Id.GetInt64())
        Assert.Equal("1152921504606846976", request.Message.Id.GetRawText())
        let parameters = request.Message.Parameters.Value
        Assert.Equal(int64.MaxValue, parameters.GetProperty("z").GetInt64())
        Assert.Equal(int64.MinValue, parameters.GetProperty("b").GetInt64())
        Assert.Equal(uint64.MaxValue, parameters.GetProperty("a").GetUInt64())
        Assert.True(parameters.TryGetProperty("n", out let explicitNull))
        Assert.Equal(JsonValueKind.Null, explicitNull.ValueKind)
        Assert.False(parameters.TryGetProperty("missing", out _))
        Assert.Equal([]string{"z", "b", "a", "n"}, parameters.EnumerateObject().Select(p -> p.Name).ToArray())
        Assert.Equal(body, request.Message.Body.GetRawText())
        Assert.Equal(body, Encoding.UTF8.GetString(request.Message.RawUtf8.Span))
    }

    @Fact
    public func AbsentAndNullParamsHaveTheSameDispatchValue() {
        let absent = Assert.IsType[Notification](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\"}"))
        let explicit = Assert.IsType[Notification](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"params\":null}"))
        Assert.Equal(absent.Method, explicit.Method)
        Assert.False(absent.Message.Parameters.HasValue)
        Assert.False(explicit.Message.Parameters.HasValue)
        Assert.False(absent.Message.Body.TryGetProperty("params", out _))
        Assert.Equal(JsonValueKind.Null, explicit.Message.Body.GetProperty("params").ValueKind)

        let positional = Assert.IsType[Request](Classify("{\"jsonrpc\":\"2.0\",\"method\":\"m\",\"id\":\"x\",\"params\":[]}"))
        Assert.Equal(JsonValueKind.Array, positional.Message.Parameters.Value.ValueKind)
    }

    @Fact
    public func RuntimeIdsStartAtOneAndOnlyMatchingOutstandingResponsesAreDelivered() {
        let ids = RuntimeRequestIds()
        Assert.Equal(1L, ids.Allocate())
        Assert.Equal(2L, ids.Allocate())
        Assert.Equal(1L, RuntimeRequestIds().Allocate())
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":14,\"result\":null}", ids.TryAcceptResponse))
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":null}", ids.TryAcceptResponse))
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-1}}", ids.TryAcceptResponse))

        let result = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":null}"
        let response = Assert.IsType[Response](Classify(result, ids.TryAcceptResponse))
        Assert.Equal(JsonValueKind.Null, response.Message.Body.GetProperty("result").ValueKind)
        Assert.IsType[Unknown](Classify(result, ids.TryAcceptResponse))

        let error = Assert.IsType[ErrorResponse](Classify("{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-1}}", ids.TryAcceptResponse))
        Assert.Equal(2L, error.Message.Id.GetInt64())
        Assert.Equal(-1, error.Message.Body.GetProperty("error").GetProperty("code").GetInt32())
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"other\":0}"))

        let removed = ids.Allocate()
        Assert.Equal(3L, removed)
        Assert.True(ids.TryRemove(removed))
        Assert.IsType[Unknown](Classify("{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":null}", ids.TryAcceptResponse))
    }

    private func Classify(body string, accept Func[JsonElement, bool]? = nil) JsonRpcClassification ->
        JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(body)), accept)
}
