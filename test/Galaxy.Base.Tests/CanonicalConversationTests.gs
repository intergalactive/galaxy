package Galaxy.Base.Tests

import Galaxy.Runtime.Core.Providers
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json
import Xunit

public class CanonicalConversationTests {
    private const OpaqueCitation string = "{\"title\":\"\\udfff\"}"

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
            "},\"serverTools\":{\"provider\":\"anthropic-messages\",\"model\":\"wire-model\"," +
            "\"rawContentBlocks\":[{\"type\":\"server_tool_use\",\"providerMetadata\":{\"value\":true}}]}"
        let input = "{" + fields + ",\"unrecognized\":true}"
        let message = Read(input)
        Assert.Equal("server_tool_use", message.ServerTools!!.RawContentBlocks!![0].GetProperty("type").GetString())
        AssertJson("{" + fields + "}", Write(writer -> CanonicalMessageJson.Write(writer, message)))
    }

    @Theory
    @InlineData("anthropic-messages", "anthropic-messages", nil, nil, true)
    @InlineData("anthropic-messages", "openrouter-chat", nil, nil, false)
    @InlineData("gemini-interactions", "gemini-interactions", "google", "google", true)
    @InlineData("gemini-interactions", "gemini-interactions", "google-vertex", "google-vertex", true)
    @InlineData("gemini-interactions", "gemini-interactions", "google", "google-vertex", false)
    @InlineData("gemini-interactions", "gemini-interactions", "google-vertex", "google", false)
    @InlineData("gemini-interactions", "gemini-interactions", nil, "google", false)
    @InlineData("gemini-interactions", "gemini-interactions", "google", nil, false)
    @InlineData("gemini-interactions", "gemini-interactions", nil, nil, false)
    public func ReplaysReasoningOnlyToCompatibleTargets(sourceFamily string, destinationFamily string,
                                                       sourceType string?, destinationType string?, expected bool) {
        let envelope = ReasoningEnvelope(sourceFamily, System.Array.Empty[JsonElement](), SourceProviderType: sourceType)
        let message = CanonicalMessage(MessageRole.Assistant, ReasoningBlocks: envelope)
        Assert.Same(if expected { envelope } else { nil },
            ReasoningReplay.NativeEnvelope(message, destinationFamily, destinationType))
        let restored = CanonicalMessageJson.Read(Write(writer -> CanonicalMessageJson.Write(writer, message)))
        Assert.Equal(expected, ReasoningReplay.NativeEnvelope(restored, destinationFamily, destinationType) != nil)
    }

    @Theory
    @InlineData("{\"role\":\"system\",\"content\":{\"blocks\":[{\"content\":\"one\",\"cache_control\":{\"type\":\"ephemeral\"}},{\"content\":\"two\"}]}}")
    @InlineData("{\"role\":\"developer\",\"content\":\"instruction\"}")
    @InlineData("{\"role\":\"developer\",\"content\":{\"blocks\":[{\"content\":\"one\",\"cache_control\":{\"type\":\"ephemeral\"}},{\"content\":\"two\"}]}}")
    @InlineData("{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"See\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://example.test/image\",\"detail\":\"high\"}},{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\",\"file_data\":\"data:application/pdf;base64,QQ==\"}}]}")
    @InlineData("{\"role\":\"tool\",\"tool_call_id\":\"call\",\"content\":[{\"type\":\"tool_reference\",\"tool_name\":\"read\"}]}")
    @InlineData("{\"role\":\"function\",\"name\":\"legacy\",\"content\":\"result\"}")
    public func RoundTripsRolesAndContentShapes(json string) {
        let message = Read(json)
        let written = Write(writer -> CanonicalMessageJson.Write(writer, message))
        AssertJson(json, written)
        Assert.Equal(written.GetRawText(), Write(writer -> CanonicalMessageJson.Write(writer, Read(written.GetRawText()))).GetRawText())
        if message.Content is SegmentedSystemContent segmented {
            Assert.Equal("one\n\ntwo", segmented.Flatten())
        }
    }

    @Theory
    @InlineData("\"title\":\"\",\"citations\":{\"enabled\":true}", ",\"title\":\"\",\"citations\":true")
    @InlineData("\"title\":42,\"citations\":{\"enabled\":false}", ",\"citations\":false")
    public func CanonicalPdfControlsRetainOnlyTypedValues(input string, expected string) {
        let file = "{\"role\":\"user\",\"content\":[{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\"," +
            "\"file_data\":\"data:application/pdf;base64,QQ==\""
        let message = Read(file + "," + input + "}}]}")
        AssertJson(file + expected + "}}]}", Write(writer -> CanonicalMessageJson.Write(writer, message, modelVisible: true)))
    }

    @Fact
    public func PreservesRawReasoningMembersAndOrderAcrossWrites() {
        let envelope = "{\"extra\":[1,null,\"\\ud800\"],\"orderedBlocks\":[{\"type\":\"thinking\"}],\"provider\":\"anthropic-messages\",\"blocks\":[]}"
        let message = CanonicalMessage(MessageRole.Assistant, ReasoningBlocks:
            ReasoningEnvelope("anthropic-messages", Array.Empty[JsonElement](), Raw: JsonElement.Parse(envelope)),
            Citations: JsonElement.Parse(OpaqueCitation))
        let written = Write(writer -> CanonicalMessageJson.Write(writer, message))
        Assert.Equal(envelope, written.GetProperty("reasoningBlocks").GetRawText())
        Assert.Equal(OpaqueCitation, written.GetProperty("citations").GetRawText())
        Assert.Equal(written.GetRawText(), Write(writer -> CanonicalMessageJson.Write(writer, Read(written.GetRawText()))).GetRawText())
    }

    @Fact
    public func RoundTripsSdkToolSetUpdateWithoutContent() {
        let json = "{\"role\":\"sdk_tool_update\",\"additions\":[" +
            "{\"type\":\"function\",\"function\":{\"name\":\"read\",\"description\":\"Read\",\"parameters\":{\"type\":\"object\"}}}," +
            "{\"type\":\"custom\",\"custom\":{\"name\":\"edit\",\"description\":\"Edit\"}}],\"removals\":[\"old_tool\"]}"
        let message = Read(json)
        Assert.Null(message.Content)
        let update = message.ToolSetUpdate!!
        Assert.Equal(2, update.Additions.Count)
        Assert.Equal("old_tool", Assert.Single(update.Removals))
        AssertJson(json, Write(writer -> CanonicalMessageJson.Write(writer, message)))
    }

    @Theory
    @InlineData("openai-responses", "openai-responses", "source-model", true, true)
    @InlineData("openai-responses", "openai-responses", "target-model", true, false)
    @InlineData("openai-responses", "anthropic-messages", "source-model", false, false)
    @InlineData("anthropic-messages", "anthropic-messages", "target-model", true, false)
    public func ReplaysHostedToolsOnlyToCompatibleTargets(source string, target string, model string,
                                                        keepEnvelope bool, keepPrograms bool) {
        let web = "{\"type\":\"web_search_call\",\"payload\":{\"unknown\":[1,null]}}"
        let programItems = ",{\"type\":\"program\",\"id\":\"p\"},{\"type\":\"program_output\",\"program_id\":\"p\"}"
        let isResponses = source == ReasoningFamily.OpenAiResponses
        let header = "{\"provider\":\"" + source + "\",\"model\":\"source-model\","
        let rawBlocks = "\"rawContentBlocks\":[{\"type\":\"server_tool_use\",\"input\":{\"query\":\"test\"}}]"
        let json = "{\"role\":\"assistant\",\"serverTools\":" + header +
            (if isResponses { "\"items\":[" + web + programItems + "]" } else { rawBlocks }) + "}}"
        let message = Read(json)
        AssertJson(json, Write(writer -> CanonicalMessageJson.Write(writer, message)))
        let replay = message.ServerTools!!.ForReplay(target, model)
        if !keepEnvelope {
            Assert.Null(replay)
            return
        }
        let expected = "{\"role\":\"assistant\",\"serverTools\":" + header + (if isResponses {
            "\"items\":[" + web + (if keepPrograms { programItems } else { "" }) + "]"
        } else { rawBlocks }) + "}}"
        Assert.NotNull(replay)
        AssertJson(expected, Write(writer -> CanonicalMessageJson.Write(writer, message with { ServerTools = replay })))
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
        let first = Assistant("one") with { Refusal = "I cannot" }
        let next = Assistant("two") with { Refusal = " help with that." }
        let otherProvider = Assistant("three") with { ProviderId = "other" }
        let otherCall = Assistant("four") with { ApiCallId = "another" }
        let noCall = Assistant("partial") with { ApiCallId = nil }
        let user = CanonicalMessage(MessageRole.User, TextContent("reply"))
        let history = []CanonicalMessage{first, next, otherProvider, otherCall, noCall, noCall, user, next}
        let merged = AssistantChunkCoalescer.Coalesce(history, ClientKind.Chat)
        Assert.Equal(7, merged.Count)
        Assert.Equal("onetwo", Assert.IsType[TextContent](merged[0].Content).Value)
        Assert.Equal("I cannot help with that.", merged[0].Refusal)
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
        let even = Assistant("x") with {
            Name = "agent", ToolCalls = []ToolCall{ToolCall("even", FunctionInput("read", "{}"))}, ReasoningText = "r",
            ReasoningBlocks = ReasoningEnvelope(ReasoningFamily.OpenAiResponses, evenItems)
        }
        let odd = even with { ToolCalls = []ToolCall{ToolCall("odd", FunctionInput("read", "{}"))} }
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
        Assert.Equal("r", merged.ReasoningText)
        Assert.Same(even.ReasoningBlocks, merged.ReasoningBlocks)
        let calls = merged.ToolCalls!!
        Assert.Equal(1000, calls.Count)
        for i in 0 ... 1000 {
            let expected = if i % 2 == 0 { "even" } else { "odd" }
            Assert.Equal(expected, calls[i].Id)
        }
    }

    @Theory
    @InlineData(nil, "agent")
    @InlineData("agent", nil)
    @InlineData("alice", "bob")
    public func CoalescingStopsAtParticipantAttributionChanges(firstName string?, secondName string?) {
        let first = Assistant("one") with { Name = firstName }
        let second = Assistant("two") with { Name = secondName }
        let history = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{first, second}, ClientKind.Chat)
        Assert.Equal(2, history.Count)
        Assert.Same(first, history[0])
        Assert.Same(second, history[1])
    }

    @Fact
    public func CoalescingFillsAbsentRuntimeFieldsButStopsAtAConflict() {
        let first = Assistant("one")
        let second = Assistant("two") with {
            Phase = "commentary", ResponsesMessageStatus = "completed", ReasoningText = "summary"
        }
        let third = Assistant("three") with { Phase = "final_answer" }
        let messages = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{first, second, third}, ClientKind.Chat)
        Assert.Equal(2, messages.Count)
        Assert.Equal("onetwo", Assert.IsType[TextContent](messages[0].Content).Value)
        Assert.Equal("commentary", messages[0].Phase)
        Assert.Equal("completed", messages[0].ResponsesMessageStatus)
        Assert.Equal("summary", messages[0].ReasoningText)
        Assert.Same(third, messages[1])
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func CoalescingKeepsOneSidedUsageAndCitationsButSplitsOnDifferentValues(tokenConflict bool) {
        let citations = JsonElement.Parse("{\"title\":\"report\",\"page\":2}")
        let first = Assistant("one") with { Citations = citations }
        let second = Assistant("two") with { OutputTokens = 12 }
        let equal = Assistant("three") with { OutputTokens = 12, Citations = JsonElement.Parse("{\"page\":2,\"title\":\"report\"}") }
        let conflict = if tokenConflict {
            Assistant("four") with { OutputTokens = 13 }
        } else { Assistant("four") with { Citations = JsonElement.Parse("{\"page\":3,\"title\":\"report\"}") } }
        let messages = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{first, second, equal, conflict}, ClientKind.Chat)
        Assert.Equal(2, messages.Count)
        Assert.Equal("onetwothree", Assert.IsType[TextContent](messages[0].Content).Value)
        Assert.Equal(12, messages[0].OutputTokens)
        Assert.Equal(citations.GetRawText(), messages[0].Citations?.GetRawText())
        Assert.Same(conflict, messages[1])
    }

    @Theory
    @InlineData(false, 1)
    @InlineData(true, 2)
    public func RequestCoalescingPreservesOpaqueCitations(differentEncoding bool, expectedCount int32) {
        let nextCitation = if differentEncoding {
            OpaqueCitation.Replace("\\udfff", "\\uDFFF", StringComparison.Ordinal)
        } else { OpaqueCitation }
        let suffix = "\"apiCallId\":\"call\",\"providerId\":\"provider\",\"citations\":"
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"assistant\",\"content\":\"one\",${suffix}${OpaqueCitation}}," +
            "{\"role\":\"assistant\",\"content\":\"two\",${suffix}${nextCitation}}]}")
        let prepared = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", false)).GetProperty("messages")
        Assert.Equal(expectedCount, prepared.GetArrayLength())
        Assert.Equal(OpaqueCitation, prepared[0].GetProperty("citations").GetRawText())
        Assert.Equal(if differentEncoding { "one" } else { "onetwo" }, prepared[0].GetProperty("content").GetString())
        if differentEncoding {
            Assert.Equal(nextCitation, prepared[1].GetProperty("citations").GetRawText())
            Assert.Equal("two", prepared[1].GetProperty("content").GetString())
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func CoalescingAdoptsAReasoningAliasUntilAnAliasConflicts(aliasOnFirst bool) {
        let alias = "reasoning_content"
        let first = Assistant("one") with { ReasoningWireField = if aliasOnFirst { alias } else { nil } }
        let second = Assistant("two") with { ReasoningWireField = if aliasOnFirst { nil } else { alias } }
        let equal = Assistant("three") with { ReasoningWireField = alias }
        let conflict = Assistant("four") with { ReasoningWireField = "reasoning_text" }
        let messages = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{first, second, equal, conflict}, ClientKind.Chat)
        Assert.Equal(2, messages.Count)
        Assert.Equal("onetwothree", Assert.IsType[TextContent](messages[0].Content).Value)
        Assert.Equal(alias, messages[0].ReasoningWireField)
        Assert.Same(conflict, messages[1])
    }

    @Theory
    @InlineData("first", 1)
    @InlineData("different", 2)
    public func CoalescingComparesUnsignedReasoningByValue(id string, expectedCount int32) {
        let prefix = "{\"type\":\"reasoning\",\"id\":\""
        let first = Assistant("one") with {
            ReasoningBlocks = ReasoningEnvelope(ReasoningFamily.OpenAiResponses,
                []JsonElement{JsonElement.Parse(prefix + "first\"}")})
        }
        let second = Assistant("two") with {
            ReasoningBlocks = ReasoningEnvelope(ReasoningFamily.OpenAiResponses,
                []JsonElement{JsonElement.Parse(prefix + id + "\"}")})
        }
        let messages = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{first, second}, ClientKind.Chat)
        Assert.Equal(expectedCount, messages.Count)
        Assert.Same(first.ReasoningBlocks, messages[0].ReasoningBlocks)
    }

    @Theory
    @InlineData("first", 1)
    @InlineData("different", 2)
    public func CoalescingKeepsDistinctRawReasoningEnvelopes(extra string, expectedCount int32) {
        let first = Read("{\"role\":\"assistant\",\"content\":\"one\",\"apiCallId\":\"call\",\"providerId\":\"provider\"," +
            "\"reasoningBlocks\":{\"provider\":\"openai-responses\",\"blocks\":[],\"extra\":\"first\"}}")
        let second = Read("{\"role\":\"assistant\",\"content\":\"two\",\"apiCallId\":\"call\",\"providerId\":\"provider\"," +
            "\"reasoningBlocks\":{\"provider\":\"openai-responses\",\"blocks\":[],\"extra\":\"$extra\"}}")
        let messages = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{first, second}, ClientKind.Chat)
        Assert.Equal(expectedCount, messages.Count)
        if expectedCount == 2 { Assert.Same(second, messages[1]) }
    }

    @Fact
    public func CoalescingAdoptsOneHostedEnvelopeButNeverCombinesTwo() {
        let envelope = ServerToolsEnvelope(ReasoningFamily.OpenAiResponses, "wire-model",
            []JsonElement{JsonElement.Parse("{\"type\":\"web_search_call\"}")})
        let hosted = Assistant("two") with { ServerTools = envelope }
        let messages = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{Assistant("one"), hosted, hosted}, ClientKind.Chat)
        Assert.Equal(2, messages.Count)
        Assert.Equal("onetwo", Assert.IsType[TextContent](messages[0].Content).Value)
        Assert.Same(envelope, messages[0].ServerTools)
        Assert.Same(hosted, messages[1])
    }

    @Theory
    @InlineData("anthropic-messages", false)
    @InlineData("anthropic-messages", true)
    @InlineData("gemini-interactions", false)
    @InlineData("openrouter-chat", false)
    @InlineData(nil, false)
    public func CoalescingPreservesSignedAndOrderedReplay(family string?, ordered bool) {
        let blocks = []JsonElement{JsonElement.Parse("{\"type\":\"thinking\",\"signature\":\"opaque\"}")}
        let orderedBlocks = if ordered {
            []JsonElement{blocks[0], JsonElement.Parse("{\"type\":\"server_tool_use\",\"id\":\"hosted\"}"),
                JsonElement.Parse("{\"type\":\"text\",\"text\":\"signed\"}")}
        } else { nil }
        let signed = if family == nil {
            Assistant("signed") with { ReasoningOpaque = "signature" }
        } else { Assistant("signed") with {
            ReasoningBlocks = ReasoningEnvelope(family, blocks, orderedBlocks)
        } }
        let before = Assistant("before")
        let after = Assistant("after") with { ToolCalls = []ToolCall{ToolCall("call", FunctionInput("read", "{}"))} }
        let history = AssistantChunkCoalescer.Coalesce([]CanonicalMessage{before, signed, after, signed}, ClientKind.Anthropic)
        if ordered {
            Assert.Equal(4, history.Count)
            Assert.Same(before, history[0])
            Assert.Same(signed, history[1])
            Assert.Same(after, history[2])
            Assert.Same(signed, history[3])
            return
        }
        Assert.Equal(3, history.Count)
        Assert.Same(before, history[0])
        Assert.Equal("signedafter", Assert.IsType[TextContent](history[1].Content).Value)
        Assert.Equal(signed.ReasoningOpaque, history[1].ReasoningOpaque)
        Assert.Same(signed.ReasoningBlocks, history[1].ReasoningBlocks)
        Assert.Same(signed, history[2])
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
