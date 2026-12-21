package Galaxy.Base.Tests

import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json
import Xunit

public class CanonicalConversationTests {
    @Theory
    @InlineData("openai-responses", false)
    @InlineData("anthropic-messages", true)
    @InlineData("gemini-interactions", false)
    @InlineData("openrouter-chat", false)
    public func RoundTripsAssistantFieldsAndOpaqueEnvelopes(provider string, ordered bool) {
        let fields = "\"role\":\"assistant\",\"content\":null,\"name\":\"agent\"," +
            "\"tool_calls\":[{\"id\":\"call\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]," +
            "\"reasoning_text\":\"summary\",\"reasoning_opaque\":\"opaque\",\"apiCallId\":\"1\",\"providerId\":\"provider\"," +
            "\"phase\":\"commentary\",\"responses_message_status\":\"in_progress\",\"refusal\":\"refused\"," +
            "\"reasoningBlocks\":{\"provider\":\"" + provider + "\",\"blocks\":[{\"signature\":\"opaque\",\"extra\":[1,null]}]" +
            (if ordered { ",\"orderedBlocks\":[{\"type\":\"thinking\"},{\"type\":\"text\"}]" } else { "" }) +
            "},\"serverTools\":{\"rawContentBlocks\":[{\"type\":\"server_tool_use\"}],\"providerMetadata\":{\"value\":true}}"
        let input = "{" + fields + ",\"unrecognized\":true}"
        let message = Read(input)
        Assert.Equal("server_tool_use", message.ServerTools!!.RawContentBlocks.Value[0].GetProperty("type").GetString())
        AssertJson("{" + fields + "}", Write(writer -> CanonicalMessageJson.Write(writer, message)))
    }

    @Theory
    @InlineData("{\"role\":\"system\",\"content\":{\"blocks\":[{\"content\":\"one\",\"cache_control\":{\"type\":\"ephemeral\"}},{\"content\":\"two\"}]}}")
    @InlineData("{\"role\":\"developer\",\"content\":\"instruction\"}")
    @InlineData("{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"See\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://example.test/image\",\"detail\":\"high\"}},{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\",\"file_data\":\"data:application/pdf;base64,QQ==\"}}]}")
    @InlineData("{\"role\":\"tool\",\"tool_call_id\":\"call\",\"content\":[{\"type\":\"tool_reference\",\"tool_name\":\"read\"}]}")
    @InlineData("{\"role\":\"function\",\"name\":\"legacy\",\"content\":\"result\"}")
    @InlineData("{\"role\":\"sdk_tool_update\",\"content\":{\"nested\":[{\"enabled\":true},null]},\"extension\":{\"value\":7}}")
    public func RoundTripsRolesAndContentShapes(json string) {
        let message = Read(json)
        AssertJson(json, Write(writer -> CanonicalMessageJson.Write(writer, message)))
        if message.Content is SegmentedSystemContent segmented {
            Assert.Equal("one\n\ntwo", segmented.Flatten())
        }
    }

    @Theory
    @InlineData(nil, nil, "catalog/model", "catalog/model")
    @InlineData("behavior", nil, "behavior", "catalog/model")
    @InlineData(nil, "deployment", "catalog/model", "deployment")
    @InlineData("behavior", "deployment", "behavior", "deployment")
    public func KeepsSelectionBehaviorAndWireIdsSeparate(modelId string?, wireModel string?, behavior string, wire string) {
        let identity = ModelIdentity.Resolve("provider", "catalog/model", modelId, wireModel)
        Assert.Equal("provider/catalog/model", identity.SelectionId)
        Assert.Equal(behavior, identity.BehaviorId)
        Assert.Equal(wire, identity.WireModel)
    }

    @Theory
    @InlineData("application/pdf", true)
    @InlineData("text/plain", false)
    public func DocumentEligibilityComesFromTheRouteSet(mimeType string, native bool) {
        let routeDocuments = HashSet[string](StringComparer.OrdinalIgnoreCase){"application/pdf"}
        Assert.Equal(if native { DocumentDelivery.Native } else { DocumentDelivery.Inline },
            DocumentRouting.Choose(mimeType, routeDocuments))
    }

    @Fact
    public func CoalescesOnlyAdjacentChunksOfTheSameBoundCallOutsideResponses() {
        let first = Assistant("one")
        let next = Assistant("two")
        let otherProvider = Assistant("three") with { ProviderId = "other" }
        let otherCall = Assistant("four") with { ApiCallId = "another" }
        let noCall = Assistant("partial") with { ApiCallId = nil }
        let user = CanonicalMessage(MessageRole.User, TextContent("reply"))
        let history = []CanonicalMessage{first, next, otherProvider, otherCall, noCall, noCall, user, next}
        let merged = AssistantChunkCoalescer.Coalesce(history, ClientKind.Chat)
        Assert.Equal(7, merged.Count)
        Assert.Equal("onetwo", Assert.IsType[TextContent](merged[0].Content).Value)
        Assert.Same(otherProvider, merged[1])
        Assert.Same(otherCall, merged[2])
        Assert.Same(noCall, merged[3])
        Assert.Same(noCall, merged[4])
        Assert.Same(user, merged[5])
        Assert.Same(next, merged[6])
        Assert.Same(history, AssistantChunkCoalescer.Coalesce(history, ClientKind.WebSocketResponses))
    }

    @Fact
    public func CoalescesLongRunsWithoutChangingContentOrItemOrder() {
        let evenItems = []JsonElement{JsonElement.Parse("{\"id\":\"even\"}")}
        let oddItems = []JsonElement{JsonElement.Parse("{\"id\":\"odd\"}")}
        let even = Assistant("x") with {
            Name = "agent", ToolCalls = evenItems, ReasoningText = "r",
            ReasoningBlocks = ReasoningEnvelope(ReasoningFamily.OpenAiResponses, evenItems)
        }
        let odd = even with {
            ToolCalls = oddItems, ReasoningBlocks = ReasoningEnvelope(ReasoningFamily.OpenAiResponses, oddItems)
        }
        let chunks = List[CanonicalMessage]()
        for i in 0 ... 1000 { chunks.Add(if i % 2 == 0 { even } else { odd }) }
        chunks.Add(Assistant("unused") with {
            Name = "agent", Content = PartsContent([]ContentPart{ToolReferencePart("lookup")})
        })
        chunks.Add(Assistant("tail") with { Name = "agent" })

        let merged = Assert.Single(AssistantChunkCoalescer.Coalesce(chunks, ClientKind.Chat))
        let parts = Assert.IsType[PartsContent](merged.Content).Value
        Assert.Equal(3, parts.Count)
        Assert.Equal(String('x', 1000), Assert.IsType[TextPart](parts[0]).Text)
        Assert.Equal("lookup", Assert.IsType[ToolReferencePart](parts[1]).ToolName)
        Assert.Equal("tail", Assert.IsType[TextPart](parts[2]).Text)
        Assert.Equal("agent", merged.Name)
        Assert.Equal(String('r', 1000), merged.ReasoningText)
        let calls = merged.ToolCalls!!
        let blocks = merged.ReasoningBlocks!!.Blocks
        Assert.Equal(1000, calls.Count)
        Assert.Equal(1000, blocks.Count)
        for i in 0 ... 1000 {
            let expected = if i % 2 == 0 { "even" } else { "odd" }
            Assert.Equal(expected, calls[i].GetProperty("id").GetString())
            Assert.Equal(expected, blocks[i].GetProperty("id").GetString())
        }
    }

    @Theory
    @InlineData(nil, "agent")
    @InlineData("agent", nil)
    public func CoalescingDoesNotExtendParticipantAttribution(firstName string?, secondName string?) {
        let first = Assistant("one") with { Name = firstName }
        let second = Assistant("two") with { Name = secondName }
        let history = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{first, second}, ClientKind.Chat)
        Assert.Equal(2, history.Count)
        Assert.Same(first, history[0])
        Assert.Same(second, history[1])
    }

    @Theory
    @InlineData("anthropic-messages")
    @InlineData("gemini-interactions")
    @InlineData("openrouter-chat")
    public func CoalescingDoesNotRelocateSignedReasoning(family string) {
        let signed = Assistant("signed") with {
            ReasoningBlocks = ReasoningEnvelope(family, []JsonElement{JsonElement.Parse("{\"signature\":\"opaque\"}")})
        }
        let before = Assistant("before")
        let after = Assistant("after")
        let history = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{before, signed, after}, ClientKind.Anthropic)
        Assert.Equal(3, history.Count)
        Assert.Same(before, history[0])
        Assert.Same(signed, history[1])
        Assert.Same(after, history[2])
    }

    @Theory
    @InlineData("réad", 11, 1)
    @InlineData(nil, 6, 6)
    @InlineData("", 6, 6)
    public func StreamsOnlyValidToolDeltasAndAccountsForUtf8Bytes(firstName string?, firstSize int32, secondSize int32) {
        let stream = StreamingChunkBuilder("stream")
        let first = stream.Build(true, content: "é", reasoningContent: "思", toolCallDeltas: []ToolCallDelta{
            ToolCallDelta("", "ignored", "ignored"),
            ToolCallDelta("call", "", "ignored"),
            ToolCallDelta("call", "{", firstName, StreamToolType.Function)
        })
        Assert.Equal("call", Assert.Single(first.ToolCallDeltas).ToolCallId)
        Assert.Equal(int64(firstSize), first.Size)
        Assert.True(first.TokenEvent)
        Assert.True(first.CarriesOutput)
        Assert.Equal(StreamOutput.Answer, first.Output)
        let second = stream.Build(true, toolCallDeltas: []ToolCallDelta{ToolCallDelta("call", "}", "réad")})
        Assert.Equal(int64(secondSize), second.Size)
        Assert.Equal(StreamOutput.Answer, second.Output)
        let third = stream.Build(true, toolCallDeltas: []ToolCallDelta{ToolCallDelta("call", " ", "réad")})
        Assert.Equal(1L, third.Size)
        let hidden = stream.Build(true, hiddenReasoning: "思")
        Assert.Equal(3L, hidden.Size)
        Assert.True(hidden.TokenEvent)
        Assert.False(hidden.CarriesOutput)
        Assert.Equal(StreamOutput.Reasoning, hidden.Output)
        let separator = stream.Build(false, reasoningContent: "\n\n")
        Assert.False(separator.TokenEvent)
        Assert.True(separator.CarriesOutput)
    }

    @Fact
    public func BuffersSplitSurrogatesPerChannelAndToolCall() {
        let stream = StreamingChunkBuilder("stream")
        let first = stream.Build(true, content: "x\uD83D", reasoningContent: "\uD834", hiddenReasoning: "\uD83D",
            toolCallDeltas: []ToolCallDelta{
                ToolCallDelta("first", "\uD83D", "a", StreamToolType.Function),
                ToolCallDelta("second", "\uD834", "bb", StreamToolType.Custom)
            })
        Assert.Equal("x", first.Content)
        Assert.Null(first.ReasoningContent)
        Assert.Empty(first.ToolCallDeltas)
        Assert.Equal(1L, first.Size)

        let second = stream.Build(true, content: "\uDE00", reasoningContent: "\uDD1E", hiddenReasoning: "\uDE00",
            toolCallDeltas: []ToolCallDelta{
                ToolCallDelta("second", "\uDD1E"),
                ToolCallDelta("first", "\uDE00")
            })
        Assert.Equal("😀", second.Content)
        Assert.Equal("𝄞", second.ReasoningContent)
        Assert.Equal(ToolCallDelta("second", "𝄞", "bb", StreamToolType.Custom), second.ToolCallDeltas[0])
        Assert.Equal(ToolCallDelta("first", "😀", "a", StreamToolType.Function), second.ToolCallDeltas[1])
        Assert.Equal(23L, second.Size)
    }

    @Fact
    public func CompletionRepairsPendingScalarsWithoutCountingAnotherToken() {
        let stream = StreamingChunkBuilder("stream")
        let first = stream.Build(true, content: "x\uD83D", reasoningContent: "\uD834", hiddenReasoning: "\uD83D",
            toolCallDeltas: []ToolCallDelta{ToolCallDelta("call", "\uD83D", "a", StreamToolType.Function)})
        let tail = stream.Complete()!!
        Assert.Equal("x", first.Content)
        Assert.Equal(1L, first.Size)
        Assert.Equal("\uFFFD", tail.Content)
        Assert.Equal("\uFFFD", tail.ReasoningContent)
        Assert.Equal(ToolCallDelta("call", "\uFFFD", "a", StreamToolType.Function), Assert.Single(tail.ToolCallDeltas))
        Assert.Equal(13L, tail.Size)
        Assert.False(tail.TokenEvent)
        Assert.True(tail.CarriesOutput)
        Assert.Null(stream.Complete())
    }

    @Fact
    public func MessageStartEmitsOldReplyTailBeforeStartWithoutFlushingTools() {
        let stream = StreamingChunkBuilder("stream")
        let initialStart = Assert.Single(stream.StartMessage(phase: "commentary"))
        Assert.True(initialStart.MessageStart == true)
        let first = stream.Build(true, content: "x\uD83D", phase: "commentary",
            toolCallDeltas: []ToolCallDelta{ToolCallDelta("call", "\uD83D", "a")})

        let boundary = stream.StartMessage(phase: "final_answer", chunkBoundary: true)
        Assert.Equal(2, boundary.Count)
        Assert.Equal("\uFFFD", boundary[0].Content)
        Assert.Equal("commentary", boundary[0].Phase)
        Assert.Equal(4L, first.Size + boundary[0].Size)
        Assert.False(boundary[0].TokenEvent)
        Assert.Null(boundary[0].MessageStart)
        Assert.Empty(boundary[0].ToolCallDeltas)
        Assert.True(boundary[1].MessageStart == true)
        Assert.True(boundary[1].ChunkBoundary == true)
        Assert.Equal("final_answer", boundary[1].Phase)
        Assert.Null(boundary[1].Content)

        let second = stream.Build(true, content: "\uDE00", phase: "final_answer",
            toolCallDeltas: []ToolCallDelta{ToolCallDelta("call", "\uDE00")})
        Assert.Equal("\uFFFD", second.Content)
        Assert.Equal(ToolCallDelta("call", "😀", "a"), Assert.Single(second.ToolCallDeltas))
        Assert.Null(stream.Complete())
    }

    @Fact
    public func ProviderUsageOmitsUnreportedCountsButKeepsReportedZero() {
        let completion = CanonicalCompletion("completion", "model", 1,
            []CompletionChoice{CompletionChoice(0, Assistant("answer"), "stop")}, nil,
            ProviderReportedUsage(InputTokens: 7, OutputTokens: 0, CacheWriteTokens: 2, ReasoningTokens: 1))
        let json = Write(writer -> completion.Write(writer))
        AssertJson("{\"inputTokens\":7,\"outputTokens\":0,\"cacheWriteTokens\":2,\"reasoningTokens\":1}",
            json.GetProperty("providerReportedUsage"))
        Assert.Equal("chat.completion", json.GetProperty("object").GetString())
        let choice = json.GetProperty("choices")[0]
        Assert.Equal("answer", choice.GetProperty("message").GetProperty("content").GetString())
        Assert.Equal("stop", choice.GetProperty("finish_reason").GetString())
    }

    private func Assistant(text string) CanonicalMessage ->
        CanonicalMessage(MessageRole.Assistant, TextContent(text), ApiCallId: "call", ProviderId: "provider")

    private func Read(json string) CanonicalMessage {
        using let doc = JsonDocument.Parse(json)
        return CanonicalMessageJson.Read(doc.RootElement)
    }

    private func Write(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan)
    }

    private func AssertJson(expected string, actual JsonElement) {
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(expected), actual), actual.GetRawText())
    }
}
