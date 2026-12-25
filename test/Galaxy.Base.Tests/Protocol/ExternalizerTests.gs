package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Linq
import System.Security.Cryptography
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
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

    @Theory
    @InlineData("model.future_diagnostic")
    @InlineData("session.future_notification")
    @InlineData("extension.unlisted")
    public func UnlistedEventsAreNotPublic(tag string) {
        let input = Envelope(tag, "{}")
        Assert.Null(externalizer.Live(input))
        Assert.Null(externalizer.History(input))
        Assert.Null(externalizer.Page(input))
    }

    @Fact
    public async func UnlistedDurableEventDoesNotBecomeAPublicParent() Task {
        let clock = ManualTimeProvider()
        let key = RegistryKey.Issue("skill-parent")
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let message = JsonElement.Parse("{\"content\":\"message\"}")
        let first = await core.EmitAsync(key.Id, "user.message", message, nil, nil, CancellationToken.None)
        let unlisted = await core.EmitAsync(key.Id, "extension.unlisted", JsonElement.Parse("{}"), nil, nil, CancellationToken.None)
        let next = await core.EmitAsync(key.Id, "user.message", message, nil, nil, CancellationToken.None)
        Assert.Equal[string]([]string{first.Id, unlisted.Id, next.Id}, core.Read(nil, 10).Select(event -> event.Id))
        let history = core.ReadPublicHistory()
        Assert.Equal[string]([]string{first.Id, next.Id}, history.Select(event -> event.Id))
        Assert.Equal(first.Id, history[1].ParentId)
    }

    @Fact
    public func RootUserMessageLosesPrivateFieldsWithoutRewritingNestedData() {
        let nested = "{\"__galaxyFuture\": [null, {\"__galaxy\":\"user content\"}]}"
        let input = EventEnvelopeReader().Read(JsonElement.Parse(
            "{\"type\":\"user.message\",\"id\":\"00000000-0000-4000-8000-000000000001\"," +
            "\"timestamp\":\"2026-12-22T00:00:00.000Z\",\"parentId\":null,\"__galaxyTop\":true," +
            "\"data\":{\"content\":\"hello\",\"__galaxy\":2,\"__galaxyFuture\":false,\"extension\":$nested}}"), 0).Envelope!!
        for result in []SessionEventEnvelope{externalizer.Live(input)!!, externalizer.History(input)!!, externalizer.Page(input)!!} {
            let wire = JsonSerializer.SerializeToElement(result, SessionEventsJsonContext.Default.SessionEventEnvelope)
            Assert.False(wire.EnumerateObject().Any(member -> member.Name.StartsWith("__galaxy", StringComparison.Ordinal)))
            let data = wire.GetProperty("data")
            Assert.Equal("hello", data.GetProperty("content").GetString())
            Assert.False(data.EnumerateObject().Any(member -> member.Name.StartsWith("__galaxy", StringComparison.Ordinal)))
            Assert.Equal(nested, result.Data.GetProperty("extension").GetRawText())
            Assert.Equal("user content", data.GetProperty("extension").GetProperty("__galaxyFuture")[1].GetProperty("__galaxy").GetString())
        }
        Assert.Equal(input.Data.GetRawText(), externalizer.Archive(input)!!.Data.GetRawText())
    }

    @Fact
    public func PrivateFieldFilteringKeepsCompletePublicMemberBytes() {
        let first = "\"\\u0061\" \t: [1e+2,{\"__galaxyNested\":true}]"
        let second = "\"a\":\n\"\\uD800\""
        let input = Envelope("user.message",
            "{\"__galaxyFirst\":null,$first,\"\\u005f_galaxyMiddle\\uD800\":{},$second,\"__galaxyLast\":[]}")
        let expected = "{$first,$second}"
        Assert.Equal(expected, externalizer.Live(input)!!.Data.GetRawText())
        Assert.Equal(expected, externalizer.History(input)!!.Data.GetRawText())
        Assert.Equal(expected, externalizer.Page(input)!!.Data.GetRawText())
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

    @Theory
    @InlineData("2")
    @InlineData("2.0")
    @InlineData("2e0")
    public func SkillRefsAreExpandedOrFailWithoutLeakingTheRef(length string) {
        let input = Envelope("skill.invoked_ref", "{\"name\":\"sample\",\"contentId\":\"old\",\"contentLength\":1," +
            "\"\\u0063ontentId\":\"ref\",\"\\u0063ontentLength\":$length,\"contentId\\ud800\":true,\"contentLength\\uDFFF\":true}")
        let faults = List[Exception]()
        Assert.Null(externalizer.Live(input, faults.Add))
        AssertUnavailableError(Assert.IsType[StructuredRequestException](Assert.Single(faults)).Error, input.Id, "ref")
        let failure = Assert.Throws[StructuredRequestException](() -> { let _ = externalizer.History(input) })
        AssertUnavailableError(failure.Error, input.Id, "ref")
        let projected = externalizer.Page(input, id -> if id == "ref" { "😀" } else { nil })!!
        Assert.Equal("skill.invoked", projected.Type)
        Assert.Equal(input.Id, projected.Id)
        Assert.Equal("😀", projected.Data.GetProperty("content").GetString())
        Assert.Equal("sample", projected.Data.GetProperty("name").GetString())
        Assert.Contains("\"contentId\\ud800\":true", projected.Data.GetRawText())
        Assert.Contains("\"contentLength\\uDFFF\":true", projected.Data.GetRawText())
        Assert.Equal(JsonValueKind.Undefined, ProjectionField.Member(projected.Data, "contentId").ValueKind)
        Assert.Equal(JsonValueKind.Undefined, ProjectionField.Member(projected.Data, "contentLength").ValueKind)
        Assert.Equal("skill.invoked_ref", externalizer.Archive(input)!!.Type)
    }

    @Theory
    @InlineData("2.0000000000000000000000000000001")
    @InlineData("2147483648")
    @InlineData("\"2\"")
    public func InvalidSkillContentLengthIsNotAccepted(length string) {
        let input = Envelope("skill.invoked_ref", "{\"contentId\":\"ref\",\"contentLength\":$length}")
        let failure = Assert.Throws[StructuredRequestException](() -> { let _ = externalizer.History(input, _ -> "😀") })
        AssertUnavailableError(failure.Error, input.Id, "ref")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func EphemeralSkillReferencesExpandLiveButStayOutOfHistory(redact bool) Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        let key = RegistryKey.Issue("ephemeral-skill")
        let timeout = TimeSpan.FromSeconds(10)
        let liveReference = TaskCompletionSource[SessionEventEnvelope](TaskCreationOptions.RunContinuationsAsynchronously)
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            redaction: filter, reportFault: error -> { let _ = liveReference.TrySetException(error) })
        await using let tasks = OwnedTaskScope(clock)
        let worker = core.StartDetachedHostDelivery(tasks, (record, _) -> {
            if record.Ordinal == 2L { let _ = liveReference.TrySetResult(record.Envelope) }
            return Task.CompletedTask
        })
        let content = "skill-test-secret"
        let expected = if redact { "******" } else { content }
        try {
            using let registration = if redact { filter.Register(content) } else { nil }
            let inline = await core.EmitAsync(key.Id, "skill.invoked", JsonElement.Parse("{\"content\":\"$content\"}"),
                false, nil, CancellationToken.None)
            let reference = await core.EmitAsync(key.Id, "skill.invoked_ref",
                JsonElement.Parse("{\"contentId\":\"${ContentId(content)}\",\"contentLength\":${content.Length}}"),
                true, nil, CancellationToken.None)
            let live = await liveReference.Task.WaitAsync(timeout)
            Assert.Equal(reference.Id, live.Id)
            Assert.Equal("skill.invoked", live.Type)
            Assert.True(live.Ephemeral == true)
            Assert.Equal(expected, live.Data.GetProperty("content").GetString())
            Assert.False(live.Data.TryGetProperty("contentId", out _))
            Assert.False(live.Data.TryGetProperty("contentLength", out _))
            let history = Assert.Single(core.ReadPublicHistory())
            Assert.Equal(inline.Id, history.Id)
            Assert.Equal(expected, history.Data.GetProperty("content").GetString())
        } finally {
            core.Dispose()
            await worker.Completion.WaitAsync(timeout)
        }
    }

    @Fact
    public async func ReferencesUseTheStoredRedactedBodyLengthWithoutRepairingMismatches() Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        let key = RegistryKey.Issue("redacted-skill")
        let timeout = TimeSpan.FromSeconds(10)
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: filter)
        await using let tasks = OwnedTaskScope(clock)
        let liveReference = TaskCompletionSource[SessionEventEnvelope](TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = core.StartDetachedHostDelivery(tasks, (record, _) -> {
            if record.Ordinal == 2L { let _ = liveReference.TrySetResult(record.Envelope) }
            return Task.CompletedTask
        })
        let secret = "skill-test-secret"
        try {
            using let registration = filter.Register(secret)
            let id = ContentId(secret)
            let inline = await core.EmitAsync(key.Id, "skill.invoked",
                JsonElement.Parse("{\"content\":\"$secret\",\"content\\uD800\":true}"),
                nil, nil, CancellationToken.None)
            registration.Dispose()
            let reference = await core.EmitAsync(key.Id, "skill.invoked_ref",
                JsonElement.Parse("{\"contentId\":\"$id\",\"contentLength\":${secret.Length}e0,\"contentId\\uDFFF\":true}"),
                nil, nil, CancellationToken.None)
            Assert.Equal("******", ProjectionField.Text(inline.Snapshot().Data, "content"))
            let rebound = reference.Snapshot().Data
            Assert.Equal(6, Externalizer.SkillContentLength(rebound))
            Assert.Equal(ContentId("******"), ProjectionField.Text(rebound, "contentId"))
            Assert.Contains("\"contentId\\uDFFF\":true", rebound.GetRawText())
            let live = await liveReference.Task.WaitAsync(timeout)
            Assert.Equal(reference.Id, live.Id)
            Assert.Equal("******", live.Data.GetProperty("content").GetString())
            Assert.Contains("\"contentId\\uDFFF\":true", live.Data.GetRawText())
            Assert.Equal("******", core.ReadPublicHistory()[1].Data.GetProperty("content").GetString())
            let bad = await core.EmitAsync(key.Id, "skill.invoked_ref",
                JsonElement.Parse("{\"contentId\":\"$id\",\"contentLength\":7}"), nil, nil, CancellationToken.None)
            Assert.Equal(7, bad.Snapshot().Data.GetProperty("contentLength").GetInt32())
            let failure = Assert.Throws[StructuredRequestException](() -> { let _ = core.ReadPublicHistory() })
            AssertUnavailableError(failure.Error, bad.Id, id)
        } finally {
            core.Dispose()
            await worker.Completion.WaitAsync(timeout)
        }
    }

    @Fact
    public async func StoredBodyReferencesAreNotRepairedAndExactMatchesWinOverAliases() Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        let key = RegistryKey.Issue("skill-aliases")
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            redaction: filter, reportFault: _ -> {})
        let secret = "skill-test-secret"
        let registration = filter.Register(secret)
        let _ = await core.EmitAsync(key.Id, "skill.invoked", JsonElement.Parse("{\"content\":\"$secret\"}"), nil, nil,
            CancellationToken.None)
        registration.Dispose()
        let _ = await core.EmitAsync(key.Id, "skill.invoked", JsonElement.Parse("{\"content\":\"$secret\"}"), nil, nil,
            CancellationToken.None)
        let exact = await core.EmitAsync(key.Id, "skill.invoked_ref",
            JsonElement.Parse("{\"contentId\":\"${ContentId(secret)}\",\"contentLength\":${secret.Length}}"), nil, nil,
            CancellationToken.None)
        Assert.Equal(ContentId(secret), exact.Snapshot().Data.GetProperty("contentId").GetString())
        Assert.Equal(secret, core.ReadPublicHistory().Single(event -> event.Id == exact.Id).Data.GetProperty("content").GetString())
        let stored = await core.EmitAsync(key.Id, "skill.invoked_ref",
            JsonElement.Parse("{\"contentId\":\"${ContentId("******")}\",\"contentLength\":${secret.Length}}"), nil, nil,
            CancellationToken.None)
        Assert.Equal(secret.Length, stored.Snapshot().Data.GetProperty("contentLength").GetInt32())
        let failure = Assert.Throws[StructuredRequestException](() -> { let _ = core.ReadPublicHistory() })
        AssertUnavailableError(failure.Error, stored.Id, ContentId("******"))
    }

    @Theory
    @InlineData(nil)
    @InlineData("😀")
    public func UnavailableSkillBodyFailsPageButLiveDropsAndReportsOnlyTheReference(body string?) {
        let input = Envelope("skill.invoked_ref", "{\"contentId\":\"ref\",\"contentLength\":4}")
        let faults = List[Exception]()
        let resolve Func[string, string?] = _ -> body
        Assert.Null(externalizer.Live(input, faults.Add, resolve))
        Assert.Equal("user.message", externalizer.Live(Envelope("user.message", "{}"), faults.Add)!!.Type)
        let liveFault = Assert.IsType[StructuredRequestException](Assert.Single(faults))
        let pageFault = Assert.Throws[StructuredRequestException](() -> { let _ = externalizer.Page(input, resolve) })
        AssertUnavailableError(RequestErrorFinalization.FromException("session.eventLog.read", pageFault).Error, input.Id, "ref")
        AssertUnavailableError(liveFault.Error, input.Id, "ref")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func UnavailableSkillBodyFailsFullHistoryWithStructuredError(mismatchedLength bool) Task {
        let clock = ManualTimeProvider()
        let key = RegistryKey.Issue("skill-history")
        let faults = List[Exception]()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            reportFault: faults.Add)
        let id = ContentId(if mismatchedLength { "😀" } else { "body" })
        let body = JsonElement.Parse("{\"content\":\"😀\"}")
        if mismatchedLength {
            let _ = await core.EmitAsync(key.Id, "skill.invoked", body, false, nil, CancellationToken.None)
            let valid = await core.EmitAsync(key.Id, "skill.invoked_ref",
                JsonElement.Parse("{\"contentId\":\"$id\",\"contentLength\":2}"), false, nil, CancellationToken.None)
            let expanded = Assert.Single(core.ReadPublicHistory().Where(event -> event.Id == valid.Id))
            Assert.Equal("😀", expanded.Data.GetProperty("content").GetString())
        } else {
            let _ = await core.EmitAsync(key.Id, "skill.invoked", JsonElement.Parse("{\"content\":\"body\"}"),
                true, nil, CancellationToken.None)
        }
        let reference = await core.EmitAsync(key.Id, "skill.invoked_ref",
            JsonElement.Parse("{\"contentId\":\"$id\",\"contentLength\":4}"), false, nil, CancellationToken.None)
        if !mismatchedLength {
            let _ = await core.EmitAsync(key.Id, "skill.invoked", JsonElement.Parse("{\"content\":\"body\"}"),
                false, nil, CancellationToken.None)
        }
        Assert.Empty(core.ReadConversation().ChatMessages)
        AssertUnavailableError(Assert.IsType[StructuredRequestException](Assert.Single(faults)).Error, reference.Id, id)
        let failure = Assert.Throws[StructuredRequestException](() -> { let _ = core.ReadPublicHistory() })
        let error = RequestErrorFinalization.FromException("session.getMessages", failure).Error
        AssertUnavailableError(error, reference.Id, id)
        Assert.Equal(InterfaceStrings.Format("S03-010", []StringSlot{
            StringSlot("eventId", reference.Id), StringSlot("contentId", id)
        }), error.Message)
    }

    private func ContentId(body string) string ->
        "sha256:" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(body)))

    private func AssertUnavailableError(error RequestErrorEnvelope, id string, contentId string) {
        Assert.Equal(-32603, error.Code)
        Assert.Equal("Session history is incomplete: skill invocation $id references content $contentId that is not in the session log.", error.Message)
        let data = error.Data.Value
        Assert.Equal(3, data.EnumerateObject().Count())
        Assert.Equal("skill_content_unavailable", data.GetProperty("code").GetString())
        Assert.Equal(id, data.GetProperty("eventId").GetString())
        Assert.Equal(contentId, data.GetProperty("contentId").GetString())
    }

    @Fact
    public func AssetResolutionRunsOnlyForPublicProjectionBeforeSkillExpansion() {
        var resolveCount = 0
        let projector = Externalizer(resolveAssets: event -> {
            resolveCount++
            Assert.False(event.Data.TryGetProperty("__galaxyOriginatingMessageId", out _))
            return JsonElement.Parse("{\"contentId\":\"resolved\",\"contentLength\":4,\"__galaxyOriginatingMessageId\":\"private\"}")
        })
        Assert.Null(projector.Page(Envelope("session.binary_asset", "{}")))
        let input = Envelope("skill.invoked_ref", "{\"contentId\":\"original\",\"__galaxyOriginatingMessageId\":\"private\"}")
        Assert.Equal("original", projector.Archive(input)!!.Data.GetProperty("contentId").GetString())
        let projected = projector.Page(input, id -> if id == "resolved" { "body" } else { nil })!!
        Assert.Equal("body", projected.Data.GetProperty("content").GetString())
        Assert.False(projected.Data.TryGetProperty("__galaxyOriginatingMessageId", out _))
        Assert.Equal(1, resolveCount)
    }

    @Fact
    public func MissingAssetKeepsInlineFallbackAndOnlyMarksMissingBytes() {
        let input = Envelope("tool.execution_complete",
            "{\"root\\ud800\":1,\"result\":{\"binaryResultsForLlm\":[{\"assetId\":\"missing\",\"data\":\"YQ==\"," +
            "\"byteLength\":1,\"assetId\\uDFFF\":true},{\"assetId\":\"missing\"}]}}")
        let projected = externalizer.History(input, nil, Dictionary[string, JsonElement]())!!.Data
        let results = projected.GetProperty("result").GetProperty("binaryResultsForLlm")
        Assert.Contains("\"root\\ud800\":1", projected.GetRawText())
        Assert.Contains("\"assetId\\uDFFF\":true", results[0].GetRawText())
        Assert.Equal("YQ==", results[0].GetProperty("data").GetString())
        Assert.Equal(JsonValueKind.Undefined, ProjectionField.Member(results[0], "assetId").ValueKind)
        Assert.False(results[0].TryGetProperty("omittedReason", out _))
        Assert.Equal("asset_unavailable", results[1].GetProperty("omittedReason").GetString())
    }

    @Fact
    public func ResolvedAssetSuppliesOnlyMissingMimeType() {
        let input = Envelope("user.message",
            "{\"attachments\":[{\"type\":\"blob\",\"assetId\":\"asset\"},{\"type\":\"blob\",\"assetId\":\"asset\",\"mimeType\":\"image/gif\"}]}")
        let assets = Dictionary[string, JsonElement]()
        assets["asset"] = JsonElement.Parse("{\"data\":\"YQ==\",\"mimeType\":\"image/png\"}")
        let attachments = externalizer.History(input, nil, assets)!!.Data.GetProperty("attachments")
        Assert.Equal("image/png", attachments[0].GetProperty("mimeType").GetString())
        Assert.Equal("image/gif", attachments[1].GetProperty("mimeType").GetString())
    }

    @Theory
    @InlineData("model.model_call_started")
    @InlineData("session.subagent_bridge_flush")
    @InlineData("session.subagent_bridge_close")
    public func ScratchEventsNeverLeaveTheCoreOrBecomeParents(tag string) {
        let writer = EventEnvelopeWriter(TimeProvider.System)
        let root = writer.Create("user.message", JsonElement.Parse("{\"content\":\"root\"}"))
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
        let root = writer.Create("user.message", JsonElement.Parse("{\"content\":\"root\"}"))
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
