package Galaxy.Base.Tests.Protocol

import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import Xunit

public class ExternalizerTests {
    private let externalizer Externalizer = Externalizer()

    @Fact
    public func SchemaVisibilityControlsEveryEventType() {
        let internalTags = HashSet[string](SessionEventPersistence.GetInternalTags(), StringComparer.Ordinal)
        Assert.NotEmpty(internalTags)
        let catalog = SortedSet[string](SessionEventPersistence.GetCatalogTags(), StringComparer.Ordinal)
        catalog.UnionWith(internalTags)
        for tag in catalog {
            if tag == "skill.invoked_ref" { continue }
            let isInternal = internalTags.Contains(tag)
            let event = Envelope(tag, "{}")
            Assert.True((externalizer.Live(event) == nil) == isInternal, "Unexpected live visibility for '$tag'.")
            Assert.True((externalizer.History(event) == nil) == isInternal, "Unexpected history visibility for '$tag'.")
            Assert.True((externalizer.Page(event) == nil) == isInternal, "Unexpected page visibility for '$tag'.")
            if isInternal && !SessionEventPersistence.IsAlwaysEphemeral(tag) {
                Assert.Equal(tag, externalizer.Archive(event)!!.Type)
            }
        }
    }

    @Fact
    public func RootUserMessageLosesPrivateFieldsWithoutRewritingNestedData() {
        let input = Envelope("user.message", "{\"content\":\"hello\",\"__galaxyNonObjectiveContinuationCount\":2," +
            "\"__galaxyOriginatingMessageId\":\"private\",\"__galaxyContinuationLease\":true," +
            "\"extension\":{\"__galaxyOriginatingMessageId\":\"user content\"}}")
        let result = externalizer.History(input)!!
        Assert.Equal("hello", result.Data.GetProperty("content").GetString())
        Assert.False(result.Data.EnumerateObject().Any(member -> member.Name.StartsWith("__galaxy", StringComparison.Ordinal)))
        Assert.Equal("user content", result.Data.GetProperty("extension").GetProperty("__galaxyOriginatingMessageId").GetString())
        Assert.Equal(input.Data.GetRawText(), externalizer.Archive(input)!!.Data.GetRawText())
    }

    @Fact
    public func PublicAttachmentsLoseOnlyReservedMetadata() {
        let extra = "{\"type\":\"extension_context\",\"__galaxyAttachment\":\"caller content\",\"text\":\"\\ud800\"}"
        let input = Envelope("user.message", "{\"content\":\"hello\",\"__galaxyAttachmentShapes\":1,\"attachments\":[$extra]}")
        for result in []SessionEventEnvelope{externalizer.Live(input)!!, externalizer.History(input)!!, externalizer.Page(input)!!} {
            let attachment = result.Data.GetProperty("attachments")[0]
            Assert.False(result.Data.TryGetProperty("__galaxyAttachmentShapes", out _))
            Assert.Equal(extra, attachment.GetRawText())
        }
        Assert.Equal(input.Data.GetRawText(), externalizer.Archive(input)!!.Data.GetRawText())
    }

    @Theory
    @InlineData("\"type\":\"directory\",\"path\":\"dir\",\"taggedFilesEntry\":\"* dir\",\"assetId\":\"opaque\"", "assetId", "\"opaque\"")
    @InlineData("\"type\":\"selection\",\"filePath\":\"a\",\"displayName\":\"A\",\"startLine\":\"client metadata\"", "startLine", "\"client metadata\"")
    @InlineData("\"type\":\"extension_context\",\"extensionId\":\"ext\",\"title\":\"Extension\",\"capturedAt\":\"2026-12-23T12:00:00Z\",\"omittedReason\":{\"opaque\":true}", "omittedReason", "{\"opaque\":true}")
    public func CurrentAttachmentsRemainReadableAfterExternalization(fields string, extra string, rawValue string) {
        let payload = JsonElement.Parse("{\"content\":\"hi\",\"__galaxyAttachmentShapes\":1,\"attachments\":[{$fields}]}")
        let input = EventEnvelopeWriter(TimeProvider.System).Create("user.message", payload)
        let projected = externalizer.History(input)!!
        let wire = JsonSerializer.SerializeToElement(projected, SessionEventsJsonContext.Default.SessionEventEnvelope)

        let reader = EventEnvelopeReader()
        Assert.Equal(EnvelopeStatus.Valid, reader.Read(wire, 0).Status)
        let classified = reader.Classify(wire, 0)
        Assert.Equal(RecordClassification.Keep, classified.Classification)
        let attachment = classified.Envelope!!.Data.GetProperty("attachments")[0]
        Assert.False(classified.Envelope!!.Data.TryGetProperty("__galaxyAttachmentShapes", out _))
        Assert.Equal(rawValue, attachment.GetProperty(extra).GetRawText())
        Assert.Equal(RecordClassification.Invalid, reader.ClassifyDurable(wire, 0).Classification)
    }

    @Theory
    @InlineData("[{\"type\":\"shell_exit\"},{\"type\":\"text\",\"text\":\"ok\"},{\"type\":\"shell_exit\"}]", "[{\"type\":\"text\",\"text\":\"ok\"}]")
    @InlineData("[{\"type\":\"shell_exit\"}]", nil)
    @InlineData("[]", nil)
    public func ShellExitsAreRemovedOnlyFromPages(blocks string, expected string?) {
        let input = Envelope("tool.execution_complete", "{\"result\":{\"contents\":$blocks,\"content\":\"ok\"}}")
        Assert.Equal(input.Data.GetRawText(), externalizer.Live(input)!!.Data.GetRawText())
        Assert.Equal(input.Data.GetRawText(), externalizer.History(input)!!.Data.GetRawText())
        let result = externalizer.Page(input)!!.Data.GetProperty("result")
        Assert.Equal("ok", result.GetProperty("content").GetString())
        if expected == nil {
            Assert.False(result.TryGetProperty("contents", out _))
        } else {
            Assert.Equal(expected, result.GetProperty("contents").GetRawText())
        }
    }

    @Theory
    @InlineData("{\"type\":\"text\",\"text\":\"\\uDC00\"}")
    @InlineData("{\"type\":\"\\uDC00\"}")
    public func PageProjectionPreservesEscapedLoneSurrogatesInRetainedValues(retained string) {
        let content = "\"\\uDC00\""
        let input = Envelope("tool.execution_complete",
            "{\"root\\ud800\":1,\"result\":{\"detail\\uDC00\":2,\"content\":$content,\"contents\":[{\"type\":\"shell_exit\"},$retained]}}")
        Assert.Equal(input.Data.GetRawText(), externalizer.History(input)!!.Data.GetRawText())
        Assert.Equal("{\"root\\ud800\":1,\"result\":{\"detail\\uDC00\":2,\"content\":$content,\"contents\":[$retained]}}",
            externalizer.Page(input)!!.Data.GetRawText())
    }

    @Fact
    public func PageProjectionUsesLastTypePastOpaquePrefixSiblings() {
        let retained = "{\"type\":\"shell_exit\",\"\\u0074ype\":\"text\",\"ty\\uD800pe\":true}"
        let removed = "{\"type\":\"text\",\"\\u0074ype\":\"shell_exit\",\"ty\\udfffpe\":true}"
        let input = Envelope("tool.execution_complete", "{\"result\":{\"contents\":[$removed,$retained]}}")
        Assert.Equal("{\"result\":{\"contents\":[$retained]}}", externalizer.Page(input)!!.Data.GetRawText())
    }

    @Fact
    public func SkillRefsAreExpandedOrFailWithoutLeakingTheRef() {
        let input = Envelope("skill.invoked_ref", "{\"name\":\"sample\",\"contentId\":\"ref\",\"contentLength\":4,\"extra\\ud800\":true}")
        let faults = List[Exception]()
        Assert.Null(externalizer.Live(input, faults.Add))
        Assert.IsType[EventExternalizationException](Assert.Single(faults))
        let _ = Assert.Throws[EventExternalizationException](() -> { let _ = externalizer.History(input) })
        let _ = Assert.Throws[EventExternalizationException](() -> { let _ = externalizer.Page(input) })
        let projected = Externalizer(resolveSkillBody: event ->
            if event.Data.GetProperty("contentId").GetString() == "ref" { "body" } else { nil }).Page(input)!!
        Assert.Equal("skill.invoked", projected.Type)
        Assert.Equal(input.Id, projected.Id)
        Assert.Equal("body", projected.Data.GetProperty("content").GetString())
        Assert.Equal("sample", projected.Data.GetProperty("name").GetString())
        Assert.Contains("\"extra\\ud800\":true", projected.Data.GetRawText())
        Assert.False(projected.Data.TryGetProperty("contentId", out _))
        Assert.False(projected.Data.TryGetProperty("contentLength", out _))
        Assert.Equal("skill.invoked_ref", externalizer.Archive(input)!!.Type)
    }

    @Fact
    public func AssetResolutionRunsOnlyForPublicProjectionBeforeSkillExpansion() {
        var resolveCount = 0
        let projector = Externalizer(resolveAssets: event -> {
            resolveCount++
            Assert.False(event.Data.TryGetProperty("__galaxyOriginatingMessageId", out _))
            return JsonElement.Parse("{\"contentId\":\"resolved\",\"__galaxyOriginatingMessageId\":\"private\"}")
        }, resolveSkillBody: event -> {
            Assert.False(event.Data.TryGetProperty("__galaxyOriginatingMessageId", out _))
            return if event.Data.GetProperty("contentId").GetString() == "resolved" { "body" } else { nil }
        })
        Assert.Null(projector.Page(Envelope("session.binary_asset", "{}")))
        let input = Envelope("skill.invoked_ref", "{\"contentId\":\"original\",\"__galaxyOriginatingMessageId\":\"private\"}")
        Assert.Equal("original", projector.Archive(input)!!.Data.GetProperty("contentId").GetString())
        Assert.Equal("body", projector.Page(input)!!.Data.GetProperty("content").GetString())
        Assert.Equal(1, resolveCount)
    }

    @Fact
    public func MissingAssetKeepsInlineFallbackAndOnlyMarksMissingBytes() {
        let input = Envelope("tool.execution_complete",
            "{\"root\\ud800\":1,\"result\":{\"binaryResultsForLlm\":[{\"assetId\":\"missing\",\"data\":\"YQ==\"," +
            "\"byteLength\":1,\"assetId\\uDFFF\":true},{\"assetId\":\"missing\"}]}}")
        let projected = externalizer.History(input, Dictionary[string, JsonElement]())!!.Data
        let results = projected.GetProperty("result").GetProperty("binaryResultsForLlm")
        Assert.Contains("\"root\\ud800\":1", projected.GetRawText())
        Assert.Contains("\"assetId\\uDFFF\":true", results[0].GetRawText())
        Assert.Equal("YQ==", results[0].GetProperty("data").GetString())
        Assert.False(results[0].TryGetProperty("assetId", out _))
        Assert.False(results[0].TryGetProperty("omittedReason", out _))
        Assert.Equal("asset_unavailable", results[1].GetProperty("omittedReason").GetString())
    }

    @Fact
    public func ResolvedAssetSuppliesOnlyMissingMimeType() {
        let input = Envelope("user.message",
            "{\"attachments\":[{\"type\":\"blob\",\"assetId\":\"asset\"},{\"type\":\"blob\",\"assetId\":\"asset\",\"mimeType\":\"image/gif\"}]}")
        let assets = Dictionary[string, JsonElement]()
        assets["asset"] = JsonElement.Parse("{\"data\":\"YQ==\",\"mimeType\":\"image/png\"}")
        let attachments = externalizer.History(input, assets)!!.Data.GetProperty("attachments")
        Assert.Equal("image/png", attachments[0].GetProperty("mimeType").GetString())
        Assert.Equal("image/gif", attachments[1].GetProperty("mimeType").GetString())
    }

    @Theory
    @InlineData("model.model_call_started")
    @InlineData("session.subagent_bridge_flush")
    @InlineData("session.subagent_bridge_close")
    public func ScratchEventsNeverLeaveTheCoreOrBecomeParents(tag string) {
        let writer = EventEnvelopeWriter(TimeProvider.System)
        let root = writer.Create("test.root", JsonElement.Parse("{}"))
        let scratch = writer.Create(tag, JsonElement.Parse("{}"))
        Assert.True(scratch.Ephemeral == true)
        Assert.Null(writer.PrepareForPersistence(scratch))
        Assert.Null(externalizer.Live(scratch))
        Assert.Null(externalizer.History(scratch))
        Assert.Null(externalizer.Page(scratch))
        Assert.Null(externalizer.Archive(Envelope(tag, "{}")))
        Assert.Equal(root.Id, writer.Create("test.next", JsonElement.Parse("{}")).ParentId)
    }

    @Theory
    @InlineData("model.call_finished")
    @InlineData("model.call_failure")
    public func PublicModelDiagnosticsAreNotScratch(tag string) {
        Assert.Equal(tag, externalizer.Live(Envelope(tag, "{}"))!!.Type)
    }

    @Theory
    @InlineData("session.run_started", "{\"originatingMessageId\":\"a\",\"interactionId\":\"b\",\"kind\":\"resume_pending\"}", "{\"originatingMessageId\":\"a\",\"kind\":\"message\"}")
    @InlineData("session.run_ended", "{\"originatingMessageId\":\"a\",\"outcome\":\"interrupted\"}", "{\"originatingMessageId\":\"a\",\"outcome\":\"unknown\"}")
    public func RunReceiptsAreValidatedWithoutAddingPublicUnionCases(tag string, valid string, invalid string) {
        let writer = EventEnvelopeWriter(TimeProvider.System)
        let root = writer.Create("test.root", JsonElement.Parse("{}"))
        let receipt = writer.Create(tag, JsonElement.Parse(valid))
        Assert.False(receipt.Ephemeral == true)
        Assert.NotNull(writer.PrepareForPersistence(receipt))
        Assert.IsType[UnknownSessionEvent](SessionEvent.FromEnvelope(receipt))
        Assert.Equal(root.Id, writer.Create("test.next", JsonElement.Parse("{}")).ParentId)
        Assert.Throws[ArgumentException](() -> { let _ = writer.Create(tag, JsonElement.Parse(invalid)) })
    }

    private func Envelope(tag string, payload string) SessionEventEnvelope ->
        SessionEventEnvelope{Type: tag, Data: JsonElement.Parse(payload), Id: "event", Timestamp: "2026-12-22T00:00:00.000Z"}
}
