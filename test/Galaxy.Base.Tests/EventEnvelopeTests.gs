package Galaxy.Base.Tests

import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Text.Json
import System.Text.RegularExpressions
import Xunit

public class EventEnvelopeTests {
    private const Id string = "f0a8eefa-a7c0-4b1c-8e41-77bc2e8f241d"
    private const Timestamp string = "2024-02-29T05:06:07.008Z"

    @Fact
    public func BridgeDurabilityAllowlistMatchesTheProtocolAndExcludesSchemaPins() {
        let durable = EventEnvelopeWriter.BridgeDurableTypes
        let expected = []string{
            "abort", "assistant.message", "assistant.reasoning", "assistant.turn_end", "assistant.turn_start",
            "hook.end", "hook.start", "session.binary_asset", "session.compaction_complete", "session.compaction_start",
            "session.context_cleared", "session.error", "session.info", "session.model_change", "session.permission_recovery",
            "session.truncation", "session.warning", "skill.context_delivered", "skill.context_delivered_ref", "skill.invoked",
            "skill.invoked_ref", "subagent.completed", "subagent.configured", "subagent.deselected", "subagent.failed",
            "subagent.selected", "subagent.started", "system.message", "tool.execution_complete",
            "tool.execution_start", "user.message"
        }
        Assert.Equal(expected.Length, durable.Count)
        for tag in expected {
            Assert.True(durable.Contains(tag), tag)
            Assert.False(SessionEventPersistence.IsAlwaysEphemeral(tag), tag)
        }
    }

    private func Json(text string) JsonElement {
        using let document = JsonDocument.Parse(text)
        return document.RootElement.Clone()
    }

    @Theory
    @InlineData("true")
    @InlineData("[\"view\",false,\"view\"]")
    @InlineData("null")
    @InlineData("[\"\"]")
    @InlineData("[\"view\",\"bad name\",\"view\"]")
    @InlineData("[\"café\"]")
    @InlineData("[\"view\\n\"]")
    @InlineData("[\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"]")
    public func GeneratedCompletionWriterRejectsReferencesThatHistoricalReadersAccept(references string) {
        let result = ToolExecutionResult{Content: "fallback", ToolReferences: Json(references)}
        let builder = ToolExecutionCompleteEventBuilder("call", true).WithResult(result)
        let error = Assert.Throws[InvalidOperationException](() -> builder.BuildRawData())
        Assert.Contains("data.result.toolReferences", error.Message)

        let data = "{\"toolCallId\":\"call\",\"success\":true,\"result\":{\"content\":\"fallback\",\"toolReferences\":$references}}"
        let live = Assert.Throws[ArgumentException](() -> EventEnvelopeWriter(ManualTimeProvider()).Create("tool.execution_complete", Json(data)))
        Assert.Contains("data.result.toolReferences", live.Message)
        let wire = Json("{\"type\":\"tool.execution_complete\",\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null,\"data\":$data}")
        let historical = EventEnvelopeReader().ClassifyDurable(wire, 0)
        Assert.Equal(RecordClassification.Keep, historical.Classification)
        Assert.Equal(references, historical.Envelope!!.Data.GetProperty("result").GetProperty("toolReferences").GetRawText())
    }

    @Fact
    public func GeneratedCompletionWriterRequiresTheFallbackAndKeepsOrderedReferences() {
        let names = Json("[\"view-A_1\",\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"view-A_1\"]")
        let result = ToolExecutionResult{ToolReferences: names}
        let builder = ToolExecutionCompleteEventBuilder("call", false).WithResult(result)
        let error = Assert.Throws[InvalidOperationException](() -> builder.BuildRawData())
        Assert.Contains("data.result.content", error.Message)
        let raw = Json("{\"toolCallId\":\"call\",\"success\":false,\"result\":{\"toolReferences\":[\"view\"]}}")
        let live = Assert.Throws[ArgumentException](() -> EventEnvelopeWriter(ManualTimeProvider()).Create("tool.execution_complete", raw))
        Assert.Contains("data.result.content", live.Message)

        result.Content = ""
        let written = builder.BuildRawData()
        Assert.Equal("", written.GetProperty("result").GetProperty("content").GetString())
        Assert.True(JsonElement.DeepEquals(names, written.GetProperty("result").GetProperty("toolReferences")))
        let liveWritten = EventEnvelopeWriter(ManualTimeProvider()).Create("tool.execution_complete", written)
        Assert.True(JsonElement.DeepEquals(written, liveWritten.Data))
    }

    @Fact
    public func CompletionLiveWriterAcceptsNullResultAsAbsent() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let raw = Json("{\"toolCallId\":\"call\",\"success\":false,\"result\":null}")
        let live = writer.Create("tool.execution_complete", raw)
        let receipt = writer.PrepareForPersistence(live)
        Assert.Equal(JsonValueKind.Null, receipt!!.Data.GetProperty("result").ValueKind)
    }

    @Fact
    public func WriterMintsV4AndPreservesPremintedIdentityAndWireOrder() {
        let clock = ManualTimeProvider(DateTimeOffset(2024, 2, 29, 6, 6, 7, 8, TimeSpan.FromHours(1)).AddTicks(9999))
        let writer = EventEnvelopeWriter(clock)
        let first = writer.Create("user.message", Json("{\"content\":\"hi\"}"), Id, nil)
        Assert.Equal(Id, first.Id)
        Assert.Equal(Timestamp, first.Timestamp)
        Assert.Null(first.ParentId)
        Assert.Null(first.Checkpoint)
        let json = JsonSerializer.Serialize(first, SessionEventsJsonContext.Default.SessionEventEnvelope)
        Assert.Equal("{\"type\":\"user.message\",\"data\":{\"content\":\"hi\"},\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}", json)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let next = writer.Create("assistant.message", Json("{\"messageId\":\"reply\",\"content\":\"\"}"))
        Assert.Matches("^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$", next.Id)
        Assert.Equal("2024-02-29T05:06:07.009Z", next.Timestamp)
        Assert.Equal(first.Id, next.ParentId)
    }

    @Fact
    public func CanonicalWriterRefinementsMatchLiveOutputButNotHistoricalSpellings() {
        using let schema = JsonDocument.Parse(ContractSchemaBundle.GetDocumentBytes("sessionEvents"))
        let definitions = schema.RootElement.GetProperty("definitions")
        let readerSchema = definitions.GetProperty("SessionEventEnvelope")
        let writerSchema = definitions.GetProperty("SessionEventWriterEnvelope")
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let _ = writer.Create("user.message", Json("{\"content\":\"\"}"))
        let envelope = writer.Create("assistant.message", Json("{\"messageId\":\"reply\",\"content\":\"\"}"))
        let wire = Json(JsonSerializer.Serialize(envelope, SessionEventsJsonContext.Default.SessionEventEnvelope))
        let properties = writerSchema.GetProperty("properties")
        for key in []string{"id", "timestamp", "parentId"} {
            Assert.Matches(properties.GetProperty(key).GetProperty("pattern").GetString()!!, wire.GetProperty(key).GetString()!!)
        }
        for field in readerSchema.GetProperty("properties").EnumerateObject() {
            if field.Name != "data" {
                Assert.Equal(field.Value.GetProperty("type").GetRawText(),
                    properties.GetProperty(field.Name).GetProperty("type").GetRawText())
            }
        }
        let historical = Json("{\"type\":\"future\",\"data\":{},\"parentId\":null,\"id\":\"${Id.ToUpperInvariant()}\"," +
            "\"timestamp\":\"2024-02-29T05:06+0530\"}")
        Assert.Equal(EnvelopeStatus.Valid, EventEnvelopeReader().Read(historical, 0).Status)
        Assert.False(Regex.IsMatch(historical.GetProperty("id").GetString()!!, properties.GetProperty("id").GetProperty("pattern").GetString()!!))
        Assert.False(Regex.IsMatch(historical.GetProperty("timestamp").GetString()!!,
            properties.GetProperty("timestamp").GetProperty("pattern").GetString()!!))
    }

    @Theory
    @InlineData("")
    @InlineData("F0A8EEFA-A7C0-4B1C-8E41-77BC2E8F241D")
    @InlineData("f0a8eefa-a7c0-1b1c-8e41-77bc2e8f241d")
    @InlineData("f0a8eefa-a7c0-4b1c-7e41-77bc2e8f241d")
    @InlineData("not-an-id")
    public func BadPremintedIdsDoNotAdvanceParent(id string) {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let payload = Json("{\"content\":\"\"}")
        let _ = Assert.Throws[ArgumentException](() -> writer.Create("user.message", payload, id, nil))
        Assert.Null(writer.Create("user.message", payload).ParentId)
    }

    @Fact
    public func OnlyDurablePublicEventsCanParent() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let data = Json("{}")
        let root = writer.Create("user.message", Json("{\"content\":\"\"}"))
        let idle = writer.Create("session.idle", data)
        Assert.True(idle.Ephemeral)
        Assert.Equal(root.Id, idle.ParentId)
        Assert.Null(writer.PrepareForPersistence(idle))
        idle.Ephemeral = false
        let _ = Assert.Throws[InvalidOperationException](() -> writer.PrepareForPersistence(idle))
        let transient = writer.Create("session.info", Json("{\"infoType\":\"notification\",\"message\":\"ok\"}"), nil, true)
        Assert.Equal(root.Id, transient.ParentId)
        let receipt = writer.Create("session.usage_record", data)
        Assert.Equal(root.Id, receipt.ParentId)
        Assert.NotNull(writer.PrepareForPersistence(receipt))
        let run = Json("{\"originatingMessageId\":\"message\",\"interactionId\":\"interaction\",\"kind\":\"message\"}")
        Assert.Equal(root.Id, writer.Create("session.run_started", run).ParentId)
        Assert.Equal(root.Id, writer.Create("assistant.message", Json("{\"messageId\":\"reply\",\"content\":\"\"}")).ParentId)
    }

    @Fact
    public func BridgeUsesTheParentClockAndChainAndNeverCopiesPrivateEnvelopeState() {
        let data = Json("{\"messageId\":\"reply\",\"content\":\"hello\"}")
        let child = EventEnvelopeWriter(ManualTimeProvider()).Create("assistant.message", data)
        child.Checkpoint = true
        let clock = ManualTimeProvider()
        clock.Advance(TimeSpan.FromHours(2))
        let writer = EventEnvelopeWriter(clock)
        let root = writer.Create("user.message", data)
        let _ = Assert.Throws[ArgumentException](() -> writer.Bridge(child, ""))
        let _ = Assert.Throws[ArgumentException](() -> writer.Bridge(child, "  "))
        let bridged = writer.Bridge(child, "agent-7")
        Assert.NotEqual(child.Id, bridged.Id)
        Assert.Equal(root.Timestamp, bridged.Timestamp)
        Assert.NotEqual(child.Timestamp, bridged.Timestamp)
        Assert.Equal(root.Id, bridged.ParentId)
        Assert.Equal("agent-7", bridged.AgentId)
        Assert.Equal(data.GetRawText(), bridged.Data.GetRawText())
        Assert.Null(bridged.Checkpoint)
        child.Ephemeral = true
        Assert.True(writer.Bridge(child, "agent-7").Ephemeral)
        Assert.Equal(bridged.Id, writer.Create("assistant.message", data).ParentId)
    }

    @Fact
    public func OmissionRepairsAlreadyQueuedChildrenAndPreservesLiveEnvelope() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let prompt = Json("{\"role\":\"system\",\"name\":\"main\",\"content\":\"hello\"}")
        let first = writer.Create("system.message", prompt)
        Assert.NotNull(writer.PrepareForPersistence(first))
        let other = writer.Create("system.message", Json("{\"role\":\"system\",\"name\":\"other\",\"content\":\"hello\"}"))
        Assert.NotNull(writer.PrepareForPersistence(other))
        let duplicate = writer.Create("system.message", prompt)
        let nextDuplicate = writer.Create("system.message", prompt)
        let queued = writer.CreateEvent(SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Notification), "queued")).Envelope
        Assert.Null(writer.PrepareForPersistence(duplicate))
        Assert.Null(writer.PrepareForPersistence(nextDuplicate))
        Assert.Equal(other.Id, writer.PrepareForPersistence(queued)!!.ParentId)
        Assert.Equal(nextDuplicate.Id, queued.ParentId)
        Assert.Equal(queued.Id, writer.Create("assistant.message", Json("{\"messageId\":\"reply\",\"content\":\"\"}")).ParentId)
    }

    @Fact
    public func QueuedEventCopiesRepairTheirOmittedParentByOccurrence() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let prompt = Json("{\"role\":\"system\",\"name\":\"bootstrap\",\"content\":\"first\"}")
        let first = writer.Create("system.message", prompt)
        Assert.NotNull(writer.PrepareForPersistence(first))
        let omitted = writer.Create("system.message", prompt)
        let queued = writer.CreateEvent(SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Notification), "before"))
        let edited = queued.TransformDataObject(obj -> { obj["message"] = "after" })
        let copied = edited.WithRawData(edited.RawData)
        let rebuilt = SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Notification), "after").Build(queued.Envelope)
        Assert.Null(writer.PrepareForPersistence(omitted))
        for event in []SessionEvent{edited, copied, rebuilt} {
            Assert.Equal(omitted.Id, event.Envelope.ParentId)
            let persisted = writer.PrepareForPersistence(event.Envelope)!!
            Assert.Equal(first.Id, persisted.ParentId)
            Assert.Equal("after", persisted.Data.GetProperty("message").GetString())
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func AdmittedKnownEventCannotLoseARequiredFieldInATransform(repairParent bool) {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        var expectedParent string? = nil
        var duplicate SessionEventEnvelope? = nil
        if repairParent {
            let prompt = Json("{\"role\":\"system\",\"content\":\"prompt\"}")
            let first = writer.Create("system.message", prompt)
            Assert.NotNull(writer.PrepareForPersistence(first))
            duplicate = writer.Create("system.message", prompt)
            expectedParent = first.Id
        }
        let original = writer.CreateEvent(SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Notification), "before"))
        let next = writer.Create("user.message", Json("{\"content\":\"\"}"))
        if let omitted = duplicate {
            Assert.Equal(omitted.Id, original.Envelope.ParentId)
            Assert.Null(writer.PrepareForPersistence(omitted))
        }
        let persisted = writer.PrepareForPersistence(original.Envelope)!!
        Assert.Equal(expectedParent, persisted.ParentId)
        if repairParent { Assert.NotSame(original.Envelope, persisted) }
        let event = SessionEvent.FromEnvelope(persisted)
        let error = Assert.Throws[ArgumentException](() -> event.TransformDataObject(obj -> {
            let _ = obj.Remove("message")
        }))
        Assert.Contains("data.message", error.Message, StringComparison.Ordinal)
        Assert.Equal("before", persisted.Data.GetProperty("message").GetString())
        Assert.Equal(original.Envelope.Id, writer.PrepareForPersistence(next)!!.ParentId)
    }

    @Fact
    public func RepreparingARepairedPromptDoesNotDeduplicateAgainstItself() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let prompt = Json("{\"role\":\"system\",\"content\":\"first\"}")
        let first = writer.Create("system.message", prompt)
        Assert.NotNull(writer.PrepareForPersistence(first))
        let duplicate = writer.Create("system.message", prompt)
        let queued = writer.Create("system.message", Json("{\"role\":\"system\",\"content\":\"changed\"}"))
        Assert.Null(writer.PrepareForPersistence(duplicate))
        let repaired = writer.PrepareForPersistence(queued)!!
        Assert.Equal(first.Id, repaired.ParentId)
        Assert.Same(repaired, writer.PrepareForPersistence(repaired))
    }

    @Fact
    public func RepreparingAnEditedPromptCannotMoveItsDedupFingerprint() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let seed = Json("{\"role\":\"system\",\"name\":\"seed\",\"content\":\"first\"}")
        let first = writer.Create("system.message", seed)
        Assert.NotNull(writer.PrepareForPersistence(first))
        let duplicate = writer.Create("system.message", seed)
        let queued = writer.Create("system.message", Json("{\"role\":\"system\",\"name\":\"bootstrap\",\"content\":\"second\"}"))
        Assert.Null(writer.PrepareForPersistence(duplicate))
        let repaired = writer.PrepareForPersistence(queued)!!
        Assert.Equal(first.Id, repaired.ParentId)

        let edited = SessionEvent.FromEnvelope(repaired).TransformDataObject(obj -> { obj["name"] = "renamed" })
        let error = Assert.Throws[InvalidOperationException](() -> writer.PrepareForPersistence(edited.Envelope))
        Assert.Contains("Cannot change a prompt", error.Message, StringComparison.Ordinal)
        Assert.Same(repaired, writer.PrepareForPersistence(repaired))
        Assert.NotNull(writer.PrepareForPersistence(writer.Create("system.message", edited.RawData)))
        Assert.Null(writer.PrepareForPersistence(writer.Create("system.message", repaired.Data)))
    }

    @Fact
    public func AdmittedPromptCannotBeReplacedWithNonObjectData() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let original = writer.Create("system.message", Json("{\"role\":\"system\",\"content\":\"prompt\"}"))
        let next = writer.Create("user.message", Json("{\"content\":\"\"}"))
        let event = SessionEvent.FromEnvelope(original)
        let error = Assert.Throws[ArgumentException](() -> event.WithRawData(Json("null")))
        Assert.Contains("must be an object", error.Message, StringComparison.Ordinal)
        Assert.Same(original, writer.PrepareForPersistence(original))
        Assert.Equal(original.Id, writer.PrepareForPersistence(next)!!.ParentId)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func PrepareForPersistenceRejectsMutationAfterAdmission(copy bool) {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let original = writer.CreateEvent(SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Notification), "before"))
        let candidate = if copy { original.TransformDataObject(obj -> { obj["message"] = "after" }) } else { original }
        let data = candidate.Envelope.Data
        let next = writer.Create("user.message", Json("{\"content\":\"\"}"))
        candidate.Envelope.Data = Json("{}")
        let error = Assert.Throws[ArgumentException](() -> writer.PrepareForPersistence(candidate.Envelope))
        Assert.Contains("data.infoType", error.Message, StringComparison.Ordinal)
        candidate.Envelope.Data = data
        Assert.Same(original.Envelope, writer.PrepareForPersistence(original.Envelope))
        Assert.Equal(original.Envelope.Id, writer.PrepareForPersistence(next)!!.ParentId)
    }

    @Theory
    @InlineData("ephemeral")
    @InlineData("id")
    @InlineData("type")
    @InlineData("agentId")
    @InlineData("timestamp")
    public func PrepareForPersistenceRejectsChangesToAdmittedMetadata(field string) {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let emitted = writer.CreateEvent(SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Notification), "before"), Id, nil)
        let original = emitted.Envelope
        let admitted = emitted.TransformDataObject(obj -> { obj["message"] = "after" }).Envelope
        let next = writer.Create("user.message", Json("{\"content\":\"\"}"))
        switch field {
            case "ephemeral" { original.Ephemeral = true }
            case "id" { original.Id = "00000000-0000-4000-8000-000000000001" }
            case "type" { original.Type = "assistant.reasoning" }
            case "agentId" { original.AgentId = "other" }
            case "timestamp" { original.Timestamp = "2026-12-18T00:00:00.000Z" }
        }

        let error = Assert.Throws[InvalidOperationException](() -> writer.PrepareForPersistence(original))
        Assert.Contains("metadata after admission", error.Message, StringComparison.Ordinal)
        let persisted = writer.PrepareForPersistence(admitted)!!
        Assert.Equal("after", persisted.Data.GetProperty("message").GetString())
        Assert.Equal(persisted.Id, writer.PrepareForPersistence(next)!!.ParentId)
    }

    @Fact
    public func UndecodablePromptSlotPersistsOriginalPayload() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let raw = "{\"role\":\"system\",\"name\":\"\\ud800\",\"content\":\"hello\"}"
        let first = writer.Create("system.message", Json(raw))
        let repeat = writer.Create("system.message", Json(raw))
        Assert.Same(first, writer.PrepareForPersistence(first))
        let persisted = writer.PrepareForPersistence(repeat)!!
        Assert.Equal(first.Id, persisted.ParentId)
        Assert.Equal(raw, persisted.Data.GetRawText())
        Assert.Contains(raw, JsonSerializer.Serialize(persisted, SessionEventsJsonContext.Default.SessionEventEnvelope),
            StringComparison.Ordinal)
    }

    @Fact
    public func ReusedUuidDoesNotInheritAnEarlierOccurrenceOmission() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let prompt = Json("{\"role\":\"system\",\"content\":\"hello\"}")
        let first = writer.Create("system.message", prompt)
        Assert.NotNull(writer.PrepareForPersistence(first))
        let omitted = writer.Create("system.message", prompt, Id, nil)
        let replacement = writer.Create("user.message", Json("{\"content\":\"\"}"), Id, nil)
        let queued = writer.Create("session.usage_record", Json("{}"))

        Assert.Null(writer.PrepareForPersistence(omitted))
        Assert.Equal(first.Id, writer.PrepareForPersistence(replacement)!!.ParentId)
        Assert.Equal(Id, replacement.ParentId)
        Assert.Equal(Id, writer.PrepareForPersistence(queued)!!.ParentId)
        Assert.Equal(Id, writer.Create("assistant.message", Json("{\"messageId\":\"reply\",\"content\":\"\"}")).ParentId)
    }

    @Fact
    public func Link1025PersistsRatherThanEvictingAnOlderLink() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let prompt = Json("{\"role\":\"system\",\"content\":\"hello\"}")
        let first = writer.Create("system.message", prompt)
        Assert.NotNull(writer.PrepareForPersistence(first))
        for i in 0 ... 1024 {
            let redundant = writer.Create("system.message", prompt)
            Assert.Equal(first.Id, redundant.ParentId)
            Assert.Null(writer.PrepareForPersistence(redundant))
        }
        let persisted = writer.PrepareForPersistence(writer.Create("system.message", prompt))!!
        Assert.Equal(first.Id, persisted.ParentId)
        Assert.Equal(persisted.Id, writer.Create("user.message", Json("{\"content\":\"\"}")).ParentId)
    }

    @Theory
    @InlineData("2024-02-29T05:06Z", true)
    @InlineData("2000-02-29T05:06:07Z", true)
    @InlineData("2024-02-29T05:06:07.008Z", true)
    @InlineData("2024-02-29T05:06:07.123456+05:30", true)
    @InlineData("2024-02-29T05:06:07.123456789-0830", true)
    @InlineData("2024-02-29T05:06:07.1234567890123456789Z", true)
    @InlineData("2025-02-29T05:06:07Z", false)
    @InlineData("2100-02-29T05:06:07Z", false)
    @InlineData("2024-04-31T05:06:07Z", false)
    @InlineData("2024-02-29T05:06:07.008", false)
    @InlineData("2024-02-29T05:06:07.Z", false)
    @InlineData("2024-02-29T05:06:60Z", false)
    @InlineData("2024-02-29T24:00Z", false)
    @InlineData("2024-02-29T00:00+24:00", false)
    @InlineData("2024-02-29T00:00-1260", false)
    public func TimestampAcceptance(time string, valid bool) {
        let record = Json("{\"timestamp\":\"$time\",\"type\":\"future\",\"data\":{},\"parentId\":null,\"id\":\"$Id\"}")
        let result = EventEnvelopeReader().Read(record, 1)
        if valid {
            Assert.Equal(EnvelopeStatus.Valid, result.Status)
            Assert.Equal(time, result.Envelope!!.Timestamp)
        } else {
            Assert.Equal(EnvelopeStatus.Invalid, result.Status)
            Assert.Contains("timestamp", result.Reason!!, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("\"type\":\"session.idle\",\"parentId\":null", "ephemeral")
    @InlineData("\"type\":\"assistant.message_delta\",\"ephemeral\":false,\"parentId\":null", "ephemeral")
    @InlineData("\"type\":\"future\",\"ephemeral\":null,\"parentId\":null", "ephemeral")
    @InlineData("\"type\":\"future\",\"agentId\":1,\"parentId\":null", "agentId")
    @InlineData("\"type\":\"future\",\"checkpoint\":\"true\",\"parentId\":null", "checkpoint")
    @InlineData("\"type\":\"future\"", "parentId")
    @InlineData("\"type\":\"future\",\"parentId\":\"\"", "parentId")
    @InlineData("\"type\":\"future\",\"parentId\":null,\"galaxyArchive\":null", "galaxyArchive")
    @InlineData("\"type\":\"future\",\"parentId\":null,\"galaxyTranscript\":1", "galaxyTranscript")
    @InlineData("\"type\":\"future\",\"parentId\":null,\"galaxyTrajectory\":false", "galaxyTrajectory")
    public func InvalidEnvelopeReturnsAReason(fields string, reason string) {
        let record = Json("{$fields,\"timestamp\":\"$Timestamp\",\"id\":\"$Id\",\"data\":{}}")
        let result = EventEnvelopeReader().Read(record, 1)
        Assert.Equal(EnvelopeStatus.Invalid, result.Status)
        Assert.Contains(reason, result.Reason!!, StringComparison.Ordinal)
        Assert.Null(result.ForwardCursor)
    }

    @Theory
    @InlineData("")
    @InlineData("\\uD800")
    @InlineData("f0a8eefaa7c04b1c8e4177bc2e8f241d")
    @InlineData("f0a8eefa-a7c0-4b1c-8e41-77bc2e8f241z")
    public func ReaderRejectsMalformedId(id string) {
        let record = Json("{\"id\":\"$id\",\"type\":\"future\",\"timestamp\":\"$Timestamp\",\"parentId\":null,\"data\":{}}")
        Assert.Equal(EnvelopeStatus.Invalid, EventEnvelopeReader().Read(record, 0).Status)
    }

    @Fact
    public func UppercaseAnyVersionAndFirstValidOccurrenceWin() {
        let reader = EventEnvelopeReader()
        let id = "F0A8EEFA-A7C0-1B1C-8E41-77BC2E8F241D"
        let fields = "\"id\":\"$id\",\"timestamp\":\"$Timestamp\",\"parentId\":\"${Id.ToUpperInvariant()}\",\"data\":{}"
        Assert.Equal(EnvelopeStatus.Invalid, reader.Read(Json("{$fields,\"type\":\"session.idle\"}"), 0).Status)
        let record = Json("{$fields,\"type\":\"session.idle\",\"ephemeral\":true,\"agentId\":\"\"}")
        let first = reader.Read(record, 5)
        Assert.True(reader.IdsUnique)
        Assert.Equal(EnvelopeStatus.Valid, first.Status)
        Assert.Equal(id, first.Envelope!!.Id)
        Assert.Null(first.Envelope!!.AgentId)
        Assert.True(first.Envelope!!.Ephemeral)
        Assert.Equal(5L, first.ForwardCursor)
        Assert.Equal(5L, reader.Read(record, 10).ForwardCursor)
        Assert.False(reader.IdsUnique)
        Assert.Equal(5L, reader.Read(record, 20).ForwardCursor)
    }

    @Fact
    public func ReaderRejectsInvalidKnownPayloadsAndIgnoresUnknownFields() {
        let reader = EventEnvelopeReader()
        let baseEnvelope = "\"type\":\"session.start\",\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null"

        // Missing required 'producer' -> Invalid
        let missingProducer = Json("{$baseEnvelope,\"data\":{\"sessionId\":\"$Id\",\"version\":1,\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}}")
        let missingResult = reader.Read(missingProducer, 1)
        Assert.Equal(EnvelopeStatus.Invalid, missingResult.Status)
        Assert.Contains("producer", missingResult.Reason!!, StringComparison.Ordinal)
        Assert.Equal(RecordClassification.Invalid, reader.Classify(missingProducer, 1).Classification)

        // Wrong JSON type: string 'version' -> Invalid
        let stringVersion = Json("{$baseEnvelope,\"data\":{\"sessionId\":\"$Id\",\"version\":\"1\",\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}}")
        let wrongTypeResult = reader.Read(stringVersion, 2)
        Assert.Equal(EnvelopeStatus.Invalid, wrongTypeResult.Status)
        Assert.Contains("version", wrongTypeResult.Reason!!, StringComparison.Ordinal)
        Assert.Equal(RecordClassification.Invalid, reader.Classify(stringVersion, 2).Classification)

        // Valid payload with unknown extra field -> Valid / Keep
        let withExtra = Json("{$baseEnvelope,\"data\":{\"sessionId\":\"$Id\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\",\"futureExtra\":{\"nested\":true},\"selectedModel\":null}}")
        let validResult = reader.Read(withExtra, 3)
        Assert.Equal(EnvelopeStatus.Valid, validResult.Status)
        Assert.Equal(3L, validResult.ForwardCursor)
        let classified = reader.Classify(withExtra, 4)
        Assert.Equal(RecordClassification.Keep, classified.Classification)
        let startEvent = Assert.IsType[SessionStartEvent](classified.Event)
        Assert.Equal("galaxy", startEvent.Data.Producer)
        Assert.Equal(1L, startEvent.Data.Version)
        Assert.Equal(JsonValueKind.Object, startEvent.RawData.GetProperty("futureExtra").ValueKind)
    }

    @Fact
    public func ClassifyFollowsRecordClassificationOrderAndPersistencePins() {
        let reader = EventEnvelopeReader()

        // Non-object and missing/non-string type -> Skip
        Assert.Equal(RecordClassification.Skip, reader.Classify(Json("42"), 0).Classification)
        Assert.Equal(RecordClassification.Skip, reader.Classify(Json("{\"id\":\"$Id\"}"), 1).Classification)
        Assert.Equal(RecordClassification.Skip, reader.Classify(Json("{\"type\":123}"), 2).Classification)

        // Unknown type -> Skip (forward compatibility)
        let unknownRecord = Json("{\"type\":\"future.vNext\",\"data\":{\"x\":1},\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
        Assert.Equal(RecordClassification.Skip, reader.Classify(unknownRecord, 3).Classification)

        // Pinned ephemeral events require ephemeral: true
        for tag in []string{"session.idle", "assistant.idle"} {
            let withoutFlag = Json("{\"type\":\"$tag\",\"data\":{},\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
            Assert.Equal(EnvelopeStatus.Invalid, reader.Read(withoutFlag, 4).Status)
            Assert.Equal(RecordClassification.Invalid, reader.Classify(withoutFlag, 4).Classification)

            let falseFlag = Json("{\"type\":\"$tag\",\"data\":{},\"ephemeral\":false,\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
            Assert.Equal(EnvelopeStatus.Invalid, reader.Read(falseFlag, 5).Status)
            Assert.Equal(RecordClassification.Invalid, reader.Classify(falseFlag, 5).Classification)

            let validPinned = Json("{\"type\":\"$tag\",\"data\":{\"aborted\":true},\"ephemeral\":true,\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
            Assert.Equal(EnvelopeStatus.Valid, reader.Read(validPinned, 6).Status)
            Assert.Equal(RecordClassification.Keep, reader.Classify(validPinned, 6).Classification)
        }

        // session.run_settled is durable (accepted without ephemeral flag)
        let settled = Json("{\"type\":\"session.run_settled\",\"data\":{\"aborted\":false,\"mode\":\"autopilot\",\"cut\":true},\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
        Assert.Equal(EnvelopeStatus.Valid, reader.Read(settled, 7).Status)
        let classifiedSettled = reader.Classify(settled, 8)
        Assert.Equal(RecordClassification.Keep, classifiedSettled.Classification)
        let settledEvent = Assert.IsType[SessionRunSettledEvent](classifiedSettled.Event)
        Assert.Null(settledEvent.Envelope.Ephemeral)
        Assert.Equal(true, settledEvent.Data.Cut)
    }

    @Fact
    public func WriterBuildersRequireAllRequiredFieldsAndRespectPersistenceClasses() {
        let clock = ManualTimeProvider(DateTimeOffset(2024, 2, 29, 5, 6, 7, 8, TimeSpan.Zero))
        let writer = EventEnvelopeWriter(clock)

        // Omitting a required field fails before advancing the parent chain.
        let incomplete = SessionStartEventBuilder()
            .WithSessionId(Id)
            .WithVersion(1)
            .WithGalaxyVersion("0.1.0")
            .WithStartTime(Timestamp)
        let error = Assert.Throws[InvalidOperationException](() -> writer.CreateEvent(incomplete))
        Assert.Contains("producer", error.Message, StringComparison.Ordinal)

        // Valid session.start advances parent chain.
        let started = Assert.IsType[SessionStartEvent](writer.CreateEvent(
            SessionStartEventBuilder()
                .WithSessionId(Id)
                .WithVersion(1)
                .WithProducer("galaxy")
                .WithGalaxyVersion("0.1.0")
                .WithStartTime(Timestamp)
        ))
        Assert.Null(started.Envelope.ParentId)
        Assert.Null(started.Envelope.Ephemeral)

        // Pinned ephemeral events get ephemeral: true and never advance parentId.
        let assistantIdle = Assert.IsType[AssistantIdleEvent](writer.CreateEvent(AssistantIdleEventBuilder().WithAborted(false)))
        Assert.True(assistantIdle.Envelope.Ephemeral)
        Assert.Equal(started.Envelope.Id, assistantIdle.Envelope.ParentId)
        Assert.Null(writer.PrepareForPersistence(assistantIdle.Envelope))

        let sessionIdle = Assert.IsType[SessionIdleEvent](writer.CreateEvent(SessionIdleEventBuilder().WithMode("interactive")))
        Assert.True(sessionIdle.Envelope.Ephemeral)
        Assert.Equal(started.Envelope.Id, sessionIdle.Envelope.ParentId)
        Assert.Null(writer.PrepareForPersistence(sessionIdle.Envelope))

        // Durable twin session.run_settled is persisted and DOES advance parentId.
        let settled = Assert.IsType[SessionRunSettledEvent](writer.CreateEvent(SessionRunSettledEventBuilder().WithMode("interactive").WithCut(false)))
        Assert.Null(settled.Envelope.Ephemeral)
        Assert.Equal(started.Envelope.Id, settled.Envelope.ParentId)
        Assert.NotNull(writer.PrepareForPersistence(settled.Envelope))

        let holder = Assert.IsType[SessionHolderRegisteredEvent](writer.CreateEvent(
            SessionHolderRegisteredEventBuilder("rt-1", false)
        ))
        Assert.Equal(settled.Envelope.Id, holder.Envelope.ParentId)
        Assert.Equal("rt-1", holder.Data.RuntimeInstanceId)
        Assert.False(holder.Data.Shared)
    }

    @Fact
    public func RawCreateRejectsInvalidKnownPayloadsWithoutAdvancingParent() {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let badError = Assert.Throws[ArgumentException](() -> writer.Create("session.start", Json("{}")))
        Assert.Contains("sessionId", badError.Message, StringComparison.Ordinal)

        // Failed Create must not advance parentId.
        let validStart = Json("{\"sessionId\":\"$Id\",\"version\":1,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"}")
        let first = writer.Create("session.start", validStart)
        Assert.Null(first.ParentId)

        // Subsequent invalid known event also leaves parentId pointing at first.
        let _ = Assert.Throws[ArgumentException](() -> writer.Create("session.error", Json("{\"errorType\":\"offline\"}")))
        let second = writer.Create("session.run_settled", Json("{}"))
        Assert.Equal(first.Id, second.ParentId)
    }

    @Fact
    public func LegacyContextTierIsValidatedOnWriterAdmissionAndLogRead() {
        let data = "{\"resumeTime\":\"$Timestamp\",\"eventCount\":1,\"contextTier\":42}"
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let writeError = Assert.Throws[ArgumentException](() -> writer.Create("session.resume", Json(data)))
        Assert.Contains("data.contextTier", writeError.Message, StringComparison.Ordinal)

        let record = Json("{\"type\":\"session.resume\",\"data\":$data,\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
        let read = EventEnvelopeReader().Classify(record, 1)
        Assert.Equal(RecordClassification.Invalid, read.Classification)
        Assert.Contains("data.contextTier", read.Reason, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("session.error", "{\"errorType\":false,\"error\\u0054ype\":\"query\",\"message\":\"error\"}", "Duplicate")
    @InlineData("session.shutdown", "{\"shutdownType\":\"routine\",\"totalApiDurationMs\":0,\"sessionStartTime\":0,\"codeChanges\":{\"linesAdded\":0,\"linesRemoved\":0,\"filesModified\":[]},\"modelMetrics\":{\"m\":{\"requests\":{\"count\":1,\"cost\":1e100},\"usage\":{\"input\":0,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0}}}}", "cost")
    public func CreateAndBridgeRejectUnbindablePayloadsBeforeAdmittingThem(tag string, raw string, reason string) {
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let first = writer.Create("session.run_settled", Json("{}"))
        let data = Json(raw)
        let create = Assert.Throws[ArgumentException](() -> writer.Create(tag, data))
        Assert.Contains(reason, create.Message, StringComparison.Ordinal)
        let child = SessionEventEnvelope{Type: tag, Data: data}
        let bridge = Assert.Throws[ArgumentException](() -> writer.Bridge(child, "agent"))
        Assert.Contains(reason, bridge.Message, StringComparison.Ordinal)
        Assert.Equal(first.Id, writer.Create("session.run_settled", Json("{}")).ParentId)
    }

    @Fact
    public func TypedMapFallbackRejectsKeyCollisionsBeforeWriterAndReaderIndexing() {
        let metric = "{\"requests\":{\"count\":1},\"usage\":{\"input\":0,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0}}"
        let single = "{\"shutdownType\":\"routine\",\"totalApiDurationMs\":0,\"sessionStartTime\":0,\"codeChanges\":{\"linesAdded\":0,\"linesRemoved\":0,\"filesModified\":[]},\"modelMetrics\":{\"\\ud800\":$metric},\"\\ud800\":1,\"\\ud801\":2}"
        let collision = single.Replace("\"modelMetrics\":{\"\\ud800\":$metric}", "\"modelMetrics\":{\"\\ud800\":$metric,\"\\ud801\":$metric}", StringComparison.Ordinal)
        let tag = "session.shutdown"
        let writer = EventEnvelopeWriter(ManualTimeProvider())
        let first = writer.Create("session.run_settled", Json("{}"))
        let error = Assert.Throws[ArgumentException](() -> writer.Create(tag, Json(collision)))
        Assert.Contains("Duplicate map key at 'data.modelMetrics'", error.Message, StringComparison.Ordinal)
        Assert.Equal(first.Id, writer.Create(tag, Json(single)).ParentId)

        let reader = EventEnvelopeReader()
        let header = "\"type\":\"$tag\",\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null"
        let invalid = reader.Classify(Json("{$header,\"data\":$collision}"), 10)
        Assert.Equal(RecordClassification.Invalid, invalid.Classification)
        Assert.Contains("Duplicate map key at 'data.modelMetrics'", invalid.Reason, StringComparison.Ordinal)
        let valid = reader.Classify(Json("{$header,\"data\":$single}"), 20)
        Assert.Equal(RecordClassification.Keep, valid.Classification)
        Assert.Equal(20L, valid.ForwardCursor)
        Assert.True(reader.IdsUnique)
        let shutdown = Assert.IsType[SessionShutdownEvent](valid.Event)
        Assert.Equal(1L, shutdown.Data.ModelMetrics!!["\uFFFD"].Requests!!.Count)
        Assert.Equal(single, shutdown.RawData.GetRawText())
    }

    @Fact
    public func EnvelopeReadsAndTypedClassificationIndexTheSameIdIndependently() {
        let reader = EventEnvelopeReader()
        let fields = "\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null,\"data\":{}"
        let unknown = Json("{$fields,\"type\":\"future.event\"}")
        let known = Json("{$fields,\"type\":\"session.run_settled\"}")
        Assert.Equal(10L, reader.Read(unknown, 10).ForwardCursor)
        Assert.Equal(RecordClassification.Skip, reader.Classify(unknown, 10).Classification)
        let kept = reader.Classify(known, 20)
        Assert.Equal(RecordClassification.Keep, kept.Classification)
        Assert.Equal(20L, kept.ForwardCursor)
        Assert.True(reader.IdsUnique)
        Assert.Equal(10L, reader.Read(known, 30).ForwardCursor)
        Assert.False(reader.IdsUnique)
        Assert.Equal(RecordClassification.Skip, reader.Classify(unknown, 40).Classification)
        Assert.True(reader.IdsUnique)
        Assert.Equal(20L, reader.Classify(known, 50).ForwardCursor)
        Assert.False(reader.IdsUnique)
    }

    @Theory
    @InlineData("1.5")
    @InlineData("1.0000000000000000000000000000001")
    public func IntegralDecimalVersionAndInvalidRecordDoNotPolluteForwardCursor(fraction string) {
        let reader = EventEnvelopeReader()

        let invalidStart = Json("{\"type\":\"session.start\",\"data\":{\"sessionId\":\"$Id\",\"version\":$fraction,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"},\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
        Assert.Equal(EnvelopeStatus.Invalid, reader.Read(invalidStart, 1).Status)
        Assert.Equal(RecordClassification.Invalid, reader.Classify(invalidStart, 2).Classification)
        Assert.True(reader.IdsUnique)

        // Integral decimal 1.0 passes BOTH validation and Int64 binding, preserving raw 1.0,
        // and claims the cursor cleanly at position 42 because the earlier Invalid record did not pollute it.
        let integralStart = Json("{\"type\":\"session.start\",\"data\":{\"sessionId\":\"$Id\",\"version\":1.0,\"producer\":\"galaxy\",\"galaxyVersion\":\"0.1.0\",\"startTime\":\"$Timestamp\"},\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}")
        let classified = reader.Classify(integralStart, 42)
        Assert.Equal(RecordClassification.Keep, classified.Classification)
        Assert.Equal(42L, classified.ForwardCursor)
        Assert.True(reader.IdsUnique)
        let startEvent = Assert.IsType[SessionStartEvent](classified.Event)
        Assert.Equal(1L, startEvent.Data.Version)
        Assert.Equal("1.0", startEvent.RawData.GetProperty("version").GetRawText())
    }

    @Fact
    public func ClassifyHandlesLoneSurrogatesInKnownEventPayloadsWithReplacementFallback() {
        let reader = EventEnvelopeReader()
        let wire = "{\"type\":\"session.error\",\"data\":{\"errorType\":\"query\",\"message\":\"\\ud800\"},\"id\":\"$Id\",\"timestamp\":\"$Timestamp\",\"parentId\":null}"
        let record = Json(wire)

        Assert.Equal(EnvelopeStatus.Valid, reader.Read(record, 10).Status)
        let classified = reader.Classify(record, 10)
        Assert.Equal(RecordClassification.Keep, classified.Classification)
        let errEvent = Assert.IsType[SessionErrorEvent](classified.Event)
        Assert.Equal("\uFFFD", errEvent.Data.Message)
        Assert.Equal("{\"errorType\":\"query\",\"message\":\"\\ud800\"}", errEvent.RawData.GetRawText())
        Assert.Equal(wire, JsonSerializer.Serialize[SessionEvent](errEvent, SessionEventsJsonContext.Default.SessionEvent))

        let transformed = Assert.IsType[SessionErrorEvent](errEvent.TransformDataObject(obj -> {
            obj["errorCode"] = "surrogate_handled"
        }))
        Assert.Equal("\uFFFD", transformed.Data.Message)
        Assert.Equal("surrogate_handled", transformed.Data.ErrorCode)
    }
}
