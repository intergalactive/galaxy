package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Time
import Galaxy.Runtime.Core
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
    public async func FirstValidAnswerWins() Task {
        using let store = PendingRequestStore()
        let request = store.Open(External, "tool-call", payload)
        let plan = request.Plan
        Assert.False(plan.Reused)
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
        Assert.Equal("external_tool.completed", settled.Event.Type)
        Assert.Equal(plan.RequestId, settled.Event.Data.GetProperty("requestId").GetGuid())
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
        Assert.Equal(request.Plan.RequestId, Assert.Single(store.ListPending(External)).RequestId)
        await session.DisposeAsync(clock).AsTask().WaitAsync(TestLiveness.Watchdog)
        let closed = await request.Response.WaitAsync(TestLiveness.Watchdog)
        Assert.NotNull(closed.CancellationReason)
    }

    @Fact
    public async func ConnectionLossCancelsOnlyItsRequests() Task {
        using let store = PendingRequestStore()
        let gone = store.Open(External, "first", payload, true, PendingRequestResponder(1U, "direct"))
        let owned = store.Open(External, "second", payload, responder: PendingRequestResponder(1U))
        let remaining = store.Open(External, "third", payload, true, PendingRequestResponder(2U))
        let broadcast = store.Open(External, "fourth", payload)
        let direct = store.Open(External, "fifth", payload, true, PendingRequestResponder(2U, "direct"))
        Assert.True(store.ListPending(External)[0].HasDirectResponder)
        Assert.False(store.ListPending(External)[1].HasDirectResponder)

        Assert.Equal(2, store.CancelConnection(1U, "Connection lost"))
        Assert.False(direct.Response.IsCompleted)
        Assert.Equal(1, store.CancelResponder(PendingRequestResponder(2U, "direct"), "Responder lost"))

        Assert.Equal("Connection lost", (await gone.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Equal("Connection lost", (await owned.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Equal("Responder lost", (await direct.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Equal(PendingRequestAnswer.NotPending, store.TryAnswer(AnswerMethod, gone.Plan.RequestId, answer))
        Assert.False(remaining.Response.IsCompleted)
        Assert.False(broadcast.Response.IsCompleted)
        let listed = store.ListPending(External)
        Assert.Equal(2, listed.Count)
        Assert.Equal(remaining.Plan.RequestId, listed[0].RequestId)
        Assert.Equal(broadcast.Plan.RequestId, listed[1].RequestId)
    }

    @Fact
    public async func DrainWinsAgainstUncommittedAnswerAndLeavesOtherKindsOpen() Task {
        using let store = PendingRequestStore()
        let validating = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        store.RegisterKind(PendingRequestKind("test-kind", "test.requested", "test.completed", "test.answer", (_ JsonElement) -> {
            validating.SetResult()
            release.Task.WaitAsync(TestLiveness.Watchdog).GetAwaiter().GetResult()
            return true
        }))
        let first = store.Open("test-kind", "first", payload)
        let second = store.Open("test-kind", "second", payload)
        let other = store.Open(External, "third", payload, ownerSessionId: "child")
        let answering = TestLiveness.RunDedicated[PendingRequestAnswer](() ->
            store.TryAnswer("test.answer", first.Plan.RequestId, answer))
        try {
            await validating.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(2, store.DrainForAbort("test-kind"))
        } finally {
            release.TrySetResult()
        }

        Assert.Equal(PendingRequestAnswer.NotPending, await answering.WaitAsync(TestLiveness.Watchdog))
        let settled = await first.Response.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal("Session aborted", settled.CancellationReason)
        Assert.Null(settled.Answer)
        Assert.Equal("test.completed", settled.Event.Type)
        Assert.Equal("Session aborted", (await second.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
        Assert.Empty(store.ListPending("test-kind"))
        Assert.False(other.Response.IsCompleted)
        Assert.Equal(other.Plan.RequestId, Assert.Single(store.ListPending(External)).RequestId)
        Assert.Equal(1, store.CancelDescendant("child", "Parent aborted"))
        Assert.Equal("Parent aborted", (await other.Response.WaitAsync(TestLiveness.Watchdog)).CancellationReason)
    }

    private async func AnswerAfterAsync(start Task, store PendingRequestStore, id Guid, response JsonElement) Task[PendingRequestAnswer] {
        await start.ConfigureAwait(false)
        return store.TryAnswer(AnswerMethod, id, response)
    }
}
