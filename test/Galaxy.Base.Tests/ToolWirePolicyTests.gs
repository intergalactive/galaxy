package Galaxy.Base.Tests

import Galaxy.Base.Ids
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Buffers
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.Json
import Xunit

public class ToolWirePolicyTests {
    @Theory
    @InlineData("\"required\"", "\"any\"", true)
    @InlineData("\"required\"", "\"auto\"", false)
    @InlineData("{\"type\":\"function\",\"name\":\"read\"}", "{\"allowed_tools\":{\"mode\":\"any\",\"tools\":[\"read\"]}}", true)
    @InlineData("{\"type\":\"function\",\"name\":\"read\"}", "{\"allowed_tools\":{\"mode\":\"any\",\"tools\":[\"write\"]}}", false)
    public func InteractionsValidatesTheConvertedGenerationChoice(original string, converted string, preserves bool) {
        let choice = RequestToolOptions.ReadForcedChoice(JsonElement.Parse(original))!!
        let wire = JsonElement.Parse("{\"tools\":[{\"type\":\"function\",\"name\":\"read\"}," +
            "{\"type\":\"function\",\"name\":\"write\"}],\"generation_config\":{\"tool_choice\":$converted}}")
        if preserves { RequestToolOptions.ValidateWireChoice(choice, wire, ClientKind.Interactions) }
        else {
            let _ = Assert.Throws[ProviderHttpConfigurationException](() -> {
                RequestToolOptions.ValidateWireChoice(choice, wire, ClientKind.Interactions)
            })
        }
    }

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
    @InlineData(64, "-", true)
    @InlineData(65, "-", false)
    @InlineData(64, ".", false)
    public func LimitsStandardIdsToSafeAscii(length int32, last string, expectedKept bool) {
        let id = System.String('x', length - 1) + last
        let message = CanonicalMessage(MessageRole.Assistant, ToolCalls: []ToolCall{ToolCall(id, FunctionInput("read", "{}"))})
        let mapped = ToolCallIds.Remap([]CanonicalMessage{message}, ClientKind.Chat)[0].ToolCalls!![0].Id
        Assert.Equal(if expectedKept { id } else { "call_0" }, mapped)
    }

    @Theory
    @InlineData(1, "functions.", 28, 27)
    @InlineData(2, "", 38, 37)
    public func BudgetsForTheEntireIndexedId(style int32, prefix string, firstNameLength int32, lastNameLength int32) {
        let call = ToolCall("raw", FunctionInput("a+é" + System.String('x', 40), "{}"))
        let calls = List[ToolCall]()
        for i in 0 ... 11 { calls.Add(call) }
        let message = CanonicalMessage(MessageRole.Assistant, ToolCalls: calls.AsReadOnly())
        let mapped = ToolCallIds.Remap([]CanonicalMessage{message}, ClientKind.Chat, ToolCallIdStyle(style))[0].ToolCalls!!
        Assert.Equal(prefix + "a__" + System.String('x', firstNameLength - 3) + ":0", mapped[0].Id)
        Assert.Equal(prefix + "a__" + System.String('x', lastNameLength - 3) + ":10", mapped[10].Id)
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

    @Theory
    @InlineData(false, ",\"minLength\":1", ",\"maximum\":4", "")
    @InlineData(true, "", "", ",\"allOf\":[{\"required\":[\"item\"]}]")
    public func SanitizesOnlySchemaNodesWithProviderSpecificKeywords(anthropic bool, length string, maximum string, allOf string) {
        let schema = JsonElement.Parse("{\"$$schema\":\"draft\",\"type\":\"object\",\"properties\":{" +
            "\"x-extra\":{\"type\":\"string\",\"default\":\"x\",\"minLength\":1}," +
            "\"item\":{\"anyOf\":[{\"type\":\"integer\",\"maximum\":4,\"x-extra\":{}},{\"const\":{\"x-extra\":true}}]}}," +
            "\"allOf\":[{\"required\":[\"item\"]}],\"examples\":[{\"x-extra\":{}}],\"x-extra\":true}")
        let actual = if anthropic { ToolSchemas.Anthropic(schema) } else { ToolSchemas.OpenAi(schema) }
        Assert.Equal("{\"type\":\"object\",\"properties\":{\"x-extra\":{\"type\":\"string\"" + length + "}," +
            "\"item\":{\"anyOf\":[{\"type\":\"integer\"" + maximum + "},{\"const\":{\"x-extra\":true}}]}}" +
            allOf + ",\"examples\":[{\"x-extra\":{}}]}", actual.GetRawText())
    }

    @Theory
    @InlineData("chat", "parameters")
    @InlineData("responses", "parameters")
    @InlineData("anthropic", "input_schema")
    public func SendsOpaqueLiteralsAndOmitsPrivateMembersInCompleteRequests(wire string, schemaKey string) {
        let schema = JsonElement.Parse("{\"type\":\"object\",\"examples\":[\"\\uD800\"],\"const\":{\"\\uD800\":1.0}," +
            "\"properties\":{\"reasoning_text\":{\"type\":\"string\"},\"__galaxyField\":{\"type\":\"string\"}}," +
            "\"required\":[\"reasoning_text\",\"__galaxyField\"]}")
        let definition = ToolDefinition(FunctionTool("read", nil, schema, nil, nil), nil, nil, nil)
        let format = JsonElement.Parse("{\"type\":\"grammar\",\"grammar\":{\"__galaxyMessageSource\":{},\"syntax\":\"lark\",\"definition\":\"\\u0061\",\"version\":1.0}}")
        let custom = ToolDefinition(CustomTool("render", nil, format), nil, nil, nil)
        let request = JsonElement.Parse(Render(writer -> {
            writer.WriteStartObject()
            writer.WriteString("model", "fixture")
            writer.WritePropertyName("provider_options")
            writer.WriteRawValue("{\"nested\":[{\"value\":\"keep\",\"__galaxyMessageSource\":{}}]}")
            writer.WritePropertyName("tools")
            ProviderToolDefinitions.Write(writer, []ToolDefinition{definition, custom}, wire)
            writer.WriteEndObject()
        }))
        let body = switch wire {
            case ClientKind.Chat: ChatRequestOptions.FinalizeWireBody(
                ChatRequestOptions.Prepare(request, true, nil, RequestToolOptions.Project(request, HashSet[string](){"read", "render"})),
                "o3", ChatCompletionFacts(nil, nil, nil, nil, nil, false, false, false, "o3", true,
                    ChatThinkingControl.None, false))
            case ClientKind.Anthropic: ReasoningRequestOptions.DisableAnthropicThinking(request)
            default: ResponsesRequestOptions.Apply(request, wire, ModelClientCapabilities(
                false, false, false, false, false, ToolCallIdStyle.Standard, true, false, nil), "low", true)
        }
        let bytes = ProviderRequestJson.Serialize(body, true, modelVisible: true)
        let sent = JsonElement.Parse(bytes)
        let definitionOnWire = sent.GetProperty("tools")[0]
        let tool = if wire == ClientKind.Chat { definitionOnWire.GetProperty("function") } else { definitionOnWire }
        Assert.Equal("[\"\\uD800\"]", tool.GetProperty(schemaKey).GetProperty("examples").GetRawText())
        Assert.Equal("{\"\\uD800\":1}", tool.GetProperty(schemaKey).GetProperty("const").GetRawText())
        Assert.Equal(schema.GetProperty("properties").GetRawText(), tool.GetProperty(schemaKey).GetProperty("properties").GetRawText())
        Assert.Equal(schema.GetProperty("required").GetRawText(), tool.GetProperty(schemaKey).GetProperty("required").GetRawText())
        Assert.Equal("[{\"value\":\"keep\"}]", sent.GetProperty("provider_options").GetProperty("nested").GetRawText())
        if wire != ClientKind.Anthropic {
            let customOnWire = sent.GetProperty("tools")[1]
            let customTool = if wire == ClientKind.Chat { customOnWire.GetProperty("custom") } else { customOnWire }
            Assert.Equal("{\"syntax\":\"lark\",\"definition\":\"\\u0061\",\"version\":1}",
                customTool.GetProperty("format").GetProperty("grammar").GetRawText())
        }
        Assert.Equal[uint8](bytes, ProviderRequestJson.Serialize(sent, true))
    }

    @Theory
    @InlineData("system", "\"Follow \\u0061 __galaxyMessageSource\"", "\"Follow \\u0061 __galaxyMessageSource\"")
    @InlineData("system", "[{ \"type\" : \"text\", \"text\" : \"\\uD800\", \"__galaxyMessageSource\":1}]",
        "[{ \"type\" : \"text\", \"text\" : \"\\uD800\"}]")
    @InlineData("instructions", "\"Keep \\u0061 as written\"", "\"Keep \\u0061 as written\"")
    @InlineData("instructions", "{\"__galaxyPrivate\":true,\"text\" : \"\\u0061\"}", "{\"text\" : \"\\u0061\"}")
    @InlineData("metadata", "{\"user_id\" : \"\\u0031\",\"extra\" : {\"__\\u0067alaxyPrivate\":1,\"score\" : 1e0},\"__galaxyTag\":0}",
        "{\"user_id\" : \"\\u0031\",\"extra\" : {\"score\" : 1e0}}")
    @InlineData("response_format", "{\"nested\":{\"__galaxyMessageSource\":{},\"score\":1e0}}", "{\"nested\":{\"score\":1e0}}")
    public func ModelVisibleRequestStripsOnlyPrivateMembersOfProviderPayloads(name string, raw string, expected string) {
        let body = JsonElement.Parse("{\"$name\":$raw}")
        let visible = JsonElement.Parse(ProviderRequestJson.Serialize(body, modelVisible: true))
        let unchanged = JsonElement.Parse(ProviderRequestJson.Serialize(body))
        Assert.Equal(expected, visible.GetProperty(name).GetRawText())
        Assert.Equal(raw, unchanged.GetProperty(name).GetRawText())
    }

    @Fact
    public func OutboundSerializationStripsPrivateMembersAtEveryDepth() {
        let body = JsonElement.Parse("{\"galaxyTop\":true,\"__galaxyTop\":false,\"responsesReasoning\":{}," +
            "\"messages\":[{\"role\":\"user\",\"content\":\"galaxy\",\"reasoning_opaque\":\"hidden\"}]," +
            "\"tools\":[{\"galaxy_tool_namespace\":{},\"keep\":{\"__galaxySecret\":true,\"value\":1.0}}]}")
        let sent = JsonElement.Parse(ProviderRequestJson.Serialize(body, true, modelVisible: true))
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(
            "{\"messages\":[{\"role\":\"user\",\"content\":\"galaxy\"}],\"tools\":[{\"keep\":{\"value\":1}}],\"stream\":true}"), sent))
    }

    @Theory
    @InlineData("responses", "input")
    @InlineData("websocket_responses", "input")
    @InlineData("anthropic", "messages")
    public func ProviderOptionRewritesKeepDeepHistoryRaw(client string, historyName string) {
        let history = "[ { \"payload\" : " + String('[', 70) + "1e0" + String(']', 70) + " } ]"
        let options = if client == ClientKind.Anthropic {
            ",\"output_config\":{\"effort\":\"low\",\"\\uD800\" : { \"value\" : \"\\uDC00\" }}," +
            "\"reasoning_effort\":\"low\""
        } else {
            ",\"text\":{\"format\":{ \"label\" : \"\\uD800\" }},\"tools\":[{\"type\":\"function\"}]"
        }
        let request = JsonElement.Parse("{\"$historyName\":$history$options}",
            JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let rewritten = if client == ClientKind.Anthropic {
            ReasoningRequestOptions.DisableAnthropicThinking(request)
        } else {
            ResponsesRequestOptions.Apply(request, client, ModelClientCapabilities(
                false, false, false, false, false, ToolCallIdStyle.Standard, true, false, nil), "low", true)
        }
        Assert.Equal(history, rewritten.GetProperty(historyName).GetRawText())
        if client == ClientKind.Anthropic {
            Assert.Equal("disabled", rewritten.GetProperty("thinking").GetProperty("type").GetString())
            Assert.False(rewritten.TryGetProperty("reasoning_effort", out _))
            Assert.Equal("{\"\\uD800\" : { \"value\" : \"\\uDC00\" }}", rewritten.GetProperty("output_config").GetRawText())
        } else {
            Assert.Equal("low", rewritten.GetProperty("text").GetProperty("verbosity").GetString())
            Assert.Equal("{ \"label\" : \"\\uD800\" }", rewritten.GetProperty("text").GetProperty("format").GetRawText())
            Assert.Equal("web_search", rewritten.GetProperty("tools")[1].GetProperty("type").GetString())
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func KeepsOpaqueSchemaMapKeysWhileSanitizingTheirValues(anthropic bool) {
        let schema = JsonElement.Parse("{\"properties\":{\"\\uD800\":{\"type\":\"string\",\"x-extra\":true}},\"\\uDC00\":1}")
        let actual = if anthropic { ToolSchemas.Anthropic(schema) } else { ToolSchemas.OpenAi(schema) }
        Assert.Equal("{\"properties\":{\"\\uD800\":{\"type\":\"string\"}}}", actual.GetRawText())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func ResolvesReferencesAndAnchorsSpelledWithEscapedLoneSurrogates(anthropic bool) {
        let json = "{\"properties\":{\"payload\":{\"$$anchor\":\"\\ud800\",\"type\":\"string\"},\"item\":{\"$$ref\":\"#\\ud800\"}}}"
        let actual = if anthropic { ToolSchemas.Anthropic(JsonElement.Parse(json)) } else { ToolSchemas.OpenAi(JsonElement.Parse(json)) }
        Assert.Equal(json, actual.GetRawText())
        let dangling = JsonElement.Parse("{\"properties\":{\"item\":{\"$$ref\":\"#\\udc00\"}}}")
        let error = Assert.Throws[JsonException](() -> if anthropic { ToolSchemas.Anthropic(dangling) } else { ToolSchemas.OpenAi(dangling) })
        Assert.Equal("Tool schema reference '#\\udc00' has no target after sanitization.", error.Message)
    }

    @Theory
    @InlineData("\\ud800", "\\ud800", true)
    @InlineData("\\uD800\\u002f~", "\\ud800~1~0", true)
    @InlineData("\\ud800", "\\udc00", false)
    @InlineData("\\\\ud800", "\\ud800", false)
    @InlineData("\\ud800", "\\\\ud800", false)
    @InlineData("\\\\ud800", "%5Cud800", true)
    public func ResolvesSchemaPointersByDecodedCodeUnits(key string, token string, resolves bool) {
        let json = "{\"properties\":{\"$key\":{\"type\":\"string\"},\"item\":{\"$$ref\":\"#/properties/$token\"}}}"
        let schema = JsonElement.Parse(json)
        for anthropic in []bool{false, true} {
            let sanitize = () -> if anthropic { ToolSchemas.Anthropic(schema) } else { ToolSchemas.OpenAi(schema) }
            if resolves { Assert.Equal(json, sanitize().GetRawText()) }
            else {
                let error = Assert.Throws[JsonException](() -> { let _ = sanitize() })
                Assert.Contains("has no target after sanitization", error.Message)
            }
        }
    }

    @Fact
    public func ComparingIdenticalOpaqueToolJsonDoesNotAllocatePayloadCopies() {
        let title = String('x', 64 * 1024) + "\\ud800"
        let json = "[{\"name\":\"lookup\",\"title\":\"$title\"}]"
        let left = JsonElement.Parse(json)
        let right = JsonElement.Parse(json)
        Assert.True(OpaqueJsonEquality.Same(left, right))

        let before = GC.GetAllocatedBytesForCurrentThread()
        let same = OpaqueJsonEquality.Same(left, right)
        let allocated = GC.GetAllocatedBytesForCurrentThread() - before

        Assert.True(same)
        Assert.InRange(allocated, 0L, 1024L)
    }

    @Fact
    public func ExternalToolDefinitionsCopyEscapedLoneSurrogatesRaw() {
        let schema = "{\"type\":\"object\",\"properties\":{\"\\ud800\":{\"type\":\"string\",\"description\":\"\\udc00\"}}}"
        let metadata = "{\"note\":\"\\ud800\",\"\\udc00\":[1e0]}"
        let wire = "[{\"name\":\"lookup\",\"description\":\"external\",\"title\":\"\\ud800\",\"metadata\":$metadata,\"parameters\":$schema}]"
        let definitions = ExternalToolDefinitions.Read(JsonElement.Parse("{\"tools\":$wire}"))
        Assert.Empty(definitions.Warnings)
        Assert.Equal(wire, definitions.Wire.GetRawText())
        Assert.Equal(wire, ExternalToolDefinitions.WireFor(definitions.Tools).GetRawText())
        let sent = JsonElement.Parse(SessionToolSurface(definitions.Tools, System.Collections.Immutable.ImmutableArray[string].Empty)
            .Definitions())
        Assert.Equal(schema, Assert.Single(sent.EnumerateArray()).GetProperty("function").GetProperty("parameters").GetRawText())
    }

    @Fact
    public func ResponseFormatSchemaKeepsEscapedLoneSurrogates() {
        let schema = "{\"type\":\"object\",\"properties\":{\"\\ud800\":{\"const\":\"\\udc00\"}}}"
        let turn = ScriptedModelClient.Config() with { ResponseFormat = JsonElement.Parse("{\"jsonSchema\":$schema}") }
        let prepared = ChatRequestOptions.Prepare(JsonElement.Parse("{\"model\":\"fixture\",\"messages\":[]}"), true, nil, nil,
            turn: turn)
        Assert.Equal(schema, prepared.GetProperty("response_format").GetProperty("json_schema").GetProperty("schema").GetRawText())
    }

    @Fact
    public func SerializesToolsNestedBeyondTheReaderDefaultDepth() {
        let opening = string.Concat(Enumerable.Repeat("[", 100))
        let closing = string.Concat(Enumerable.Repeat("]", 100))
        let nested = opening + "1.0" + closing
        let body = JsonElement.Parse("{\"tools\":" + nested + "}", JsonDocumentOptions{MaxDepth: 200})
        Assert.Equal("{\"tools\":" + opening + "1" + closing + "}",
            Encoding.UTF8.GetString(ProviderRequestJson.Serialize(body)))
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
    public func OmitsUnsupportedDynamicKeywordsOnlyAtSchemaNodes(keyword string, value string) {
        let schema = JsonElement.Parse("{\"properties\":{\"$keyword\":{\"$keyword\":\"$value\"}}}")
        let expected = "{\"properties\":{\"$keyword\":{}}}"
        Assert.Equal(expected, ToolSchemas.OpenAi(schema).GetRawText())
        Assert.Equal(expected, ToolSchemas.Anthropic(schema).GetRawText())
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

    @Theory
    @InlineData(false, "first visible")
    @InlineData(true, "first deferred")
    public func UsesTheFirstExplicitNamespaceDescriptionAmongEmittedDefinitions(search bool, description string) {
        let missing = ToolRecords.ReadDefinition(JsonElement.Parse("{\"type\":\"custom\",\"custom\":{\"name\":\"edit\"}," +
            "\"galaxy_tool_namespace\":{\"name\":\"files\"}}"))
        let stored = JsonElement.Parse(Render(writer -> ToolRecords.WriteDefinition(writer, missing)))
        Assert.False(stored.GetProperty("galaxy_tool_namespace").TryGetProperty("description", out _))
        let tools = []ToolDefinition{
            ToolRecords.ReadDefinition(stored),
            ToolDefinition(CustomTool("search", nil, nil), ToolNamespace("files", "first deferred"), true, nil),
            ToolDefinition(CustomTool("read", nil, nil), ToolNamespace("files", "first visible"), false, nil),
            ToolDefinition(CustomTool("write", nil, nil), ToolNamespace("files", "later visible"), false, nil)
        }
        let responses = JsonElement.Parse(Render(writer -> ProviderToolDefinitions.Write(writer, tools, ClientKind.Responses, search)))
        Assert.Equal(description, responses[0].GetProperty("description").GetString())
        Assert.Equal(if search { 4 } else { 3 }, responses[0].GetProperty("tools").GetArrayLength())
    }

    @Theory
    @InlineData("32768.0", "32768")
    @InlineData("1.5e3", "1500")
    @InlineData("1.5e2000", "15e1999")
    @InlineData("0.1", "0.1")
    @InlineData("12345678901234567890", "12345678901234567890")
    @InlineData("9007199254740993.0", "9007199254740993")
    @InlineData("0.000e-9", "0")
    @InlineData("1.5e9223372036854775808", "15e9223372036854775807")
    public func ReserializesRequestExactlyWithoutRounding(raw string, expected string) {
        let json = JsonElement.Parse("{\"numbers\":[" + raw + "]}")
        Assert.Equal(raw, json.GetProperty("numbers")[0].GetRawText())
        let bytes = ProviderRequestJson.Serialize(json)
        Assert.Equal("{\"numbers\":[" + expected + "]}", Encoding.UTF8.GetString(bytes))
        Assert.Equal[uint8](bytes, ProviderRequestJson.Serialize(JsonElement.Parse(bytes)))
    }

    @Fact
    public func DropsAnthropicSignaturesForOpenAiWithoutMovingNativeBlocks() {
        let message = CanonicalMessageJson.Read(JsonElement.Parse("{\"role\":\"assistant\",\"reasoning_opaque\":\"opaque\"," +
            "\"reasoningBlocks\":{\"provider\":\"anthropic-messages\",\"blocks\":[{\"type\":\"thinking\",\"signature\":\"sig\"}]}}"))
        Assert.Null(ReasoningReplay.NativeEnvelope(message, ReasoningFamily.OpenAiResponses, nil))
        Assert.Same(message.ReasoningBlocks, ReasoningReplay.NativeEnvelope(message, ReasoningFamily.AnthropicMessages, nil))
    }

    @Fact
    public func MalformedAnthropicArgumentsProduceExactFailure() {
        let raw = "x"
        let checked = ToolArguments.Check(ToolCall("call", FunctionInput("read", raw)), ClientKind.Anthropic)
        let error = "'x' is an invalid start of a value. LineNumber: 0 | BytePositionInLine: 0."
        let expected = "Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. Error: " +
            error + ". JSON: x"
        Assert.Equal(expected, InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", error), StringSlot("raw json", raw)}))
        Assert.Equal(ToolArgumentStatus.Failed, checked.Status)
        let failure = checked.Failure!!
        Assert.Equal("call", failure.ToolCallId)
        Assert.Equal(expected, Assert.IsType[TextContent](failure.Content).Value)
    }

    @Theory
    @InlineData("{\"x\":32768.0", "{\"x\":32768.0}")
    @InlineData("{ \"x\" : [1, \t],\n ", "{ \"x\" : [1 \t]\n }")
    @InlineData("{\"x\":\"[,\",}", "{\"x\":\"[,\"}")
    @InlineData("{\"x\":\"unfinished", nil)
    @InlineData("{\"x\":", nil)
    @InlineData("{\"x\":[,]}", nil)
    @InlineData("{\"x\":\"\\uD800\",}", "{\"x\":\"�\"}")
    @InlineData("{\"\\uD800\":1,}", "{\"�\":1}")
    @InlineData("[1,2]", nil)
    public func RepairsOnlyContainerClosuresAndTrailingCommas(raw string, repaired string?) {
        let result = ToolArguments.Check(ToolCall("call", FunctionInput("read", raw)), ClientKind.Anthropic)
        if repaired != nil {
            Assert.Equal(ToolArgumentStatus.Repaired, result.Status)
            Assert.Equal(repaired, Assert.IsType[FunctionInput](result.Call.Input).Arguments)
            Assert.Null(result.Failure)
        } else {
            Assert.Equal(ToolArgumentStatus.Failed, result.Status)
            let error = if raw == "[1,2]" { "Expected a JSON object" }
                else { Assert.ThrowsAny[JsonException](() -> JsonElement.Parse(raw)).Message }
            Assert.Equal(InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", error), StringSlot("raw json", raw)}),
                Assert.IsType[TextContent](result.Failure!!.Content).Value)
        }
    }

    @Fact
    public func NeverSalvagesAtTheOutputLimit() {
        let call = ToolCall("call", FunctionInput("read", "{\"path\":\"test\","))
        let repaired = ToolArguments.Check(call, ClientKind.Anthropic)
        Assert.Equal(ToolArgumentStatus.Repaired, repaired.Status)
        Assert.Equal("{\"path\":\"test\"}", Assert.IsType[FunctionInput](repaired.Call.Input).Arguments)
        for candidate in []ToolCall{call, call with { PrecomputedFailure = "precomputed failure" }} {
            let truncated = ToolArguments.Check(candidate, ClientKind.Anthropic, true)
            Assert.Equal(ToolArgumentStatus.Failed, truncated.Status)
            Assert.Equal("{}", Assert.IsType[FunctionInput](truncated.Call.Input).Arguments)
            Assert.Equal(InterfaceStrings.Format("S18-021", []StringSlot{StringSlot("tool name", "read")}),
                Assert.IsType[TextContent](truncated.Failure!!.Content).Value)
            for wire in []string{ClientKind.Responses, ClientKind.WebSocketResponses, ClientKind.Interactions} {
                Assert.Equal(ToolArgumentStatus.IncompleteResponse, ToolArguments.Check(candidate, wire, true).Status)
            }
        }
        let repairedName = call with { Input = FunctionInput("invalid_tool_call", "{}"),
            PrecomputedFailure = ToolArguments.MissingNameFailure("{\"path\":\"test\","), MissingName = true }
        let failed = ToolArguments.Check(repairedName, ClientKind.Anthropic, true)
        Assert.Equal(ToolArgumentStatus.Failed, failed.Status)
        Assert.Equal(repairedName.PrecomputedFailure, Assert.IsType[TextContent](failed.Failure!!.Content).Value)
    }

    private func Render(write System.Action[Utf8JsonWriter]) string {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return Encoding.UTF8.GetString(buffer.WrittenSpan)
    }
}
