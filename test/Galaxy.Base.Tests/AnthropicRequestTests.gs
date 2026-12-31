package Galaxy.Base.Tests

import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.Text
import System.Text.Json
import Xunit

public class AnthropicRequestTests {
    @Theory
    @InlineData("adaptive_only", "max", false, "{\"thinkingBudget\":1200,\"max_tokens\":900}", "adaptive", "max", 900, 0, 1.0)
    @InlineData("adaptive_only", "none", false, "{}", "adaptive", "low", 7000, 0, 1.0)
    @InlineData("optional", "none", true, "{}", "disabled", nil, 7000, 0, 0.5)
    @InlineData("optional", "xhigh", true, "{}", "disabled", "high", 7000, 0, 0.5)
    @InlineData("optional", "minimal", false, "{}", "adaptive", "high", 7000, 0, 1.0)
    @InlineData("required", "medium", false, "{\"thinkingMode\":false,\"thinkingBudget\":1200}", "adaptive", "medium", 7000, 0, 1.0)
    @InlineData("required", nil, false, "{\"thinkingMode\":false}", "disabled", nil, 7000, 0, 0.5)
    @InlineData("optional", "high", false, "{\"thinkingBudget\":9000,\"max_tokens\":1025}", "enabled", nil, 1025, 1024, 1.0)
    @InlineData("unsupported", "high", false, "{\"max_tokens\":1024}", "enabled", nil, 1025, 1024, 1.0)
    @InlineData("unsupported", nil, false, "{\"thinkingBudget\":0}", nil, nil, 7000, 0, 0.5)
    public func FirstMatchingThinkingRowSetsShapeAndMergesStructuredOutput(adaptive string, effort string?, disabled bool,
                            controls string, kind string?, sentEffort string?, maximum int32, budget int32, temperature float64) {
        let input = JsonElement.Parse("{\"temperature\":0.5,\"response_format\":{\"type\":\"json_schema\"," +
            "\"json_schema\":{\"schema\":{\"type\":\"object\"}}},\"requestOptions\":" + controls + "}")
        let declared = JsonElement.Parse("\"$adaptive\"")
        let policy = AnthropicThinkingPolicy.Resolve("fixture", declared, ModelUpdateEncoding.None, nil)
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let wire = AnthropicRequest.Convert(input, ProviderWireOptions(7000.0, nil, caps,
            ReasoningPolicy.ParseEffort(effort), ReasoningSummary.None, policy, AnthropicThinkingDisabled: disabled))
        Assert.Equal(maximum, wire.GetProperty("max_tokens").GetInt32())
        Assert.Equal(temperature, wire.GetProperty("temperature").GetDouble())
        let thinking = ProjectionField.Member(wire, "thinking")
        Assert.Equal(kind, ProjectionField.Text(thinking, "type"))
        Assert.Equal(if kind is ("enabled" or "adaptive") { "omitted" } else { nil }, ProjectionField.Text(thinking, "display"))
        let tokens = ProjectionField.Member(thinking, "budget_tokens")
        if budget == 0 { Assert.Equal(JsonValueKind.Undefined, tokens.ValueKind) }
        else { Assert.Equal(budget, tokens.GetInt32()) }
        let output = wire.GetProperty("output_config")
        Assert.Equal(sentEffort, ProjectionField.Text(output, "effort"))
        Assert.Equal("object", output.GetProperty("format").GetProperty("schema").GetProperty("type").GetString())
    }

    @Theory
    @InlineData("low", 1024)
    @InlineData("medium", 2048)
    @InlineData("high", 4096)
    @InlineData("minimal", 4096)
    @InlineData("xhigh", 32000)
    @InlineData("max", 32000)
    public func ManualEffortUsesItsBudgetAndExplicitMaxTokensWins(effort string, budget int32) {
        let input = JsonElement.Parse("{\"max_tokens\":48000,\"requestOptions\":{\"max_tokens\":2048}}")
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let wire = AnthropicRequest.Convert(input, ProviderWireOptions(8192.0, nil, caps, ReasoningPolicy.ParseEffort(effort)))
        Assert.Equal(48000, wire.GetProperty("max_tokens").GetInt32())
        let thinking = wire.GetProperty("thinking")
        Assert.Equal("enabled", thinking.GetProperty("type").GetString())
        Assert.Equal("summarized", thinking.GetProperty("display").GetString())
        Assert.Equal(budget, thinking.GetProperty("budget_tokens").GetInt32())
        Assert.False(wire.TryGetProperty("output_config", out _))
    }

    @Fact
    public func DisabledThinkingDoesNotSendAnUnsetEffortAfterCappingAnExplicitEffort() {
        let input = JsonElement.Parse("{\"thinking\":{\"type\":\"disabled\"}}")
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let explicitEffort = AnthropicRequest.Convert(input, ProviderWireOptions(42.0, nil, caps, CatalogEffort.Max))
        Assert.Equal("high", explicitEffort.GetProperty("output_config").GetProperty("effort").GetString())

        let omittedEffort = AnthropicRequest.Convert(input, ProviderWireOptions(42.0, nil, caps))
        Assert.Equal("disabled", omittedEffort.GetProperty("thinking").GetProperty("type").GetString())
        Assert.False(omittedEffort.TryGetProperty("output_config", out _))
    }

    @Theory
    @InlineData("fixture", nil, nil, nil, 8192)
    @InlineData("claude-haiku-4-5", nil, 1024, nil, 8192)
    @InlineData("claude-opus-4.6", nil, nil, 32000, 32000)
    @InlineData("claude-sonnet-5.5", 50000, nil, 50000, 50000)
    @InlineData("claude-haiku-5.5", 150000, nil, 128000, 128000)
    @InlineData("claude-unknown", 0, nil, 48000, 48000)
    public func ClaudeBudgetAndCapUseTheModelIdAndPositiveServerLimit(id string, server int32?, budget int32?,
                                                                     cap int32?, maximum int32) {
        let policies = ModelPolicyCatalog.BuiltIn
        let resolved = policies.Resolve(id, ProviderType.Anthropic, CatalogVendor.Anthropic)
        let (modelBudget, modelCap) = policies.AnthropicRequestLimits(id,
            () -> if let limit = server { int64(limit) } else { throw InvalidOperationException("Unexpected cap lookup.") })
        Assert.Equal(budget, modelBudget)
        Assert.Equal(cap, modelCap)
        let wire = AnthropicRequest.Convert(JsonElement.Parse("{}"), ProviderWireOptions(
            if modelCap != nil { float64(modelCap) } else { nil }, modelBudget, resolved.Capabilities,
            resolved.Reasoning.AgentDefault, AnthropicThinking: resolved.Reasoning.Anthropic))
        Assert.Equal(maximum, wire.GetProperty("max_tokens").GetInt32())
    }

    @Fact
    public func LastAssistantToolUseWithoutThinkingDropsManualThinking() {
        let wire = Convert("{\"role\":\"user\",\"content\":\"read\"}," +
            "{\"role\":\"assistant\",\"content\":\"reading\",\"tool_calls\":[{\"type\":\"function\"," +
            "\"id\":\"call_read\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"call_read\",\"content\":\"ok\"}",
            extra: ",\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024}")
        Assert.False(wire.TryGetProperty("thinking", out _))
        Assert.Equal("tool_use", wire.GetProperty("messages")[1].GetProperty("content")[1].GetProperty("type").GetString())
    }

    @Theory
    @InlineData("System messages are not allowed in the messages array.", true)
    @InlineData("MEsSages.1.ROLE and MESSAGES[4]: SYSTEM MESSAGES IN THE MESSAGES ARRAY ARE NOT SUPPORTED", true)
    @InlineData("Unexpected role \"SYSTEM\" in input message role.", true)
    @InlineData("Unexpected role \"system\" in input message role (expected one of [\"user\", \"assistant\"]).", true)
    @InlineData("messages[4].role: Unexpected role \"system\".", true)
    @InlineData("messages[1].role and messages[0]: system messages are not allowed in the messages array", false)
    @InlineData("messages[1] and MESSAGES.2.ROLE: system messages in the messages array are not supported", false)
    @InlineData("messages[1] and messages[3]: unexpected role \"system\"", false)
    @InlineData("messages[1].content[0].input: unexpected role \"system\" in input message role", false)
    @InlineData("messages.1.role2: unexpected role \"system\"", false)
    @InlineData("messages[1].role[any]: system messages are not allowed in the messages array", false)
    @InlineData("messages[1].role and messages[x]: unexpected role \"system\" in input message role", false)
    @InlineData("messages[1].role and tools[0]: system messages are not allowed in the messages array", false)
    @InlineData("messages[1].role and tools [0]: system messages are not allowed in the messages array", false)
    @InlineData("messages[1].role and [\"tools\"][0]: unexpected role \"system\"", false)
    @InlineData("messages[1].role and [\"system\"]: unexpected role \"system\"", false)
    @InlineData("messages[1].role: system messages are not allowed in the messages array. See https://docs.anthropic.com/en/api/messages.", true)
    @InlineData("$.system and messages[1].role: system messages are not allowed in the messages array", false)
    @InlineData("tool_choice.type and messages[1].role: system messages are not allowed in the messages array", false)
    @InlineData("body.messages[1].role: unexpected role \"system\"", false)
    @InlineData("/messages/1/role: unexpected role \"system\" in input message role", false)
    @InlineData("messages[1]/role: system messages in the messages array are not supported", false)
    @InlineData("Unexpected role \"system\" while reading the tools.", false)
    @InlineData("Could not read the system parameter.", false)
    public func InlineRejectionRequiresEveryLocationToNameAnInstruction(message string, rejected bool) {
        let wire = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":[]}," +
            "{\"role\":\"system\",\"content\":[{\"type\":\"text\",\"text\":\"first\"}]}," +
            "{\"role\":\"system\",\"content\":[{\"type\":\"tool_removal\",\"tool\":{\"name\":\"x\"}}]}," +
            "{\"role\":\"system\",\"content\":[],\"output_config\":{\"effort\":\"low\"}}," +
            "{\"role\":\"system\",\"content\":[{\"type\":\"text\",\"text\":\"second\"}]}]}")
        let indices = AnthropicRequest.InlineSystemIndices(wire)
        let body = "{\"error\":{\"type\":\"invalid_request_error\",\"message\":" + JsonSerializer.Serialize(message) + "}}"
        Assert.Equal(rejected, AnthropicRequest.RejectsInlineSystem(WireError(400, nil, body), indices))
    }

    @Theory
    @InlineData("{\"supports\":{\"mid_conversation_system_messages\":true}}", true, true)
    @InlineData("{\"supports\":{\"midConversationSystemMessages\":true}}", true, true)
    @InlineData("{\"midConversationSystemMessages\":true}", true, true)
    @InlineData("{\"supports\":{\"mid_conversation_system_messages\":false,\"midConversationSystemMessages\":true}}", true, false)
    @InlineData("{}", true, false)
    @InlineData("{\"supports\":{\"mid_conversation_system_messages\":true}}", false, false)
    public func InstructionPlacementIsAllOrNothing(supports string, valid bool, inlineSystem bool) {
        let beforeLast = if valid { "{\"role\":\"tool\",\"tool_call_id\":\"call\",\"content\":\"done\"}," }
                         else { "{\"role\":\"assistant\",\"content\":\"reply\"}," }
        let body = Convert(
            "{\"role\":\"system\",\"content\":{\"blocks\":[{\"content\":\"prefix A\"},{\"content\":\"prefix B\"}]}}," +
            "{\"role\":\"user\",\"content\":\"prompt\"},{\"role\":\"developer\",\"content\":\"developer\"}," +
            beforeLast + "{\"role\":\"system\",\"content\":\"later\"}", supports: supports)
        let expectedPrefix = "{\"type\":\"text\",\"text\":\"prefix A\"},{\"type\":\"text\",\"text\":\"prefix B\"}"
        let developer = "{\"type\":\"text\",\"text\":\"developer\"}"
        let later = "{\"type\":\"text\",\"text\":\"later\"}"
        let expectedSystem = if inlineSystem { expectedPrefix } else { "$expectedPrefix,$developer,$later" }
        let expectedTurn = if valid {
            ",{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"call\",\"content\":\"done\"}]}"
        } else { ",{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"reply\"}]}" }
        let during = if inlineSystem { ",{\"role\":\"system\",\"content\":[$developer]}" } else { "" }
        let after = if inlineSystem { ",{\"role\":\"system\",\"content\":[$later]}" } else { "" }
        AssertJson("{\"model\":\"fixture\",\"max_tokens\":42,\"system\":[$expectedSystem],\"messages\":[" +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"prompt\"}]}" + during + expectedTurn + after + "]}", body)
    }

    @Fact
    public func UserPartsAndSchemaKeepOrderAndExactFallbacks() {
        let body = Convert("{\"role\":\"user\",\"content\":[" +
            "{\"type\":\"text\",\"text\":\"before\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:IMAGE/JPG;base64,YQ==\"}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://example.invalid/image.png\"}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/x-unknown;base64,YQ==\"}}," +
            "{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\",\"title\":\"A PDF\",\"file_data\":\"data:application/pdf;base64,Yg==\",\"citations\":true}}," +
            "{\"type\":\"file\",\"file\":{\"filename\":\"note.txt\",\"file_data\":\"data:text/plain;base64,Yw==\"}}," +
            "{\"type\":\"text\",\"text\":\"after\"}]}",
            extra: ",\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"name\":\"answer\",\"strict\":true,\"schema\":{\"type\":\"object\"}}}")
        AssertJson("{\"model\":\"fixture\",\"max_tokens\":42,\"messages\":[{\"role\":\"user\",\"content\":[" +
            "{\"type\":\"text\",\"text\":\"before\"}," +
            "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/jpeg\",\"data\":\"YQ==\"}}," +
            "{\"type\":\"image\",\"source\":{\"type\":\"url\",\"url\":\"https://example.invalid/image.png\"}}," +
            "{\"type\":\"text\",\"text\":\"[Unsupported image format: image/x-unknown]\"}," +
            "{\"type\":\"document\",\"source\":{\"type\":\"base64\",\"media_type\":\"application/pdf\",\"data\":\"Yg==\"},\"title\":\"A PDF\",\"citations\":{\"enabled\":true}}," +
            "{\"type\":\"text\",\"text\":\"[Unsupported file attachment: note.txt]\"}," +
            "{\"type\":\"text\",\"text\":\"after\"}]}],\"output_config\":{\"format\":{\"type\":\"json_schema\",\"schema\":{\"type\":\"object\"}}}}", body)
        let parts = body.GetProperty("messages")[0].GetProperty("content")
        Assert.Equal(InterfaceStrings.Format(StringKeys.S06_084, []StringSlot{StringSlot("media type", "image/x-unknown")}),
            parts[3].GetProperty("text").GetString())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S06_085, []StringSlot{StringSlot("name value", "note.txt")}),
            parts[5].GetProperty("text").GetString())
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func ToolPartsFollowTheRouteAndEmptyTextIsRemoved(pdfAllowed bool) {
        let body = Convert("{\"role\":\"tool\",\"tool_call_id\":\"id\",\"content\":[" +
            "{\"type\":\"text\",\"text\":\"\"},{\"type\":\"text\",\"text\":\"kept\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,eA==\"}}," +
            "{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\",\"file_data\":\"data:application/pdf;base64,eQ==\"}}," +
            "{\"type\":\"tool_reference\",\"tool_name\":\"found\"},{\"type\":\"text\",\"text\":\"\"}]}",
            pdfAllowed: pdfAllowed)
        let pdf = if pdfAllowed {
            "{\"type\":\"document\",\"source\":{\"type\":\"base64\",\"media_type\":\"application/pdf\",\"data\":\"eQ==\"},\"title\":\"a.pdf\"}"
        } else { "{\"type\":\"text\",\"text\":\"[Unsupported file attachment: a.pdf]\"}" }
        AssertJson("[{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"id\",\"content\":[" +
            "{\"type\":\"text\",\"text\":\"kept\"}," +
            "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"eA==\"}}," +
            pdf + ",{\"type\":\"tool_reference\",\"tool_name\":\"found\"}]}]}]", body.GetProperty("messages"))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func CompletionPdfProjectsToDocumentOnlyOnSupportedRoutes(supported bool) {
        let data = JsonElement.Parse("{\"success\":true,\"result\":{\"content\":\"Attached PDF\"," +
            "\"binaryResultsForLlm\":[{\"type\":\"resource\",\"mimeType\":\"application/pdf\"," +
            "\"description\":\"a.pdf\",\"data\":\"eQ==\"}]}}")
        let route = ProviderPlanning.Route(ProviderPlanning.Bind(if supported { "anthropic" } else { "openai" },
            nil, nil, _ -> {}))
        let canonical = CanonicalMessage(MessageRole.Tool, ToolResultProjection.Render(data), ToolCallId: "id")
        let history = HistoryPreparation.FilterNativeDocuments(ImmutableList.Create(canonical), ImmutableHashSet[string].Empty)
        let projected = ToolResultProjection.ForRoute(Assert.Single(history), route.ToolResultDocumentTypes)
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        CanonicalMessageJson.Write(writer, projected, modelVisible: true)
        writer.Flush()
        let body = Convert(Encoding.UTF8.GetString(buffer.WrittenSpan), pdfAllowed: supported)
        let result = body.GetProperty("messages")[0].GetProperty("content")[0]
        Assert.Equal("tool_result", result.GetProperty("type").GetString())
        let expected = if supported {
            "{\"type\":\"document\",\"source\":{\"type\":\"base64\",\"media_type\":\"application/pdf\",\"data\":\"eQ==\"},\"title\":\"a.pdf\"}"
        } else { "{\"type\":\"text\",\"text\":\"[application/pdf omitted: the model cannot read documents in tool results]\"}" }
        AssertJson("[{\"type\":\"text\",\"text\":\"Attached PDF\"},$expected]", result.GetProperty("content"))
    }

    @Theory
    @InlineData("user")
    @InlineData("tool")
    public func PdfTitleAndCitationControlsHaveExactMessagesShapes(role string) {
        let file = "{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\",\"file_data\":\"data:application/pdf;base64,YQ==\""
        let body = Convert("{\"role\":\"$role\",\"tool_call_id\":\"id\",\"content\":[" +
            file + ",\"title\":\"Override\",\"citations\":true}}," +
            file + ",\"title\":\"\",\"citations\":{\"enabled\":true}}}," +
            file + ",\"title\":17,\"citations\":false}}," +
            file + ",\"title\":\"No citations\",\"citations\":{\"enabled\":false}}}," +
            file + ",\"citations\":\"true\"}}," +
            file + ",\"citations\":{\"enabled\":\"true\"}}}]}",
            pdfAllowed: true)
        let doc = "{\"type\":\"document\",\"source\":{\"type\":\"base64\",\"media_type\":\"application/pdf\",\"data\":\"YQ==\"}"
        let expected = "[" +
            doc + ",\"title\":\"Override\",\"citations\":{\"enabled\":true}}," +
            doc + ",\"citations\":{\"enabled\":true}}," +
            doc + ",\"title\":\"a.pdf\"}," +
            doc + ",\"title\":\"No citations\"}," +
            doc + ",\"title\":\"a.pdf\"}," +
            doc + ",\"title\":\"a.pdf\"}]"
        let content = body.GetProperty("messages")[0].GetProperty("content")
        if role == "tool" {
            AssertJson("[{\"type\":\"tool_result\",\"tool_use_id\":\"id\",\"content\":" + expected + "}]", content)
        } else { AssertJson(expected, content) }
    }

    @Theory
    @InlineData("messages")
    @InlineData("input")
    public func PassThroughWiresOmitOnlyCanonicalFileControls(key string) {
        let file = "{\"filename\":\"a.pdf\",\"file_data\":\"data:application/pdf;base64,YQ==\"," +
            "\"caption\":{\"title\":\"nested\",\"citations\":true},\"citation\":true,\"Title\":\"case-sensitive\""
        let opaque = ",\"titl\\uD800\":\"keep\",\"citation\\uD800\":false,\"\\uD800\":17"
        let part = "{\"type\":\"file\",\"\\uD800\":\"part\",\"title\":\"part title\"," +
            "\"citations\":[\"part\"],\"f\\u0069le\":" + file
        let text = "{\"type\":\"text\",\"text\":\"kept\",\"file\":{\"title\":\"opaque\",\"citations\":true}}"
        let user = "{\"$key\":[{\"role\":\"user\",\"\\uD800\":\"message\",\"content\":[" + part
        let tool = "," + text + "]},{\"role\":\"tool\",\"tool_call_id\":\"1\",\"c\\u006fntent\":[" + part
        let end = "}}]}],\"metadata\":{\"title\":\"keep\",\"citations\":false}}"
        let source = JsonElement.Parse(user + ",\"title\":null" + opaque + "}}" +
            tool + ",\"citations\":true" + opaque + end)
        let expected = user + opaque + "}}" + tool + opaque + end
        Assert.Equal(expected, Encoding.UTF8.GetString(ProviderRequestJson.Serialize(source, modelVisible: true)))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func UserMergingRespectsCacheAndToolResultBoundaries(cache bool) {
        let body = Convert("{\"role\":\"user\",\"content\":\"one\"},{\"role\":\"user\",\"content\":\"two\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":\"first\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"b\",\"content\":\"second\"}," +
            "{\"role\":\"user\",\"content\":\"three\"}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"four\"},{\"type\":\"text\",\"text\":\"five\"}]}",
            cache: cache)
        let start = if cache { "{\"type\":\"text\",\"text\":\"one\"},{\"type\":\"text\",\"text\":\"two\"}" }
                    else { "{\"type\":\"text\",\"text\":\"one\\n\\n\\ntwo\"}" }
        let marker = if cache { ",\"cache_control\":{\"type\":\"ephemeral\"}" } else { "" }
        AssertJson("[{\"role\":\"user\",\"content\":[$start]},{\"role\":\"user\",\"content\":[" +
            "{\"type\":\"tool_result\",\"tool_use_id\":\"a\",\"content\":\"first\"}," +
            "{\"type\":\"tool_result\",\"tool_use_id\":\"b\",\"content\":\"second\"}]}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"three\"}," +
            "{\"type\":\"text\",\"text\":\"four\"},{\"type\":\"text\",\"text\":\"five\"$marker}]}]", body.GetProperty("messages"))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func CompactionAppendsInsideOnlyTheTrailingResult(cache bool) {
        let body = Convert("{\"role\":\"user\",\"content\":\"ordinary\",\"galaxyCompactionInstruction\":true}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":\"first\"}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"b\",\"content\":\"second\"}," +
            "{\"role\":\"user\",\"galaxyCompactionInstruction\":true,\"content\":\"compact\"}", cache: cache)
        let marker = if cache { ",\"cache_control\":{\"type\":\"ephemeral\"}" } else { "" }
        AssertJson("[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"ordinary\"}]}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"a\",\"content\":\"first\"}," +
            "{\"type\":\"tool_result\",\"tool_use_id\":\"b\",\"content\":[" +
            "{\"type\":\"text\",\"text\":\"second\"},{\"type\":\"text\",\"text\":\"compact\"}]$marker}]}]", body.GetProperty("messages"))
    }

    @Fact
    public func ExplicitLongCacheSetsOneTtlForAutomaticAndExplicitBreakpoints() {
        let body = Convert("{\"role\":\"system\",\"content\":\"prefix\"}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"earlier\",\"cache_control\":{\"type\":\"ephemeral\"}}," +
            "{\"type\":\"text\",\"text\":\"latest\",\"cache_control\":{\"type\":\"ephemeral\",\"ttl\":\"1h\"}}]}", cache: true)
        Assert.Equal("1h", body.GetProperty("system")[0].GetProperty("cache_control").GetProperty("ttl").GetString())
        for block in body.GetProperty("messages")[0].GetProperty("content").EnumerateArray() {
            Assert.Equal("1h", block.GetProperty("cache_control").GetProperty("ttl").GetString())
        }
    }

    @Fact
    public func DroppedUserDoesNotAuthorizeAnInlineInstruction() {
        let body = Convert("{\"role\":\"system\",\"content\":\"first\"}," +
            "{\"role\":\"user\",\"content\":\"prompt\"},{\"role\":\"developer\",\"content\":\"second\"}," +
            "{\"role\":\"assistant\",\"content\":\"reply\"},{\"role\":\"user\",\"content\":[]}," +
            "{\"role\":\"developer\",\"content\":\"third\"}",
            supports: "{\"supports\":{\"mid_conversation_system_messages\":true}}")
        AssertJson("{\"model\":\"fixture\",\"max_tokens\":42,\"system\":[" +
            "{\"type\":\"text\",\"text\":\"first\"},{\"type\":\"text\",\"text\":\"second\"},{\"type\":\"text\",\"text\":\"third\"}]," +
            "\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"prompt\"}]}," +
            "{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"reply\"}]}]}", body)
    }

    @Fact
    public func DroppedLeadingUserDoesNotEndInstructionPrefix() {
        let body = Convert("{\"role\":\"system\",\"content\":\"first\"}," +
            "{\"role\":\"user\",\"content\":[]},{\"role\":\"developer\",\"content\":\"second\"}," +
            "{\"role\":\"user\",\"content\":\"prompt\"},{\"role\":\"developer\",\"content\":\"third\"}",
            supports: "{\"supports\":{\"mid_conversation_system_messages\":true}}")
        AssertJson("{\"model\":\"fixture\",\"max_tokens\":42,\"system\":[" +
            "{\"type\":\"text\",\"text\":\"first\"},{\"type\":\"text\",\"text\":\"second\"}]," +
            "\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"prompt\"}]}," +
            "{\"role\":\"system\",\"content\":[{\"type\":\"text\",\"text\":\"third\"}]}]}", body)
    }

    @Fact
    public func AttachmentOnlyUserTurnOmitsEmptyText() {
        let body = Convert("{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,YQ==\"}}]}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"\"}," +
            "{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\",\"file_data\":\"data:application/pdf;base64,Yg==\"}}]}")
        AssertJson("{\"model\":\"fixture\",\"max_tokens\":42,\"messages\":[{\"role\":\"user\",\"content\":[" +
            "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"YQ==\"}}," +
            "{\"type\":\"document\",\"source\":{\"type\":\"base64\",\"media_type\":\"application/pdf\",\"data\":\"Yg==\"}," +
            "\"title\":\"a.pdf\"}]}]}", body)
    }

    @Fact
    public func PrivateMembersNeverLeaveTheRequest() {
        let schema = "{\"type\":\"object\",\"properties\":{\"reasoning_text\":{\"type\":\"string\"}," +
            "\"__galaxyField\":{\"type\":\"boolean\"},\"galaxyScreenshot\":{\"type\":\"string\"}},\"required\":[\"reasoning_text\"]}"
        let body = Convert("{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"galaxy stays in text\"," +
            "\"cache_control\":{\"type\":\"ephemeral\",\"galaxyScreenshot\":true,\"__galaxyExtra\":true}}],\"reasoning_text\":\"hidden\"}",
            extra: ",\"galaxyTop\":true,\"__galaxyTop\":true,\"response_format\":{\"type\":\"json_schema\"," +
            "\"json_schema\":{\"schema\":$schema}}")
        let outbound = JsonElement.Parse(ProviderRequestJson.Serialize(body, modelVisible: true))
        AssertJson("{\"model\":\"fixture\",\"max_tokens\":42,\"messages\":[{\"role\":\"user\",\"content\":[" +
            "{\"type\":\"text\",\"text\":\"galaxy stays in text\",\"cache_control\":{\"type\":\"ephemeral\"}}]}]," +
            "\"output_config\":{\"format\":{\"type\":\"json_schema\",\"schema\":$schema}}}", outbound)
    }

    @Theory
    @InlineData(false, "")
    @InlineData(true, ",\"tool_choice\":{\"type\":\"auto\",\"disable_parallel_tool_use\":true}")
    public func GoldenBodyBuildsOnlyCanonicalClientTools(disableParallel bool, choice string) {
        let hint = if disableParallel { ",\"parallel_tool_calls\":false" } else { "" }
        let body = Convert("{\"role\":\"user\",\"content\":\"run\"}", extra:
            ",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"tool_search_tool\",\"description\":\"Find tools\"," +
            "\"parameters\":{\"type\":\"object\",\"properties\":{}}}}," +
            "{\"type\":\"custom\",\"custom\":{\"name\":\"edit\",\"description\":\"Edit\",\"format\":{\"type\":\"text\"}}}," +
            "{\"type\":\"web_search\"}],\"metadata\":{\"user_id\":\"not sent\"},\"temperature\":0.5," +
            "\"thinking\":{\"type\":\"disabled\"}$hint")
        let actual = Encoding.UTF8.GetString(ProviderRequestJson.Serialize(body, stream: true, modelVisible: true, messagesWire: true))
        Assert.Equal("{\"model\":\"fixture\",\"max_tokens\":42,\"messages\":[{\"role\":\"user\",\"content\":" +
            "[{\"type\":\"text\",\"text\":\"run\"}]}],\"tools\":[{\"name\":\"tool_search_tool\",\"description\":\"Find tools\"," +
            "\"input_schema\":{\"type\":\"object\",\"properties\":{}}},{\"name\":\"edit\",\"description\":\"Edit\"," +
            "\"input_schema\":{\"type\":\"object\",\"properties\":{\"input\":{\"type\":\"string\",\"description\":\"The tool input content\"}}," +
            "\"required\":[\"input\"]}}]$choice,\"temperature\":0.5,\"thinking\":{\"type\":\"disabled\"},\"stream\":true}", actual)
        let empty = Convert("", extra: ",\"tools\":[],\"tool_choice\":\"auto\",\"parallel_tool_calls\":false")
        Assert.False(empty.TryGetProperty("tools", out _))
        Assert.False(empty.TryGetProperty("tool_choice", out _))
    }

    @Theory
    @InlineData("match")
    @InlineData("reordered-keys")
    @InlineData("trailing-whitespace")
    @InlineData("lost-text-boundary")
    @InlineData("stale-input")
    @InlineData("reordered-array")
    @InlineData("reordered")
    @InlineData("foreign")
    public func AssistantReplayRequiresMatchingOrderedContent(mode string) {
        let signed = "{ \"type\":\"thinking\", \"thinking\":\"\\u0061\\/\", \"signature\":\"s\\/\" }"
        let redacted = "{ \"type\":\"redacted_thinking\", \"data\":\"\\u0062\" }"
        let text = "{\"type\":\"text\",\"text\":\"reply  \",\"citations\":[]}"
        let call = "{ \"type\":\"tool_use\", \"id\":\"call_read\", \"name\":\"read\", \"input\":{ \"x\":1, \"items\":[1,2] } }"
        let server = "{\"type\":\"server_tool_use\",\"id\":\"srv_1\",\"name\":\"web_search\",\"input\":{}}"
        let ordered = if mode == "reordered" { "$signed,$call,$text,$redacted,$server" }
                      else { "$signed,$text,$redacted,$call,$server" }
        let provider = if mode == "foreign" { "openai-responses" } else { "anthropic-messages" }
        let content = switch mode {
            case "trailing-whitespace": "\"reply \""
            case "lost-text-boundary": "[{\"type\":\"text\",\"text\":\"re\"},{\"type\":\"text\",\"text\":\"ply  \"}]"
            default: "\"reply  \""
        }
        let input = switch mode {
            case "reordered-keys": "{\"items\":[1,2],\"x\":1}"
            case "stale-input": "{\"x\":2,\"items\":[1,2]}"
            case "reordered-array": "{\"x\":1,\"items\":[2,1]}"
            default: "{\"x\":1,\"items\":[1,2]}"
        }
        let arguments = JsonSerializer.Serialize(input)
        let message = "{\"role\":\"assistant\",\"content\":$content,\"reasoning_opaque\":\"foreign-secret\"," +
            "\"reasoningBlocks\":{\"provider\":\"$provider\",\"blocks\":[$signed,$redacted],\"orderedBlocks\":[$ordered]}," +
            "\"tool_calls\":[{\"type\":\"function\",\"id\":\"call_read\",\"function\":{\"name\":\"read\"," +
            "\"arguments\":$arguments}}]}"
        let empty = "{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"  \"}]," +
            "\"reasoningBlocks\":{\"provider\":\"anthropic-messages\",\"blocks\":[{\"type\":\"thinking\"," +
            "\"thinking\":\"unsigned\"},$signed]}}"
        let body = Convert("$empty,$message", cache: true)
        let bytes = ProviderRequestJson.Serialize(body, stream: true, modelVisible: true, messagesWire: true)
        Assert.DoesNotContain("foreign-secret", Encoding.UTF8.GetString(bytes))
        let wire = Assert.Single(JsonElement.Parse(bytes).GetProperty("messages").EnumerateArray()).GetProperty("content")
        if mode is ("match" or "reordered-keys") {
            Assert.Equal("[$ordered]", wire.GetRawText())
        } else {
            let trimmed = if mode == "lost-text-boundary" {
                "{\"type\":\"text\",\"text\":\"re\"},{\"type\":\"text\",\"text\":\"ply\"}"
            } else { "{\"type\":\"text\",\"text\":\"reply\"}" }
            let leading = if mode == "foreign" { "" } else { "$signed," }
            Assert.Equal("[$leading$trimmed,{\"type\":\"tool_use\",\"id\":\"call_read\"," +
                "\"name\":\"read\",\"input\":$input}]", wire.GetRawText())
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    public func MergedAssistantTurnsRebuildWithoutMessageBoundThinking(cache bool, signedFirst bool) {
        let thinking = "{\"type\":\"thinking\",\"thinking\":\"analysis\",\"signature\":\"sig\"}," +
            "{\"type\":\"redacted_thinking\",\"data\":\"redacted\"}"
        let visible = "{\"type\":\"text\",\"text\":\"read next  \"}"
        let call = "{\"type\":\"tool_use\",\"id\":\"call_read\",\"name\":\"read\",\"input\":{}}"
        let signed = "{\"role\":\"assistant\",\"content\":\"read next  \"," +
            "\"reasoningBlocks\":{\"provider\":\"anthropic-messages\",\"blocks\":[$thinking]," +
            "\"orderedBlocks\":[$thinking,$visible,$call]},\"tool_calls\":[{\"type\":\"function\"," +
            "\"id\":\"call_read\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}"
        let plain = "{\"role\":\"assistant\",\"content\":\"plain reply\"}"
        let result = "{\"role\":\"tool\",\"tool_call_id\":\"call_read\",\"content\":\"ok\"}"
        let history = if signedFirst { "$signed,$plain,$result" } else { "$plain,$signed,$result" }
        let turns = Convert(history, cache: cache).GetProperty("messages")
        Assert.Equal(2, turns.GetArrayLength())
        let text = "{\"type\":\"text\",\"text\":\"plain reply\"}"
        let rebuilt = "{\"type\":\"text\",\"text\":\"read next\"},$call"
        let expected = if signedFirst { "[$rebuilt,$text]" } else { "[$text,$rebuilt]" }
        Assert.Equal(expected, turns[0].GetProperty("content").GetRawText())
        Assert.Equal("call_read", turns[1].GetProperty("content")[0].GetProperty("tool_use_id").GetString())
    }

    @Theory
    @InlineData("null")
    @InlineData("\"\"")
    @InlineData("[{\"type\":\"text\",\"text\":\"\"}]")
    public func ToolOnlyReplayPreservesHostedBlocksWithEmptyOrNullText(content string) {
        let thinking = "{ \"type\":\"thinking\", \"thinking\":\"\\u0061\", \"signature\":\"s\\/\" }"
        let server = "{ \"type\":\"server_tool_use\", \"id\":\"srv_1\", \"name\":\"web_search\", \"input\":{} }"
        let call = "{ \"type\":\"tool_use\", \"id\":\"call_read\", \"name\":\"read\", \"input\":{} }"
        let ordered = "$thinking,$server,$call"
        let message = "{\"role\":\"assistant\",\"content\":$content,\"reasoningBlocks\":{\"provider\":\"anthropic-messages\"," +
            "\"blocks\":[$thinking],\"orderedBlocks\":[$ordered]},\"tool_calls\":[{\"type\":\"function\"," +
            "\"id\":\"call_read\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}"
        let body = Convert(message)
        let bytes = ProviderRequestJson.Serialize(body, stream: true, modelVisible: true, messagesWire: true)
        let turn = Assert.Single(JsonElement.Parse(bytes).GetProperty("messages").EnumerateArray())
        Assert.Equal("[$ordered]", turn.GetProperty("content").GetRawText())
    }

    @Fact
    public func ExternalParametersKeepTheirWireKeyOrder() {
        let schema = "{\"required\":[\"z\"],\"properties\":{\"z\":{\"description\":\"first\",\"type\":\"string\"}," +
            "\"a\":{\"type\":\"integer\"}},\"type\":\"object\",\"additionalProperties\":false}"
        let definitions = ExternalToolDefinitions.Read(JsonElement.Parse("{\"tools\":[{\"name\":\"ordered\"," +
            "\"description\":\"Ordered schema\",\"parameters\":$schema}]}"))
        let tools = SessionToolSurface(definitions.Tools, System.Collections.Immutable.ImmutableArray[string].Empty).Definitions()
        let request = Convert("", extra: ",\"tools\":$tools")
        let json = JsonElement.Parse(ProviderRequestJson.Serialize(request, stream: true, modelVisible: true, messagesWire: true))
        let sent = Assert.Single(json.GetProperty("tools").EnumerateArray())
        Assert.Equal(schema, sent.GetProperty("input_schema").GetRawText())
    }

    private func Convert(messages string, supports string = "{}", cache bool = false,
                         pdfAllowed bool = true, extra string = "") JsonElement {
        let source = JsonElement.Parse("{\"model\":\"fixture\",\"messages\":[$messages]$extra}")
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic,
            declaredCapabilities: JsonElement.Parse(supports)).Capabilities
        let documentTypes = HashSet[string]()
        if pdfAllowed { let _ = documentTypes.Add("application/pdf") }
        return AnthropicRequest.Convert(source, ProviderWireOptions(42.0, nil, caps,
            ToolResultDocumentTypes: documentTypes, AnthropicCacheControl: cache))
    }

    private func AssertJson(expected string, actual JsonElement) {
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(expected), actual), actual.GetRawText())
    }
}
