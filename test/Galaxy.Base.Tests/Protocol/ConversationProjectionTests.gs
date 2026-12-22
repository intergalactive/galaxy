package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ConversationProjectionTests {
    @Fact
    public async func RecordedLogReplaysLiveChatByteForByte() Task {
        let reader = EventEnvelopeReader()
        let recorded = List[SessionEventEnvelope]()
        for line in File.ReadLines(Path.Combine(AppContext.BaseDirectory, "conversation-recording.jsonl")) {
            let result = reader.Classify(JsonElement.Parse(line), int64(recorded.Count))
            Assert.Equal(RecordClassification.Keep, result.Classification)
            recorded.Add(result.Envelope!!)
        }
        let key = RegistryKey.Issue("projection")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        for envelope in recorded {
            let _ = await core.EmitAsync(key.Id, EventEmission(envelope.Type, envelope.Data,
                AgentId: envelope.AgentId, Id: envelope.Id, Timestamp: envelope.Timestamp,
                ParentId: envelope.ParentId, HasParent: true), CancellationToken.None)
        }
        let live = Bytes(core.ReadConversation())
        let replayed = Bytes(ConversationReducer.Replay(recorded))
        Assert.Equal[uint8](live, replayed)
        Assert.Equal("[{\"role\":\"user\",\"content\":\"Summarize the attached file.\\n\\n\\n\\n\\u003Ctagged_files\\u003E\\n* missing.txt (3 lines)\\n\\u003C/tagged_files\\u003E\"}," +
            "{\"role\":\"assistant\",\"content\":\"Only three\",\"galaxyInterruptedSeparator\":\"  \\n\"}]", Encoding.UTF8.GetString(live))
    }

    @Theory
    @InlineData("session.start", "{\"selectedModel\":\"m\",\"providerId\":\"p\",\"reasoningEffort\":\"high\",\"reasoningEffortModel\":\"m\",\"reasoningEffortManaged\":true,\"reasoningSummary\":\"concise\",\"contextTier\":\"long_context\"}", "selection")
    @InlineData("user.message", "{\"content\":\"original\",\"transformedContent\":\"model text\"}", "user")
    @InlineData("system.message", "{\"role\":\"developer\",\"name\":\"slot\",\"content\":\"new\"}", "system")
    @InlineData("assistant.turn_start", "{\"turnId\":\"t2\"}", "turn")
    @InlineData("assistant.message", "{\"messageId\":\"m2\",\"content\":\"\",\"toolRequests\":[{\"name\":\"read\",\"toolCallId\":\"a\"},{\"name\":\"render\",\"toolCallId\":\"b\",\"type\":\"custom\",\"arguments\":\"diagram\"}]}", "assistant")
    @InlineData("session.run_settled", "{}", "skip")
    @InlineData("session.holder_registered", "{}", "skip")
    @InlineData("attention.opened", "{}", "skip")
    @InlineData("attention.closed", "{}", "skip")
    @InlineData("github.watch_started", "{}", "skip")
    @InlineData("github.checks_reported", "{}", "skip")
    @InlineData("github.review_reported", "{}", "skip")
    @InlineData("github.watch_ended", "{}", "skip")
    public func ProjectionRows(tag string, raw string, effect string) {
        let initial = Apply(ConversationProjection.Empty, "system.message", "{\"role\":\"developer\",\"name\":\"slot\",\"content\":\"old\"}")
        let next = Apply(initial, tag, raw)
        switch effect {
            case "selection" {
                let selection = next.Selection!!
                Assert.Equal("m", selection.Model)
                Assert.Equal("p", selection.ProviderId)
                Assert.Equal("high", selection.ReasoningEffort)
                Assert.Equal("m", selection.ReasoningEffortModel)
                Assert.True(selection.ReasoningEffortManaged)
                Assert.Equal("concise", selection.ReasoningSummary)
                Assert.Equal("long_context", selection.ContextTier!!.GetString())
            }
            case "user" {
                Assert.Equal("original", Assert.Single(next.OriginalUserMessages).Content)
                Assert.Equal("original", Assert.Single(next.AutoApprovalHumanUserMessages).Content)
                Assert.Equal("model text", Assert.IsType[TextContent](Assert.Single(next.ChatMessages).Content).Value)
            }
            case "system" {
                let message = Assert.Single(next.SystemContextMessages).Value.Message
                Assert.Equal("new", Assert.IsType[TextContent](message.Content).Value)
                Assert.Empty(next.ChatMessages)
            }
            case "turn" {
                Assert.Equal("t2", next.TurnOutput!!.TurnId)
                Assert.False(next.TurnOutput!!.HasText)
            }
            case "assistant" {
                let message = Assert.Single(next.ChatMessages)
                let _ = Assert.IsType[NullContent](message.Content)
                Assert.Equal("{}", Assert.IsType[FunctionInput](message.ToolCalls!![0].Input).Arguments)
                Assert.Equal("diagram", Assert.IsType[CustomInput](message.ToolCalls!![1].Input).Input)
                Assert.Equal("render", next.ToolCalls["b"].Name)
            }
            default { Assert.Same(initial, next) }
        }
    }

    @Fact
    public func RootHistoryIgnoresSubagentsButRetainsTheirSharedObservations() {
        let root = Apply(ConversationProjection.Empty, "assistant.message", "{\"messageId\":\"root\",\"content\":\"root\"}")
        let child = Apply(root, "assistant.message", "{\"messageId\":\"child\",\"content\":\"child\"}", "child")
        Assert.Same(root, child)
        let assets = Apply(child, "session.binary_asset", "{\"assetId\":\"asset\",\"type\":\"image\",\"mimeType\":\"image/png\",\"data\":\"YQ==\"}", "child")
        let recovery = Apply(assets, "session.permission_recovery", "{\"episodeId\":\"step\"}", "child")
        Assert.True(recovery.BinaryAssets.ContainsKey("asset"))
        Assert.True(recovery.PermissionRecovery.ContainsKey("step"))
        Assert.Same(root.ChatMessages, recovery.ChatMessages)
        let prompt = Apply(recovery, "user.message", "{\"content\":\"look\",\"attachments\":[{\"type\":\"blob\",\"assetId\":\"asset\"}]}")
        let image = Assert.IsType[PartsContent](prompt.ChatMessages[1].Content).Value[2]
        Assert.Equal("data:image/png;base64,YQ==", Assert.IsType[ImagePart](image).Url)
    }

    @Theory
    @InlineData("command-check", true, true)
    @InlineData("schedule-daily", true, true)
    @InlineData("agent-review", true, false)
    @InlineData("automation-generated", true, false)
    @InlineData("future-source", false, false)
    public func OnlyRecognizedHumanOriginsAreApprovalEvidence(source string, original bool, human bool) {
        let state = Apply(ConversationProjection.Empty, "user.message", "{\"content\":\"request\",\"source\":\"$source\"}")
        Assert.Equal(original, state.OriginalUserMessages.Count == 1)
        Assert.Equal(human, state.AutoApprovalHumanUserMessages.Count == 1)
    }

    @Fact
    public func FrozenTaggedFilesProjectOneBlockAndDoNotMixInUnfrozenPaths() {
        let data = "{\"content\":\"display\",\"transformedContent\":\"model\",\"nativeDocumentPathFallbackPaths\":[\"fallback.pdf\"]," +
            "\"attachments\":[{\"type\":\"file\",\"path\":\"ignored.txt\"},{\"type\":\"file\",\"path\":\"fallback.pdf\"}," +
            "{\"type\":\"directory\",\"path\":\"dir\",\"taggedFilesEntry\":\"* dir (2 items)\"}]}"
        let payload = Apply(ConversationProjection.Empty, "user.message", data)
        Assert.Equal("model\n\n\n\n<tagged_files>\n* dir (2 items)\n* fallback.pdf\n</tagged_files>",
            Assert.IsType[TextContent](Assert.Single(payload.ChatMessages).Content).Value)
    }

    @Fact
    public func ReasoningEnvelopeProjectsVerbatimAndInterruptedReplyDiscardsCalls() {
        let reasoning = "{\"provider\":\"anthropic-messages\",\"orderedBlocks\":[{\"type\":\"thinking\",\"signature\":\"sig\"}],\"blocks\":[{\"thinking\":\"trace\"}],\"extra\":true}"
        let data = "{\"messageId\":\"m\",\"content\":\"answer \\t\",\"interrupted\":true,\"toolRequests\":[{\"toolCallId\":\"t\",\"name\":\"read\"}]," +
            "\"reasoningBlocks\":" + reasoning + "}"
        let state = Apply(ConversationProjection.Empty, "assistant.message", data)
        let projected = JsonElement.Parse(Encoding.UTF8.GetString(Bytes(state)))[0]
        Assert.Equal(reasoning, projected.GetProperty("reasoningBlocks").GetRawText())
        Assert.Equal("answer", projected.GetProperty("content").GetString())
        Assert.Equal(" \t", projected.GetProperty("galaxyInterruptedSeparator").GetString())
        Assert.False(projected.TryGetProperty("tool_calls", out _))
        Assert.Empty(state.ToolCalls)
    }

    @Theory
    @InlineData("{\"type\":\"future_attachment\"}", true)
    @InlineData("{\"type\":\"file\",\"taggedFilesEntry\":\"* file\",\"assetId\":\"asset\"}", false)
    public func UnsupportedAttachmentsAreNotLoaded(attachment string, skip bool) {
        let data = JsonElement.Parse("{\"content\":\"hi\",\"attachments\":[" + attachment + "]}")
        let wire = "{\"type\":\"user.message\",\"id\":\"00000000-0000-4000-8000-000000000001\"," +
            "\"timestamp\":\"2026-12-22T00:00:00.000Z\",\"parentId\":null,\"data\":" + data.GetRawText() + "}"
        let result = EventEnvelopeReader().Classify(JsonElement.Parse(wire), 0)
        Assert.Equal(if skip { RecordClassification.Skip } else { RecordClassification.Invalid }, result.Classification)
        let _ = Assert.Throws[ArgumentException](() -> EventEnvelopeWriter(ManualTimeProvider()).Create("user.message", data))
    }

    private func Apply(state ConversationProjection, tag string, raw string, agent string? = nil) ConversationProjection ->
        ConversationReducer.Apply(state, SessionEventEnvelope{Type: tag, AgentId: agent, Data: JsonElement.Parse(raw)})

    private func Bytes(state ConversationProjection) []uint8 {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        state.WriteChatMessages(writer)
        writer.Flush()
        return stream.ToArray()
    }
}
