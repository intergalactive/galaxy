package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Tools
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class PendingRequestStoreTests {
    private const External string = "external_tool"
    private const AnswerMethod string = "session.tools.handlePendingToolCall"
    private let payload JsonElement = JsonElement.Parse("{\"sessionId\":\"session\",\"toolName\":\"client_tool\",\"arguments\":{}}")
    private let answer JsonElement = JsonElement.Parse("{\"result\":\"first\"}")

    @Fact
    public func ReadsLegacyExternalRequestsButRejectsThemAsNewWrites() {
        let data = "{\"requestId\":\"req\"}"
        let raw = JsonElement.Parse("{\"type\":\"external_tool.requested\",\"data\":" + data +
            ",\"id\":\"bc623624-f568-4f2f-8011-b186c8c5201e\",\"timestamp\":\"2026-12-24T00:00:00.000Z\",\"parentId\":null}")
        let reader = EventEnvelopeReader()
        let recorded = reader.ClassifyDurable(raw, 1L)
        Assert.Equal(RecordClassification.Keep, recorded.Classification)
        Assert.Equal(EnvelopeStatus.Valid, reader.Read(raw, 1L).Status)
        Assert.IsType[ExternalToolRequestedEvent](recorded.Event)
        Assert.Equal(data, recorded.Envelope!!.Data.GetRawText())
        let writer = EventEnvelopeWriter(TimeProvider.System)
        Assert.Throws[ArgumentException](() -> { let _ = writer.Create("external_tool.requested", JsonElement.Parse(data)) })
        let withoutCall = "{\"requestId\":\"req\",\"sessionId\":\"session\",\"toolName\":\"read\"}"
        let missing = Assert.Throws[ArgumentException](() -> {
            let _ = writer.Create("external_tool.requested", JsonElement.Parse(withoutCall))
        })
        Assert.Contains("data.toolCallId", missing.Message)
        let builder = ExternalToolRequestedEventBuilder("req").WithSessionId("session").WithToolName("read")
        Assert.Throws[InvalidOperationException](() -> { let _ = builder.BuildRawData() })
        Assert.Equal("one", builder.WithToolCallId("one").BuildData().ToolCallId)
        let fresh = writer.Create("external_tool.requested",
            JsonElement.Parse("{\"requestId\":\"req\",\"toolCallId\":\"one\",\"sessionId\":\"session\",\"toolName\":\"read\"}"))
        Assert.False(fresh.Ephemeral == true)
    }

    private class ImmediateScheduler : TaskScheduler {
        protected override func QueueTask(task Task) { let _ = TryExecuteTask(task) }
        protected override func TryExecuteTaskInline(task Task, taskWasPreviouslyQueued bool) bool -> false
        protected override func GetScheduledTasks() IEnumerable[Task] -> Array.Empty[Task]()
    }

    private class BlockingScheduler : TaskScheduler {
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        protected override func QueueTask(task Task) {
            Entered.SetResult()
            Release.Task.WaitAsync(TestLiveness.Watchdog).GetAwaiter().GetResult()
            let _ = TryExecuteTask(task)
        }

        protected override func TryExecuteTaskInline(task Task, taskWasPreviouslyQueued bool) bool -> false
        protected override func GetScheduledTasks() IEnumerable[Task] -> Array.Empty[Task]()
    }

    @Fact
    public async func FirstValidAnswerWins() Task {
        await using let store = PendingRequestStore()
        let request = store.Open(External, "tool-call", payload)
        let plan = request.Plan!!
        Assert.Equal(4, plan.RequestId.Version)
        Assert.Equal("external_tool.requested", plan.Event.Type)
        Assert.Equal(plan.RequestId, plan.Event.Data.GetProperty("requestId").GetGuid())
        Assert.Equal("tool-call", plan.Event.Data.GetProperty("toolCallId").GetString())
        Assert.Equal(PendingRequestAnswer.Invalid,
            store.TryAnswer(AnswerMethod, plan.RequestId, JsonElement.Parse("{\"error\":\"\"}")))
        Assert.False(request.Response.IsCompleted)

        let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let first = AnswerAfterAsync(start.Task, store, plan.RequestId, answer)
        let second = AnswerAfterAsync(start.Task, store, plan.RequestId, JsonElement.Parse("{\"result\":\"second\"}"))
        start.SetResult()
        let outcomes = await Task.WhenAll(first, second).WaitAsync(TestLiveness.Watchdog)
        let winner = if outcomes[0] == PendingRequestAnswer.Accepted { 0 } else { 1 }
        Assert.Equal(PendingRequestAnswer.Accepted, outcomes[winner])
        Assert.Equal(PendingRequestAnswer.NotPending, outcomes[1 - winner])
        let settled = await request.Response.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(if winner == 0 { "first" } else { "second" }, settled.Answer!!.GetProperty("result").GetString())
        Assert.Null(settled.CancellationReason)
        Assert.Equal("external_tool.completed", settled.Event!!.Type)
        Assert.Equal(plan.RequestId, settled.Event!!.Data.GetProperty("requestId").GetGuid())
        Assert.Empty(store.ListPending(External))
    }

    @Fact
    public async func OpensForTheSameToolCallHaveDistinctIdsAndRequestedEvents() Task {
        await using let store = PendingRequestStore()
        let first = store.Open(External, "tool-call", payload)
        let second = store.Open(External, "tool-call", payload)

        Assert.NotEqual(first.Plan!!.RequestId, second.Plan!!.RequestId)
        Assert.NotSame(first.Response, second.Response)
        Assert.Equal(2, store.ListPending(External).Count)
        for request in []PendingRequestOpening{first, second} {
            let plan = request.Plan!!
            Assert.Equal(4, plan.RequestId.Version)
            Assert.Equal("external_tool.requested", plan.Event.Type)
            Assert.Equal(plan.RequestId, plan.Event.Data.GetProperty("requestId").GetGuid())
            Assert.Equal("tool-call", plan.Event.Data.GetProperty("toolCallId").GetString())
        }
    }

    @Fact
    public async func LateAnswerForCancelledRequestDoesNotSettleReopenedRequest() Task {
        await using let store = PendingRequestStore()
        let oldRequest = store.Open(External, "tool-call", payload)
        let _ = await store.DrainForAbortAsync(External)
        let newRequest = store.Open(External, "tool-call", payload)

        Assert.Equal(PendingRequestAnswer.NotPending, store.TryAnswer(AnswerMethod, oldRequest.Plan!!.RequestId, answer))
        Assert.False(newRequest.Response.IsCompleted)
        Assert.Equal(newRequest.Plan!!.RequestId, Assert.Single(store.ListPending(External)).RequestId)

        Assert.Equal(PendingRequestAnswer.Accepted, store.TryAnswer(AnswerMethod, newRequest.Plan!!.RequestId, answer))
        let completion = await newRequest.Response.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(newRequest.Plan!!.RequestId, completion.Event!!.Data.GetProperty("requestId").GetGuid())
    }

    @Fact
    public async func DeepArgumentsSurviveInRequestEventAndListing() Task {
        let nested = String('[', 70) + "42" + String(']', 70)
        let deepPayload = JsonElement.Parse("{\"arguments\":$nested}", JsonDocumentOptions{MaxDepth: 1000})
        await using let store = PendingRequestStore()
        let request = store.Open(External, "tool-call", deepPayload)

        Assert.Equal(nested, request.Plan!!.Event.Data.GetProperty("arguments").GetRawText())
        Assert.Equal(nested, Assert.Single(store.ListPending(External)).Payload.GetProperty("arguments").GetRawText())
    }

    @Theory
    @InlineData("")
    @InlineData(",\"\\u005f_galaxyPrivate\":true")
    @InlineData(",\"\\u005f_galaxyPrivate\\uD800\":true")
    public async func RequestEventPreservesRawMembersThroughLiveProjection(privateMember string) Task {
        let members = "\"\\uD800\" : {\"number\":1e+2},\"\\u0061\":\"\\uDC00\""
        let raw = "{\"request\\u0049d\":\"spoof\",\"toolCall\\u0049d\":\"spoof\"," + members + privateMember + "}"
        await using let store = PendingRequestStore()
        let request = store.Open(External, "tool-call", JsonElement.Parse(raw))

        let publicMembers = "{\"requestId\":\"" + request.Plan!!.RequestId.ToString() + "\",\"toolCallId\":\"tool-call\"," + members
        let plan = request.Plan!!.Event
        Assert.Equal(publicMembers + privateMember + "}", plan.Data.GetRawText())
        Assert.Equal(plan.Data.GetRawText(), Assert.Single(store.ListPending(External)).Payload.GetRawText())
        let envelope = SessionEventEnvelope{
            Type: plan.Type, Data: plan.Data, Id: "event", Timestamp: "2026-12-24T00:00:00.000Z"
        }
        let externalizer = Externalizer()
        let projected = Assert.IsType[SessionEventEnvelope](externalizer.Live(envelope))
        Assert.Equal("external_tool.requested", projected.Type)
        Assert.Equal(publicMembers + "}", projected.Data.GetRawText())
        Assert.Equal(publicMembers + "}", externalizer.History(envelope)!!.Data.GetRawText())
    }

    @Fact
    public async func RequestEventRedactsOpaqueMemberValuesBeforeLiveProjection() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let secret = process.Redaction.Register("pending-value-canary")
        await using let engine = process.OpenEngine(LaunchConfiguration())
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let route = session.Route!!
        let raw = "{\"sessionId\":\"${route.Key.Id}\",\"toolName\":\"read\"," +
            "\"\\uD800\":{\"value\":\"pending-value-canary\"},\"__galaxyPrivate\\uD800\":true}"
        let store = route.PendingRequests.Store
        let pending = store.Open(External, "tool-call", JsonElement.Parse(raw))

        let record = await route.PublishPendingRequestAsync(External, pending.Plan!!, CancellationToken.None)
            .WaitAsync(TestLiveness.Watchdog)
        let projected = Assert.IsType[SessionEventEnvelope](route.Events.ExternalizeLive(record))
        Assert.Equal("external_tool.requested", projected.Type)
        Assert.Contains("\"\\uD800\":{\"value\":\"" + RedactionFilter.Marker + "\"}", projected.Data.GetRawText())
        Assert.DoesNotContain("pending-value-canary", projected.Data.GetRawText())
        Assert.DoesNotContain("__galaxy", projected.Data.GetRawText())
    }

    @Fact
    public async func FailedPublicationCancelsOnlyItsOwnRequest() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let nameSecret = process.Redaction.Register("pending-name-canary")
        await using let engine = process.OpenEngine(LaunchConfiguration())
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let route = session.Route!!
        let store = route.PendingRequests.Store
        let pending = store.Open(External, "tool-call", payload)
        let _ = await route.PublishPendingRequestAsync(External, pending.Plan!!, CancellationToken.None)
        let bad = store.Open(External, "tool-call",
            JsonElement.Parse("{\"sessionId\":\"session\",\"toolName\":\"read\",\"\\uD800\\u0070ending-name-canary\":0}"))
        Assert.False(await store.CancelAsync("unknown-kind", bad.Plan!!.RequestId, "Wrong kind"))
        await Assert.ThrowsAsync[EventEmissionException](async () -> {
            let _ = await route.PublishPendingRequestAsync(External, bad.Plan!!, CancellationToken.None)
        })
        let cancelled = await bad.Response.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal("Requested event publication failed", cancelled.CancellationReason)
        Assert.Equal(bad.Plan!!.RequestId, cancelled.Event!!.Data.GetProperty("requestId").GetGuid())
        Assert.Equal(PendingRequestAnswer.NotPending, store.TryAnswer(AnswerMethod, bad.Plan!!.RequestId, answer))
        Assert.Equal(pending.Plan!!.RequestId, Assert.Single(store.ListPending(External)).RequestId)
        Assert.False(pending.Response.IsCompleted)
        Assert.Equal(PendingRequestAnswer.Accepted, store.TryAnswer(AnswerMethod, pending.Plan!!.RequestId, answer))
        Assert.Null((await pending.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
    }

    @Fact
    public async func ExplicitNullSettlesButMissingResultDoesNot() Task {
        await using let store = PendingRequestStore()
        let request = store.Open(External, "tool-call", payload)
        let id = request.Plan!!.RequestId
        Assert.Equal(PendingRequestAnswer.Invalid, store.TryAnswer(AnswerMethod, id, JsonElement.Parse("{}")))
        Assert.False(request.Response.IsCompleted)

        Assert.Equal(PendingRequestAnswer.Accepted, store.TryAnswer(AnswerMethod, id, JsonElement.Parse("{\"result\":null}")))
        let completion = await request.Response.WaitAsync(TestLiveness.Watchdog)
        Assert.Null(completion.CancellationReason)
        let result = ToolResultNormalization.Read(completion.Answer!!.GetProperty("result"))
        Assert.Equal(ToolResultType.Success, result.ResultType)
        Assert.Empty(result.TextResultForLlm)
        Assert.Empty(store.ListPending(External))
    }

    @Theory
    @InlineData("{\"result\":false,\"result\":\"ok\",\"\\uD800\":0}", nil)
    @InlineData("{\"error\":\"failed\",\"\\uD800\":0}", nil)
    @InlineData("{\"result\":{\"textResultForLlm\":\"old\",\"textResultForLlm\":\"ok\",\"\\uD800longUnrelatedName\":0}}", "ok")
    public async func UndecodableMemberNamesDoNotPreventAnswerSettlement(raw string, expectedNestedText string?) Task {
        await using let store = PendingRequestStore()
        let request = store.Open(External, "tool-call", payload)
        let id = request.Plan!!.RequestId

        Assert.Equal(PendingRequestAnswer.Accepted, store.TryAnswer(AnswerMethod, id, JsonElement.Parse(raw)))
        let completion = await request.Response.WaitAsync(TestLiveness.Watchdog)
        let settled = completion.Answer!!
        Assert.Equal(raw, settled.GetRawText())
        if expectedNestedText != nil {
            let result = ToolResultNormalization.Read(settled.GetProperty("result"))
            Assert.Equal(ToolResultType.Success, result.ResultType)
            Assert.Equal(expectedNestedText, result.TextResultForLlm)
        }
        Assert.Empty(store.ListPending(External))
    }

    @Fact
    public async func TenMinutesDoesNotExpireAnOpenRequest() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), clock)
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: knobs)
        let session = engine.OpenSession(CancellationToken.None, publicId: "session")
        let store = session.Route!!.PendingRequests.Store
        let request = store.Open(External, "tool-call", payload)

        clock.Advance(TimeSpan.FromMinutes(10))

        Assert.False(request.Response.IsCompleted)
        Assert.Equal(request.Plan!!.RequestId, Assert.Single(store.ListPending(External)).RequestId)
    }

    @Fact
    public async func CloseCancelsPendingRequestsBeforeJoiningOwnedWorker() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let joining = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        session.WorkerJoinReachedForTest = joining
        let route = session.Route!!
        let request = route.PendingRequests.Store.Open(External, "tool-call", payload)
        let waiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let observed = TaskCompletionSource[PendingRequestCompletion](TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = session.Tasks.Spawn(async (_ CancellationToken) -> {
            let race = Task.WhenAny(request.Response, cleanup.Task)
            waiting.SetResult()
            if await race == request.Response {
                observed.SetResult(await request.Response)
                await cleanup.Task
            }
        })
        try {
            await waiting.Task.WaitAsync(TestLiveness.Watchdog)
            let close = session.DisposeAsync(TimeSpan.FromSeconds(30), clock).AsTask()
            let settled = await observed.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal("Session closed", settled.CancellationReason)
            await joining.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(worker.Completion.IsCompleted)
            Assert.False(close.IsCompleted)
            // The finalizer ran but must not retire the route before the worker exits.
            {
                using let probe = route.Lifetime.TryAdmit()
                Assert.NotNull(probe)
            }
            Assert.True(engine.Routes.IsRegistered(route.Key))
            cleanup.SetResult()
            await close.WaitAsync(TestLiveness.Watchdog)
            Assert.False(engine.Routes.IsRegistered(route.Key))
            await worker.Completion.WaitAsync(TestLiveness.Watchdog)
        } finally {
            cleanup.TrySetResult()
            session.Dispose()
        }
    }

    @Fact
    public async func CloseNotifiesOtherWaitersWhileOneDispatcherIsBlocked() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let route = session.Route!!
        let store = route.PendingRequests.Store
        let request = store.Open(External, "tool-call", payload)
        let other = store.Open(External, "other-tool-call", payload)
        let scheduler = BlockingScheduler()
        let resumed = request.Response.ContinueWith[int32](
            _ -> 1, CancellationToken.None,
            TaskContinuationOptions.None, scheduler)
        let budget = TimeSpan.FromSeconds(30)
        let starting = TestLiveness.RunDedicated[Task](() -> session.DisposeAsync(budget, clock).AsTask())
        try {
            await scheduler.Entered.Task.WaitAsync(TestLiveness.Watchdog)
            let closing = await starting.WaitAsync(TestLiveness.Watchdog)
            Assert.Empty(store.ListPending(External))
            Assert.Throws[ObjectDisposedException](() -> { let _ = store.Open(External, "late", payload) })
            Assert.Equal("Session closed", (await other.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
            Assert.False(session.CloseCompletion.IsCompleted)
            clock.Advance(budget + TimeSpan.FromTicks(1))
            await Assert.ThrowsAsync[TimeoutException](() -> closing.WaitAsync(TestLiveness.Watchdog))
            Assert.True(engine.Routes.IsRegistered(route.Key))
        } finally {
            scheduler.Release.TrySetResult()
        }
        let _ = await resumed.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal("Session closed", (await request.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        await session.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        Assert.False(engine.Routes.IsRegistered(route.Key))
    }

    @Fact
    public async func BulkDrainRemovesEveryRequestBeforeNotifyingWaiters() Task {
        await using let store = PendingRequestStore()
        let first = store.Open(External, "first", payload)
        let second = store.Open(External, "second", payload)
        let visible = first.Response.ContinueWith[int32](
            _ -> store.ListPending(External).Count, CancellationToken.None,
            TaskContinuationOptions.None, ImmediateScheduler())

        Assert.Equal(2, await store.DrainForAbortAsync(External))
        Assert.Equal(0, await visible.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal("Session aborted", (await second.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
    }

    @Fact
    public async func ConnectionLossCancelsOnlyItsRequests() Task {
        await using let store = PendingRequestStore()
        let gone = store.Open(External, "first", payload, true, PendingRequestResponder(1U, "direct"))
        let remaining = store.Open(External, "second", payload, true, PendingRequestResponder(2U))
        let owned = store.Open(External, "third", payload, responder: PendingRequestResponder(1U))
        let broadcast = store.Open(External, "fourth", payload)
        let direct = store.Open(External, "fifth", payload, true, PendingRequestResponder(2U, "direct"))
        Assert.True(store.ListPending(External)[0].HasDirectResponder)
        Assert.False(store.ListPending(External)[2].HasDirectResponder)

        Assert.Equal(2, await store.CancelConnectionAsync(1U, "Connection lost"))
        Assert.False(direct.Response.IsCompleted)
        Assert.Equal(1, await store.CancelResponderAsync(PendingRequestResponder(2U, "direct"), "Responder lost"))

        Assert.Equal("Connection lost", (await gone.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Equal("Connection lost", (await owned.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Equal("Responder lost", (await direct.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Equal(PendingRequestAnswer.NotPending, store.TryAnswer(AnswerMethod, gone.Plan!!.RequestId, answer))
        Assert.False(remaining.Response.IsCompleted)
        Assert.False(broadcast.Response.IsCompleted)
        let listed = store.ListPending(External)
        Assert.Equal(2, listed.Count)
        Assert.Equal(remaining.Plan!!.RequestId, listed[0].RequestId)
        Assert.Equal(broadcast.Plan!!.RequestId, listed[1].RequestId)

        let appended = store.Open(External, "sixth", payload)
        Assert.Equal(PendingRequestAnswer.Accepted, store.TryAnswer(AnswerMethod, broadcast.Plan!!.RequestId, answer))
        let afterAnswer = store.ListPending(External)
        Assert.Equal(2, afterAnswer.Count)
        Assert.Equal(remaining.Plan!!.RequestId, afterAnswer[0].RequestId)
        Assert.Equal(appended.Plan!!.RequestId, afterAnswer[1].RequestId)
    }

    @Fact
    public async func DrainWinsAgainstUncommittedAnswerAndLeavesOtherKindsOpen() Task {
        await using let store = PendingRequestStore()
        let validating = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        store.RegisterKind(PendingRequestKind("test-kind", "test.requested", "test.completed", "test.answer", (response JsonElement) -> {
            validating.SetResult()
            release.Task.WaitAsync(TestLiveness.Watchdog).GetAwaiter().GetResult()
            return response
        }))
        let first = store.Open("test-kind", "first", payload)
        let second = store.Open("test-kind", "second", payload)
        let other = store.Open(External, "third", payload, ownerSessionId: "child")
        let answering = TestLiveness.RunDedicated[PendingRequestAnswer](() ->
            store.TryAnswer("test.answer", first.Plan!!.RequestId, answer))
        try {
            await validating.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(2, await store.DrainForAbortAsync("test-kind"))
        } finally {
            release.TrySetResult()
        }

        Assert.Equal(PendingRequestAnswer.NotPending, await answering.WaitAsync(TestLiveness.Watchdog))
        let settled = await first.Response.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal("Session aborted", settled.CancellationReason)
        Assert.Null(settled.Answer)
        Assert.Equal("test.completed", settled.Event!!.Type)
        Assert.Equal("Session aborted", (await second.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Empty(store.ListPending("test-kind"))
        Assert.False(other.Response.IsCompleted)
        Assert.Equal(other.Plan!!.RequestId, Assert.Single(store.ListPending(External)).RequestId)
        Assert.Equal(1, await store.CancelDescendantAsync("child", "Parent aborted"))
        Assert.Equal("Parent aborted", (await other.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
    }

    private async func AnswerAfterAsync(start Task, store PendingRequestStore, id Guid, response JsonElement) Task[PendingRequestAnswer] {
        await start.ConfigureAwait(false)
        return store.TryAnswer(AnswerMethod, id, response)
    }
}
