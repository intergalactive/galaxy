package Galaxy.Base.Tests.Protocol

import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import Xunit

public class ExternalizerTests {
    private let externalizer Externalizer = Externalizer()

    @Fact
    public func SchemaVisibilityControlsEveryEventType() {
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "schema", "session-events.schema.json")
        using let doc = JsonDocument.Parse(File.ReadAllText(path))
        let schema = doc.RootElement
        let definitions = schema.GetProperty("definitions")
        let types = Dictionary[string, bool](StringComparer.Ordinal)
        for variant in definitions.GetProperty("SessionEvent").GetProperty("oneOf").EnumerateArray() {
            let reference = variant.GetProperty("$$ref").GetString()!!
            let record = definitions.GetProperty(reference.Substring("#/definitions/".Length))
            let tag = record.GetProperty("properties").GetProperty("type").GetProperty("const").GetString()!!
            types.Add(tag, EventEmissionFields.Text(record, "visibility") == "internal")
        }
        for entry in schema.GetProperty("events").EnumerateObject() {
            types.Add(entry.Name, EventEmissionFields.Text(entry.Value, "visibility") == "internal")
        }
        types.Add("session.binary_asset", true)
        types.Add("session.remote_send", true)
        for tag, isInternal in types {
            let event = Envelope(tag, "{}")
            Assert.Equal(!isInternal, externalizer.Live(event) != nil)
            Assert.Equal(!isInternal, externalizer.History(event) != nil)
            Assert.Equal(!isInternal, externalizer.Page(event) != nil)
            Assert.Equal(tag, externalizer.Archive(event)!!.Type)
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

    @Fact
    public func SkillRefsAreExpandedOrFailWithoutLeakingTheRef() {
        let input = Envelope("skill.invoked_ref", "{\"name\":\"sample\",\"contentId\":\"ref\",\"contentLength\":4}")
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
