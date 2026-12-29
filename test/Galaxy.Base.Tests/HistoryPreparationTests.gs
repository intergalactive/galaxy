package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class HistoryPreparationTests {
    private const Interrupted string = "The execution of this tool, or a previous tool was interrupted."
    private const ImageOmitted string = "<an image attachment was omitted from this request because image input is unavailable for the current model>"

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func AnthropicToolImageRequestGolden(vision bool) {
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQKLgAAAH8AVl9dcI/AAAAAElFTkSuQmCC"
        let inaccessible = "http://images.invalid/private.png"
        let body = JsonElement.Parse("{\"model\":\"claude-sonnet-4-5\",\"max_tokens\":2048,\"messages\":[" +
            "{\"role\":\"user\",\"content\":\"start\"},{\"role\":\"assistant\",\"content\":null," +
            "\"tool_calls\":[{\"type\":\"function\",\"id\":\"call_image\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"call_image\",\"content\":[{\"type\":\"text\",\"text\":\"output\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$png\"}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$png\"}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"$inaccessible\"}}]}]}")
        let prepared = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Anthropic, ProviderType.Anthropic, "claude-sonnet-4-5", vision, MaxPromptImages: 1L))
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("claude-sonnet-4-5", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let wire = AnthropicConverter(_ -> throw System.NotSupportedException()).ToWireRequest(prepared, ProviderWireOptions(2048.0, nil, caps))
        let actual = wire.GetProperty("messages")[2].GetProperty("content")[0]

        let encodeText = (text string) -> "{\"type\":\"text\",\"text\":" + JsonSerializer.Serialize(text) + "}"
        let parts = if vision {
            let cap = "You've reached the maximum number of images you can view (1) so I can't provide the image for you to see."
            let external = "Here is the image url: $inaccessible\n\nI can't provide this external image for you to see directly."
            Assert.Equal(cap, InterfaceStrings.Format(StringKeys.S18_015, []StringSlot{StringSlot("max images", "1")}))
            Assert.Equal(external, InterfaceStrings.Format(StringKeys.S18_016, []StringSlot{StringSlot("url", inaccessible)}))
            let capped = InterfaceStrings.Format(StringKeys.S06_001) + "\n\n" + cap
            encodeText("output") + ",{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"$png\"}}," +
                encodeText(capped) + "," + encodeText(external)
        } else { encodeText("output\n" + InterfaceStrings.Format(StringKeys.S18_013)) }
        let expected = JsonElement.Parse("{\"type\":\"tool_result\",\"tool_use_id\":\"call_image\",\"content\":[$parts]," +
            "\"cache_control\":{\"type\":\"ephemeral\"}}")
        Assert.True(JsonElement.DeepEquals(expected, actual), actual.GetRawText())
    }

    @Fact
    public func RequestShapePreservesSignedReplayCurrentInputsAndDurableHistory() {
        let binary = PartsContent([]ContentPart{ImagePart("data:image/png;base64,QQ==", nil)})
        let signed = ReasoningEnvelope(ReasoningFamily.AnthropicMessages,
            []JsonElement{JsonElement.Parse("{\"type\":\"thinking\",\"signature\":\"required\"}")})
        let history = ImmutableList.Create[CanonicalMessage](
            CanonicalMessage(MessageRole.User, TextContent("earlier question")),
            CanonicalMessage(MessageRole.Assistant, binary, ReasoningText: "bound", ReasoningBlocks: signed),
            CanonicalMessage(MessageRole.Assistant, TextContent("prior answer"), ReasoningText: "removable"),
            CanonicalMessage(MessageRole.User, binary),
            CanonicalMessage(MessageRole.User, TextContent("current input"), Durability: MessageDurability.RequestOnly))
        let shaped = RequestHistoryShaping.Apply(history, RequestHistoryShape(OmitBinaryCount: 1, StripReasoning: true), nil, nil, nil)
        Assert.Same(history[1], shaped[1])
        Assert.Same(signed, shaped[1].ReasoningBlocks)
        Assert.Null(shaped[2].ReasoningText)
        Assert.Same(history[3], shaped[3])
        Assert.Same(history[4], shaped[4])
        Assert.Equal("removable", history[2].ReasoningText)
    }

    @Theory
    @InlineData(nil)
    @InlineData("")
    @InlineData(" \t")
    @InlineData("keep this text")
    public func HistoricalImageOmissionPreservesTheSignedToolTurnOnTheWire(separator string?) {
        let thinking = "{ \"type\":\"thinking\", \"thinking\":\"\\u0061\\/\", \"signature\":\"s\\/\" }"
        let tool = "{\"type\":\"tool_use\",\"id\":\"call_read\",\"name\":\"read\",\"input\":{}}"
        let textPart = if separator == nil { "" } else {
            "{\"type\":\"text\",\"text\":" + JsonSerializer.Serialize(separator) + "},"
        }
        let body = JsonElement.Parse("{\"model\":\"claude-sonnet-4-5\",\"max_tokens\":2048,\"messages\":[" +
            "{\"role\":\"user\",\"content\":\"start\"},{\"role\":\"assistant\",\"content\":\"plain reply\"}," +
            "{\"role\":\"user\",\"content\":[$textPart{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,QQ==\"}}]}," +
            "{\"role\":\"assistant\",\"content\":null,\"reasoningBlocks\":{\"provider\":\"anthropic-messages\"," +
            "\"blocks\":[$thinking],\"orderedBlocks\":[$thinking,$tool]},\"tool_calls\":[{\"type\":\"function\"," +
            "\"id\":\"call_read\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"call_read\",\"content\":\"read result\"}," +
            "{\"role\":\"user\",\"content\":\"continue\"}],\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024}}")
        let prepared = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Anthropic, ProviderType.Anthropic, "claude-sonnet-4-5", true,
                SizeShape: RequestHistoryShape(OmitBinaryCount: 1)))
        let caps = ModelPolicyCatalog.BuiltIn.Resolve("claude-sonnet-4-5", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
        let converter = AnthropicConverter(_ -> throw System.NotSupportedException())
        let sent = converter.ToWireRequest(prepared, ProviderWireOptions(2048.0, nil, caps))
        let messages = sent.GetProperty("messages")
        Assert.Equal("user", messages[2].GetProperty("role").GetString())
        let text = messages[2].GetProperty("content")[0].GetProperty("text").GetString()
        Assert.Equal(if string.IsNullOrWhiteSpace(separator) { "[Attachment omitted]" } else { separator }, text)
        Assert.DoesNotContain("base64,QQ==", sent.GetRawText())
        let replayed = messages[3].GetProperty("content")
        Assert.Equal(thinking, replayed[0].GetRawText())
        Assert.Equal("call_read", replayed[1].GetProperty("id").GetString())
        let result = messages[4].GetProperty("content")[0]
        Assert.Equal("tool_result", result.GetProperty("type").GetString())
        Assert.Equal("call_read", result.GetProperty("tool_use_id").GetString())
        Assert.Contains("read result", result.GetRawText())
    }

    @Fact
    public func SizeProbeDoesNotBackfillImagesAtTheCap() {
        let imagePart = (i int32) -> "{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://images.invalid/$i.png\"}}"
        let historical = string.Join(",", Enumerable.Range(0, 4).Select(imagePart))
        let current = string.Join(",", Enumerable.Range(4, 50).Select(imagePart))
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"old\"},$historical]}," +
            "{\"role\":\"assistant\",\"content\":\"answer\"},{\"role\":\"user\",\"content\":[$current]}]}")
        let build = (shape RequestHistoryShape) -> {
            var available = 0
            var removed = 0
            let prepared = HistoryPreparation.PrepareRequest(body, nil,
                HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", true,
                    SizeShape: shape, OnBinaryRemoval: (count int32) -> { removed = count },
                    InspectRemovableBinaries: (count int32) -> { available = count }))
            var bytes = 28_000_000
            let wire = prepared.GetRawText()
            for i in 0 ... 3 {
                if wire.Contains("https://images.invalid/$i.png", System.StringComparison.Ordinal) { bytes += 3_000_000 }
            }
            if wire.Contains("https://images.invalid/53.png", System.StringComparison.Ordinal) { bytes += 20_000_000 }
            return SizeRecoveryCandidate(bytes, available, removed)
        }
        let initial = RequestHistoryShape()
        let candidate = build(initial)
        let decision = Assert.IsType[SizeRecoveryDecision](
            RequestSizeRecovery.Reactive(SizeRecoveryState(initial), candidate.Bytes, 413, true, false, build))
        Assert.Equal(3, decision.RemovedBinaries)
        Assert.Equal(28_000_000, build(decision.State.Shape).Bytes)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func SlottedHistoryKeepsCurrentBatchAttachmentsDuringSizeRecovery(finalRetry bool) {
        let layout = RequestSlotLayout()
        let old = List[ContentPart]()
        for i in 0 ... 50 { old.Add(ImagePart("https://images.invalid/$i.png", nil)) }
        let currentImage = ImagePart("https://images.invalid/current.png", nil)
        let currentFile = FilePart("current.pdf", "data:application/pdf;base64,QQ==")
        layout.Add(RequestSlot.C, CanonicalMessage(MessageRole.User, PartsContent(old)))
        layout.Add(RequestSlot.C, CanonicalMessage(MessageRole.Assistant, TextContent("prior answer")))
        layout.Add(RequestSlot.D1, CanonicalMessage(MessageRole.User, PartsContent([]ContentPart{currentFile})))
        layout.Add(RequestSlot.D5, CanonicalMessage(MessageRole.User, PartsContent([]ContentPart{currentImage})))
        let history = layout.Build()
        var removed = 0
        let outgoing = HistoryPreparation.Prepare(history,
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", true,
                OmitHistoricalBinaries: finalRetry, SizeShape: RequestHistoryShape(OmitBinaryCount: 50),
                OnBinaryRemoval: (count int32) -> { removed = count }))
        Assert.Equal(50, removed)
        Assert.Equal([]string{"C", "C", "D1", "D5"}, outgoing.Select(message -> message.Slot?.ToString() ?? "").ToArray())
        Assert.Same(currentFile, Assert.Single(Assert.IsType[PartsContent](outgoing[2].Content).Value))
        if finalRetry {
            Assert.Same(currentImage, Assert.Single(Assert.IsType[PartsContent](outgoing[3].Content).Value))
        } else {
            Assert.Equal("", Assert.IsType[TextContent](outgoing[3].Content).Value)
        }
        Assert.Same(currentImage, Assert.Single(Assert.IsType[PartsContent](history[3].Content).Value))
    }

    @Theory
    @InlineData("anthropic", "blocks", "first|tail")
    @InlineData("responses", "blocks", "first|tail")
    @InlineData("websocket_responses", "blocks", "first|tail")
    @InlineData("interactions", "blocks", "first\n\ntail")
    @InlineData("chat", "blocks", "first\n\ntail")
    @InlineData("chat", "empty-blocks", "")
    @InlineData("anthropic", "string", "plain text")
    @InlineData("interactions", "string", "plain text")
    @InlineData("anthropic", "empty-blocks", "")
    @InlineData("interactions", "empty-blocks", "")
    @InlineData("anthropic", "empty-string", "")
    @InlineData("interactions", "missing", "")
    public func PreparedSystemPrefixFollowsWireKind(wire string, input string, expected string) {
        let binding = switch wire {
            case "anthropic": ProviderBinding("anthropic", ProviderKind.Anthropic, "messages", "http")
            case "interactions": ProviderBinding("google", ProviderKind.Google, "completions", "http")
            case "chat": ProviderBinding("openai", ProviderKind.OpenAi, "completions", "http")
            default: ProviderBinding("openai", ProviderKind.OpenAi, "responses",
                if wire == ClientKind.WebSocketResponses { "websockets" } else { "http" })
        }
        let route = ProviderPlanning.Route(binding)
        Assert.Equal(wire, route.ClientKind)
        let converter = AnthropicConverter(_ -> throw System.NotSupportedException())
        let kind = switch wire {
            case "anthropic": converter.SystemMessages
            case "chat": ChatCompletionsConverter().SystemMessages
            default: route.SystemMessages
        }
        let prompt MessageContent? = switch input {
            case "blocks": SegmentedSystemContent([]SystemBlock{
                SystemBlock.Create("", true), SystemBlock.Create("first", true), SystemBlock.Create("", false),
                SystemBlock.Create("tail", false), SystemBlock.Create("", false)
            })
            case "empty-blocks": SegmentedSystemContent([]SystemBlock{SystemBlock.Create("", true)})
            case "string": TextContent("plain text")
            case "empty-string": TextContent("")
            default: nil
        }
        let expectedPrefix = if expected.Length == 0 { System.Array.Empty[string]() } else { expected.Split('|') }
        let body = JsonElement.Parse("{\"model\":\"fixture\",\"messages\":[{\"role\":\"user\",\"content\":\"question\"}]}")
        let request = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(route.ClientKind!!, binding.Type, "fixture", false), prompt, kind)
        let messages = request.GetProperty("messages")
        Assert.Equal(expectedPrefix.Length, HistoryPreparation.SystemPrefixLength(request))
        Assert.Equal(expectedPrefix.Length + 1, messages.GetArrayLength())
        for i in 0 ... expectedPrefix.Length {
            Assert.Equal("system", messages[i].GetProperty("role").GetString())
            Assert.Equal(expectedPrefix[i], messages[i].GetProperty("content").GetString())
        }
        Assert.Equal("user", messages[expectedPrefix.Length].GetProperty("role").GetString())
        if wire == "anthropic" {
            let caps = ModelPolicyCatalog.BuiltIn.Resolve("fixture", ProviderType.Anthropic, CatalogVendor.Anthropic).Capabilities
            let sent = converter.ToWireRequest(request, ProviderWireOptions(42.0, nil, caps))
            if expectedPrefix.Length == 0 { Assert.False(sent.TryGetProperty("system", out _)) }
            else {
                Assert.Equal[string](expectedPrefix,
                    sent.GetProperty("system").EnumerateArray().Select(block -> block.GetProperty("text").GetString()!!))
            }
        }
    }

    @Fact
    public async func RequestSynthesizesDanglingResultWithoutChangingTheEventLog() Task {
        let session = RegistryKey.Issue("history")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(session, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let request = JsonElement.Parse("{\"messageId\":\"a\",\"content\":\"\",\"toolRequests\":" +
            "[{\"toolCallId\":\"pending\",\"name\":\"read\",\"arguments\":{}}]}")
        let _ = await core.EmitAsync(session.Id, EventEmission("assistant.message", request), CancellationToken.None)
        using let writer = core.AdmitRun()!!
        using let run = writer.BeginConversation()
        let before = core.ReadConversation()
        let log = core.Tail(10).Select(record -> record.Snapshot().Data.GetRawText()).ToArray()
        let canonical = HistoryPreparation.PrepareRequest(JsonElement.Parse("{\"model\":\"fixture\"}"), run,
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", false))
        let messages = canonical.GetProperty("messages")
        Assert.Equal(2, messages.GetArrayLength())
        Assert.Equal("assistant", messages[0].GetProperty("role").GetString())
        Assert.Equal("pending", messages[1].GetProperty("tool_call_id").GetString())
        Assert.Equal(Interrupted, messages[1].GetProperty("content").GetString())
        Assert.Same(before, core.ReadConversation())
        Assert.Single(before.ChatMessages)
        let records = core.Tail(10).Select(record -> record.Snapshot()).ToArray()
        Assert.Equal[string](log, records.Select(event -> event.Data.GetRawText()))
        Assert.Single(ConversationReducer.Replay(records).ChatMessages)
    }

    @Theory
    @InlineData("chat", 1)
    @InlineData("responses", 2)
    public func CoalescesBeforeMatchingAndRemapsReusedIdsByOccurrence(wire string, assistantCount int32) {
        let first = ToolCall("same", FunctionInput("read", "{}"))
        let second = ToolCall("same", FunctionInput("read", "{}"))
        let a = CanonicalMessage(MessageRole.Assistant, TextContent("first "), ToolCalls: []ToolCall{first},
            ApiCallId: "batch", ProviderId: "fixture")
        let b = a with { Content = TextContent("second"), ToolCalls = []ToolCall{second} }
        let injection = CanonicalMessage(MessageRole.User, TextContent("post-tool context"))
        let cancel = CanonicalMessage(MessageRole.Tool, TextContent("Tool cancelled itself."), ToolCallId: "same", PairedCall: first)
        let done = CanonicalMessage(MessageRole.Tool, TextContent("done"), ToolCallId: "same", PairedCall: second)
        let orphan = done with { ToolCallId = "orphan", PairedCall = nil }
        let history = ImmutableList.Create[CanonicalMessage](a, b, injection, done, orphan, cancel)

        let outgoing = HistoryPreparation.Prepare(history, HistoryPreparationOptions(wire, ProviderType.OpenAi, "fixture", true))
        Assert.Equal(assistantCount, outgoing.Count(message -> message.Role == MessageRole.Assistant))
        let calls = outgoing.Where(message -> message.Role == MessageRole.Assistant).SelectMany(message -> message.ToolCalls!!).ToArray()
        Assert.NotEqual(calls[0].Id, calls[1].Id)
        let firstResult = outgoing[1]
        let secondResult = outgoing[outgoing.Count - 2]
        Assert.Equal(calls[0].Id, firstResult.ToolCallId)
        Assert.Equal(calls[1].Id, secondResult.ToolCallId)
        Assert.Equal("Tool cancelled itself.", Assert.IsType[TextContent](firstResult.Content).Value)
        Assert.Equal("done", Assert.IsType[TextContent](secondResult.Content).Value)
        Assert.Same(injection, outgoing[outgoing.Count - 1])
        Assert.Equal(assistantCount + 3, outgoing.Count)
        if assistantCount == 1 { Assert.Equal("first second", Assert.IsType[TextContent](outgoing[0].Content).Value) }
        Assert.Equal("same", second.Id)
        Assert.Equal("orphan", history[4].ToolCallId)
    }

    @Fact
    public func VisionCapCountsImagesAcrossUserAndToolMessages() {
        let first = List[ContentPart]()
        for i in 0 ... 30 { first.Add(ImagePart("https://example.test/user/$i", nil)) }
        first.Add(FilePart("drawing.svg", "data:image/svg+xml;base64,PHN2Zy8+"))
        first.Add(ImagePart("data:image/svg+xml;base64,PHN2Zy8+", nil))
        let second = List[ContentPart]()
        for i in 0 ... 30 { second.Add(ImagePart("https://example.test/tool/$i", nil)) }
        second.Add(TextPart("trailing text"))
        let result = CanonicalMessage(MessageRole.Tool, PartsContent(second), ToolCallId: "image")
        let history = ImmutableList.Create[CanonicalMessage](CanonicalMessage(MessageRole.User, PartsContent(first)),
            Call("image"), result)
        let outgoing = HistoryPreparation.Prepare(history,
            HistoryPreparationOptions(ClientKind.Anthropic, ProviderType.Anthropic, "fixture", true))
        let user = Assert.IsType[PartsContent](outgoing[0].Content).Value
        let tool = Assert.IsType[PartsContent](outgoing[2].Content).Value
        Assert.Equal(30, user.OfType[ImagePart]().Count())
        Assert.Equal("drawing.svg", Assert.Single(user.OfType[FilePart]()).Filename)
        Assert.Equal(20, tool.OfType[ImagePart]().Count())
        Assert.Equal("https://example.test/tool/19", tool.OfType[ImagePart]().Last().Url)
        Assert.Equal("trailing text", Assert.IsType[TextPart](tool[tool.Count - 1]).Text)
        Assert.Equal(30, second.OfType[ImagePart]().Count())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func NonVisionReplacesEveryUserImageAndAppendsOneToolNotice(alreadyNoted bool) {
        let image = ImagePart("data:image/png;base64,AA==", nil)
        let user = CanonicalMessage(MessageRole.User, PartsContent([]ContentPart{image, TextPart("between"), image}))
        let resultText = if alreadyNoted { "output\n" + ImageOmitted } else { "output" }
        let result = CanonicalMessage(MessageRole.Tool, PartsContent([]ContentPart{TextPart(resultText), image, image}),
            ToolCallId: "image")
        let outgoing = HistoryPreparation.Prepare(ImmutableList.Create[CanonicalMessage](user, Call("image"), result),
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", false))
        let userParts = Assert.IsType[PartsContent](outgoing[0].Content).Value
        Assert.Equal[string]([]string{ImageOmitted, "between", ImageOmitted}, userParts.Select(part -> Assert.IsType[TextPart](part).Text))
        let resultPart = Assert.Single(Assert.IsType[PartsContent](outgoing[2].Content).Value)
        Assert.Equal("output\n" + ImageOmitted, Assert.IsType[TextPart](resultPart).Text)
        Assert.Equal(resultText, Assert.IsType[TextPart](Assert.IsType[PartsContent](result.Content).Value[0]).Text)
    }

    @Fact
    public func NonVisionToolResultKeepsAnExistingNoticeBeforeTrailingText() {
        let noted = "output\n" + ImageOmitted + "\r\n"
        let result = CanonicalMessage(MessageRole.Tool,
            PartsContent([]ContentPart{TextPart(noted), ImagePart("data:image/png;base64,AA==", nil), TextPart("tail")}),
            ToolCallId: "image")
        let outgoing = HistoryPreparation.Prepare(ImmutableList.Create[CanonicalMessage](Call("image"), result),
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", false))

        let parts = Assert.IsType[PartsContent](outgoing[1].Content).Value
        Assert.Equal[string]([]string{noted, "tail"}, parts.Select(part -> Assert.IsType[TextPart](part).Text))
    }

    @Theory
    @InlineData("anthropic")
    @InlineData("interactions")
    @InlineData("responses")
    public func PlacesInstructionsForDestinationWithoutRewritingHistory(wire string) {
        let history = ImmutableList.Create[CanonicalMessage](CanonicalMessage(MessageRole.System, TextContent("first")),
            CanonicalMessage(MessageRole.User, TextContent("prompt")),
            CanonicalMessage(MessageRole.Developer, TextContent("second")),
            CanonicalMessage(MessageRole.System, TextContent("third")))
        let outgoing = HistoryPreparation.Prepare(history,
            HistoryPreparationOptions(wire, ProviderType.Anthropic, "fixture", false))
        if wire != ClientKind.Interactions {
            Assert.Equal(history.Count, outgoing.Count)
            Assert.Same(history[1], outgoing[1])
            Assert.Same(history[2], outgoing[2])
            return
        }
        Assert.Equal(2, outgoing.Count)
        Assert.Equal(MessageRole.System, outgoing[0].Role)
        Assert.Equal("first\n\nsecond\n\nthird", Assert.IsType[TextContent](outgoing[0].Content).Value)
        Assert.Same(history[1], outgoing[1])
        Assert.Equal(MessageRole.Developer, history[2].Role)
    }

    @Fact
    public func ProjectsCompatibleReasoningAndSanitizesOnlySchemaNodes() {
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"assistant\",\"content\":\"text\",\"reasoning_opaque\":\"secret\"," +
            "\"reasoningBlocks\":{\"provider\":\"gemini-interactions\",\"blocks\":[{\"signature\":\"opaque\"}]}," +
            "\"tool_calls\":[{\"id\":\"patch\",\"type\":\"custom\",\"custom\":{\"name\":\"patch\",\"input\":\"a\\nb\"}}]}]," +
            "\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"patch\",\"parameters\":{\"type\":\"object\"," +
            "\"unknown\":true,\"properties\":{\"unknown\":{\"const\":{\"unknown\":true},\"unknown\":true}}}}}]}")
        let next = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Anthropic, ProviderType.Anthropic, "fixture", false))
        let assistant = next.GetProperty("messages")[0]
        Assert.False(assistant.TryGetProperty("reasoningBlocks", out _))
        Assert.False(assistant.TryGetProperty("reasoning_opaque", out _))
        let function = assistant.GetProperty("tool_calls")[0].GetProperty("function")
        Assert.Equal("a\nb", JsonElement.Parse(function.GetProperty("arguments").GetString()!!).GetProperty("input").GetString())
        let parameters = next.GetProperty("tools")[0].GetProperty("function").GetProperty("parameters")
        Assert.False(parameters.TryGetProperty("unknown", out _))
        let property = parameters.GetProperty("properties").GetProperty("unknown")
        Assert.False(property.TryGetProperty("unknown", out _))
        Assert.True(property.GetProperty("const").GetProperty("unknown").GetBoolean())
        Assert.True(body.GetProperty("messages")[0].TryGetProperty("reasoningBlocks", out _))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func ResponsesSanitizesFlatFunctionParametersWithoutTouchingOtherTools(explicitType bool) {
        let parameters = "\"parameters\":{\"type\":\"object\",\"unsupported\":true,\"properties\":{\"path\":{\"type\":\"string\"}}}"
        let kind = if explicitType { "\"type\":\"function\"," } else { "" }
        let flat = "{" + kind + "\"name\":\"read\"," + parameters + "}"
        let custom = "{\"type\":\"custom\",\"name\":\"raw\"," + parameters + "}"
        let body = JsonElement.Parse("{\"tools\":[" + flat + "," + custom + "]}")
        let outgoing = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Responses, ProviderType.OpenAi, "fixture", false)).GetProperty("tools")

        Assert.Equal("read", outgoing[0].GetProperty("name").GetString())
        let schema = outgoing[0].GetProperty("parameters")
        Assert.False(schema.TryGetProperty("unsupported", out _))
        Assert.Equal("string", schema.GetProperty("properties").GetProperty("path").GetProperty("type").GetString())
        Assert.Equal(custom, outgoing[1].GetRawText())
        Assert.True(body.GetProperty("tools")[0].GetProperty("parameters").GetProperty("unsupported").GetBoolean())
    }

    @Fact
    public func ExplicitAssistantMessagesPreserveCitationArrays() {
        let citations = "[{\"title\":\"first\"}, {\"title\":\"\\udfff\",\"page\":2}]"
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"assistant\",\"content\":\"answer\",\"citations\":$citations}]}")
        let outgoing = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", false))

        Assert.Equal(citations, outgoing.GetProperty("messages")[0].GetProperty("citations").GetRawText())
    }

    @Theory
    @InlineData("\"google\"", ProviderType.Google, true)
    @InlineData("\"google\"", ProviderType.GoogleVertex, false)
    @InlineData("\"google-vertex\"", ProviderType.GoogleVertex, true)
    @InlineData(nil, ProviderType.GoogleVertex, false)
    @InlineData("17", ProviderType.GoogleVertex, false)
    public func GeminiReplayUsesTheRecordedTypeNotTheReconfiguredProvider(recordedType string?, targetType string, keep bool) {
        let typeField = if recordedType != nil { ",\"providerType\":$recordedType" } else { "" }
        let raw = "{\"provider\":\"gemini-interactions\",\"blocks\":[{\"type\":\"thought\",\"signature\":\"opaque\"}]$typeField}"
        let data = JsonElement.Parse("{\"messageId\":\"reply\",\"providerId\":\"same-name\",\"content\":\"answer\"," +
            "\"reasoningBlocks\":$raw}")
        let replayed = ConversationReducer.Replay([]SessionEventEnvelope{
            SessionEventEnvelope{Type: "assistant.message", Data: data}
        }).ChatMessages
        let options = HistoryPreparationOptions(ClientKind.Interactions, targetType, "fixture", false,
            SourceProviderType: (_ string) -> targetType)
        let envelope = HistoryPreparation.Prepare(replayed, options)[0].ReasoningBlocks
        Assert.Equal(keep, envelope != nil)
        if keep { Assert.Equal(raw, envelope!!.Raw?.GetRawText()) }
        Assert.Equal(raw, Assert.Single(replayed).ReasoningBlocks!!.Raw?.GetRawText())
    }

    @Theory
    @InlineData("true", true)
    @InlineData("{\"enabled\":true}", true)
    @InlineData("{\"enabled\":false}", false)
    public func AnthropicRequestPreservesPdfTitleAndCitations(citations string, enabled bool) {
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":[{\"type\":\"file\",\"file\":" +
            "{\"filename\":\"fixture.pdf\",\"file_data\":\"data:application/pdf;base64,JVBERg==\"," +
            "\"title\":\"Quarterly report\",\"citations\":$citations}}]}]}")
        let prepared = HistoryPreparation.PrepareRequest(body, nil,
            HistoryPreparationOptions(ClientKind.Anthropic, ProviderType.Anthropic, "fixture", false))
        let file = prepared.GetProperty("messages")[0].GetProperty("content")[0].GetProperty("file")
        Assert.Equal("Quarterly report", file.GetProperty("title").GetString())
        Assert.Equal("fixture.pdf", file.GetProperty("filename").GetString())
        Assert.Equal(enabled, file.GetProperty("citations").GetBoolean())
    }

    private func Call(id string) CanonicalMessage ->
        CanonicalMessage(MessageRole.Assistant, ToolCalls: []ToolCall{ToolCall(id, FunctionInput("view", "{}"))})
}
