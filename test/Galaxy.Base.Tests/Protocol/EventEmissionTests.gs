package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Redaction
import Galaxy.Base.Time
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class EventEmissionTests {
    private let key RegistryKey = RegistryKey.Issue("emission")
    private let timeout TimeSpan = TimeSpan.FromSeconds(10)

    @Theory
    @InlineData("tool.execution_progress", "{\"toolCallId\":\"tool\",\"progressMessage\":\"running\"}", true)
    @InlineData("tool.shell_output", "{\"toolCallId\":\"tool\",\"text\":\"output\",\"sequence\":0}", true)
    @InlineData("external_tool.completed", "{\"requestId\":\"req\"}", true)
    @InlineData("external_tool.requested", "{\"requestId\":\"req\",\"sessionId\":\"emission\",\"toolCallId\":\"tool\",\"toolName\":\"read\"}", false)
    @InlineData("session.tools_updated", "{\"model\":\"fixture\"}", true)
    public async func ToolEventPersistenceMatchesTheCatalog(type string, json string, ephemeral bool) Task {
        using let core = CreateCore()
        let record = await EmitAsync(core, type, json)
        if ephemeral {
            Assert.Same(record, Assert.Single(core.TailEphemeral()))
            Assert.Empty(core.Tail(10))
        } else {
            Assert.Same(record, Assert.Single(core.Tail(10)))
            Assert.Empty(core.TailEphemeral())
        }
    }

    @Theory
    @InlineData("[]", false, false)
    @InlineData("{\"sessionId\":\"emission\",\"eventType\":42,\"data\":{}}", false, false)
    @InlineData("{\"sessionId\":\"emission\",\"eventType\":\"test\",\"data\":{},\"id\":\"bc623624-f568-4f2f-8011-b186c8c5201e\"}", false, false)
    @InlineData("{\"sessionId\":\"emission\",\"eventType\":\"test\",\"data\":{},\"timestamp\":\"2026-12-22T06:00:00Z\"}", false, false)
    @InlineData("{\"sessionId\":\"emission\",\"eventType\":\"test\",\"data\":{},\"ephemeral\":\"yes\"}", false, false)
    @InlineData("{\"sessionId\":\"emission\",\"eventType\":\"test\",\"data\":{},\"parentId\":null}", true, false)
    @InlineData("{\"sessionId\":\"emission\",\"eventType\":\"session.resume\",\"data\":{\"resumeTime\":\"2026-12-22T06:00:00Z\",\"eventCount\":2,\"eventCount\":3}}", false, false)
    @InlineData("{\"sessionId\":\"emission\",\"eventType\":\"session.idle\",\"data\":{\"aborted\":null}}", false, true)
    public async func EnvelopeValidationKeepsRecordingAtomic(json string, seeded bool, settles bool) Task {
        let clock = TimeProvider.System
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            selection: () -> EventModelSelection("selected", "provider", nil, nil, nil, nil))
        if seeded {
            let _ = await EmitAsync(core, "test.root", "{}")
            let _ = await core.EmitAsync(key.Id, EventEmission("test.ephemeral", JsonElement.Parse("{}"), true,
                Id: "bc623624-f568-4f2f-8011-b186c8c5201e"), CancellationToken.None)
        }
        using let broadcasts = core.SubscribeBroadcast()
        if settles {
            let idle = (await HostEventEmitBridge.EmitAsync(core, JsonElement.Parse(json), CancellationToken.None))!!
            let receipt = Assert.Single(core.Tail(10))
            Assert.Same(idle, Assert.Single(core.TailEphemeral()))
            Assert.Equal("session.run_settled", receipt.Type)
            Assert.Equal(idle.Ordinal + 1L, receipt.Ordinal)
            Assert.False(receipt.Snapshot().Data.TryGetProperty("aborted", out _))
            return
        }
        await Assert.ThrowsAsync[EventEmissionException](async () -> {
            let _ = await HostEventEmitBridge.EmitAsync(core, JsonElement.Parse(json), CancellationToken.None)
        })
        let expected = if seeded { 1 } else { 0 }
        Assert.Equal(expected, core.Tail(10).Length)
        Assert.Equal(expected, core.TailEphemeral().Length)
        Assert.False(broadcasts.TryRead(out _))
        let first = await EmitAsync(core, "test.valid", "{}")
        Assert.Equal(if seeded { 3L } else { 1L }, first.Ordinal)
    }

    @Fact
    public async func ReceiptsFollowTheirTriggerWithoutChangingThePublicParent() Task {
        using let core = CreateCore()
        using let published = core.SubscribeRecorded()
        let root = await EmitAsync(core, "system.message", "{\"role\":\"system\",\"content\":\"root\"}")
        let trigger = await core.EmitAsync(key.Id, EventEmission("test.trigger", JsonElement.Parse("{}"), true),
            CancellationToken.None, EventEmission("session.run_started",
                JsonElement.Parse("{\"originatingMessageId\":\"test\",\"interactionId\":\"run\",\"kind\":\"message\"}")))
        let next = await EmitAsync(core, "user.message", "{\"content\":\"next\"}")
        await core.DrainAsync().WaitAsync(timeout)
        Assert.Equal(root.Id, next.Snapshot().ParentId)
        Assert.Equal(root.Ordinal, (await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)).Ordinal)
        Assert.Equal(trigger.Ordinal, (await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)).Ordinal)
        let receipt = await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        Assert.Equal("session.run_started", receipt.Type)
        Assert.Equal(trigger.Ordinal + 1L, receipt.Ordinal)
        Assert.Equal(root.Id, receipt.Snapshot().ParentId)
        await Assert.ThrowsAsync[EventEmissionException](async () -> {
            let _ = await core.EmitAsync(key.Id, EventEmission("user.message", JsonElement.Parse("{\"content\":\"rejected\"}")),
                CancellationToken.None, EventEmission("session.run_started", receipt.Snapshot().Data,
                    ParentId: next.Id, HasParent: true))
        })
        Assert.Same(next, Assert.Single(core.Tail(1)))
    }

    @Fact
    public async func PreprocessingKeepsPrivateControlsOutOfSnapshotsAndUsesSessionSelection() Task {
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            selection: () -> EventModelSelection("selected", "provider", "effort-owner", true, false, true),
            stamp: input -> if input.Type == "test.stamp" { JsonElement.Parse("{\"stamped\":true}") } else { input.Data })
        clock.Advance(TimeSpan.FromSeconds(1))
        let user = await EmitAsync(core, "user.message",
            "{\"content\":\"draft\",\"messageId\":\"steered\",\"delivery\":\"steering\",\"__galaxyNonObjectiveContinuationCount\":2,\"__galaxyContinuationLease\":\"lease\",\"__galaxyOriginatingMessageId\":\"origin\"}")
        Assert.Equal(clock.GetUtcNow(), core.ModifiedAt())
        Assert.Equal("steered", core.LastSteeringMessageId())
        Assert.Equal("origin", user.Controls!!.OriginatingMessageId)
        Assert.Equal(2, user.Controls!!.ContinuationCount.GetInt32())
        Assert.Equal("lease", user.Controls!!.ContinuationLease.GetString())
        Assert.Equal("draft", user.Snapshot().Data.GetProperty("transformedContent").GetString())
        Assert.Equal(0, user.Snapshot().Data.GetProperty("supportedNativeDocumentMimeTypes").GetArrayLength())
        Assert.Equal(0, user.Snapshot().Data.GetProperty("nativeDocumentPathFallbackPaths").GetArrayLength())
        Assert.DoesNotContain("__galaxy", user.Snapshot().Data.GetRawText())
        let resume = await EmitAsync(core, "session.resume",
            "{\"resumeTime\":\"2026-12-22T06:00:00Z\",\"eventCount\":2,\"selectedModel\":\"stale\",\"sessionWasActive\":false}")
        let state = resume.Snapshot().Data
        Assert.Equal("selected", state.GetProperty("selectedModel").GetString())
        Assert.Equal("provider", state.GetProperty("providerId").GetString())
        Assert.True(state.GetProperty("reasoningEffortManaged").GetBoolean())
        Assert.True(state.GetProperty("sessionWasActive").GetBoolean())
        let marked = await EmitAsync(core, "test.stamp", "{}")
        Assert.True(marked.Snapshot().Data.GetProperty("stamped").GetBoolean())
    }

    @Theory
    @InlineData("__galaxyNonObjectiveContinuationCount", "2")
    @InlineData("__galaxyContinuationLease", "\"lease\"")
    @InlineData("__galaxyOriginatingMessageId", "\"origin\"")
    public async func EachPrivateControlCanAppearAlone(field string, value string) Task {
        using let core = CreateCore()
        let record = await EmitAsync(core, "user.message", "{\"content\":\"\",\"" + field + "\":" + value + "}")
        Assert.False(record.Snapshot().Data.TryGetProperty(field, out _))
        let controls = record.Controls!!
        Assert.Equal(if field == "__galaxyNonObjectiveContinuationCount" { 2 } else { 0 },
            if controls.ContinuationCount.ValueKind == JsonValueKind.Undefined { 0 } else { controls.ContinuationCount.GetInt32() })
        Assert.Equal(if field == "__galaxyContinuationLease" { "lease" } else { nil },
            if controls.ContinuationLease.ValueKind == JsonValueKind.Undefined { nil } else { controls.ContinuationLease.GetString() })
        Assert.Equal(if field == "__galaxyOriginatingMessageId" { "origin" } else { nil }, controls.OriginatingMessageId)
    }

    @Fact
    public async func DuplicateIdsPublishOnceAndUnknownCategoriesSurvive() Task {
        using let core = CreateCore()
        using let published = core.SubscribeRecorded()
        using let broadcast = core.SubscribeBroadcast()
        let payload = JsonElement.Parse("{\"infoType\":\"future_type\",\"message\":\"hello\"}")
        let emission = EventEmission("session.info", payload, Id: "bc623624-f568-4f2f-8011-b186c8c5201e",
            Timestamp: "2026-12-22T06:00:00.123Z", HasParent: true)
        let original = await core.EmitAsync(key.Id, emission, CancellationToken.None)
        let duplicate = await core.EmitAsync(key.Id, emission, CancellationToken.None)
        await core.DrainAsync().WaitAsync(timeout)
        Assert.Same(original, duplicate)
        Assert.Equal("2026-12-22T06:00:00.123Z", original.Snapshot().Timestamp)
        Assert.Null(original.Snapshot().ParentId)
        Assert.Equal("future_type", Assert.Single(core.Tail(10)).Snapshot().Data.GetProperty("infoType").GetString())
        Assert.True(published.Reader.TryRead(out _))
        Assert.False(published.Reader.TryRead(out _))
        Assert.True(broadcast.TryRead(out _))
        Assert.False(broadcast.TryRead(out _))
    }

    @Fact
    public async func EphemeralIdsExpireOnlyAfterEvictionAndPublication() Task {
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let clock = TimeProvider.System
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            followUp: (_, token) -> release.Task.WaitAsync(token))
        let emission = EventEmission("test.ephemeral", JsonElement.Parse("{}"), true,
            Id: "bc623624-f568-4f2f-8011-b186c8c5201e")
        try {
            let first = await core.EmitAsync(key.Id, emission, CancellationToken.None)
            for _ in 0 ... EventCoreLimits.BroadcastCapacity { let _ = await EmitAsync(core, "test.fill", "{}", true) }
            Assert.DoesNotContain(first, core.TailEphemeral())
            Assert.Same(first, await core.EmitAsync(key.Id, emission, CancellationToken.None))
            let _ = release.TrySetResult()
            await core.DrainAsync().WaitAsync(timeout)
            using let published = core.SubscribeRecorded()
            let reused = await core.EmitAsync(key.Id, emission, CancellationToken.None)
            Assert.True(reused.Ordinal > first.Ordinal)
            Assert.Same(reused, await published.Reader.ReadAsync().AsTask().WaitAsync(timeout))
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Fact
    public async func ErrorsAreScopedAndIdleRequiresStartEvidence() Task {
        using let core = CreateCore()
        core.AcceptMessage("first")
        core.AcceptMessage("second", autopilotOwned: true)
        let first = core.WaitForMessageAsync("first", CancellationToken.None)
        let second = core.WaitForMessageAsync("second", CancellationToken.None)
        let _ = await EmitAsync(core, "user.message", "{\"content\":\"\",\"messageId\":\"first\"}")
        let _ = await core.EmitErrorAsync("model_output", "first failed", "first", CancellationToken.None)
        let error = await Assert.ThrowsAsync[MessageCompletionException](() -> first.WaitAsync(timeout))
        Assert.Equal("first failed", error.Message)
        let _ = await core.EmitSessionIdleAsync(nil, nil, CancellationToken.None)
        Assert.False(second.IsCompleted)
        let _ = await EmitAsync(core, "assistant.message", "{\"content\":\"\",\"messageId\":\"reply\",\"originatingMessageId\":\"second\"}")
        let late = core.WaitForMessageAsync("second", CancellationToken.None)
        let _ = await core.EmitSessionIdleAsync(nil, "autopilot", CancellationToken.None)
        Assert.False(second.IsCompleted)
        let _ = await core.EmitSessionIdleAsync(nil, nil, CancellationToken.None)
        let _ = await EmitAsync(core, "session.autopilot_stopped", "{\"reason\":\"task_complete\",\"requestId\":\"other\"}")
        Assert.False(second.IsCompleted)
        let stopped = await EmitAsync(core, "session.autopilot_stopped", "{\"reason\":\"task_complete\",\"requestId\":\"second\"}")
        Assert.Same(stopped, await second.WaitAsync(timeout))
        Assert.Same(stopped, await late.WaitAsync(timeout))
        let cancelled = CancellationToken(true)
        let cancellation = Assert.Throws[OperationCanceledException](() -> {
            let _ = core.WaitForMessageAsync("second", cancelled)
        })
        Assert.Equal(cancelled, cancellation.CancellationToken)
        Assert.Same(stopped, await core.WaitForMessageAsync("second", CancellationToken.None).WaitAsync(timeout))

        core.AcceptMessage("third")
        core.AcceptMessage("fourth")
        let third = core.WaitForMessageAsync("third", CancellationToken.None)
        let fourth = core.WaitForMessageAsync("fourth", CancellationToken.None)
        let _ = await core.EmitErrorAsync("offline", "session failed", nil, CancellationToken.None)
        await Assert.ThrowsAsync[MessageCompletionException](() -> third.WaitAsync(timeout))
        await Assert.ThrowsAsync[MessageCompletionException](() -> fourth.WaitAsync(timeout))
    }

    @Fact
    public async func CompletionRetentionEvictsOnlyTheOldestFinishedRequests() Task {
        let retained = 128
        using let core = CreateCore()
        core.AcceptMessage("pending")
        let pending = core.WaitForMessageAsync("pending", CancellationToken.None)
        let idles = List[RecordedSessionEvent]()
        for i in 0 ... retained + 1 {
            let id = "request-" + i.ToString()
            core.AcceptMessage(id)
            let _ = await EmitAsync(core, "user.message", "{\"content\":\"\",\"messageId\":\"" + id + "\"}")
            idles.Add(await core.EmitSessionIdleAsync(nil, nil, CancellationToken.None))
        }
        Assert.Throws[KeyNotFoundException](() -> {
            let _ = core.WaitForMessageAsync("request-0", CancellationToken.None)
        })
        for i in 1 ... retained + 1 {
            Assert.Same(idles[i], await core.WaitForMessageAsync("request-" + i.ToString(), CancellationToken.None)
                .WaitAsync(timeout))
        }
        Assert.False(pending.IsCompleted)
        let stopped = await EmitAsync(core, "session.autopilot_stopped", "{\"reason\":\"task_complete\",\"requestId\":\"pending\"}")
        Assert.Same(stopped, await pending.WaitAsync(timeout))
        Assert.Same(stopped, await core.WaitForMessageAsync("pending", CancellationToken.None).WaitAsync(timeout))
    }

    @Fact
    public async func EphemeralityIsOverriddenByEmissionSite() Task {
        using let core = CreateCore()
        let reasoning = await EmitAsync(core, "assistant.reasoning", "{}", false)
        let cancellation = await core.EmitInfoAsync("cancellation", "cancelled", "origin", CancellationToken.None)
        let warning = await core.EmitWarningAsync("policy_blocked", "blocked", "origin", CancellationToken.None)
        let error = await EmitAsync(core, "session.error", "{\"errorType\":\"future_failure\",\"message\":\"failed\"}", true)
        Assert.True(reasoning.Ephemeral)
        Assert.True(cancellation.Ephemeral)
        Assert.Equal("origin", cancellation.Snapshot().Data.GetProperty("originatingMessageId").GetString())
        Assert.True(warning.Ephemeral)
        Assert.False(error.Ephemeral)
        Assert.Same(error, Assert.Single(core.Tail(10)))
    }

    @Fact
    public async func RedactionPrecedesAllEventObservation() Task {
        let filter = RedactionFilter(TimeProvider.System)
        using let secret = filter.Register("error-canary-secret")
        using let core = CreateCore(filter)
        using let broadcast = core.SubscribeBroadcast()
        using let published = core.SubscribeRecorded()
        using let typed = core.SubscribeTyped()
        let observed = List[RecordedSessionEvent]()
        using let listener = core.Listen(record -> observed.Add(record))
        let record = await EmitAsync(core, "session.error",
            "{\"errorType\":\"model_output\",\"message\":\"failed: error-canary-secret\",\"originatingMessageId\":\"origin\",\"statusCode\":403}")
        await core.DrainAsync().WaitAsync(timeout)
        Assert.True(broadcast.TryRead(out let broadcastRecord))
        let publishedRecord = await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        let typedRecord = await typed.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        for copy in []RecordedSessionEvent{record, Assert.Single(core.Tail(10)), Assert.Single(observed), broadcastRecord,
            publishedRecord, typedRecord} {
            Assert.Equal("failed: ******", copy.Snapshot().Data.GetProperty("message").GetString())
        }
        using let keyMatch = filter.Register("message")
        using let numberMatch = filter.Register("403")
        await Assert.ThrowsAsync[EventEmissionException](() -> EmitAsync(core, "session.error",
            "{\"errorType\":\"model_output\",\"message\":\"failed\"}"))
        await Assert.ThrowsAsync[EventEmissionException](() -> EmitAsync(core, "test.numeric",
            "{\"values\":[1403]}"))
        using let invalidMode = filter.Register("interactive")
        await Assert.ThrowsAsync[EventEmissionException](async () -> {
            let _ = await core.EmitAsync(key.Id, EventEmission("test.trigger", JsonElement.Parse("{}")),
                CancellationToken.None, EventEmission("session.run_settled", JsonElement.Parse("{\"mode\":\"interactive\"}")))
        })
        Assert.Same(record, Assert.Single(core.Tail(10)))
        Assert.Same(record, Assert.Single(observed))
        Assert.False(broadcast.TryRead(out let rejectedBroadcast))
        Assert.False(published.Reader.TryRead(out let rejectedPublication))
        Assert.False(typed.Reader.TryRead(out let rejectedTyped))
    }

    private func CreateCore(filter RedactionFilter? = nil) SessionEventCore {
        let clock = TimeProvider.System
        return SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: filter)
    }

    private func EmitAsync(core SessionEventCore, type string, json string, flag bool? = nil) Task[RecordedSessionEvent] ->
        core.EmitAsync(key.Id, type, JsonElement.Parse(json), flag, nil, CancellationToken.None)
}
