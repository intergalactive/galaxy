package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Network
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class AnthropicStreamTests {
    private const OpaqueToolMember string = "\"\\uD800\": \"\\uD800\""
    private const NativeToolMembers string = "\"type\": \"tool_use\", \"\\u0069d\" : \"old id\", " +
        "\"name\": \"read\", \"input\": { \"id\": \"old id\" }"

    @Fact
    public func ReducesNamedTextEvents() {
        let (chunks, result) = Read("text")
        Assert.Equal(4, chunks.Count)
        Assert.True(chunks[0].MessageStart)
        Assert.False(chunks[0].TokenEvent)
        Assert.True(chunks[1].TokenEvent)
        Assert.False(chunks[1].CarriesOutput)
        Assert.Equal("Hello", chunks[2].Content)
        Assert.Equal(" world!", chunks[3].Content)
        Assert.Equal(7L, chunks[3].Size)
        let completion = result.Completion
        Assert.Equal("msg_text", completion.Id)
        Assert.Equal("Hello world!", Assert.IsType[TextContent](completion.Choices[0].Message.Content).Value)
        Assert.Equal(ProviderReportedUsage(11L, 4L), completion.ProviderReportedUsage)
        let wire = result.WireResponse
        Assert.Equal("replacement", wire.GetProperty("input_transformations")[0].GetProperty("type").GetString())
        Assert.Equal(JsonValueKind.Null, wire.GetProperty("stop_sequence").ValueKind)
        Assert.Equal("other", wire.GetProperty("stop_details").GetProperty("type").GetString())
        Assert.False(wire.TryGetProperty("galaxy_salvaged_tool_input_ids", out let _))
    }

    @Fact
    public func StreamsThinkingAndToolsAndNormalizesUsage() {
        let (chunks, result) = Read("thinking-tool")
        Assert.Equal(6, chunks.Count)
        Assert.Equal("Check it.", chunks[1].ReasoningContent)
        Assert.Equal(StreamOutput.Reasoning, chunks[1].Output)
        Assert.True(chunks[2].TokenEvent)
        Assert.False(chunks[2].CarriesOutput)
        Assert.Equal(ToolCallDelta("call_read", "{\"path\":", "read", "function"), Assert.Single(chunks[3].ToolCallDeltas))
        Assert.Equal(12L, chunks[3].Size)
        Assert.Equal("\"test\"}", Assert.Single(chunks[4].ToolCallDeltas).InputDelta)
        Assert.Equal(7L, chunks[4].Size)
        Assert.Equal("Next", chunks[5].Content)
        let completion = result.Completion
        let choice = completion.Choices[0]
        Assert.Equal("tool_calls", choice.FinishReason)
        Assert.Equal("Check it.", choice.Message.ReasoningText)
        let envelope = choice.Message.ReasoningBlocks!!
        Assert.Equal("anthropic-messages", envelope.Provider)
        Assert.Equal("exact-sig", Assert.Single(envelope.Blocks).GetProperty("signature").GetString())
        Assert.Equal("call_read", envelope.OrderedBlocks!![1].GetProperty("id").GetString())
        Assert.Equal("test", envelope.OrderedBlocks!![3].GetProperty("input").GetProperty("query").GetString())
        Assert.Equal("srv_search", envelope.OrderedBlocks!![4].GetProperty("tool_use_id").GetString())
        Assert.Equal("{\"path\":\"test\"}", Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input).Arguments)
        Assert.Equal(ProviderReportedUsage(4L, 10L, 3L, 2L, 6L), completion.ProviderReportedUsage)
        let usage = completion.Usage.Value
        Assert.Equal(9L, usage.GetProperty("prompt_tokens").GetInt64())
        Assert.Equal(10L, usage.GetProperty("completion_tokens").GetInt64())
        let details = usage.GetProperty("prompt_tokens_details")
        Assert.Equal(3L, details.GetProperty("cached_tokens").GetInt64())
        Assert.Equal(2L, details.GetProperty("cache_creation_tokens").GetInt64())
        Assert.Equal("5m", details.GetProperty("cache_creation_ttl").GetString())
        Assert.Equal(6L, usage.GetProperty("completion_tokens_details").GetProperty("reasoning_tokens").GetInt64())
        let providerUsage = result.WireResponse.GetProperty("usage")
        Assert.Equal(1, providerUsage.GetProperty("server_tool_use").GetProperty("web_search_requests").GetInt32())
        Assert.False(providerUsage.TryGetProperty("iterations", out let _))
    }

    @Fact
    public async func RebuiltAssistantMessageReplaysRecordedThinkingOnLaterRequests() Task {
        let (_, result) = Read("thinking-tool")
        let key = RegistryKey.Issue("anthropic")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let assistant = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(result, "assistant", nil, nil),
            CancellationToken.None)
        let tool = await core.EmitAsync(key.Id, EventEmission("tool.execution_complete", JsonElement.Parse(
            "{\"toolCallId\":\"call_read\",\"success\":true,\"result\":{\"content\":\"ok\"}}")), CancellationToken.None)
        let history = Replay([]RecordedSessionEvent{assistant, tool})
        let canonical = JsonElement.Parse("{\"messages\":" + Chat(history).GetRawText() + "}")
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let options = ProviderWireOptions(100.0, nil, caps)
        let recorded = result.WireResponse.GetProperty("content")[0].GetRawText()
        for _ in 0 ... 2 {
            let wire = AnthropicRequest.Convert(canonical, options)
            let body = JsonElement.Parse(ProviderRequestJson.Serialize(wire, stream: true, modelVisible: true, messagesWire: true))
            let turns = body.GetProperty("messages")
            let blocks = turns[0].GetProperty("content")
            Assert.Equal(recorded, blocks[0].GetRawText())
            Assert.Equal("call_read", blocks[2].GetProperty("id").GetString())
            Assert.Equal("call_read", turns[1].GetProperty("content")[0].GetProperty("tool_use_id").GetString())
        }
        let invalidated = ConversationReducer.Apply(history, SessionEventEnvelope{
            Type: "session.model_change", Data: JsonElement.Parse("{\"newModel\":\"next\",\"reasoningInvalidated\":true}")
        })
        let switched = AnthropicRequest.Convert(JsonElement.Parse("{\"messages\":" + Chat(invalidated).GetRawText() + "}"), options)
        Assert.Equal("text", switched.GetProperty("messages")[0].GetProperty("content")[0].GetProperty("type").GetString())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SplitSignedResponseReplaysAsOneAssistantBeforeToolResult(plainPrefix bool) Task {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let signed = "{\"type\":\"thinking\",\"thinking\":\"first thought\",\"signature\":\"first sig\"}"
        let second = "{\"type\":\"thinking\",\"thinking\":\"second thought\",\"signature\":\"second sig\"}"
        let before = "{\"type\":\"text\",\"text\":\"before the tool\"}"
        let blocks = if plainPrefix { []string{"{\"type\":\"text\",\"text\":\"prefix \"}",
            "{\"type\":\"text\",\"text\":\"suffix  \"}", signed, before, second} }
            else { []string{signed, before, second} }
        for i in 0 ... blocks.Length {
            let _ = Event(reducer, "content_block_start", "{\"index\":$i,\"content_block\":${blocks[i]}}")
            let _ = Event(reducer, "content_block_stop", "{\"index\":$i}")
        }
        AddToolBlock(reducer, blocks.Length, "read-id", ",\"name\":\"read\"", "{}", true)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"tool_use\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let response = reducer.Finish()
        let key = RegistryKey.Issue("split-anthropic")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let events = AnthropicResponse.AssistantEvents(response, response, "0", nil, "same-provider-call")
        Assert.Equal(if plainPrefix { 3 } else { 2 }, events.Count)
        let records = List[RecordedSessionEvent]()
        for emission in events { records.Add(await core.EmitAsync(key.Id, emission, CancellationToken.None)) }
        records.Add(await core.EmitAsync(key.Id, EventEmission("tool.execution_complete", JsonElement.Parse(
            "{\"toolCallId\":\"read-id\",\"success\":true,\"result\":{\"content\":\"ok\"}}")), CancellationToken.None))
        let history = Replay(records.ToArray())
        let canonical = JsonElement.Parse("{\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024},\"messages\":" +
            Chat(history).GetRawText() + "}")
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let options = ProviderWireOptions(4096.0, nil, caps, AnthropicGeneration: true, AnthropicCacheControl: false)
        let validation = AnthropicRequest.PrepareHistoryValidation(canonical, options)
        Assert.NotNull(validation)
        let wire = AnthropicRequest.Convert(canonical, options)
        let turns = wire.GetProperty("messages")
        Assert.Equal(2, turns.GetArrayLength())
        Assert.True(JsonElement.DeepEquals(response.WireResponse.GetProperty("content"), turns[0].GetProperty("content")))
        Assert.Equal("read-id", turns[1].GetProperty("content")[0].GetProperty("tool_use_id").GetString())
    }

    @Fact
    public async func HistoryRepairDoesNotSplitProviderCallWhenSignatureFollowsFirstTool() Task {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "early", ",\"name\":\"read\"", "{}", true)
        let _ = Event(reducer, "content_block_start",
            "{\"index\":1,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"later\",\"signature\":\"signed\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":1}")
        let _ = Event(reducer, "content_block_start",
            "{\"index\":2,\"content_block\":{\"type\":\"text\",\"text\":\"done\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":2}")
        AddToolBlock(reducer, 3, "late", ",\"name\":\"read\"", "{}", true)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"tool_use\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let response = reducer.Finish()
        let key = RegistryKey.Issue("early-result")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let records = List[RecordedSessionEvent]()
        for emission in AnthropicResponse.AssistantEvents(response, response, "0", nil, "same-provider-call") {
            records.Add(await core.EmitAsync(key.Id, emission, CancellationToken.None))
        }
        for id in []string{"early", "late"} {
            records.Add(await core.EmitAsync(key.Id, EventEmission("tool.execution_complete", JsonElement.Parse(
                "{\"toolCallId\":\"$id\",\"success\":true,\"result\":{\"content\":\"ok\"}}")), CancellationToken.None))
        }
        let body = JsonElement.Parse("{\"messages\":" + Chat(Replay(records.ToArray())).GetRawText() + "}")
        let canonical = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Anthropic, ProviderType.Anthropic, "fixture", false))
        let history = canonical.GetProperty("messages")
        Assert.Equal(4, history.GetArrayLength())
        Assert.Equal(MessageRole.Tool, history[1].GetProperty("role").GetString())
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let options = ProviderWireOptions(4096.0, nil, caps, AnthropicGeneration: true, AnthropicCacheControl: false)
        let turns = AnthropicRequest.Convert(canonical, options).GetProperty("messages")
        Assert.Equal(2, turns.GetArrayLength())
        Assert.True(JsonElement.DeepEquals(response.WireResponse.GetProperty("content"), turns[0].GetProperty("content")))
        let toolResults = turns[1].GetProperty("content")
        Assert.Equal("early", toolResults[0].GetProperty("tool_use_id").GetString())
        Assert.Equal("late", toolResults[1].GetProperty("tool_use_id").GetString())
    }

    @Fact
    public async func OfferedStructuredToolRejectsStringParameterAndReplaysDiagnostic() Task {
        let reducer = AnthropicStreamReducer("stream", offeredTools: JsonElement.Parse(
            "[{\"name\":\"read\",\"input_schema\":{\"type\":\"object\",\"properties\":{\"filter\":{\"type\":\"object\"}}}}]"))
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "read-id", ",\"name\":\"read\"", "{\"filter\":\"{}\"}", true)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"tool_use\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Empty(result.RunnableTools)
        let diagnostic = Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value
        Assert.Contains("filter", diagnostic)
        let key = RegistryKey.Issue("structured-tool")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let recorded = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(result, "assistant", nil, nil), CancellationToken.None)
        Assert.Equal(diagnostic, Assert.Single(Replay([]RecordedSessionEvent{recorded}).ChatMessages[0].ToolCalls!!).PrecomputedFailure)
    }

    @Fact
    public async func TokenLimitedArgumentRepairTakesPrecedenceOverOfferedSchema() Task {
        let reducer = AnthropicStreamReducer("stream", offeredTools: JsonElement.Parse(
            "[{\"name\":\"read\",\"input_schema\":{\"type\":\"object\",\"properties\":{\"filter\":{\"type\":\"object\"}}}}]"))
        let _ = Start(reducer)
        let raw = "{\"filter\":\"{}\""
        AddToolBlock(reducer, 0, "read-id", ",\"name\":\"read\"", raw, true)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Empty(result.RunnableTools)
        let diagnostic = InterfaceStrings.Format(StringKeys.S18_021, []StringSlot{StringSlot("tool name", "read")})
        Assert.Equal(diagnostic, Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value)
        let key = RegistryKey.Issue("truncated-structured-tool")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let recorded = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(result, "assistant", nil, nil), CancellationToken.None)
        let metadata = recorded.Snapshot().Data.GetProperty("toolRequestMetadata")[0]
        Assert.True(metadata.GetProperty("argumentsTruncated").GetBoolean())
        Assert.Equal(raw, metadata.GetProperty("rawArguments").GetString())
        Assert.False(metadata.TryGetProperty("argumentError", out _))
        Assert.Equal(diagnostic, Assert.Single(Replay([]RecordedSessionEvent{recorded}).ChatMessages[0].ToolCalls!!).PrecomputedFailure)
    }

    @Fact
    public func CompleteLenientCallSurvivesSchemaCheckBesideTruncatedSibling() {
        let reducer = AnthropicStreamReducer("stream", offeredTools: JsonElement.Parse(
            "[{\"name\":\"bash\",\"input_schema\":{\"type\":\"object\",\"required\":[\"command\",\"description\"]," +
            "\"properties\":{\"command\":{\"type\":\"string\"},\"shellId\":{\"type\":\"string\"},\"description\":{\"type\":\"string\"}}}}]"),
            builtinToolNames: ImmutableHashSet.Create("bash"))
        let _ = Start(reducer)
        let raw = JsonSerializer.Serialize("{\"command\":\"echo \\uD800\",\"shellId\":1e1,\"description\":null}")
        AddToolBlock(reducer, 0, "complete", ",\"name\":\"bash\"", raw, true)
        AddToolBlock(reducer, 1, "truncated", ",\"name\":\"bash\"", "{\"shellId\":false,", false)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        let complete = Assert.Single(result.RunnableTools)
        Assert.Equal("complete", complete.Id)
        let args = JsonElement.Parse(Assert.IsType[FunctionInput](complete.Input).Arguments)
        Assert.Equal("echo �", args.GetProperty("command").GetString())
        let failure = Assert.Single(result.ToolFailures)
        Assert.Equal("truncated", failure.ToolCallId)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S18_021, []StringSlot{StringSlot("tool name", "bash")}),
            Assert.IsType[TextContent](failure.Content).Value)
    }

    @Theory
    @InlineData(true, "{\"path\":\"file\",\"view_range[0]\":1}", true)
    @InlineData(true, "{\"path\":\"file\",\"view_range[0]\":1,\"view_range[1]\":2}", true)
    @InlineData(false, "{\"path\":\"file\",\"view_range[0]\":1,\"view_range[1]\":2}", false)
    public func StrictViewSchemaDefersFlattenedRangesOnlyForBuiltins(builtin bool, raw string, runnable bool) {
        let schema = JsonElement.Parse("[{\"name\":\"view\",\"input_schema\":{\"type\":\"object\",\"additionalProperties\":false," +
            "\"required\":[\"path\"],\"properties\":{\"path\":{\"type\":\"string\"}," +
            "\"view_range\":{\"type\":\"array\",\"items\":{\"type\":\"integer\"}}}}}]")
        let reducer = AnthropicStreamReducer("stream", offeredTools: schema,
            builtinToolNames: if builtin { ImmutableHashSet.Create("view") } else { ImmutableHashSet[string].Empty })
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "view-id", ",\"name\":\"view\"", raw, true)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"tool_use\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        if runnable {
            Assert.Equal(raw, Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input).Arguments)
            Assert.Empty(result.ToolFailures)
        } else {
            Assert.Empty(result.RunnableTools)
            let diagnostic = Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value
            Assert.StartsWith("Unable to parse tool parameter JSON from model.", diagnostic)
            Assert.EndsWith(raw, diagnostic)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func PublicDeltasRedactFragmentedSecretsAndPreserveProgressChannel(display bool) Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        using let secret = filter.Register("registered-fragment-value")
        using let core = SessionEventCore(RegistryKey.Issue("stream-redaction"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true, redaction: filter)
        using let writer = core.AdmitRun()!!
        let streaming = AttemptStreaming(writer, RunStreamProgress(), nil, nil)
        let records = List[RecordedSessionEvent]()
        using let listener = core.Listen(records.Add)
        let policy = AnthropicThinkingPolicy(AdaptiveThinking.Unsupported, false, display, nil, false, false)
        let reducer = AnthropicStreamReducer("stream", policy)
        let chunks = List[StreamingChunk]()
        chunks.AddRange(Start(reducer))
        chunks.AddRange(Event(reducer, "content_block_start",
            "{\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"registered-fragment-\",\"signature\":\"sig\"}}"))
        chunks.AddRange(Event(reducer, "content_block_delta",
            "{\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"value\"}}"))
        chunks.AddRange(Event(reducer, "content_block_stop", "{\"index\":0}"))
        chunks.AddRange(Event(reducer, "content_block_start",
            "{\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"registered-fragment-\"}}"))
        chunks.AddRange(Event(reducer, "content_block_delta",
            "{\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"value\"}}"))
        chunks.AddRange(Event(reducer, "content_block_stop", "{\"index\":1}"))
        chunks.AddRange(Event(reducer, "content_block_start",
            "{\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"read-id\",\"name\":\"read\",\"input\":{}}}"))
        chunks.AddRange(Event(reducer, "content_block_delta",
            "{\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"token\\\":\\\"registered-fragment-\"}}"))
        chunks.AddRange(Event(reducer, "content_block_delta",
            "{\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"value\\\"}\"}}"))
        for chunk in chunks { await streaming.PublishAsync(chunk) }
        await streaming.CompleteAsync()
        let text = System.Text.StringBuilder()
        let reasoning = System.Text.StringBuilder()
        let tool = System.Text.StringBuilder()
        for record in records {
            let data = record.Snapshot().Data
            Assert.DoesNotContain("registered-fragment-", data.GetRawText())
            switch record.Type {
                case "assistant.message_delta": { let _ = text.Append(data.GetProperty("deltaContent").GetString()) }
                case "assistant.reasoning_delta": { let _ = reasoning.Append(data.GetProperty("deltaContent").GetString()) }
                case "assistant.tool_call_delta": { let _ = tool.Append(data.GetProperty("inputDelta").GetString()) }
            }
        }
        let marker = RedactionFilter.Marker
        Assert.Equal(if display { marker + "\n\n" + marker } else { marker }, text.ToString())
        Assert.Equal(if display { "" } else { marker }, reasoning.ToString())
        Assert.Equal("{\"token\":\"$marker\"}", tool.ToString())
    }

    @Fact
    public async func VisibleSecretSpanningReasoningBoundaryKeepsDeltaMessageIds() Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        using let secret = filter.Register("registered-fragment-value")
        using let core = SessionEventCore(RegistryKey.Issue("stream-boundary"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true, redaction: filter)
        using let writer = core.AdmitRun()!!
        let streaming = AttemptStreaming(writer, RunStreamProgress(), nil, nil)
        let reducer = AnthropicStreamReducer("stream")
        let chunks = List[StreamingChunk]()
        chunks.AddRange(Start(reducer))
        let blocks = []string{
            "{\"type\":\"text\",\"text\":\"before registered-fragment-\"}",
            "{\"type\":\"thinking\",\"thinking\":\"private thought\",\"signature\":\"sig\"}",
            "{\"type\":\"text\",\"text\":\"value after\"}"
        }
        for index in 0 ... blocks.Length {
            chunks.AddRange(Event(reducer, "content_block_start", "{\"index\":$index,\"content_block\":${blocks[index]}}"))
            chunks.AddRange(Event(reducer, "content_block_stop", "{\"index\":$index}"))
        }
        let live = List[SessionEventEnvelope]()
        using let listener = core.Listen(record -> {
            if record.Type == "assistant.message_delta" { live.Add(record.Snapshot()) }
        })
        for chunk in chunks { await streaming.PublishAsync(chunk) }
        await streaming.CompleteAsync()
        let first = System.Text.StringBuilder()
        let second = System.Text.StringBuilder()
        Assert.NotEqual(streaming.MessageId(0), streaming.MessageId(1))
        for delta in live {
            let buffer = if delta.Data.GetProperty("messageId").GetString() == streaming.MessageId(0) { first } else {
                Assert.Equal(streaming.MessageId(1), delta.Data.GetProperty("messageId").GetString())
                second
            }
            let _ = buffer.Append(delta.Data.GetProperty("deltaContent").GetString())
        }
        Assert.Equal("before " + RedactionFilter.Marker, first.ToString())
        Assert.Equal(" after", second.ToString())
    }

    @Fact
    public func AppendsCitationsWithoutExtraChunks() {
        let (chunks, result) = Read("citations")
        Assert.Equal(3, chunks.Count)
        Assert.Equal("A and B", chunks[2].Content)
        let message = result.Completion.Choices[0].Message
        let block = Assert.Single(message.ReasoningBlocks!!.OrderedBlocks!!)
        Assert.Equal("A and B", Assert.IsType[TextContent](message.Content).Value)
        Assert.Equal("A", block.GetProperty("citations")[0].GetProperty("cited_text").GetString())
        Assert.Equal("B", block.GetProperty("citations")[1].GetProperty("cited_text").GetString())
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func InterruptedProgressNeverDisplaysAndReplaysByteForByte(updates bool) {
        let (chunks, result) = Read("interruption", ProgressPolicy(updates))
        for chunk in chunks {
            Assert.Null(chunk.Content)
            Assert.Null(chunk.ReasoningContent)
        }
        Assert.Empty(result.RunnableTools)
        let failure = Assert.Single(result.ToolFailures)
        Assert.Equal("call_read", failure.ToolCallId)
        let expected = "The output-token budget ran out while generating the arguments for 'read', so the incomplete arguments were discarded. " +
            "**The tool call did not run, and nothing changed.** " +
            "Do not repeat the identical call, because it would be cut off again. " +
            "Instead, break the work into several smaller calls, for example by writing an initial portion and adding the remainder through later edits."
        Assert.Equal(expected, InterfaceStrings.Format("S18-021", []StringSlot{StringSlot("tool name", "read")}))
        Assert.Equal(expected, Assert.IsType[TextContent](failure.Content).Value)
        let wire = result.WireResponse
        Assert.Equal("call_read", wire.GetProperty("galaxy_salvaged_tool_input_ids")[0].GetString())
        let original = wire.GetProperty("content")[1]
        Assert.Equal(AnthropicThinkingPolicy.InterruptionSentinel, original.GetProperty("thinking").GetString())
        Assert.Equal("\"This p\\u0061rt of the response was interrupted before it finished.\"", original.GetProperty("thinking").GetRawText())
        Assert.Equal("\"sig\\/+\"", original.GetProperty("signature").GetRawText())
        let canonical = Render(writer -> result.Completion.Write(writer))
        let assistant = CanonicalMessageJson.Read(canonical.GetProperty("choices")[0].GetProperty("message"))
        let next = Render(writer -> {
            writer.WriteStartObject()
            writer.WriteStartArray("messages")
            writer.WriteStartObject()
            writer.WriteString("role", "assistant")
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, assistant))
            writer.WriteEndObject()
            writer.WriteEndArray()
            writer.WriteEndObject()
        })
        let sent = JsonElement.Parse(ProviderRequestJson.Serialize(next, true))
        Assert.Equal(original.GetRawText(), sent.GetProperty("messages")[0].GetProperty("content")[1].GetRawText())
        Assert.Equal("{}", sent.GetProperty("messages")[0].GetProperty("content")[0].GetProperty("input").GetRawText())
        Assert.False(result.Completion.Usage.Value.TryGetProperty("prompt_tokens", out let _))
    }

    @Theory
    @InlineData("thinking", "", false, "max_tokens", false)
    @InlineData("thinking", " ", true, "max_tokens", true)
    @InlineData("text", "", true, "max_tokens", true)
    @InlineData("thinking", "", false, "end_turn", false)
    @InlineData("thinking", "", true, "end_turn", false)
    @InlineData("thinking", "", false, "tool_use", false)
    @InlineData("thinking", "", true, "tool_use", false)
    @InlineData("thinking", " ", true, "tool_use", true)
    public func OnlyExactThinkingInterruptionIsSkipped(kind string, suffix string, closeTool bool, stop string, runnable bool) {
        let reducer = AnthropicStreamReducer("stream", ProgressPolicy())
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}}")
        let _ = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"test\\\",\"}}")
        if closeTool { let _ = Event(reducer, "content_block_stop", "{\"index\":0}") }
        let text = AnthropicThinkingPolicy.InterruptionSentinel + suffix
        let _ = Event(reducer, "content_block_start", "{\"index\":1,\"content_block\":{\"type\":\"" + kind +
            "\",\"" + kind + "\":\"" + text + "\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":1}")
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"" + stop + "\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        if runnable {
            Assert.Single(result.RunnableTools)
            Assert.Empty(result.ToolFailures)
        } else {
            Assert.Empty(result.RunnableTools)
            if stop == "max_tokens" {
                Assert.Contains("The tool call did not run", Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value)
            } else {
                Assert.Empty(result.ToolFailures)
                let raw = result.WireResponse.GetProperty("content")
                let assistant = result.Completion.Choices[0].Message
                let replay = Render(writer -> {
                    writer.WriteStartObject()
                    Assert.True(AnthropicResponse.TryWriteReplayContent(writer, assistant))
                    writer.WriteEndObject()
                }).GetProperty("content")
                Assert.Equal("test", raw[0].GetProperty("input").GetProperty("path").GetString())
                Assert.Equal(raw.GetRawText(), replay.GetRawText())
            }
        }
    }

    @Theory
    @InlineData("max_tokens", nil, true)
    @InlineData("end_turn", nil, true)
    @InlineData("tool_use", nil, true)
    @InlineData("max_tokens", "{\"path\":\"test\",}", true)
    @InlineData("end_turn", "{\"path\":\"test\",}", true)
    @InlineData("tool_use", "{\"path\":\"test\",}", true)
    @InlineData("max_tokens", "{\"path\":\"test\"}", false)
    public func InterruptionBlocksOnlyAnIncompleteTerminalCall(stop string, arguments string?, incomplete bool) {
        let result = InterruptedCall(stop, arguments)
        if incomplete { Assert.Empty(result.RunnableTools) }
        else { Assert.Single(result.RunnableTools) }
        if stop == "max_tokens" && incomplete {
            let expected = InterfaceStrings.Format(StringKeys.S18_021, []StringSlot{StringSlot("tool name", "read")})
            Assert.Equal(expected, Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value)
            Assert.True(Assert.Single(result.ToolMetadata).ArgumentsTruncated)
        } else {
            Assert.Empty(result.ToolFailures)
            Assert.False(Assert.Single(result.ToolMetadata).ArgumentsTruncated)
        }
        Assert.Equal(incomplete && stop != "max_tokens", Assert.Single(result.ToolChecks).Call.ExecutionSuppressed)
    }

    @Fact
    public async func SuppressedCallDoesNotReceiveADurableResultForAReusedId() Task {
        let key = RegistryKey.Issue("anthropic")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let interrupted = InterruptedCall("tool_use", "{\"path\":\"test\",}")
        let first = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(interrupted, "interrupted", nil, nil),
            CancellationToken.None)
        let metadata = first.Snapshot().Data.GetProperty("toolRequestMetadata")[0]
        Assert.True(metadata.GetProperty("executionSuppressed").GetBoolean())
        Assert.False(metadata.TryGetProperty("argumentsTruncated", out _))
        Assert.Empty(core.ReadConversation().PendingToolCalls)

        let premature = EventEmission("tool.execution_complete", JsonElement.Parse(
            "{\"toolCallId\":\"read\",\"success\":true,\"result\":{\"content\":\"no runnable call yet\"}}"))
        let ignored = await core.EmitAsync(key.Id, premature, CancellationToken.None)
        Assert.Single(core.ReadConversation().ChatMessages)
        let valid = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"read\",\"name\":\"later\",\"input\":{}}", "{}")
        let next = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(valid, "later", nil, nil), CancellationToken.None)
        let completion = EventEmission("tool.execution_complete", JsonElement.Parse(
            "{\"toolCallId\":\"read\",\"success\":true,\"result\":{\"content\":\"later result\"}}"))
        let recorded = await core.EmitAsync(key.Id, completion, CancellationToken.None)
        let live = core.ReadConversation()
        let replay = Replay([]RecordedSessionEvent{first, ignored, next, recorded})
        Assert.True(JsonElement.DeepEquals(Chat(live), Chat(replay)))
        Assert.Empty(replay.PendingToolCalls)
        Assert.Equal(3, replay.ChatMessages.Count)
        Assert.True(Assert.Single(replay.ChatMessages[0].ToolCalls!!).ExecutionSuppressed)
        Assert.Equal("later", replay.ChatMessages[2].PairedCall!!.Input.Name)
        Assert.Equal("later result", Assert.IsType[TextContent](replay.ChatMessages[2].Content).Value)

        let unbound = replay.ChatMessages[2] with { PairedCall = nil }
        let repaired = ModelConversation.RepairToolPairs(replay.ChatMessages.SetItem(2, unbound)).Messages
        Assert.True(repaired[1].Synthetic)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S18_019), Assert.IsType[TextContent](repaired[1].Content).Value)
        Assert.Equal("later result", Assert.IsType[TextContent](repaired[3].Content).Value)
    }

    @Fact
    public func CompleteToolCallWithoutInterruptionIsRunnable() {
        let result = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}",
            "{\"path\":\"test\"}")
        Assert.Equal("t", Assert.Single(result.RunnableTools).Id)
        Assert.Empty(result.ToolFailures)
    }

    @Fact
    public func ReplaysRawThinkingFragmentsAcrossSplitSurrogates() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\\u0061\\/\"}}")
        let first = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"\\uD83D\"}}")
        Assert.Null(Assert.Single(first).ReasoningContent)
        let second = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"\\uDE00\"}}")
        Assert.Equal("😀", Assert.Single(second).ReasoningContent)
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_stop", "{}")
        let assistant = reducer.Finish().Completion.Choices[0].Message
        Assert.Equal("a/😀", assistant.ReasoningText)
        let replay = Render(writer -> {
            writer.WriteStartObject()
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, assistant))
            writer.WriteEndObject()
        })
        Assert.Equal("\"\\u0061\\/\\uD83D\\uDE00\"", replay.GetProperty("content")[0].GetProperty("thinking").GetRawText())
    }

    @Fact
    public func RemapsRepeatedCanonicalToolIdsWithoutChangingRecordedBlocks() {
        let (_, first) = Read("interruption", ProgressPolicy())
        let assistant = first.Completion.Choices[0].Message
        let history = []CanonicalMessage{assistant, Assert.Single(first.ToolFailures), assistant, Assert.Single(first.ToolFailures)}
        let mapped = ToolCallIds.Remap(history, ClientKind.Anthropic)
        let original = assistant.ReasoningBlocks!!.OrderedBlocks!!
        Assert.Equal("call_read", mapped[0].ToolCalls!![0].Id)
        Assert.Equal("call_read", mapped[1].ToolCallId)
        let newId = Assert.Single(mapped[2].ToolCalls!!).Id
        Assert.NotEqual("call_read", newId)
        Assert.Equal(newId, mapped[3].ToolCallId)
        let replay = Render(writer -> {
            writer.WriteStartObject()
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, mapped[2]))
            writer.WriteEndObject()
        }).GetProperty("content")
        Assert.Equal(original[0].GetRawText(), replay[0].GetRawText())
        Assert.Equal(original[1].GetRawText(), replay[1].GetRawText())
        Assert.Equal("call_read", original[0].GetProperty("id").GetString())
    }

    @Fact
    public func RemappedToolIdsRebuildInsteadOfReusingRecordedBlocks() {
        let signed = "{ \"type\": \"thinking\", \"thinking\": \"\\u0061\\/\", \"signature\": \"\\u0073ig\" }"
        let nativeCall = "{ " + OpaqueToolMember + ", " + NativeToolMembers + " }"
        let envelope = "{ \"provider\": \"anthropic-messages\", \"\\uD800\": { \"id\": \"old id\" }, " +
            "\"blocks\": [" + signed + "], \"ordere\\u0064Blocks\" : [ " + signed + ",\n " + nativeCall + " ] }"
        let assistant = CanonicalMessageJson.Read(JsonElement.Parse(
            "{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[{\"id\":\"old id\",\"type\":\"function\"," +
            "\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"id\\\":\\\"old id\\\"}\"}}],\"reasoningBlocks\":" + envelope + "}"))
        let result = CanonicalMessageJson.Read(JsonElement.Parse("{\"role\":\"tool\",\"tool_call_id\":\"old id\",\"content\":\"ok\"}"))
        let mapped = ToolCallIds.Remap([]CanonicalMessage{assistant, result}, ClientKind.Anthropic)
        let saved = Render(writer -> {
            writer.WriteStartArray()
            for message in mapped { CanonicalMessageJson.Write(writer, message) }
            writer.WriteEndArray()
        })
        let restored = CanonicalMessageJson.Read(saved[0])
        let restoredResult = CanonicalMessageJson.Read(saved[1])
        let newId = Assert.Single(restored.ToolCalls!!).Id
        Assert.NotEqual("old id", newId)
        Assert.Equal(envelope, restored.ReasoningBlocks!!.Raw.Value.GetRawText())
        let request = Render(writer -> {
            writer.WriteStartObject()
            writer.WritePropertyName("messages")
            writer.WriteRawValue(saved.GetRawText(), skipInputValidation: true)
            writer.WriteEndObject()
        })
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let replay = AnthropicRequest.Convert(request, ProviderWireOptions(100.0, nil, caps, AnthropicGeneration: false))
            .GetProperty("messages")[0].GetProperty("content")
        Assert.Equal(newId, restoredResult.ToolCallId)
        Assert.Equal(signed, replay[0].GetRawText())
        Assert.Equal("{\"type\":\"tool_use\",\"id\":\"$newId\",\"name\":\"read\",\"input\":{\"id\":\"old id\"}}",
            replay[1].GetRawText())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func ReducesToolInputWithoutDecodingOpaqueBlockMembers(opaqueLast bool) {
        let nativeCall = if opaqueLast { NativeToolMembers + ", " + OpaqueToolMember }
            else { OpaqueToolMember + ", " + NativeToolMembers }
        let arguments = "{\"new\":true}"
        let result = FinishToolInput("{" + nativeCall + "}", arguments)
        Assert.Equal("old id", Assert.Single(result.RunnableTools).Id)
        Assert.Equal(ToolArgumentStatus.Ready, Assert.Single(result.ToolChecks).Status)
        let wire = result.WireResponse.GetProperty("content")[0]
        Assert.Equal(arguments, AnthropicResponse.Property(wire, "input")?.GetRawText())
        Assert.Contains(OpaqueToolMember, wire.GetRawText())
        Assert.Contains("\"\\u0069d\" : \"old id\"", wire.GetRawText())
        let replay = result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!![0]
        Assert.Equal(wire.GetRawText(), replay.GetRawText())
    }

    @Theory
    @InlineData(62)
    @InlineData(64)
    public async func WrapsDeepAcceptedToolArgumentsWithoutReducingTheirDepth(depth int32) Task {
        let registered = "registered-deep-tool-test-value"
        let arguments = "{\"nested\":" + String('[', depth - 1) + "\"$registered\"" + String(']', depth - 1) + "}"
        let result = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}", arguments)
        Assert.Empty(result.ToolFailures)
        Assert.Equal(ToolArgumentStatus.Ready, Assert.Single(result.ToolChecks).Status)
        Assert.Equal(arguments, Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input).Arguments)
        Assert.Equal(arguments, result.WireResponse.GetProperty("content")[0].GetProperty("input").GetRawText())

        let key = RegistryKey.Issue("anthropic")
        let clock = ManualTimeProvider()
        let redaction = RedactionFilter(clock)
        using let secret = redaction.Register(registered)
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: redaction)
        let recorded = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(result, "deep"), CancellationToken.None)
        Assert.DoesNotContain(registered, recorded.Snapshot().Data.GetRawText())
        let redacted = arguments.Replace(registered, RedactionFilter.Marker, StringComparison.Ordinal)
        let live = Assert.Single(core.ReadConversation().ChatMessages)
        let replayed = Assert.Single(Replay([]RecordedSessionEvent{recorded}).ChatMessages)
        for assistant in []CanonicalMessage{live, replayed} {
            let call = Assert.Single(assistant.ToolCalls!!)
            Assert.Equal(redacted, Assert.IsType[FunctionInput](call.Input).Arguments)
            let native = assistant.ReasoningBlocks!!.OrderedBlocks!![0]
            Assert.Equal(redacted, native.GetProperty("input").GetRawText())
        }
    }

    @Fact
    public func JoinsTextSurrogatesAcrossDeltas() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}")
        let high = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"\\uD83D\"}}")
        Assert.Null(Assert.Single(high).Content)
        let low = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"\\uDE00\"}}")
        Assert.Equal("😀", Assert.Single(low).Content)
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_stop", "{}")
        Assert.Equal("😀", Assert.IsType[TextContent](reducer.Finish().Completion.Choices[0].Message.Content).Value)
    }

    @Theory
    @InlineData("text")
    @InlineData("thinking")
    public func JoinsSurrogatesWithinInterleavedBlocks(kind string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let block = ",\"content_block\":{\"type\":\"" + kind + "\",\"" + kind + "\":\"\"}}"
        let delta = ",\"delta\":{\"type\":\"" + kind + "_delta\",\"" + kind + "\":\""
        let output = (chunk StreamingChunk) -> if kind == "text" { chunk.Content } else { chunk.ReasoningContent }
        let _ = Event(reducer, "content_block_start", "{\"index\":0" + block)
        let high = Assert.Single(Event(reducer, "content_block_delta", "{\"index\":0" + delta + "\\uD83D\"}}"))
        Assert.Null(output(high))
        let _ = Event(reducer, "content_block_start", "{\"index\":1" + block)
        let next = Assert.Single(Event(reducer, "content_block_delta", "{\"index\":1" + delta + "x\\uD83D\"}}"))
        Assert.Equal("x", output(next))
        let repair = Assert.Single(Event(reducer, "content_block_stop", "{\"index\":1}"))
        Assert.Equal("\uFFFD", output(repair))
        Assert.False(repair.TokenEvent)
        let low = Assert.Single(Event(reducer, "content_block_delta", "{\"index\":0" + delta + "\\uDE00\"}}"))
        Assert.Equal("😀", output(low))
        Assert.Empty(Event(reducer, "content_block_stop", "{\"index\":0}"))
        Assert.Empty(Event(reducer, "message_stop", "{}"))
    }

    @Fact
    public func JoinsTextSurrogateAcrossBlockStartAndDelta() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let initial = Assert.Single(Event(reducer, "content_block_start",
            "{\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"A\\uD83D\"}}"))
        Assert.Equal("A", initial.Content)
        let delta = Assert.Single(Event(reducer, "content_block_delta",
            "{\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"\\uDE00B\"}}"))
        Assert.Equal("😀B", delta.Content)
        Assert.Empty(Event(reducer, "content_block_stop", "{\"index\":0}"))
        Assert.Empty(Event(reducer, "message_stop", "{}"))
        let result = reducer.Finish()
        Assert.Equal("A😀B", Assert.IsType[TextContent](result.Completion.Choices[0].Message.Content).Value)
        Assert.Equal("A😀B", result.WireResponse.GetProperty("content")[0].GetProperty("text").GetString())
    }

    @Theory
    @InlineData("tool_use")
    @InlineData("server_tool_use")
    public func JoinsToolInputSurrogatesAcrossDeltas(kind string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"" + kind +
            "\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}}")
        let high = Event(reducer, "content_block_delta",
            "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"\\uD83D\"}}")
        let low = Event(reducer, "content_block_delta",
            "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\uDE00\\\"}\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Empty(result.ToolFailures)
        Assert.Null(result.Completion.Choices[0].Message.Content)
        Assert.Equal("😀", result.WireResponse.GetProperty("content")[0].GetProperty("input").GetProperty("path").GetString())
        if kind == "tool_use" {
            let prefix = Assert.Single(Assert.Single(high).ToolCallDeltas).InputDelta
            let rest = Assert.Single(Assert.Single(low).ToolCallDeltas).InputDelta
            Assert.Equal("{\"path\":\"😀\"}", prefix + rest)
            let input = Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input)
            Assert.Equal("😀", JsonElement.Parse(input.Arguments).GetProperty("path").GetString())
        } else {
            Assert.Empty(high)
            Assert.Empty(low)
            Assert.Empty(result.RunnableTools)
        }
    }

    @Fact
    public func ProgressIsSeparatedFromVisibleTextWhenEnabled() {
        let (chunks, _) = Read("thinking-tool", ProgressPolicy())
        Assert.Equal("Check it.", chunks[1].Content)
        Assert.Null(chunks[1].ReasoningContent)
        Assert.Equal("\n\nNext", chunks[5].Content)
    }

    @Theory
    @InlineData("{\"path\":\"test\",", true, "max_tokens", false, false)
    @InlineData("{\"path\":\"test\",", true, "max_tokens", true, true)
    @InlineData("{\"path\":\"test\",", true, "end_turn", false, true)
    @InlineData("{\"path\":\"test\"}", false, "max_tokens", false, false)
    @InlineData("{\"path\":\"test\"", false, "max_tokens", true, false)
    @InlineData("{\"path\":\"test\",", true, "model_context_window_exceeded", false, false)
    @InlineData("{\"path\":\"test\"", false, "model_context_window_exceeded", true, false)
    @InlineData("x", true, "end_turn", false, false)
    @InlineData("x", true, "max_tokens", false, false)
    public func OnlyRunnableCallsCanReachTheExecutor(raw string, closeBlock bool, stop string, laterText bool, runnable bool) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t\",\"name\":\"read\",\"input\":{}}}")
        let buffer = Render(writer -> {
            writer.WriteStartObject()
            writer.WriteNumber("index", 0)
            writer.WriteStartObject("delta")
            writer.WriteString("type", "input_json_delta")
            writer.WriteString("partial_json", raw)
            writer.WriteEndObject()
            writer.WriteEndObject()
        })
        let _ = Event(reducer, "content_block_delta", buffer.GetRawText())
        if closeBlock { let _ = Event(reducer, "content_block_stop", "{\"index\":0}") }
        if laterText {
            let _ = Event(reducer, "content_block_start", "{\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"later\"}}")
            let _ = Event(reducer, "content_block_stop", "{\"index\":1}")
        }
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"" + stop + "\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Equal(if stop == "end_turn" { "stop" } else { "length" }, result.Completion.Choices[0].FinishReason)
        if runnable {
            Assert.Equal("{\"path\":\"test\"}", Assert.IsType[FunctionInput](Assert.Single(result.RunnableTools).Input).Arguments)
            Assert.Empty(result.ToolFailures)
            Assert.Equal(!laterText, result.WireResponse.TryGetProperty("galaxy_salvaged_tool_input_ids", out let _))
            if laterText {
                let ordered = result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!!
                Assert.Equal("tool_use", ordered[0].GetProperty("type").GetString())
                Assert.Equal("later", ordered[1].GetProperty("text").GetString())
            }
        } else {
            Assert.Empty(result.RunnableTools)
            let failure = Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value
            if raw == "x" {
                let error = "'x' is an invalid start of a value. LineNumber: 0 | BytePositionInLine: 0."
                let expected = "Unable to parse tool parameter JSON from model. Please retry your request or adjust your prompt. Error: " +
                    error + ". JSON: x"
                Assert.Equal(expected, InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", error), StringSlot("raw json", raw)}))
                Assert.Equal(expected, failure)
                Assert.False(result.WireResponse.TryGetProperty("galaxy_salvaged_tool_input_ids", out _))
            } else {
                Assert.Contains("**The tool call did not run, and nothing changed.**", failure)
                Assert.Equal("t", result.WireResponse.GetProperty("galaxy_salvaged_tool_input_ids")[0].GetString())
                Assert.Equal("test", result.WireResponse.GetProperty("content")[0].GetProperty("input").GetProperty("path").GetString())
                Assert.Equal("{}", Assert.IsType[FunctionInput](result.Completion.Choices[0].Message.ToolCalls!![0].Input).Arguments)
            }
        }
    }

    @Theory
    @InlineData("", true, "{ \"path\": \"registered-test-value\" }")
    @InlineData("", false, "{ \"path\": \"registered-test-value\",")
    @InlineData(",\"name\":\"\"", false, "{ \"path\": \"registered-test-value\",")
    public async func MissingNamesBeforeTruncationSurviveDurableChunks(nameField string, closeBlock bool, original string) Task {
        let clock = ManualTimeProvider()
        let redaction = RedactionFilter(clock)
        using let secret = redaction.Register("registered-test-value")
        let key = RegistryKey.Issue("anthropic")
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: redaction)
        let prior = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"repeat\",\"name\":\"read\",\"input\":{}}", "{}")
        let first = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(prior, "message", 0L, 2L), CancellationToken.None)
        Assert.False(first.Snapshot().Data.TryGetProperty("toolRequestMetadata", out _))

        let reducer = AnthropicStreamReducer("stream", redaction: redaction)
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "repeat", nameField, original, closeBlock)
        AddToolBlock(reducer, 1, "other", ",\"name\":\"read\"", "{}", true)
        AddToolBlock(reducer, 2, "repeat", ",\"name\":\"write\"", "{\"path\":\"registered-test-value\",", false)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Equal("other", Assert.Single(result.RunnableTools).Id)
        let redacted = if closeBlock { "{\"path\":\"" + RedactionFilter.Marker + "\"}" }
            else { original.Replace("registered-test-value", RedactionFilter.Marker, StringComparison.Ordinal) }
        let missing = InterfaceStrings.Format(StringKeys.S18_020, []StringSlot{StringSlot("raw arguments", redacted)})
        let truncated = InterfaceStrings.Format(StringKeys.S18_021, []StringSlot{StringSlot("tool name", "write")})
        Assert.Equal(2, result.ToolFailures.Count)
        Assert.Equal(missing, Assert.IsType[TextContent](result.ToolFailures[0].Content).Value)
        Assert.Equal(truncated, Assert.IsType[TextContent](result.ToolFailures[1].Content).Value)
        Assert.Equal("invalid_tool_call", result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!![0].GetProperty("name").GetString())

        let second = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(result, "message", 1L, 2L), CancellationToken.None)
        let data = second.Snapshot().Data
        let request = data.GetProperty("toolRequests")[0]
        Assert.Equal("", request.GetProperty("name").GetString())
        Assert.Equal("{}", request.GetProperty("arguments").GetRawText())
        let metadata = data.GetProperty("toolRequestMetadata")
        Assert.Equal(3, metadata.GetArrayLength())
        Assert.Equal(redacted, metadata[0].GetProperty("rawArguments").GetString())
        Assert.False(metadata[0].TryGetProperty("argumentsTruncated", out _))
        Assert.Equal("{}", metadata[1].GetRawText())
        Assert.True(metadata[2].GetProperty("argumentsTruncated").GetBoolean())
        Assert.DoesNotContain("registered-test-value", data.GetRawText())
        let live = core.ReadConversation()
        let replay = Replay([]RecordedSessionEvent{first, second})
        Assert.True(JsonElement.DeepEquals(Chat(live), Chat(replay)))
        Assert.Null(Assert.Single(replay.ChatMessages[0].ToolCalls!!).PrecomputedFailure)
        Assert.Equal(missing, replay.ChatMessages[1].ToolCalls!![0].PrecomputedFailure)
        Assert.Null(replay.ChatMessages[1].ToolCalls!![1].PrecomputedFailure)
        Assert.Equal(truncated, replay.ChatMessages[1].ToolCalls!![2].PrecomputedFailure)
        Assert.Equal(missing, Assert.IsType[TextContent](replay.ChatMessages[2].Content).Value)
        Assert.Equal(truncated, Assert.IsType[TextContent](replay.ChatMessages[3].Content).Value)
    }

    @Fact
    public async func MissingNameDiagnosticSurvivesAnUnmatchedSurrogate() Task {
        let clock = ManualTimeProvider()
        let redaction = RedactionFilter(clock)
        using let secret = redaction.Register("registered-test-value")
        let reducer = AnthropicStreamReducer("stream", redaction: redaction)
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "missing", "", "{\"path\":\"registered-test-value", false)
        let _ = Event(reducer, "content_block_delta", "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\uD83D\"}}")
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Empty(result.RunnableTools)
        let diagnostic = "{\"path\":\"" + RedactionFilter.Marker + "\uFFFD"
        let expected = InterfaceStrings.Format(StringKeys.S18_020, []StringSlot{StringSlot("raw arguments", diagnostic)})
        Assert.Equal(expected, Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value)
        let key = RegistryKey.Issue("anthropic")
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: redaction)
        let emission = AnthropicResponse.AssistantEvent(result, "missing", nil, nil)
        let recorded = await core.EmitAsync(key.Id, emission, CancellationToken.None)
        let replay = Replay([]RecordedSessionEvent{recorded})
        Assert.Equal(expected, Assert.IsType[TextContent](replay.ChatMessages[1].Content).Value)
        Assert.Equal(expected, Assert.Single(replay.ChatMessages[0].ToolCalls!!).PrecomputedFailure)
    }

    @Theory
    @InlineData("[]", "[]", "Expected a JSON object")
    @InlineData("x registered-test-value", "x ******", "'x' is an invalid start of a value. LineNumber: 0 | ******: 0.")
    public async func InvalidNamedInputKeepsItsRedactedErrorAfterReplay(raw string, safeRaw string, detail string) Task {
        let clock = ManualTimeProvider()
        let redaction = RedactionFilter(clock)
        using let secret = redaction.Register("registered-test-value")
        using let parserSecret = redaction.Register("BytePositionInLine")
        let reducer = AnthropicStreamReducer("stream", redaction: redaction)
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "read", ",\"name\":\"read\"", raw, true)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Empty(result.RunnableTools)
        let expected = InterfaceStrings.Format("SX-013", []StringSlot{StringSlot("parse error", detail), StringSlot("raw json", safeRaw)})
        Assert.Equal(expected, Assert.IsType[TextContent](Assert.Single(result.ToolFailures).Content).Value)
        let key = RegistryKey.Issue("anthropic")
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: redaction)
        let emission = AnthropicResponse.AssistantEvent(result, "invalid", nil, nil)
        let recorded = await core.EmitAsync(key.Id, emission, CancellationToken.None)
        let metadata = recorded.Snapshot().Data.GetProperty("toolRequestMetadata")[0]
        Assert.False(metadata.TryGetProperty("argumentsTruncated", out _))
        Assert.Equal(safeRaw, metadata.GetProperty("rawArguments").GetString())
        Assert.Equal(detail, metadata.GetProperty("argumentError").GetString())
        let replay = Replay([]RecordedSessionEvent{recorded})
        Assert.True(JsonElement.DeepEquals(Chat(core.ReadConversation()), Chat(replay)))
        let call = Assert.Single(replay.ChatMessages[0].ToolCalls!!)
        Assert.Equal("{}", Assert.IsType[FunctionInput](call.Input).Arguments)
        Assert.Equal(expected, call.PrecomputedFailure)
        Assert.Equal(expected, Assert.IsType[TextContent](replay.ChatMessages[1].Content).Value)
    }

    @Theory
    @InlineData(nil)
    @InlineData("declined")
    public async func FilteredFallbackFollowsSignedThinkingInNativeReplay(refusal string?) Task {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let signed = "{ \"type\": \"thinking\", \"thinking\": \"\\u0061\\/\", \"signature\": \"\\u0073ig\" }"
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":" + signed + "}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let fields = if refusal == nil { "" } else { ",\"refusal\":\"$refusal\"" }
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"refusal\"$fields}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Equal(1, result.WireResponse.GetProperty("content").GetArrayLength())
        Assert.Equal(signed, result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!![0].GetRawText())
        let key = RegistryKey.Issue("anthropic")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let emission = AnthropicResponse.AssistantEvent(result, "filtered", nil, nil)
        let recorded = await core.EmitAsync(key.Id, emission, CancellationToken.None)
        let assistant = Assert.Single(Replay([]RecordedSessionEvent{recorded}).ChatMessages)
        let replay = Render(writer -> {
            writer.WriteStartObject()
            Assert.True(AnthropicResponse.TryWriteReplayContent(writer, assistant))
            writer.WriteEndObject()
        }).GetProperty("content")
        Assert.Equal(2, replay.GetArrayLength())
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(signed), replay[0]))
        Assert.Equal("text", replay[1].GetProperty("type").GetString())
        Assert.Equal(refusal ?? InterfaceStrings.Format(StringKeys.S18_057), replay[1].GetProperty("text").GetString())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func NativeReplayOmitsThinkingWhenEventRedactionChangesIt(redactThinking bool) Task {
        let registered = "registered-signed-thinking-test-value"
        let thinking = if redactThinking { registered } else { "unchanged thought" }
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start",
            "{\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"$thinking\",\"signature\":\"sig\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "content_block_start",
            "{\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"reply $registered\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":1}")
        let _ = Event(reducer, "message_stop", "{}")
        let key = RegistryKey.Issue("anthropic")
        let clock = ManualTimeProvider()
        let redaction = RedactionFilter(clock)
        using let secret = redaction.Register(registered)
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: redaction)
        let recorded = await core.EmitAsync(key.Id, AnthropicResponse.AssistantEvent(reducer.Finish(), "thinking"), CancellationToken.None)
        Assert.DoesNotContain(registered, recorded.Snapshot().Data.GetRawText())
        let reply = "reply " + RedactionFilter.Marker
        let live = Assert.Single(core.ReadConversation().ChatMessages)
        let replayed = Assert.Single(Replay([]RecordedSessionEvent{recorded}).ChatMessages)
        for assistant in []CanonicalMessage{live, replayed} {
            Assert.Equal(reply, Assert.IsType[TextContent](assistant.Content).Value)
            let request = Render(writer -> {
                writer.WriteStartObject()
                Assert.Equal(!redactThinking, AnthropicResponse.TryWriteReplayContent(writer, assistant))
                writer.WriteEndObject()
            })
            if redactThinking {
                Assert.Null(assistant.ReasoningBlocks)
                Assert.Equal(RedactionFilter.Marker, assistant.ReasoningText)
            } else {
                let content = request.GetProperty("content")
                Assert.Equal(thinking, content[0].GetProperty("thinking").GetString())
                Assert.Equal("sig", content[0].GetProperty("signature").GetString())
                Assert.Equal(reply, content[1].GetProperty("text").GetString())
            }
        }
    }

    @Theory
    @InlineData("refusal", nil, "", false, "The model returned no content because the response was blocked by content filtering.")
    @InlineData("refusal", "declined", "", false, "declined")
    @InlineData("refusal", "declined", "kept", false, "kept")
    @InlineData("refusal", "declined", "", true, "")
    @InlineData("end_turn", "declined", "", false, "")
    public async func DurableFilteringPreservesNormalizedText(stop string, refusal string?, text string, tool bool, expected string) Task {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        if text != "" {
            let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"$text\"}}")
            let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        }
        if tool { AddToolBlock(reducer, 0, "read", ",\"name\":\"read\"", "{}", true) }
        let fields = if refusal == nil { "" } else { ",\"refusal\":\"$refusal\"" }
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"$stop\"$fields}}")
        let _ = Event(reducer, "message_stop", "{}")
        let emission = AnthropicResponse.AssistantEvent(reducer.Finish(), "filtered", nil, nil)
        Assert.Equal(expected, emission.Data.GetProperty("content").GetString())
        Assert.Equal(if stop == "refusal" { "content_filter" } else { "stop" }, emission.Data.GetProperty("finishReason").GetString())
        Assert.Equal(refusal, AnthropicResponse.StringValue(emission.Data, "refusal"))
        let key = RegistryKey.Issue("anthropic")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let recorded = await core.EmitAsync(key.Id, emission, CancellationToken.None)
        let replay = Replay([]RecordedSessionEvent{recorded})
        Assert.True(JsonElement.DeepEquals(Chat(core.ReadConversation()), Chat(replay)))
        let message = Assert.Single(replay.ChatMessages)
        Assert.Equal(expected, (message.Content as TextContent)?.Value ?? "")
    }

    @Theory
    @InlineData(nil, "Ready")
    @InlineData("{\"ok\":true,}", "Repaired")
    @InlineData("not json", "Failed")
    public func LengthWithoutCutDoesNotRecordTruncation(raw string?, expected string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "read", ",\"name\":\"read\"", raw, true)
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        let result = reducer.Finish()
        Assert.Equal(expected, Assert.Single(result.ToolChecks).Status.ToString())
        Assert.False(Assert.Single(result.ToolMetadata).ArgumentsTruncated)
    }

    @Fact
    public func RejectsOutOfOrderBlockStarts() {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"later\"}}")
        let error = Assert.Throws[JsonException](() -> {
            let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"first\"}}")
        })
        Assert.Contains("ascending index", error.Message)
    }

    @Theory
    @InlineData("{}", "[1]")
    @InlineData("{\"input_transformations\":[]}", "[]")
    @InlineData("{\"input_transformations\":[2]}", "[2]")
    public func ReplacesTransformationsOnlyWhenPresent(delta string, expected string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Event(reducer, "message_start", "{\"message\":{},\"input_transformations\":[1]}")
        let _ = Event(reducer, "message_delta", "{\"delta\":" + delta + "}")
        let _ = Event(reducer, "message_stop", "{}")
        Assert.Equal(expected, reducer.Finish().WireResponse.GetProperty("input_transformations").GetRawText())
    }

    @Theory
    @InlineData("content_block_stop", false, "before message_start")
    @InlineData("message_start", true, "second message_start")
    @InlineData(nil, true, "missing message_stop")
    public func RejectsSequenceViolations(name string?, started bool, diagnostic string) {
        let reducer = AnthropicStreamReducer("stream")
        if started { let _ = Start(reducer) }
        let error = Assert.Throws[JsonException](func() {
            if name == nil { let _ = reducer.Finish() }
            else { let _ = Event(reducer, name, "{}") }
        })
        Assert.Contains(diagnostic, error.Message)
    }

    @Theory
    @InlineData("\"id\":\"t\",")
    @InlineData("\"id\":\"\",")
    @InlineData("")
    public func MaxTokensWithoutMessageStopDoesNotComplete(idField string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":{\"type\":\"tool_use\"," +
            idField + "\"name\":\"read\",\"input\":{\"path\":\"test\"}}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        Assert.Empty(Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"max_tokens\"}}"))
        let error = Assert.Throws[JsonException](func() { let _ = reducer.Finish() })
        Assert.Contains("missing message_stop", error.Message)
    }

    @Theory
    @InlineData("{\"path\":\"test\"}", "tool_use")
    @InlineData(nil, "max_tokens")
    public func ToolWithIdButNoNameIsRepairable(arguments string?, stop string) {
        let result = FinishToolInput("{\"type\":\"tool_use\",\"id\":\"t\"}", arguments, stop)
        let call = Assert.Single(result.Completion.Choices[0].Message.ToolCalls!!)
        Assert.Equal("t", call.Id)
        Assert.Equal("invalid_tool_call", call.Input.Name)
        Assert.Empty(result.RunnableTools)
        let failure = Assert.Single(result.ToolFailures)
        Assert.Equal("t", failure.ToolCallId)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S18_020, []StringSlot{StringSlot("raw arguments", arguments ?? "")}),
            Assert.IsType[TextContent](failure.Content).Value)
        Assert.Equal(call.PrecomputedFailure, Assert.IsType[TextContent](failure.Content).Value)
        Assert.Equal("invalid_tool_call",
            Assert.Single(result.Completion.Choices[0].Message.ReasoningBlocks!!.OrderedBlocks!!).GetProperty("name").GetString())
    }

    @Theory
    @InlineData("max_tokens", "length")
    @InlineData("model_context_window_exceeded", "length")
    @InlineData("tool_use", "tool_calls")
    @InlineData("refusal", "content_filter")
    @InlineData("end_turn", "stop")
    @InlineData("stop_sequence", "stop")
    @InlineData("pause_turn", "stop")
    @InlineData("compaction", "stop")
    @InlineData(nil, "stop")
    @InlineData("unknown", "stop")
    public func MapsStopReasons(reason string?, expected string) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        if reason != nil { let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"" + reason + "\"}}") }
        let _ = Event(reducer, "message_stop", "{}")
        Assert.Equal(expected, reducer.Finish().Completion.Choices[0].FinishReason)
    }

    @Theory
    @InlineData("{\"input_tokens\":0}", "0", false)
    @InlineData("{\"input_tokens\":5,\"cache_read_input_tokens\":2}", "7", false)
    @InlineData("{\"cache_read_input_tokens\":2,\"cache_creation_input_tokens\":3}", nil, true)
    @InlineData("{\"input_tokens\":5,\"cache_creation_input_tokens\":0}", "5", false)
    public func KeepsMissingInputDistinctFromZero(raw string, prompt string?, hasTtl bool) {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Event(reducer, "message_start", "{\"message\":{\"usage\":" + raw + "}}")
        let _ = Event(reducer, "message_stop", "{}")
        let usage = reducer.Finish().Completion.Usage.Value
        Assert.Equal(prompt, AnthropicResponse.Property(usage, "prompt_tokens")?.GetRawText())
        let details = AnthropicResponse.Property(usage, "prompt_tokens_details")
        Assert.Equal(hasTtl, details != nil && details.Value.TryGetProperty("cache_creation_ttl", out let _))
    }

    @Theory
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{\"ephemeral_5m_input_tokens\":3,\"ephemeral_1h_input_tokens\":0}}", "5m", "3")
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{\"ephemeral_5m_input_tokens\":0,\"ephemeral_1h_input_tokens\":3}}", "1h", "3")
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{\"ephemeral_5m_input_tokens\":1,\"ephemeral_1h_input_tokens\":2}}", "mixed", "3")
    @InlineData("{\"cache_creation_input_tokens\":3}", "5m", "3")
    @InlineData("{\"cache_creation_input_tokens\":3,\"cache_creation\":{}}", nil, "3")
    @InlineData("{\"cache_creation_input_tokens\":0,\"cache_creation\":{\"ephemeral_5m_input_tokens\":0,\"ephemeral_1h_input_tokens\":0}}", nil, "0")
    @InlineData("{\"cache_creation\":{\"ephemeral_1h_input_tokens\":3}}", "1h", nil)
    @InlineData("{}", nil, nil)
    public func NormalizesCacheCreationLifetime(raw string, ttl string?, total string?) {
        let message = "{\"usage\":" + raw + "}"
        let (usage, reported) = AnthropicResponse.NormalizeUsage(JsonElement.Parse(message))
        AssertCacheCreationLifetime(usage, reported, ttl, total)

        for finalDelta in []bool{false, true} {
            let reducer = AnthropicStreamReducer("stream")
            let _ = Event(reducer, "message_start", "{\"message\":" + (if finalDelta { "{}" } else { message }) + "}")
            let _ = Event(reducer, "message_delta", if finalDelta {
                "{\"delta\":{},\"usage\":" + raw + "}"
            } else { "{\"delta\":{},\"usage\":{\"output_tokens\":1}}" })
            let _ = Event(reducer, "message_stop", "{}")
            let completion = reducer.Finish().Completion
            AssertCacheCreationLifetime(completion.Usage, completion.ProviderReportedUsage, ttl, total)
        }
    }

    private func AssertCacheCreationLifetime(usage JsonElement?, reported ProviderReportedUsage, ttl string?, total string?) {
        let details = if let value = usage { AnthropicResponse.Property(value, "prompt_tokens_details") } else { nil }
        Assert.Equal(ttl, if let value = details { AnthropicResponse.StringValue(value, "cache_creation_ttl") } else { nil })
        Assert.Equal(total, if let value = details { AnthropicResponse.Property(value, "cache_creation_tokens")?.GetRawText() } else { nil })
        if let value = usage { Assert.False(value.TryGetProperty("completion_tokens_details", out let _)) }
        let rawReported = Render(writer -> reported.Write(writer))
        Assert.Equal(total, AnthropicResponse.Property(rawReported, "cacheWriteTokens")?.GetRawText())
        Assert.All(rawReported.EnumerateObject(), property -> {
            Assert.True(property.Name is ("cacheWriteTokens" or "outputTokens"), property.Name)
        })
    }

    private func ProgressPolicy(updates bool = true) AnthropicThinkingPolicy {
        let flags = FeatureFlagSnapshot(ImmutableDictionary[string, bool].Empty.Add("THINKING_DISPLAY_UPDATES", updates))
        return AnthropicThinkingPolicy.Resolve("claude-opus-5-5", JsonElement(), ModelUpdateEncoding.Anthropic, flags)
    }

    private func Read(file string, policy AnthropicThinkingPolicy? = nil) (IReadOnlyList[StreamingChunk], AnthropicStreamResult) {
        let bytes = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", file + ".sse"))
        using let parser = SseParser()
        let reducer = AnthropicStreamReducer("stream", policy)
        let chunks = List[StreamingChunk]()
        for var offset = 0; offset < bytes.Length; offset += 19 {
            for frame in parser.Push(bytes.AsSpan(offset, Math.Min(19, bytes.Length - offset))) {
                chunks.AddRange(reducer.Push(frame))
            }
        }
        return (chunks.AsReadOnly(), reducer.Finish())
    }

    private func FinishToolInput(block string, arguments string?, stop string = "tool_use") AnthropicStreamResult {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        let _ = Event(reducer, "content_block_start", "{\"index\":0,\"content_block\":" + block + "}")
        if arguments != nil {
            let delta = JsonEncodedText.Encode(arguments).ToString()
            let _ = Event(reducer, "content_block_delta",
                "{\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"" + delta + "\"}}")
        }
        let _ = Event(reducer, "content_block_stop", "{\"index\":0}")
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"$stop\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        return reducer.Finish()
    }

    private func AddToolBlock(reducer AnthropicStreamReducer, index int32, id string, nameField string, arguments string?,
                             closeBlock bool) {
        let _ = Event(reducer, "content_block_start",
            "{\"index\":$index,\"content_block\":{\"type\":\"tool_use\",\"id\":\"$id\"$nameField,\"input\":{}}}")
        if let raw = arguments {
            let escaped = JsonEncodedText.Encode(raw).ToString()
            let _ = Event(reducer, "content_block_delta",
                "{\"index\":$index,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"$escaped\"}}")
        }
        if closeBlock { let _ = Event(reducer, "content_block_stop", "{\"index\":$index}") }
    }

    private func InterruptedCall(stop string, arguments string?) AnthropicStreamResult {
        let reducer = AnthropicStreamReducer("stream")
        let _ = Start(reducer)
        AddToolBlock(reducer, 0, "read", ",\"name\":\"read\"", arguments, true)
        let sentinel = AnthropicThinkingPolicy.InterruptionSentinel
        let _ = Event(reducer, "content_block_start", "{\"index\":1,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"$sentinel\"}}")
        let _ = Event(reducer, "content_block_stop", "{\"index\":1}")
        let _ = Event(reducer, "message_delta", "{\"delta\":{\"stop_reason\":\"$stop\"}}")
        let _ = Event(reducer, "message_stop", "{}")
        return reducer.Finish()
    }

    private func Replay(records []RecordedSessionEvent) ConversationProjection {
        let reader = EventEnvelopeReader()
        let archive = Externalizer()
        let envelopes = List[SessionEventEnvelope]()
        for record in records {
            let wire = JsonSerializer.SerializeToElement(archive.Archive(record.Snapshot())!!, SessionEventsJsonContext.Default.SessionEventEnvelope)
            let classified = reader.ClassifyDurable(wire, int64(envelopes.Count))
            Assert.Equal(RecordClassification.Keep, classified.Classification)
            envelopes.Add(classified.Envelope!!)
        }
        return ConversationReducer.Replay(envelopes)
    }

    private func Chat(state ConversationProjection) JsonElement -> Render(writer -> state.WriteChatMessages(writer))

    private func Start(reducer AnthropicStreamReducer) IReadOnlyList[StreamingChunk] ->
        Event(reducer, "message_start", "{\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}")

    private func Event(reducer AnthropicStreamReducer, name string, data string) IReadOnlyList[StreamingChunk] ->
        reducer.Push(SseEvent(SseEventKind.Data, name, data))

    private func Render(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }
}
