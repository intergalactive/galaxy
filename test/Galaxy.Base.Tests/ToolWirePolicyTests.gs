package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Providers
import System.Buffers
import System.Collections.Generic
import System.Text
import System.Text.Json
import Xunit

public class ToolWirePolicyTests {
    @Theory
    @InlineData(0, "call_0", "call_1", nil)
    @InlineData(1, "functions.read:0", "functions.read:1", nil)
    @InlineData(2, "read:0", "read:1", nil)
    @InlineData(0, "call_1", "call_2", "call_0")
    @InlineData(1, "functions.read:1", "functions.read:2", "functions.read:0")
    @InlineData(2, "read:1", "read:2", "read:0")
    public func RemapsReusedIdsAndTheirResultsDeterministically(style int32, first string, second string, orphanId string?) {
        let call = ToolCall("invalid/id", FunctionInput("read", "{}"))
        let message = CanonicalMessage(MessageRole.Assistant, ToolCalls: []ToolCall{call, call})
        let result = CanonicalMessage(MessageRole.Tool, TextContent("result"), ToolCallId: call.Id)
        let history = if orphanId != nil {
            []CanonicalMessage{message, result, result, CanonicalMessage(MessageRole.Tool, TextContent("orphan"), ToolCallId: orphanId)}
        } else { []CanonicalMessage{message, result, result} }
        let mapped = ToolCallIds.Remap(history, ClientKind.Chat, ToolCallIdStyle(style))
        let again = ToolCallIds.Remap(history, ClientKind.Chat, ToolCallIdStyle(style))
        Assert.Equal(first, mapped[0].ToolCalls!![0].Id)
        Assert.Equal(second, mapped[0].ToolCalls!![1].Id)
        Assert.Equal(first, mapped[1].ToolCallId)
        Assert.Equal(second, mapped[2].ToolCallId)
        Assert.Equal(mapped[1].ToolCallId, again[1].ToolCallId)
        Assert.Equal(mapped[2].ToolCallId, again[2].ToolCallId)
        Assert.Equal(call.Id, history[1].ToolCallId)
        if orphanId != nil { Assert.Equal(orphanId, mapped[3].ToolCallId) }
    }

    @Theory
    @InlineData(1, "functions.", 28, 27)
    @InlineData(2, "", 38, 37)
    public func BudgetsForTheEntireIndexedId(style int32, prefix string, firstNameLength int32, lastNameLength int32) {
        let call = ToolCall("raw", FunctionInput(System.String('x', 40), "{}"))
        let calls = List[ToolCall]()
        for i in 0 ... 11 { calls.Add(call) }
        let message = CanonicalMessage(MessageRole.Assistant, ToolCalls: calls.AsReadOnly())
        let mapped = ToolCallIds.Remap([]CanonicalMessage{message}, ClientKind.Chat, ToolCallIdStyle(style))[0].ToolCalls!!
        Assert.Equal(prefix + System.String('x', firstNameLength) + ":0", mapped[0].Id)
        Assert.Equal(prefix + System.String('x', lastNameLength) + ":10", mapped[10].Id)
    }

    @Fact
    public func PreservesProgramCallerAndReservesNativeIds() {
        let message = CanonicalMessageJson.Read(JsonElement.Parse(
            "{\"role\":\"assistant\",\"tool_calls\":[{\"id\":\"call_0\",\"type\":\"custom\"," +
            "\"custom\":{\"name\":\"edit\",\"input\":\"text\"},\"caller\":{\"type\":\"program\",\"callerId\":\"p1\"}}," +
            "{\"id\":\"call_0\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}"))
        let result = CanonicalMessage(MessageRole.Tool, TextContent("direct result"), ToolCallId: "call_0")
        let mapped = ToolCallIds.Remap([]CanonicalMessage{message, result}, ClientKind.Chat)
        let calls = mapped[0].ToolCalls!!
        Assert.Equal("call_0", calls[0].Id)
        Assert.Equal("call_1", calls[1].Id)
        Assert.Equal(calls[1].Id, mapped[1].ToolCallId)
        Assert.Equal("text", Assert.IsType[CustomInput](calls[0].Input).Input)
        let output = JsonElement.Parse(Render(writer -> CanonicalMessageJson.Write(writer, mapped[0])))
        let caller = output.GetProperty("tool_calls")[0].GetProperty("caller")
        Assert.Equal("program", caller.GetProperty("type").GetString())
        Assert.Equal("p1", caller.GetProperty("callerId").GetString())
    }

    @Fact
    public func SanitizesOnlySchemaNodesWithProviderSpecificKeywords() {
        let schema = JsonElement.Parse("{\"$$schema\":\"draft\",\"type\":\"object\",\"properties\":{" +
            "\"default\":{\"type\":\"string\",\"default\":\"x\",\"minLength\":1}," +
            "\"item\":{\"anyOf\":[{\"type\":\"integer\",\"maximum\":4},{\"const\":{\"examples\":true}}]}}," +
            "\"allOf\":[{\"required\":[\"item\"]}],\"examples\":[{}]}")
        Assert.Equal("{\"type\":\"object\",\"properties\":{\"default\":{\"type\":\"string\",\"minLength\":1}," +
            "\"item\":{\"anyOf\":[{\"type\":\"integer\",\"maximum\":4},{\"const\":{\"examples\":true}}]}}}",
            ToolSchemas.OpenAi(schema).GetRawText())
        Assert.Equal("{\"type\":\"object\",\"properties\":{\"default\":{\"type\":\"string\"}," +
            "\"item\":{\"anyOf\":[{\"type\":\"integer\"},{\"const\":{\"examples\":true}}]}}," +
            "\"allOf\":[{\"required\":[\"item\"]}]}", ToolSchemas.Anthropic(schema).GetRawText())
    }

    @Fact
    public func RejectsLocalReferencesToPrunedSchemas() {
        let valid = "{\"type\":\"object\",\"properties\":{\"item\":{\"$$ref\":\"#/patternProperties/child~1a~0\"}}," +
            "\"patternProperties\":{\"child/a~\":{\"type\":\"string\"}}}"
        let schema = JsonElement.Parse(valid)
        Assert.Equal(valid, ToolSchemas.OpenAi(schema).GetRawText())
        let error = Assert.Throws[JsonException](() -> ToolSchemas.Anthropic(schema))
        Assert.Equal("Tool schema reference '#/patternProperties/child~1a~0' has no target after sanitization.", error.Message)
    }

    @Fact
    public func ResolvesAnchorsInsideContentSchemas() {
        let json = "{\"properties\":{\"payload\":{\"type\":\"string\",\"contentSchema\":{\"$$anchor\":\"payload\",\"type\":\"object\"}}," +
            "\"item\":{\"$$ref\":\"#payload\"}}}"
        let schema = JsonElement.Parse(json)
        Assert.Equal(json, ToolSchemas.OpenAi(schema).GetRawText())
        Assert.Equal(json, ToolSchemas.Anthropic(schema).GetRawText())
    }

    @Theory
    @InlineData("$$dynamicRef", "#payload")
    @InlineData("$$dynamicAnchor", "payload")
    public func RejectsDynamicSchemaKeywords(keyword string, value string) {
        let schema = JsonElement.Parse("{\"properties\":{\"item\":{\"$keyword\":\"$value\"}}}")
        let expected = "Tool schema keyword '$keyword' is not supported."
        Assert.Equal(expected, Assert.Throws[JsonException](() -> ToolSchemas.OpenAi(schema)).Message)
        Assert.Equal(expected, Assert.Throws[JsonException](() -> ToolSchemas.Anthropic(schema)).Message)
    }

    @Fact
    public func ProjectsToolMarkersForTheirWire() {
        let message = CanonicalMessageJson.Read(JsonElement.Parse("{\"role\":\"sdk_tool_update\",\"additions\":[" +
            "{\"type\":\"function\",\"function\":{\"name\":\"read\",\"parameters\":{\"type\":\"object\"}}," +
            "\"galaxy_tool_namespace\":{\"name\":\"files\"},\"defer_loading\":true,\"cache_control\":{\"type\":\"ephemeral\"}}," +
            "{\"type\":\"custom\",\"custom\":{\"name\":\"edit\"},\"cache_control\":{\"type\":\"ephemeral\"}}],\"removals\":[]}"))
        let tools = message.ToolSetUpdate!!.Additions
        let chat = Render(writer -> ProviderToolDefinitions.Write(writer, tools, ClientKind.Chat, true))
        Assert.Equal("[{\"type\":\"custom\",\"custom\":{\"name\":\"edit\",\"format\":{\"type\":\"text\"}}}]", chat)
        let responses = JsonElement.Parse(Render(writer -> ProviderToolDefinitions.Write(writer, tools, ClientKind.Responses, true)))
        Assert.Equal("Tools in the \"files\" namespace.", responses[0].GetProperty("description").GetString())
        Assert.True(responses[0].GetProperty("tools")[0].GetProperty("defer_loading").GetBoolean())
        Assert.Equal("client", responses[2].GetProperty("execution").GetString())
        let anthropic = JsonElement.Parse(Render(writer -> ProviderToolDefinitions.Write(writer, tools, ClientKind.Anthropic, true)))
        Assert.False(anthropic[0].TryGetProperty("cache_control", out _))
        Assert.Equal("ephemeral", anthropic[1].GetProperty("cache_control").GetProperty("type").GetString())
        Assert.Equal(InterfaceStrings.Format("S08-050"), anthropic[1].GetProperty("input_schema")
            .GetProperty("properties").GetProperty("input").GetProperty("description").GetString())
    }

    @Fact
    public func ReserializesRequestExactlyWithoutRounding() {
        let json = JsonElement.Parse("{\"max_tokens\":32768.0,\"numbers\":[1.25,1.20e2,9007199254740993.0,0.000e-9,1.2e10000]}")
        let bytes = ProviderRequestJson.Serialize(json)
        Assert.Equal("{\"max_tokens\":32768,\"numbers\":[1.25,120,9007199254740993,0,12e9999]}", Encoding.UTF8.GetString(bytes))
        Assert.Equal[uint8](bytes, ProviderRequestJson.Serialize(JsonElement.Parse(bytes)))
    }

    @Fact
    public func DropsAnthropicSignaturesForOpenAiWithoutMovingNativeBlocks() {
        let message = CanonicalMessageJson.Read(JsonElement.Parse("{\"role\":\"assistant\",\"reasoning_opaque\":\"opaque\"," +
            "\"reasoningBlocks\":{\"provider\":\"anthropic-messages\",\"blocks\":[{\"type\":\"thinking\",\"signature\":\"sig\"}]}}"))
        Assert.Null(ReasoningReplay.NativeEnvelope(message, ReasoningFamily.OpenAiResponses, nil, nil))
        Assert.Same(message.ReasoningBlocks, ReasoningReplay.NativeEnvelope(message, ReasoningFamily.AnthropicMessages, nil, nil))
    }

    @Fact
    public func MalformedAnthropicArgumentsProduceExactFailure() {
        let raw = "x"
        let checked = ToolArguments.Check(ToolCall("call", FunctionInput("read", raw)), ClientKind.Anthropic)
        let error = "'x' is an invalid start of a value. LineNumber: 0 | BytePositionInLine: 0"
        let expected = "Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. Error: " +
            error + ". JSON: x"
        Assert.Equal(expected, InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", error), StringSlot("raw json", raw)}))
        Assert.Equal(ToolArgumentStatus.Failed, checked.Status)
        let failure = checked.Failure!!
        Assert.Equal("call", failure.ToolCallId)
        Assert.Equal(expected, Assert.IsType[TextContent](failure.Content).Value)
    }

    @Theory
    @InlineData("{\"value\":\"\\uD800\"}")
    @InlineData("{\"value\":\"\\uD800\",}")
    @InlineData("{\"\\uD800\":0}")
    @InlineData("{\"\\uD800\":0,}")
    public func RejectsUndecodableArgumentsBeforeExecution(raw string) {
        let checked = ToolArguments.Check(ToolCall("call", FunctionInput("read", raw)), ClientKind.Anthropic)
        Assert.Equal(ToolArgumentStatus.Failed, checked.Status)
        Assert.Equal("{}", Assert.IsType[FunctionInput](checked.Call.Input).Arguments)
        let failure = checked.Failure!!
        Assert.Equal("call", failure.ToolCallId)
        let text = Assert.IsType[TextContent](failure.Content).Value
        Assert.StartsWith("Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. Error: ", text)
        Assert.EndsWith(". JSON: " + raw, text)
    }

    @Fact
    public func NeverSalvagesAtTheOutputLimit() {
        let call = ToolCall("call", FunctionInput("read", "{\"path\":\"test\","))
        let repaired = ToolArguments.Check(call, ClientKind.Anthropic)
        Assert.Equal(ToolArgumentStatus.Repaired, repaired.Status)
        Assert.Equal("{\"path\":\"test\"}", Assert.IsType[FunctionInput](repaired.Call.Input).Arguments)
        let truncated = ToolArguments.Check(call, ClientKind.Anthropic, true)
        Assert.Equal(ToolArgumentStatus.Failed, truncated.Status)
        Assert.Equal("{}", Assert.IsType[FunctionInput](truncated.Call.Input).Arguments)
        Assert.Equal(InterfaceStrings.Format("S18-021", []StringSlot{StringSlot("tool name", "read")}),
            Assert.IsType[TextContent](truncated.Failure!!.Content).Value)
        for wire in []string{ClientKind.Responses, ClientKind.WebSocketResponses, ClientKind.Interactions} {
            Assert.Equal(ToolArgumentStatus.IncompleteResponse, ToolArguments.Check(call, wire, true).Status)
        }
    }

    private func Render(write System.Action[Utf8JsonWriter]) string {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return Encoding.UTF8.GetString(buffer.WrittenSpan)
    }
}
