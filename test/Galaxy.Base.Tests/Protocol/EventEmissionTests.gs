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
    @InlineData("[]")
    @InlineData("{\"sessionId\":\"emission\",\"type\":\"\",\"data\":{}}")
    @InlineData("{\"sessionId\":\"emission\",\"type\":42,\"data\":{}}")
    @InlineData("{\"sessionId\":\"emission\",\"type\":\"test\",\"data\":[]}")
    @InlineData("{\"sessionId\":\"emission\",\"type\":\"test\",\"data\":{},\"id\":false}")
    @InlineData("{\"sessionId\":\"emission\",\"type\":\"test\",\"data\":{},\"timestamp\":42}")
    @InlineData("{\"sessionId\":\"emission\",\"type\":\"test\",\"data\":{},\"ephemeral\":\"yes\"}")
    @InlineData("{\"sessionId\":\"emission\",\"type\":\"test\",\"data\":{},\"parentId\":[]}")
    public async func InvalidEnvelopeRecordsNothing(json string) Task {
        using let core = CreateCore()
        using let broadcasts = core.SubscribeBroadcast()
        await Assert.ThrowsAsync[EventEmissionException](async () -> {
            let _ = await HostEventEmitBridge.EmitAsync(core, JsonElement.Parse(json), CancellationToken.None)
        })
        Assert.Empty(core.Tail(10))
        Assert.Empty(core.TailEphemeral())
        Assert.False(broadcasts.TryRead(out _))
        let first = await EmitAsync(core, "test.valid", "{}")
        Assert.Equal(1L, first.Ordinal)
    }

    @Fact
    public async func ReceiptsFollowTheirTriggerWithoutChangingThePublicParent() Task {
        using let core = CreateCore()
        using let published = core.SubscribeRecorded()
        let root = await EmitAsync(core, "test.root", "{}")
        let trigger = await core.EmitAsync(key.Id, EventEmission("test.trigger", JsonElement.Parse("{}"), true),
            CancellationToken.None, EventEmission("session.run_started",
                JsonElement.Parse("{\"originatingMessageId\":\"test\",\"interactionId\":\"run\",\"kind\":\"message\"}")))
        let next = await EmitAsync(core, "test.next", "{}")
        await core.DrainAsync().WaitAsync(timeout)
        Assert.Equal(root.Id, next.Snapshot().ParentId)
        Assert.Equal(root.Ordinal, (await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)).Ordinal)
        Assert.Equal(trigger.Ordinal, (await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)).Ordinal)
        let receipt = await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        Assert.Equal("session.run_started", receipt.Type)
        Assert.Equal(trigger.Ordinal + 1L, receipt.Ordinal)
        Assert.Equal(root.Id, receipt.Snapshot().ParentId)
    }

    @Fact
    public async func PreprocessingKeepsPrivateControlsOutOfSnapshotsAndUsesSessionSelection() Task {
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            selection: () -> EventModelSelection("selected", "provider", "effort-owner", true, false, true),
            stamp: input -> if input.Type == "test.stamp" { JsonElement.Parse("{\"stamped\":true}") } else { input.Data })
        clock.Advance(TimeSpan.FromSeconds(1))
        let user = await EmitAsync(core, "user.message",
            "{\"messageId\":\"steered\",\"delivery\":\"steering\",\"__galaxyNonObjectiveContinuationCount\":2,\"__galaxyContinuationLease\":\"lease\",\"__galaxyOriginatingMessageId\":\"origin\"}")
        Assert.Equal(clock.GetUtcNow(), core.ModifiedAt())
        Assert.Equal("steered", core.LastSteeringMessageId())
        Assert.Equal("origin", user.Controls!!.OriginatingMessageId)
        Assert.Equal(2, user.Controls!!.ContinuationCount.GetInt32())
        Assert.Equal("lease", user.Controls!!.ContinuationLease.GetString())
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

    @Fact
    public async func DuplicateIdsPublishOnceAndUnknownCategoriesSurvive() Task {
        using let core = CreateCore()
        using let published = core.SubscribeRecorded()
        using let broadcast = core.SubscribeBroadcast()
        let json = JsonElement.Parse("{\"sessionId\":\"emission\",\"type\":\"session.info\",\"id\":\"bc623624-f568-4f2f-8011-b186c8c5201e\",\"timestamp\":\"2026-12-22T06:00:00.123Z\",\"parentId\":null,\"data\":{\"infoType\":\"future_type\",\"message\":\"hello\"}}")
        let original = await HostEventEmitBridge.EmitAsync(core, json, CancellationToken.None)
        let duplicate = await HostEventEmitBridge.EmitAsync(core, json, CancellationToken.None)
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
    public async func ErrorsAreScopedAndIdleRequiresStartEvidence() Task {
        using let core = CreateCore()
        let first = core.WaitForMessageAsync("first", CancellationToken.None)
        let second = core.WaitForMessageAsync("second", CancellationToken.None)
        let _ = await EmitAsync(core, "user.message", "{\"messageId\":\"first\"}")
        let _ = await core.EmitErrorAsync("model_output", "first failed", "first", CancellationToken.None)
        let error = await Assert.ThrowsAsync[MessageCompletionException](() -> first.WaitAsync(timeout))
        Assert.Equal("first failed", error.Message)
        let _ = await core.EmitSessionIdleAsync(nil, nil, CancellationToken.None)
        Assert.False(second.IsCompleted)
        let _ = await EmitAsync(core, "assistant.message", "{\"originatingMessageId\":\"second\"}")
        let _ = await core.EmitSessionIdleAsync(nil, "autopilot", CancellationToken.None)
        Assert.False(second.IsCompleted)
        let idle = await core.EmitSessionIdleAsync(nil, nil, CancellationToken.None)
        Assert.Same(idle, await second.WaitAsync(timeout))

        let third = core.WaitForMessageAsync("third", CancellationToken.None)
        let fourth = core.WaitForMessageAsync("fourth", CancellationToken.None)
        let _ = await core.EmitErrorAsync("offline", "session failed", nil, CancellationToken.None)
        await Assert.ThrowsAsync[MessageCompletionException](() -> third.WaitAsync(timeout))
        await Assert.ThrowsAsync[MessageCompletionException](() -> fourth.WaitAsync(timeout))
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
        let record = await core.EmitErrorAsync("model_output", "failed: error-canary-secret", "origin", CancellationToken.None)
        await core.DrainAsync().WaitAsync(timeout)
        Assert.True(broadcast.TryRead(out let broadcastRecord))
        let publishedRecord = await published.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        let typedRecord = await typed.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        for copy in []RecordedSessionEvent{record, Assert.Single(core.Tail(10)), Assert.Single(observed), broadcastRecord,
            publishedRecord, typedRecord} {
            Assert.Equal("failed: ******", copy.Snapshot().Data.GetProperty("message").GetString())
        }
    }

    private func CreateCore(filter RedactionFilter? = nil) SessionEventCore {
        let clock = TimeProvider.System
        return SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: filter)
    }

    private func EmitAsync(core SessionEventCore, type string, json string, flag bool? = nil) Task[RecordedSessionEvent] ->
        core.EmitAsync(key.Id, type, JsonElement.Parse(json), flag, nil, CancellationToken.None)
}
