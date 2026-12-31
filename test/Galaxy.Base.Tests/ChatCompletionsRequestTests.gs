package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Agent
import Galaxy.Runtime.Core.Providers
import Galaxy.Runtime.Replay
import Galaxy.Testing.Common
import System
import System.Text
import System.Text.Json
import Xunit

public class ChatCompletionsRequestTests {
    @Fact
    public func BuildsWireBodyWithoutRuntimeFields() {
        let converter = ChatCompletionsConverter()
        let request = JsonElement.Parse("{\"model\":\"test-model\",\"max_tokens\":42,\"phase\":\"generation\"," +
            "\"messages\":[{\"role\":\"system\",\"content\":{\"blocks\":[{\"content\":\"one\"},{\"content\":\"\"}]}}, " +
            "{\"role\":\"system\",\"content\":\"two\",\"cache_control\":{\"type\":\"ephemeral\"}}, " +
            "{\"role\":\"assistant\",\"content\":\"ok\",\"reasoning_text\":\"reasoning\",\"reasoningBlocks\":{}," +
            "\"serverTools\":{},\"apiCallId\":\"a\",\"providerId\":\"b\",\"phase\":\"p\"," +
            "\"responses_message_status\":\"completed\",\"encrypted_content\":\"c\",\"reasoning_opaque\":\"opaque\"," +
            "\"galaxyCompactionInstruction\":true,\"tool_calls\":[{\"id\":\"a\",\"caller\":{\"type\":\"program\"}," +
            "\"type\":\"function\",\"function\":{\"name\":\"now\",\"arguments\":\"{\\\"phase\\\":1}\"}}]}], " +
            "\"tools\":[{\"type\":\"function\",\"defer_loading\":true,\"function\":{\"name\":\"later\"}}, " +
            "{\"type\":\"function\",\"galaxy_tool_namespace\":{\"name\":\"fixture\"},\"function\":{\"name\":\"now\"," +
            "\"parameters\":{\"type\":\"object\",\"properties\":{\"providerId\":{\"type\":\"string\"}}}}}]}")
        let wire = converter.Project(request).Body
        let expected = "{\"model\":\"test-model\",\"max_tokens\":42,\"messages\":[" +
            "{\"role\":\"system\",\"content\":\"one\\n\\ntwo\"}," +
            "{\"role\":\"assistant\",\"content\":\"ok\",\"tool_calls\":[{\"id\":\"a\",\"type\":\"function\"," +
            "\"function\":{\"name\":\"now\",\"arguments\":\"{\\\"phase\\\":1}\"}}],\"reasoning_content\":\"reasoning\"}]," +
            "\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"now\"," +
            "\"parameters\":{\"type\":\"object\",\"properties\":{\"providerId\":{\"type\":\"string\"}}}}}]}"
        Assert.Equal(expected, Encoding.UTF8.GetString(ProviderRequestJson.Serialize(wire, modelVisible: true)))
        Assert.Equal(SystemMessageKind.Single, converter.SystemMessages)
    }

    @Fact
    public func RelocatesImagesAfterParallelToolResults() {
        let converter = ChatCompletionsConverter()
        let source = JsonElement.Parse("{\"messages\":[{\"role\":\"assistant\",\"content\":null}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":[{\"type\":\"text\",\"text\":\"first\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AA==\",\"galaxyScreenshot\":true}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"b\",\"content\":[{\"type\":\"text\",\"text\":\"second\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AQ==\"}}]}," +
            "{\"role\":\"user\",\"content\":\"continue\"}]}")
        let result = converter.Project(source)
        let messages = result.Body.GetProperty("messages")
        Assert.Equal(6, messages.GetArrayLength())
        Assert.Equal("first", messages[1].GetProperty("content").GetString())
        Assert.Equal("second", messages[2].GetProperty("content").GetString())
        Assert.Equal("user", messages[3].GetProperty("role").GetString())
        let screenshot = InterfaceStrings.Format(StringKeys.S06_002)
        let generic = InterfaceStrings.Format(StringKeys.S06_001)
        Assert.Equal("Here is a screenshot:", screenshot)
        Assert.Equal("Here is an image:", generic)
        Assert.Equal(screenshot, messages[3].GetProperty("content")[0].GetProperty("text").GetString())
        Assert.Equal(generic, messages[4].GetProperty("content")[0].GetProperty("text").GetString())
        Assert.Equal("continue", messages[5].GetProperty("content").GetString())
        Assert.Equal(0, result.Relocations[3].ResultIndex)
        Assert.Equal(0, result.Relocations[3].ImageIndex)
        Assert.Equal(1, result.Relocations[4].ResultIndex)
        Assert.Equal(0, result.Relocations[4].ImageIndex)
        Assert.DoesNotContain("galaxyScreenshot", result.Body.GetRawText())
        Assert.Equal("image_url", source.GetProperty("messages")[1].GetProperty("content")[1].GetProperty("type").GetString())
    }

    @Fact
    public func KeepsImagesAndSeparateSystemMessagesWhenSupported() {
        let config = ProviderConfig{Type: ProviderConfigType("openai"), BaseUrl: "http://127.0.0.1:8000/v1",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"multiple_system_messages\":true,\"multimodal_tool_results\":true}}")}
        using let binding = ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), _ -> {})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let key = ProviderKey("fixture", binding.Binding.Kind)
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, binding)})
        using let turn = fetch.CreateProviderTurn(providers, key, "fixture/test", "test", "test", nil, _ -> nil)
        let source = JsonElement.Parse("{\"messages\":[{\"role\":\"system\",\"content\":\"one\"}," +
            "{\"role\":\"system\",\"content\":\"two\"},{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":[" +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AA==\",\"description\":\"description\"}}]}]}")
        let attempt = turn.PrepareAttempt(source)
        let wire = JsonElement.Parse(attempt.WireBody.Span)
        let messages = wire.GetProperty("messages")
        Assert.Equal(SystemMessageKind.Single, turn.Route.SystemMessages)
        Assert.Equal(SystemMessageKind.Multiple, turn.Converter.SystemMessages)
        Assert.Equal(3, messages.GetArrayLength())
        Assert.Equal("one", messages[0].GetProperty("content").GetString())
        Assert.Equal("two", messages[1].GetProperty("content").GetString())
        Assert.Equal("image_url", messages[2].GetProperty("content")[0].GetProperty("type").GetString())
        Assert.DoesNotContain("description", wire.GetRawText())
        Assert.Empty(attempt.ChatProjection!!.Relocations)
    }

    @Fact
    public func ReferenceFallbackPreservesNativeHistory() {
        let converter = ChatCompletionsConverter()
        let source = JsonElement.Parse("{\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":[" +
            "{\"type\":\"tool_reference\",\"tool_name\":\"read\"},{\"type\":\"tool_reference\",\"tool_name\":\"find\"}," +
            "{\"type\":\"tool_reference\",\"tool_name\":\"read\"}]},{\"role\":\"tool\",\"tool_call_id\":\"b\",\"content\":[" +
            "{\"type\":\"tool_reference\",\"tool_name\":\"\"}]},{\"role\":\"tool\",\"tool_call_id\":\"c\",\"content\":[]}]}")
        let converted = converter.Project(source).Body.GetProperty("messages")
        let found = InterfaceStrings.Format(StringKeys.S06_008,
            []StringSlot{StringSlot("n", "3"), StringSlot("names", "read, find, read")})
        let unavailable = InterfaceStrings.Format(StringKeys.S06_009)
        Assert.Equal("Found 3 matching tool(s): read, find, read", found)
        Assert.Equal("Tool search results are no longer available.", unavailable)
        Assert.Equal(found, converted[0].GetProperty("content").GetString())
        Assert.Equal(unavailable, converted[1].GetProperty("content").GetString())
        Assert.Equal("", converted[2].GetProperty("content").GetString())
        Assert.Equal("tool_reference", source.GetProperty("messages")[0].GetProperty("content")[0].GetProperty("type").GetString())
        let native = ChatCompletionsConverter(nativeToolReferences: true)
        Assert.Equal(3, native.Project(source).Body.GetProperty("messages")[0].GetProperty("content").GetArrayLength())
    }

    @Fact
    public func PreparedAttemptMatchesParallelImagesAtTheirExactOrigins() {
        let config = ProviderConfig{Type: ProviderConfigType("openai"), BaseUrl: "http://127.0.0.1:8000/v1",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")}
        let redaction = RedactionFilter(TimeProvider.System)
        using let binding = ProviderConfiguration.Validate(config, redaction, _ -> {})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let key = ProviderKey("fixture", binding.Binding.Kind)
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, binding)})
        using let turn = fetch.CreateProviderTurn(providers, key, "fixture/test", "test", "test", nil, _ -> nil)
        let source = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"show both\"}," +
            "{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[" +
            "{\"id\":\"a\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}," +
            "{\"id\":\"b\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":[{\"type\":\"text\",\"text\":\"first\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AA==\",\"galaxyScreenshot\":true}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,Ag==\",\"description\":\"Surviving image\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"b\",\"content\":[{\"type\":\"text\",\"text\":\"second\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AQ==\",\"description\":\"Second image\"}}]}," +
            "{\"role\":\"user\",\"content\":\"continue\"}]}")
        let attempt = turn.PrepareAttempt(turn.PrepareHistory(source, nil))
        let context = TurnAttemptContext("turn", ScriptedModelClient.Config(), ContinuationState(), "turnStart")
        let replay = ModelReplayRequest(attempt.Repeat(nil, nil), turn, context)
        let recording = "format: 1\nruntimeVersion: test\nconversations:\n  - messages:\n" +
            "      - {role: user, content: show both}\n" +
            "      - {role: assistant, toolCalls: [{id: toolcall_0, name: view, arguments: '{}'}, {id: toolcall_1, name: view, arguments: '{}'}]}\n" +
            "      - {role: tool, toolCallId: toolcall_0, content: first, sourceImageCount: 2}\n" +
            "      - {role: tool, toolCallId: toolcall_1, content: second, sourceImageCount: 1}\n" +
            "      - {role: user, content: \"Here is a screenshot:\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 0}}\n" +
            "      - {role: user, content: \"Surviving image\\n[image]\", relocatedImage: {resultIndex: 0, imageIndex: 1}}\n" +
            "      - {role: user, content: \"Second image\\n[image]\", relocatedImage: {resultIndex: 1, imageIndex: 0}}\n" +
            "      - {role: user, content: continue}\n" +
            "      - {role: assistant, content: done}\n"
        let matcher = ReplayMatcher(RecordingIndex(RecordingReader.Parse(Encoding.UTF8.GetBytes(recording))), redaction)
        let wire = JsonElement.Parse(attempt.WireBody.Span)
        Assert.True(JsonElement.DeepEquals(wire.GetProperty("messages"), replay.ComparisonBody.GetProperty("messages")))
        Assert.Equal(5, replay.CanonicalBody.GetProperty("messages").GetArrayLength())
        Assert.DoesNotContain("galaxySourceImageIndex", wire.GetRawText())
        Assert.IsType[ReplayMatchedReply](ReplayTransportFactory.Compare(matcher, replay))
        let wrongOrigins = recording.Replace("resultIndex: 0, imageIndex: 0}}\n", "resultIndex: 1, imageIndex: 0}}\n")
            .Replace("Second image\\n[image]\", relocatedImage: {resultIndex: 1", "Second image\\n[image]\", relocatedImage: {resultIndex: 0")
        let wrong = ReplayMatcher(RecordingIndex(RecordingReader.Parse(Encoding.UTF8.GetBytes(wrongOrigins))), redaction)
        Assert.IsType[ReplayMatchMiss](ReplayTransportFactory.Compare(wrong, replay))

        let retry = turn.PrepareAttempt(turn.PrepareHistory(source, nil, nil, sizeShape: RequestHistoryShape(OmitBinaryCount: 1)))
        let resized = ModelReplayRequest(retry, turn, context)
        let first = resized.ComparisonBody.GetProperty("messages")[4].GetProperty("content")[0]
        Assert.Equal("Surviving image", first.GetProperty("text").GetString())
        Assert.Equal((0, 1), resized.RelocatedImages!![4])
        Assert.IsType[ReplayMatchedReply](ReplayTransportFactory.Compare(matcher, resized))
    }

    private const UserThenError string = "format: 1\nruntimeVersion: test\nconversations:\n  - messages:\n" +
        "      - {role: user, content: first}\n" +
        "    error: {status: 400, code: invalid_request_error, message: Fixture rejects the run.}\n"

    private func ChatReplayRequest(source string) (ModelReplayRequest, RedactionFilter) {
        let config = ProviderConfig{Type: ProviderConfigType("openai"), BaseUrl: "http://127.0.0.1:8000/v1"}
        let redaction = RedactionFilter(TimeProvider.System)
        using let binding = ProviderConfiguration.Validate(config, redaction, _ -> {})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let key = ProviderKey("fixture", binding.Binding.Kind)
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, binding)})
        using let turn = fetch.CreateProviderTurn(providers, key, "fixture/test", "test", "test", nil, _ -> nil)
        let attempt = turn.PrepareAttempt(turn.PrepareHistory(JsonElement.Parse(source), nil))
        let context = TurnAttemptContext("turn", ScriptedModelClient.Config(), ContinuationState(), "turnStart")
        return (ModelReplayRequest(attempt, turn, context), redaction)
    }

    @Fact
    public func ReplayMissOnAWireWithoutARendererReportsTheLiveCountAndClosest() {
        let (request, redaction) = ChatReplayRequest("{\"messages\":[{\"role\":\"user\",\"content\":\"first\"}," +
            "{\"role\":\"assistant\",\"content\":\"between\"},{\"role\":\"user\",\"content\":\"second\"}]}")
        Assert.Equal("chat", request.Wire)
        let launch = LaunchConfiguration()
        launch.ReplayIndex = RecordingIndex(RecordingReader.Parse(Encoding.UTF8.GetBytes(UserThenError)))
        let dispatch = ReplayTransportFactory().Create(launch, redaction)!!
        for _ in 0 ... 2 {
            let reply = Assert.IsType[ModelReplayReply](dispatch(request))
            Assert.True(reply.IsMiss)
            Assert.Equal(3, reply.MissMessages)
            let closest = Assert.IsType[ModelReplayClosest](reply.MissClosest)
            Assert.Equal(0, closest.Conversation)
            Assert.Equal(1, closest.Position)
            Assert.Equal("between", closest.Actual!!.GetProperty("content").GetString())
        }
    }

    @Fact
    public func MissOnlyComparisonLeavesARecordedErrorAnswerable() {
        let (request, redaction) = ChatReplayRequest("{\"messages\":[{\"role\":\"user\",\"content\":\"first\"}]}")
        let matcher = ReplayMatcher(RecordingIndex(RecordingReader.Parse(Encoding.UTF8.GetBytes(UserThenError))), redaction)
        let counted = Assert.IsType[ReplayMatchMiss](ReplayTransportFactory.Compare(matcher, request, missOnly: true))
        Assert.Equal(1, counted.Messages)
        Assert.Equal(1, counted.Closest!!.Position)
        Assert.IsType[ReplayMatchedError](ReplayTransportFactory.Compare(matcher, request))
        Assert.IsType[ReplayMatchMiss](ReplayTransportFactory.Compare(matcher, request))
    }

    @Fact
    public func ChatRelocatesHttpsImagesAndUsesScreenshotLeadInAtTheCap() {
        let raw = JsonElement.Parse("{\"messages\":[{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[" +
            "{\"id\":\"a\",\"type\":\"function\",\"function\":{\"name\":\"view\",\"arguments\":\"{}\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"a\",\"content\":[" +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://images.invalid/photo.png\",\"description\":\"Photo\"}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://images.invalid/capture.png\",\"galaxyScreenshot\":true,\"description\":\"Ignored\"}}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"http://images.invalid/private.png\"}}]}]}")
        let options = HistoryPreparationOptions(ClientKind.Chat, ProviderType.OpenAi, "fixture", true, MaxPromptImages: 1L)
        let result = ChatCompletionsConverter().Project(HistoryPreparation.PrepareRequest(raw, nil, options))
        let messages = result.Body.GetProperty("messages")
        let content = messages[1].GetProperty("content").GetString()
        Assert.StartsWith("Here is a screenshot:\n\nYou've reached the maximum number of images you can view (1)", content)
        Assert.Contains("I can't provide this external image for you to see directly.", content)
        let relocated = messages[2].GetProperty("content")
        Assert.Equal("Photo", relocated[0].GetProperty("text").GetString())
        Assert.Equal("https://images.invalid/photo.png", relocated[1].GetProperty("image_url").GetProperty("url").GetString())
        Assert.DoesNotContain("capture.png", result.Body.GetRawText())
    }
}
