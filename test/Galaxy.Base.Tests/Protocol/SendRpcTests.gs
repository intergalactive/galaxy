package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Conformance.Patterns
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Replay
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Concurrent
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Net
import System.Net.Sockets
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit
import Xunit.Sdk

public class SendRpcTests {
    private let directory string = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens")
    private let a0Window JsonElement = JsonElement.Parse(File.ReadAllBytes(Path.Combine(RepoPaths.FindRepoRoot(),
        "conformance", "scenarios", "replay", "replay-001.json"))).GetProperty("eventGolden")
    private prop A0Golden string ->
        Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "goldens", a0Window.GetProperty("file").GetString()!!)
    private prop A0Through string -> a0Window.GetProperty("through").GetString()!!
    private prop A0Occurrence int32 -> if a0Window.TryGetProperty("occurrence", out let count) { count.GetInt32() } else { 1 }
    private let p03aWindow JsonElement = JsonElement.Parse(File.ReadAllBytes(Path.Combine(RepoPaths.FindRepoRoot(),
        "conformance", "scenarios", "replay", "replay-002.json"))).GetProperty("eventGolden")
    private prop P03aGolden string ->
        Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "goldens", p03aWindow.GetProperty("file").GetString()!!)
    private const A0Send string = "{\"sessionId\":\"fixture\",\"prompt\":\"Where should I run the example?\",\"wait\":true}"
    private let oneTurn string = Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml")

    @Fact
    public async func AbortDuringStreamClaimsReportAndCancelsAdmissionAndExternalTool() Task {
        let suspendedRead = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(oneTurn, transformReply: (_, reply) -> {
            let matched = Assert.IsType[ModelReplayReply](reply)
            let text = Encoding.UTF8.GetString(matched.Body)
            let delta = text.IndexOf("event: content_block_delta", StringComparison.Ordinal)
            Assert.True(delta >= 0)
            let end = text.IndexOf("\n\n", delta, StringComparison.Ordinal) + 2
            matched.OpenBodyForTest = () -> SuspendedReplayStream(Encoding.UTF8.GetBytes(text.Substring(0, end)), suspendedRead)
            return matched
        })
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{}")
        let route = session.Route!!
        let core = route.Events
        let (snapshot, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        let actual = await EventOrderGolden.CaptureAsync[RecordedSessionEvent](snapshot, feed.Reader, async () -> {
            let send = fixture.SendAsync("session.sendAndWait",
                WaitingSendArgs("session.sendAndWait", "\"prompt\":\"Where should I run the example?\""))
            await suspendedRead.Task.WaitAsync(TestWatchdog.Timeout)
            let kind = ExternalToolPendingRequest.Kind.Name
            let store = route.PendingRequests.Store
            let pending = store.Open(kind, "external",
                JsonElement.Parse("{\"sessionId\":\"${route.Key.Id}\",\"toolName\":\"read\"}"))
            let _ = await route.PublishPendingRequestAsync(kind, pending.Plan!!, CancellationToken.None)
            let queue = route.QueueAndTurn.Queue
            let earlier = queue.ReserveFifoPosition(route.Key.Generation)
            let waiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            queue.WaitingForEarlierPreparationForTest = () -> { let _ = waiting.TrySetResult() }
            let sending = route.QueueAndTurn.Admission.SendAsync(JsonElement.Parse(
                "{\"sessionId\":\"fixture\",\"prompt\":\"stale send\"}"))
            try {
                await waiting.Task.WaitAsync(TestWatchdog.Timeout)
                Assert.True((await owner.SendAsync("session.abort", "{\"sessionId\":\"fixture\",\"reason\":\"user_abort\"}"))
                    .GetProperty("result").GetProperty("success").GetBoolean())
                let failure = await Assert.ThrowsAsync[StructuredRequestException](async () -> {
                    let _ = await sending.WaitAsync(TestWatchdog.Timeout)
                })
                Assert.Equal(RequestErrorCode.RequestCancelled, failure.Error.Code)
            } finally { queue.FinishPreparation(earlier) }
            let cancelled = await pending.Response.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S05_033), cancelled.CancellationReason)
            Assert.Equal(pending.Plan!!.RequestId, cancelled.Event!!.Data.GetProperty("requestId").GetGuid())
            let result = (await send).GetProperty("result")
            Assert.True(result.GetProperty("aborted").GetBoolean())
            Assert.False(result.TryGetProperty("response", out _))
            Assert.True((await owner.SendAsync("session.abort", "{\"sessionId\":\"fixture\"}"))
                .GetProperty("result").GetProperty("success").GetBoolean())
        }, record -> {
            let fields = Dictionary[string, JsonElement]{["type"] = EventEmissionFields.StringValue(record.Type)}
            if record.Type is "abort" or "session.info" or "assistant.idle" or "session.idle" or "session.run_settled" {
                fields["ephemeral"] = JsonSerializer.SerializeToElement(record.Ephemeral)
            }
            let data = record.Snapshot().Data
            if data.TryGetProperty("aborted", out let aborted) { fields["aborted"] = aborted }
            return EventEmissionFields.Payload(fields)
        })
        Assert.Contains(actual, item -> item.GetProperty("type").ValueEquals("assistant.message_delta"))
        let timeline = actual.Where(item -> item.GetProperty("type").GetString() is
            "abort" or "session.info" or "assistant.turn_end" or "assistant.idle" or "session.idle" or "session.run_settled").ToArray()
        let path = Path.Combine(directory, "aborted-stream.events.golden.json")
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(path, timeline) }
        EventOrderGolden.MatchesFile(path, timeline)
        let abort = Assert.Single(core.Read(nil, 100), record -> record.Type == "abort")
        Assert.Equal("user_abort", abort.Snapshot().Data.GetProperty("reason").GetString())
        let failure = Assert.Single(core.TailEphemeral(), record -> record.Type == "model.call_failure")
        let end = Assert.Single(core.Read(nil, 100), record -> record.Type == "assistant.turn_end")
        Assert.True(abort.Ordinal < failure.Ordinal && failure.Ordinal < end.Ordinal)
        Assert.DoesNotContain(core.ReadPersistedConversation().ChatMessages, message -> message.Role == "assistant")
        let notice = Assert.Single(core.TailEphemeral(), record -> record.Type == "session.info" &&
            record.Snapshot().Data.GetProperty("infoType").ValueEquals("cancellation"))
        Assert.Equal("cancellation", notice.Snapshot().Data.GetProperty("infoType").GetString())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S03_006), notice.Snapshot().Data.GetProperty("message").GetString())
        Assert.Equal("Operation cancelled by user", notice.Snapshot().Data.GetProperty("message").GetString())
        Assert.Single(core.TailEphemeral(), record -> record.Type == "external_tool.completed")
        Assert.Single(fixture.Capture.Calls)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AbortOnEitherSideOfTerminalCommitPreservesReceiptsAndSendAndWait(afterCommit bool) Task {
        let reached = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(oneTurn)
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{}")
        let route = session.Route!!
        route.TurnDriver.RunEndBoundaryForTest = (committed bool) -> {
            if committed != afterCommit { return Task.CompletedTask }
            let _ = reached.TrySetResult()
            return release.Task
        }
        let send = fixture.SendAsync("session.sendAndWait", WaitingSendArgs("session.sendAndWait", "\"prompt\":\"unrecorded\""))
        try {
            await reached.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.True((await owner.SendAsync("session.abort", "{\"sessionId\":\"fixture\"}"))
                .GetProperty("result").GetProperty("success").GetBoolean())
        } finally { let _ = release.TrySetResult() }
        let reply = await send.WaitAsync(TestWatchdog.Timeout)
        let durable = route.Events.Read(nil, 100)
        let abort = Assert.Single(durable, record -> record.Type == "abort")
        let turnEnd = Assert.Single(durable, record -> record.Type == "assistant.turn_end")
        let runEnd = Assert.Single(durable, record -> record.Type == "session.run_ended")
        let notice = Assert.Single(route.Events.TailEphemeral(), record -> record.Type == "session.info" &&
            record.Snapshot().Data.GetProperty("infoType").ValueEquals("cancellation"))
        Assert.True(abort.Ordinal < notice.Ordinal)
        if afterCommit {
            let error = Assert.Single(durable, record -> record.Type == "session.error")
            Assert.True(turnEnd.Ordinal < error.Ordinal && error.Ordinal < runEnd.Ordinal && runEnd.Ordinal < abort.Ordinal)
            Assert.Equal("failed", runEnd.Snapshot().Data.GetProperty("outcome").GetString())
            Assert.Equal(error.Id, reply.GetProperty("error").GetProperty("data").GetProperty("completionEventId").GetString())
        } else {
            Assert.True(notice.Ordinal < turnEnd.Ordinal && turnEnd.Ordinal < runEnd.Ordinal)
            Assert.Equal("aborted", runEnd.Snapshot().Data.GetProperty("outcome").GetString())
            Assert.DoesNotContain(durable, record -> record.Type == "session.error")
            Assert.True(reply.GetProperty("result").GetProperty("aborted").GetBoolean())
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AbortRetiresBeforeCancellationCallbacksFinish(linkedSetup bool) Task {
        let atRunEnd = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let resumeRun = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let inCallback = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let resumeCallback = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackDone = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(oneTurn)
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{}")
        let route = session.Route!!
        let turn = route.QueueAndTurn
        route.TurnDriver.RunEndBoundaryForTest = (committed bool) -> {
            if committed { return Task.CompletedTask }
            let _ = atRunEnd.TrySetResult()
            return resumeRun.Task
        }
        let callback Action = () -> {
            inCallback.SetResult()
            try { resumeCallback.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult() }
            finally { callbackDone.SetResult() }
        }
        var registration = default(CancellationTokenRegistration)
        if linkedSetup {
            route.TurnDriver.SetupTokenForTest = (token CancellationToken) -> { registration = token.Register(callback) }
        } else {
            registration = turn.Cancellation.BeginLifecycleWork().Register(callback)
        }
        let send = fixture.SendAsync("session.sendAndWait",
            WaitingSendArgs("session.sendAndWait", "\"prompt\":\"Where should I run the example?\""))
        try {
            await atRunEnd.Task.WaitAsync(TestWatchdog.Timeout)
            let abort = owner.SendAsync("session.abort", "{\"sessionId\":\"fixture\"}")
            await inCallback.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.True((await abort.WaitAsync(TestWatchdog.Timeout)).GetProperty("result").GetProperty("success").GetBoolean())
            resumeRun.SetResult()
            Assert.True((await send.WaitAsync(TestWatchdog.Timeout)).GetProperty("result").GetProperty("aborted").GetBoolean())
            await turn.Drainer.WaitForReservationReleaseAsync().WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(SessionProcessingState.Idle, turn.Drainer.State)
            Assert.False(callbackDone.Task.IsCompleted)
        } finally {
            let _ = resumeRun.TrySetResult()
            let _ = resumeCallback.TrySetResult()
            let _ = registration.Unregister()
        }
        await callbackDone.Task.WaitAsync(TestWatchdog.Timeout)
    }

    @Fact
    public async func AbortFencesInteractionOpensUntilItsClaimRetires() Task {
        let snapshot = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(oneTurn)
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{}")
        let route = session.Route!!
        let turn = route.QueueAndTurn
        let (_, feed) = route.Events.SubscribeForGoldenTest()
        using let subscription = feed
        turn.AbortHooks.SetOrThrow(SessionAbortHooks(CancelProcessing: () -> {
            snapshot.SetResult()
            return release.Task
        }))
        let kind = ExternalToolPendingRequest.Kind.Name
        let store = route.PendingRequests.Store
        let payload = JsonElement.Parse("{}")
        let original = store.Open(kind, "before", payload)
        let abort = owner.SendAsync("session.abort", "{\"sessionId\":\"fixture\"}")
        try {
            await snapshot.Task.WaitAsync(TestWatchdog.Timeout)
            let late = store.Open(kind, "after", payload)
            Assert.Null(late.Plan)
            Assert.True((await fixture.SendAsync("session.abort", "{\"sessionId\":\"fixture\"}"))
                .GetProperty("result").GetProperty("success").GetBoolean())
            let response = await late.Response.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S05_033), response.CancellationReason)
            Assert.Equal("Session aborted", response.CancellationReason)
            Assert.Null(response.Event)
            Assert.False(store.HasPending)
        } finally { let _ = release.TrySetResult() }
        Assert.True((await abort.WaitAsync(TestWatchdog.Timeout)).GetProperty("result").GetProperty("success").GetBoolean())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S05_033),
            (await original.Response.WaitAsync(TestWatchdog.Timeout)).CancellationReason)
        let _ = await ReadEventAsync(feed.Reader, "session.run_settled")
        await turn.Drainer.WaitForReservationReleaseAsync().WaitAsync(TestWatchdog.Timeout)
        Assert.Single(route.Events.Read(nil, 100), record -> record.Type == "abort")
        Assert.DoesNotContain(route.Events.Read(nil, 100).Concat(route.Events.TailEphemeral()),
            record -> record.Type is "external_tool.requested" or "external_tool.completed")
        Assert.False(store.Open(kind, "next", payload).Response.IsCompleted)
    }

    @Fact
    public async func AbortBetweenPopAndTokenInstallationAbortsBeforeProviderDispatch() Task {
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(oneTurn)
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{}")
        let route = session.Route!!
        route.QueueAndTurn.BeforeRunTokenForTest = () -> {
            let _ = entered.TrySetResult()
            return release.Task
        }
        let send = fixture.SendAsync("session.sendAndWait", WaitingSendArgs("session.sendAndWait", "\"prompt\":\"before setup\""))
        try {
            await entered.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.False(session.TurnCancellation.HasActiveRun)
            for i in 0 ... 2 {
                Assert.True((await owner.SendAsync("session.abort", "{\"sessionId\":\"fixture\"}"))
                    .GetProperty("result").GetProperty("success").GetBoolean())
            }
        } finally { release.SetResult() }
        Assert.True((await send).GetProperty("result").GetProperty("aborted").GetBoolean())
        let records = route.Events.Read(nil, 100)
        Assert.Equal("aborted", Assert.Single(records, record -> record.Type == "session.run_ended")
            .Snapshot().Data.GetProperty("outcome").GetString())
        Assert.Equal("user_initiated", Assert.Single(records, record -> record.Type == "abort")
            .Snapshot().Data.GetProperty("reason").GetString())
        Assert.Empty(fixture.Capture.Calls)
        Assert.DoesNotContain(route.Events.TailEphemeral(), record -> record.Type == "model.call_failure")
        let later = await fixture.SendAsync("session.sendAndWait", WaitingSendArgs("session.sendAndWait",
            "\"prompt\":\"Where should I run the example?\""))
        Assert.False(later.GetProperty("result").GetProperty("aborted").GetBoolean())
        Assert.Single(fixture.Capture.Calls)
    }

    @Fact
    public async func AbortDuringBackoffStopsRetriesAndDiscardsStaleContinuation() Task {
        let clock = AbortRetryClock()
        await using let fixture = Fixture(oneTurn, transformReply: (_, _) -> ModelReplayReply(503,
            Dictionary[string, []string]{["Content-Type"] = []string{"application/json"}, ["Retry-After"] = []string{"180"}},
            Encoding.UTF8.GetBytes("{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Retry later\"}}")),
            clock: clock)
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{}")
        let send = fixture.SendAsync("session.sendAndWait", WaitingSendArgs("session.sendAndWait", "\"prompt\":\"retry\""))
        await clock.BackoffArmed.Task.WaitAsync(TestWatchdog.Timeout)
        let turn = session.Route!!.QueueAndTurn
        let stale = turn.Admission.CaptureFence()
        let batch = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"fixture\",\"messages\":[]}"), true, "fixture")
        Assert.True((await owner.SendAsync("session.abort", "{\"sessionId\":\"fixture\"}"))
            .GetProperty("result").GetProperty("success").GetBoolean())
        let failure = await Assert.ThrowsAsync[StructuredRequestException](async () -> {
            let _ = await turn.Admission.SendBatchAsync(batch, CancellationToken.None, fence: stale)
                .WaitAsync(TestWatchdog.Timeout)
        })
        Assert.Equal(RequestErrorCode.RequestCancelled, failure.Error.Code)
        Assert.True((await send).GetProperty("result").GetProperty("aborted").GetBoolean())
        clock.Advance(TimeSpan.FromSeconds(180))
        Assert.Single(fixture.Capture.Calls)
        Assert.Empty((await turn.Queue.SnapshotAsync()).Items)
    }

    @Fact
    public async func AbortWithoutADrainIsANoOpUnlessThereIsPendingWork() Task {
        await using let fixture = Fixture(oneTurn)
        let session = await fixture.ConnectAsync()
        let route = session.Route!!
        let (_, feed) = route.Events.SubscribeForGoldenTest()
        using let subscription = feed
        let arguments = "{\"sessionId\":\"fixture\"}"
        Assert.True((await fixture.SendAsync("session.abort", arguments)).GetProperty("result").GetProperty("success").GetBoolean())
        Assert.False(feed.Reader.TryRead(out _))
        let external = ExternalToolPendingRequest.Kind.Name
        let pending = route.PendingRequests.Store.Open(external, "unpublished", JsonElement.Parse("{}"))
        Assert.True((await fixture.SendAsync("session.abort", arguments)).GetProperty("result").GetProperty("success").GetBoolean())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S05_033),
            (await pending.Response.WaitAsync(TestWatchdog.Timeout)).CancellationReason)
        Assert.Equal("abort", (await feed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)).Type)
        Assert.Equal("session.info", (await feed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)).Type)
        let idle = await feed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("session.idle", idle.Type)
        Assert.True(idle.Snapshot().Data.GetProperty("aborted").GetBoolean())
        Assert.Equal("session.run_settled", (await feed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)).Type)
        Assert.Empty(fixture.Capture.Calls)
    }

    @Fact
    public async func AbortLeavesParkedNotificationsPending() Task {
        await using let fixture = Fixture(oneTurn)
        let session = await fixture.ConnectAsync()
        let route = session.Route!!
        let queue = route.QueueAndTurn.Queue
        let system = await queue.EnqueueImmediateAsync(SendRequests.ReadBoundSingle(JsonElement.Parse(
            "{\"prompt\":\"system notice\",\"source\":\"system\"}"), "fixture", false), ImmediateClass.Visible)
        let hidden = await queue.EnqueueImmediateAsync(SendRequests.ReadBoundSingle(JsonElement.Parse(
            "{\"prompt\":\"hidden notice\"}"), "fixture", false), ImmediateClass.Hidden)
        let _ = await queue.SalvageSteeringAsync()
        await route.Events.DrainAsync()
        let (_, feed) = route.Events.SubscribeForGoldenTest()
        using let subscription = feed
        let arguments = "{\"sessionId\":\"fixture\"}"
        Assert.True((await fixture.SendAsync("session.abort", arguments)).GetProperty("result").GetProperty("success").GetBoolean())
        await route.Events.DrainAsync()
        Assert.False(feed.Reader.TryRead(out _))
        let expected = []int64{system.Order, hidden.Order}
        Assert.Equal[int64](expected, (await queue.SnapshotAsync()).Items.Select(work -> work.Item.Order))

        let _ = await queue.SetPauseAsync(QueuePause.Suspend, true)
        let _ = await queue.EnqueueMessageAsync(SendRequests.ReadBoundSingle(JsonElement.Parse(
            "{\"prompt\":\"queued user work\"}"), "fixture", false))
        Assert.True((await fixture.SendAsync("session.abort", arguments)).GetProperty("result").GetProperty("success").GetBoolean())
        Assert.Equal[int64](expected, (await queue.SnapshotAsync()).Items.Select(work -> work.Item.Order))
        Assert.Single(route.Events.Read(nil, 100), record -> record.Type == "abort")
    }

    private sealed class AbortRetryClock : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        internal let BackoffArmed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func Advance(delta TimeSpan) -> inner.Advance(delta)
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            if dueTime == TimeSpan.FromSeconds(180) { let _ = BackoffArmed.TrySetResult() }
            return timer
        }
    }

    // Fires only the provider backoff; advancing the shared clock would also expire connection timers.
    private sealed class BackoffClock : TimeProvider {
        private sealed class BackoffTimer(callback TimerCallback, state object?) : ITimer {
            private var disposed int32

            internal func Fire() {
                if Interlocked.CompareExchange(ref disposed, 1, 0) == 0 { callback(state) }
            }

            public func Change(dueTime TimeSpan, period TimeSpan) bool -> Volatile.Read(in disposed) == 0
            public func Dispose() { Volatile.Write(ref disposed, 1) }
            public func DisposeAsync() ValueTask {
                Dispose()
                return ValueTask.CompletedTask
            }
        }

        private let inner ManualTimeProvider = ManualTimeProvider()
        private var backoff BackoffTimer?
        internal let BackoffArmed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func FireBackoff() -> Volatile.Read(in backoff)!!.Fire()
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            if dueTime != TimeSpan.FromSeconds(180) { return inner.CreateTimer(callback, state, dueTime, period) }
            let timer = BackoffTimer(callback, state)
            Volatile.Write(ref backoff, timer)
            let _ = BackoffArmed.TrySetResult()
            return timer
        }
    }

    private sealed class SuspendedReplayStream(prefix []uint8, suspended TaskCompletionSource) : MemoryStream(prefix) {
        public override async func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] {
            if Position != Length { return await base.ReadAsync(buffer, token) }
            let _ = suspended.TrySetResult()
            await Task.Delay(Timeout.InfiniteTimeSpan, token)
            return 0
        }
    }

    @Fact
    @Trait("Scenario", "p03-a0")
    public async func StreamedSendMatchesCanonicalAndRequestGoldens() Task {
        await using let fixture = Fixture(oneTurn, captureThrough: A0Through, occurrence: A0Occurrence)
        let session = await fixture.ConnectAsync()
        let core = session.Route!!.Events
        var id string? = nil
        await fixture.Capture.Requests.RunAsync(Path.Combine(directory, "streamed-send.requests.golden.json"), async () -> {
            let reply = await fixture.SendAsync("session.send", A0Send)
            Assert.True(reply.TryGetProperty("result", out let result), reply.GetRawText())
            id = result.GetProperty("messageId").GetString()
        })
        let user = Assert.Single(core.Read(nil, 100), record -> record.Type == "user.message")
        Assert.Equal(id, user.Snapshot().Data.GetProperty("messageId").GetString())
        let actual = await fixture.CaptureWindowAsync()
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(A0Golden, actual, runtime: true) }
        EventOrderGolden.MatchesFile(A0Golden, actual, runtime: true)
        Assert.Equal(0, fixture.Outbound)
        Assert.Equal(0, fixture.Lookups)
    }

    @Fact
    @Trait("Scenario", "p03-a0")
    public async func A0OfflineLoopbackSseMatchesReplaySequence() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let listener = TcpListener(IPAddress.Loopback, 0)
        listener.Start()
        let port = Assert.IsType[IPEndPoint](listener.LocalEndpoint).Port
        let root = RepoPaths.FindRepoRoot()
        let shell = BuiltinToolPlan.ShellName(OperatingSystem.IsWindows())
        let mappings = ReplayRequestNormalizer.NormalizeJson("{\"messages\":[]}").Mappings
        let context = ReplayReplyContext("claude-sonnet-4.6", true,
            ReplayRenderMappings(root, shell, "read_$shell", mappings), ReplayReplyConversation())
        let recorded = RecordingReader.Parse(File.ReadAllBytes(oneTurn)).Conversations[1].Messages[3]
        let sse = ReplayReplyRenderers.Find("anthropic")!!.Render(recorded, context)
        let server = ServeA0Async(listener, sse.Body, watchdog.Token)
        try {
            await using let fixture = Fixture(nil, loopbackPort: port, captureThrough: A0Through, occurrence: A0Occurrence)
            let _ = await fixture.ConnectAsync(baseUrl: "http://127.0.0.1:$port", options:
                ",\"workingDirectory\":\"${JsonEncodedText.Encode(root)}\"")
            let reply = await fixture.SendAsync("session.send", A0Send)
            Assert.True(reply.TryGetProperty("result", out _), reply.GetRawText())
            await server
            EventOrderGolden.MatchesFile(A0Golden, await fixture.CaptureWindowAsync(), runtime: true)
            Assert.Equal(1, fixture.Outbound)
            Assert.Equal(0, fixture.Lookups)
        } finally {
            await watchdog.CancelAsync()
            try { await server } catch (OperationCanceledException) when (watchdog.IsCancellationRequested) {}
        }
    }

    @Fact
    @Trait("Scenario", "p03-a0")
    public async func A0ChangedSystemPromptShapeMissesReplay() Task {
        await using let fixture = Fixture(oneTurn, captureThrough: A0Through, occurrence: A0Occurrence)
        let session = await fixture.ConnectAsync()
        let route = session.Route!!
        // The fixture masks the split marker before both publication and request preparation.
        using let mask = session.Engine.Process.Redaction.Register("</environment_limitations>")
        let expected = InterfaceStrings.Format(StringKeys.S16_001)
        let reply = await fixture.SendAsync("session.send", A0Send)
        Assert.True(reply.TryGetProperty("result", out _), reply.GetRawText())
        let records = route.Events.Read(nil, 100)
        let prompt = Assert.Single(records, item -> item.Type == "system.message").Snapshot().Data
        Assert.False(prompt.TryGetProperty("contentBlocks", out _))
        let error = Assert.Single(records, item -> item.Type == "session.error").Snapshot().Data
        Assert.Equal("replay", error.GetProperty("errorType").GetString())
        Assert.Equal(expected, error.GetProperty("message").GetString())
        Assert.DoesNotContain(records, item -> item.Type == "assistant.message")
        let actual = await fixture.CaptureWindowAsync()
        let mismatch = Assert.Throws[InvalidDataException](() -> EventOrderGolden.MatchesFile(A0Golden, actual, runtime: true))
        Assert.Contains("Event-order mismatch", mismatch.Message)
        Assert.Equal(0, fixture.Outbound)
        Assert.Equal(0, fixture.Lookups)
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public async func P03aCanonicalSequenceEndsWithSessionShutdown() Task {
        let through = p03aWindow.GetProperty("through").GetString()!!
        await using let fixture = Fixture(oneTurn, captureThrough: through)
        let session = await fixture.ConnectAsync(experimental: true)
        let route = session.Route!!
        await fixture.Capture.Requests.RunAsync(Path.Combine(directory, "streamed-send.requests.golden.json"), async () -> {
            let reply = await fixture.SendAsync("session.send", A0Send)
            Assert.True(reply.TryGetProperty("result", out _), reply.GetRawText())
        })
        let listed = await fixture.SendAsync("models.list", "{}")
        Assert.True(listed.GetProperty("result").TryGetProperty("models", out _), listed.GetRawText())
        let logged = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"Checkpoint reached.\"}")
        let eventId = logged.GetProperty("result").GetProperty("eventId").GetString()
        let info = Assert.Single(route.Events.Read(nil, 100), record -> record.Id == eventId)
        Assert.Equal("session.info", info.Type)
        let closed = await fixture.SendAsync("session.shutdown", "{\"sessionId\":\"fixture\"}")
        Assert.Equal(JsonValueKind.Null, closed.GetProperty("result").ValueKind)
        let actual = await fixture.CaptureWindowAsync()
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(P03aGolden, actual, runtime: true) }
        EventOrderGolden.MatchesFile(P03aGolden, actual, runtime: true)
        Assert.Equal(0, fixture.Outbound)
        Assert.Equal(0, fixture.Lookups)
    }

    @Fact
    public async func SessionLogReturnsTheEventIdOfItsLevelEventAndHonorsEphemeral() Task {
        await using let fixture = Fixture(oneTurn)
        let session = await fixture.ConnectAsync(experimental: true)
        let core = session.Route!!.Events
        let warned = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"Disk is nearly full.\"," +
            "\"level\":\"warning\",\"url\":\"https://example.invalid/disk\"}")
        let warningId = warned.GetProperty("result").GetProperty("eventId").GetString()
        let warning = Assert.Single(core.Read(nil, 100), record -> record.Type == "session.warning")
        Assert.Equal(warningId, warning.Id)
        Assert.False(warning.Ephemeral)
        let data = warning.Snapshot().Data
        Assert.Equal("notification", data.GetProperty("warningType").GetString())
        Assert.Equal("Disk is nearly full.", data.GetProperty("message").GetString())
        Assert.Equal("https://example.invalid/disk", data.GetProperty("url").GetString())
        let noted = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"Indexing.\"," +
            "\"type\":\"progress\",\"tip\":\"Wait for it.\",\"ephemeral\":true}")
        let noteId = noted.GetProperty("result").GetProperty("eventId").GetString()
        Assert.DoesNotContain(core.Read(nil, 100), record -> record.Id == noteId)
        let note = Assert.Single(core.TailEphemeral(), record -> record.Id == noteId)
        Assert.Equal("session.info", note.Type)
        Assert.True(note.Ephemeral)
        Assert.Equal("progress", note.Snapshot().Data.GetProperty("infoType").GetString())
        Assert.Equal("Wait for it.", note.Snapshot().Data.GetProperty("tip").GetString())
        let failed = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"Broken.\",\"level\":\"error\"}")
        let errorId = failed.GetProperty("result").GetProperty("eventId").GetString()
        Assert.Equal("session.error", Assert.Single(core.Read(nil, 100), record -> record.Id == errorId).Type)
        let transient = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"Broken briefly.\"," +
            "\"level\":\"error\",\"ephemeral\":true}")
        let transientId = transient.GetProperty("result").GetProperty("eventId").GetString()
        Assert.DoesNotContain(core.Read(nil, 100), record -> record.Id == transientId)
        let transientError = Assert.Single(core.TailEphemeral(), record -> record.Id == transientId)
        Assert.Equal("notification", transientError.Snapshot().Data.GetProperty("errorType").GetString())
        let durable = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"Blocked.\"," +
            "\"level\":\"warning\",\"type\":\"policy_blocked\",\"ephemeral\":false}")
        let durableId = durable.GetProperty("result").GetProperty("eventId").GetString()
        Assert.Equal("session.warning", Assert.Single(core.Read(nil, 100), record -> record.Id == durableId).Type)
        let invalid = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"x\",\"level\":\"debug\"}")
        Assert.Equal(-32602, invalid.GetProperty("error").GetProperty("code").GetInt32())
    }

    @Fact
    public async func SessionShutdownReturnsNullAfterDeliveringShutdownThenRemovesRouting() Task {
        await using let fixture = Fixture(oneTurn, captureThrough: "session.shutdown")
        let _ = await fixture.ConnectAsync(experimental: true)
        let invalid = await fixture.SendAsync("session.shutdown", "{\"sessionId\":\"fixture\",\"type\":\"fatal\"}")
        Assert.Equal(-32602, invalid.GetProperty("error").GetProperty("code").GetInt32())
        Assert.NotNull(fixture.FindSession())
        let closed = await fixture.SendAsync("session.shutdown",
            "{\"sessionId\":\"fixture\",\"type\":\"error\",\"reason\":\"Disk failure\",\"detachSessionEndHooks\":true}")
        Assert.Equal(JsonValueKind.Null, closed.GetProperty("result").ValueKind)
        let shutdown = (await fixture.CaptureWindowAsync()).Last()
        Assert.Equal("session.shutdown", shutdown.GetProperty("type").GetString())
        Assert.Equal("error", shutdown.GetProperty("data").GetProperty("shutdownType").GetString())
        Assert.Equal("Disk failure", shutdown.GetProperty("data").GetProperty("errorReason").GetString())
        Assert.Null(fixture.FindSession())
        let after = await fixture.SendAsync("session.log", "{\"sessionId\":\"fixture\",\"message\":\"late\"}")
        Assert.True(after.TryGetProperty("error", out _), after.GetRawText())
    }

    @Fact
    public async func DirectSessionShutdownReleasesItsOwnRequestLease() Task {
        await using let fixture = Fixture(oneTurn)
        let session = await fixture.ConnectAsync(experimental: true)
        using let direct = session.Engine.OpenDirectConnection()
        let dispatched = Assert.IsType[NativeResult](direct.Dispatch(
            "session.shutdown", JsonElement.Parse("{\"sessionId\":\"fixture\"}"), session, CancellationToken.None))
        let result = await dispatched.Response.WaitAsync(TimeSpan.FromSeconds(30))
        Assert.Equal(JsonValueKind.Null, result.ValueKind)
        Assert.Null(fixture.FindSession())
    }

    private async func ServeA0Async(listener TcpListener, body []uint8, token CancellationToken) Task {
        using let client = await listener.AcceptTcpClientAsync(token)
        using let stream = client.GetStream()
        let header = StringBuilder()
        let one = [1]uint8
        while header.Length < 16_384 {
            await stream.ReadExactlyAsync(one.AsMemory(), token)
            let _ = header.Append(Convert.ToChar(one[0]))
            if header.Length >= 4 && header.ToString(header.Length - 4, 4) == "\r\n\r\n" { break }
        }
        let lines = header.ToString().Split("\r\n", StringSplitOptions.RemoveEmptyEntries)
        Assert.StartsWith("POST /v1/messages", lines[0])
        let length = Assert.Single(lines, line -> line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
        let bytes = int32.Parse(length.Substring(length.IndexOf(':') + 1))
        Assert.InRange(bytes, 1, 1_048_576)
        let request = GC.AllocateArray[uint8](bytes)
        await stream.ReadExactlyAsync(request.AsMemory(), token)
        let json = JsonElement.Parse(request)
        Assert.Equal("claude-sonnet-4.6", json.GetProperty("model").GetString())
        Assert.True(json.GetProperty("stream").GetBoolean())
        let response = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" +
            "Content-Length: ${body.Length}\r\nConnection: close\r\n\r\n")
        await stream.WriteAsync(response.AsMemory(), token)
        await stream.WriteAsync(body.AsMemory(), token)
    }

    @Fact
    public async func SendAndWaitReturnsTheRootReplyAndCorrelatedTerminal() Task {
        let callback = HeldIdleCallback()
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"),
            host: callback)
        let session = await fixture.ConnectAsync()
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        let barrierQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        session.EventDelivery.AfterDispatchBarrierQueuedForTest = () -> { let _ = barrierQueued.TrySetResult() }
        let pending = fixture.SendAsync("session.sendAndWait",
            "{\"sessionId\":\"fixture\",\"prompt\":\"Where should I run the example?\",\"wait\":true}")
        try {
            await callback.Entered.Task.WaitAsync(TestWatchdog.Timeout)
            await barrierQueued.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.False(pending.IsCompleted)
        } finally { let _ = callback.Release.TrySetResult() }
        let reply = await pending
        let result = reply.GetProperty("result")
        Assert.False(result.GetProperty("aborted").GetBoolean())
        let response = result.GetProperty("response")
        Assert.Equal("assistant.message", response.GetProperty("type").GetString())
        Assert.False(response.TryGetProperty("agentId", out _))
        let assistant = Assert.Single(core.Read(nil, 100), event -> event.Type == "assistant.message").Snapshot()
        Assert.Equal(assistant.Id, response.GetProperty("id").GetString())
        Assert.Equal(result.GetProperty("messageId").GetString(), assistant.Data.GetProperty("originatingMessageId").GetString())
        let idle = await ReadEventAsync(feed.Reader, "session.idle")
        Assert.Equal(idle.Id, result.GetProperty("completionEventId").GetString())
    }

    @Fact
    @Trait("Scenario", "p03-sdk-tool")
    public async func SdkToolTurnMatchesBothRequestGoldensOffline() Task {
        let window = JsonElement.Parse(File.ReadAllBytes(Path.Combine(RepoPaths.FindRepoRoot(),
            "conformance", "scenarios", "replay", "replay-003.json"))).GetProperty("eventGolden")
        let golden = Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "goldens", window.GetProperty("file").GetString()!!)
        let requestOnWire = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "external-tool-anthropic.galaxy-replay.yaml"),
            captureThrough: window.GetProperty("through").GetString()!!, observeNotification: notification -> {
                let event = notification.GetProperty("event")
                if event.GetProperty("type").ValueEquals("external_tool.requested") {
                    let _ = requestOnWire.TrySetResult(notification)
                }
            })
        let tools = ",\"tools\":[{\"name\":\"lookup_weather\",\"description\":\"Look up the weather for a city\"," +
            "\"parameters\":{\"type\":\"object\",\"properties\":{\"city\":{\"type\":\"string\"}},\"required\":[\"city\"]}}]"
        let session = await fixture.ConnectAsync(options: tools, availableTools: "[\"custom:*\"]")
        let core = session.Route!!.Events
        var reply = JsonElement()
        await fixture.Capture.Requests.RunAsync(Path.Combine(directory, "external-tool.requests.golden.json"), async () -> {
            let pending = fixture.SendAsync("session.sendAndWait",
                "{\"sessionId\":\"fixture\",\"prompt\":\"What is the weather in Paris?\"}")
            let requested = await requestOnWire.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal("fixture", requested.GetProperty("sessionId").GetString())
            let data = requested.GetProperty("event").GetProperty("data")
            Assert.Equal("lookup_weather", data.GetProperty("toolName").GetString())
            Assert.Equal("Paris", data.GetProperty("arguments").GetProperty("city").GetString())
            let answered = await fixture.SendAsync(ExternalToolPendingRequest.Kind.AnswerMethod,
                "{\"sessionId\":\"fixture\",\"requestId\":\"${data.GetProperty("requestId").GetString()}\"," +
                "\"result\":\"Sunny and 21 degrees.\"}")
            Assert.True(answered.GetProperty("result").GetProperty("success").GetBoolean(), answered.GetRawText())
            reply = await pending
        })
        let result = reply.GetProperty("result")
        Assert.False(result.GetProperty("aborted").GetBoolean())
        Assert.Equal("It is sunny and 21 degrees in Paris.",
            result.GetProperty("response").GetProperty("data").GetProperty("content").GetString())
        Assert.Single(core.Read(nil, 100), record -> record.Type == "external_tool.requested")
        let actual = await fixture.CaptureWindowAsync()
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(golden, actual, runtime: true) }
        EventOrderGolden.MatchesFile(golden, actual, runtime: true)
        Assert.Equal(0, fixture.Outbound)
        Assert.Equal(0, fixture.Lookups)
    }

    @Theory
    @InlineData("session.destroy", "session.sendAndWait")
    @InlineData("session.detach", "session.sendAndWait")
    @InlineData("session.destroy", "session.send")
    @InlineData("session.detach", "session.send")
    @InlineData("session.destroy", "session.sendMessages")
    @InlineData("session.detach", "session.sendMessages")
    public async func LastOwnerClosesWhileAnotherConnectionWaitsOnPausedQueue(method string, send string) Task {
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"))
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{\"experimental\":true}")
        let route = session.Route!!
        let _ = await route.QueueAndTurn.Queue.SetPauseAsync(QueuePause.Suspend, true)
        let (_, feed) = route.Events.SubscribeForGoldenTest()
        using let subscription = feed
        let pending = fixture.SendAsync(send, WaitingSendArgs(send, "\"prompt\":\"paused\""))
        let _ = await ReadEventAsync(feed.Reader, "pending_messages.modified")
        Assert.False(pending.IsCompleted)
        let closed = await owner.SendAsync(method, "{\"sessionId\":\"fixture\"}")
        Assert.True(closed.GetProperty("result").GetProperty("success").GetBoolean())
        let reply = await pending
        if send == "session.sendAndWait" {
            let result = reply.GetProperty("result")
            Assert.True(result.GetProperty("aborted").GetBoolean())
            Assert.False(result.TryGetProperty("completionEventId", out _))
        } else {
            Assert.Equal(RequestErrorCode.RequestCancelled, reply.GetProperty("error").GetProperty("code").GetInt32())
        }
        Assert.Null(session.Engine.FindSession("fixture"))
        Assert.Empty(fixture.Capture.Calls)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CloseReportsTheStartedSendOutcomeEvenWhenIdleIsBlocked(pausedSuccessor bool) Task {
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"), _ -> {
            entered.SetResult()
            release.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
        })
        using let owner = fixture.OpenPeer()
        let session = await fixture.ConnectAsync(peer: owner)
        let _ = await fixture.SendAsync("connect", "{}")
        let route = session.Route!!
        let (_, feed) = route.Events.SubscribeForGoldenTest()
        using let subscription = feed
        let cancelled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let registration = session.TurnCancellation.BeginLifecycleWork().Register(() -> { let _ = cancelled.TrySetResult() })
        let pending = fixture.SendAsync("session.sendAndWait",
            WaitingSendArgs("session.sendAndWait", "\"prompt\":\"Where should I run the example?\""))
        try {
            await entered.Task.WaitAsync(TestWatchdog.Timeout)
            if pausedSuccessor {
                let _ = await route.QueueAndTurn.Queue.SetPauseAsync(QueuePause.Suspend, true)
                let successor = await owner.SendAsync("session.send", "{\"sessionId\":\"fixture\",\"prompt\":\"paused successor\"}")
                Assert.True(successor.TryGetProperty("result", out _), successor.GetRawText())
                release.SetResult()
                let ended = await ReadEventAsync(feed.Reader, "session.run_ended")
                Assert.Equal("completed", ended.Snapshot().Data.GetProperty("outcome").GetString())
                Assert.False(pending.IsCompleted)
            }
            let closing = owner.SendAsync("session.destroy", "{\"sessionId\":\"fixture\"}")
            if !pausedSuccessor {
                await cancelled.Task.WaitAsync(TestWatchdog.Timeout)
                release.SetResult()
            }
            let closed = await closing
            Assert.True(closed.GetProperty("result").GetProperty("success").GetBoolean())
            let result = (await pending).GetProperty("result")
            Assert.Equal(!pausedSuccessor, result.GetProperty("aborted").GetBoolean())
            if pausedSuccessor {
                Assert.Equal("assistant.message", result.GetProperty("response").GetProperty("type").GetString())
                Assert.False(result.TryGetProperty("completionEventId", out _))
            } else {
                let idle = await ReadEventAsync(feed.Reader, "session.idle")
                Assert.Equal(idle.Id, result.GetProperty("completionEventId").GetString())
            }
            Assert.Null(session.Engine.FindSession("fixture"))
            Assert.Single(fixture.Capture.Calls)
        } finally { let _ = release.TrySetResult() }
    }

    @Fact
    public async func AutopilotModeWithoutOwnedRequestCompletesAtIdle() Task {
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"))
        let session = await fixture.ConnectAsync(options: ",\"mode\":\"autopilot\"")
        let (_, feed) = session.Route!!.Events.SubscribeForGoldenTest()
        using let subscription = feed
        let reply = await fixture.SendAsync("session.sendAndWait",
            "{\"sessionId\":\"fixture\",\"prompt\":\"Where should I run the example?\"}")
        let idle = await ReadEventAsync(feed.Reader, "session.idle")
        Assert.Equal("autopilot", idle.Snapshot().Data.GetProperty("mode").GetString())
        let result = reply.GetProperty("result")
        Assert.Equal(idle.Id, result.GetProperty("completionEventId").GetString())
        Assert.False(result.GetProperty("aborted").GetBoolean())
    }

    @Theory
    @InlineData("session.sendAndWait")
    @InlineData("session.send")
    @InlineData("session.sendMessages")
    public async func MissingRequiredToolFailsBeforeSendingToTheProvider(method string) Task {
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"))
        let session = await fixture.ConnectAsync(experimental: true)
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        let reply = await fixture.SendAsync(method,
            WaitingSendArgs(method, "\"prompt\":\"Where should I run the example?\",\"requiredTool\":\"view\""))
        let error = await ReadEventAsync(feed.Reader, "session.error")
        let user = Assert.Single(core.Read(nil, 100), item -> item.Type == "user.message")
        Assert.Equal(user.Snapshot().Data.GetProperty("messageId").GetString(),
            error.Snapshot().Data.GetProperty("originatingMessageId").GetString())
        Assert.Contains("view", error.Snapshot().Data.GetProperty("message").GetString())
        Assert.Equal(error.Id, reply.GetProperty("error").GetProperty("data").GetProperty("completionEventId").GetString())
        Assert.Empty(fixture.Capture.Calls)
    }

    @Fact
    public async func SingleSendEchoesClientTurnIdOnTheAdmittedUserMessage() Task {
        await using let fixture = Fixture(oneTurn)
        let session = await fixture.ConnectAsync()
        let reply = await fixture.SendAsync("session.send",
            WaitingSendArgs("session.send", "\"prompt\":\"Where should I run the example?\",\"clientTurnId\":\"opaque\""))
        Assert.True(reply.TryGetProperty("result", out let result), reply.GetRawText())
        let user = Assert.Single(session.Route!!.Events.Read(nil, 100), item -> item.Type == "user.message")
        let data = user.Snapshot().Data
        Assert.Equal(result.GetProperty("messageId").GetString(), data.GetProperty("messageId").GetString())
        Assert.Equal("opaque", data.GetProperty("clientTurnId").GetString())
    }

    @Fact
    public async func StableSendValidatesOnlyExplicitlyWrappedSchemas() Task {
        await using let fixture = Fixture(oneTurn)
        let session = await fixture.ConnectAsync(requireWrappedResponseSchema: true)
        let parameters = "{\"sessionId\":\"fixture\",\"prompt\":\"Where should I run the example?\""
        let marker = ",\"galaxyWrappedResponseSchema\":true"
        let missing = await fixture.SendAsync("session.send", "$parameters}", marker)
        Assert.Equal(-32602, missing.GetProperty("error").GetProperty("code").GetInt32())
        for value in []string{"true", "false"} {
            let invalid = await fixture.SendAsync("session.send", "$parameters,\"responseFormat\":" +
                "{\"type\":\"json_schema\",\"jsonSchema\":{\"name\":\"response\",\"strict\":true,\"schema\":" + value + "}}}", marker)
            Assert.Equal(-32602, invalid.GetProperty("error").GetProperty("code").GetInt32())
        }
        let malformed = await fixture.SendAsync("session.send", "$parameters}", marker + marker)
        Assert.Equal(-32602, malformed.GetProperty("error").GetProperty("code").GetInt32())
        Assert.DoesNotContain(session.Route!!.Events.Read(nil, 100), row -> row.Type == "user.message")
        let admitted = await fixture.SendAsync("session.send", "$parameters,\"responseFormat\":" +
            "{\"type\":\"json_schema\",\"jsonSchema\":{\"name\":\"response\",\"strict\":true,\"schema\":{\"type\":\"object\"}}}}", marker)
        Assert.True(admitted.TryGetProperty("result", out let result), admitted.GetRawText())
        Assert.False(string.IsNullOrEmpty(result.GetProperty("messageId").GetString()))
        for bare in []string{"true", "false", "{\"name\":\"annotation\",\"strict\":false,\"schema\":false}"} {
            let legacy = await fixture.SendAsync("session.send", "$parameters,\"responseFormat\":" +
                "{\"type\":\"json_schema\",\"jsonSchema\":" + bare + "}}")
            Assert.True(legacy.TryGetProperty("result", out _), legacy.GetRawText())
        }
    }

    private func WaitingSendArgs(method string, fields string) string ->
        "{\"sessionId\":\"fixture\",\"wait\":true," +
            (if method == "session.sendMessages" { "\"messages\":[{" + fields + "}]" } else { fields }) + "}"

    @Fact
    public async func SendAndWaitFailureCarriesItsErrorEventIdAndInvalidSendPublishesNothing() Task {
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"))
        let session = await fixture.ConnectAsync()
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        let rejected = await fixture.SendAsync("session.send", "{\"sessionId\":\"fixture\",\"prompt\":\"invalid\"," +
            "\"mode\":\"immediate\",\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{}}}")
        Assert.Equal(-32602, rejected.GetProperty("error").GetProperty("code").GetInt32())
        Assert.False(feed.Reader.TryRead(out _))
        Assert.Empty(fixture.Capture.Calls)
        let failed = await fixture.SendAsync("session.sendAndWait", "{\"sessionId\":\"fixture\",\"prompt\":\"unrecorded\"}")
        let rpcError = failed.GetProperty("error")
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_001), rpcError.GetProperty("message").GetString())
        let error = await ReadEventAsync(feed.Reader, "session.error")
        let user = Assert.Single(core.Read(nil, 100), event -> event.Type == "user.message")
        Assert.Equal(user.Snapshot().Data.GetProperty("messageId").GetString(),
            error.Snapshot().Data.GetProperty("originatingMessageId").GetString())
        Assert.Equal(error.Id, rpcError.GetProperty("data").GetProperty("completionEventId").GetString())
        Assert.Equal(0, fixture.Outbound)
    }

    @Fact
    public async func QueuedEmptyBatchRunsOnceWithItsOwnEffortAndNoUserEvent() Task {
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(Path.Combine(RepoPaths.FindRepoRoot(), "recordings", "p03",
            "send-batch-anthropic.galaxy-replay.yaml"), call -> {
            if call != 1 { return }
            entered.SetResult()
            release.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
        })
        let session = await fixture.ConnectAsync(experimental: true)
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        try {
            let admitted = await fixture.SendAsync("session.sendMessages", "{\"sessionId\":\"fixture\",\"messages\":[" +
                "{\"prompt\":\"first\"},{\"prompt\":\"second\"},{\"prompt\":\"third\"}]}")
            let ids = admitted.GetProperty("result").GetProperty("messageIds").EnumerateArray().Select(id -> id.GetString()).ToArray()
            await entered.Task.WaitAsync(TestWatchdog.Timeout)
            let empty = await fixture.SendAsync("session.sendMessages",
                "{\"sessionId\":\"fixture\",\"messages\":[],\"reasoningEffort\":\"low\",\"mode\":null}")
            Assert.Empty(empty.GetProperty("result").GetProperty("messageIds").EnumerateArray())
            Assert.Single(fixture.Capture.Calls)
            release.SetResult()
            let _ = await ReadEventAsync(feed.Reader, "session.idle")
            let records = core.Read(nil, 100)
            Assert.Equal[string?](ids, records.Where(item -> item.Type == "user.message")
                .Select(item -> item.Snapshot().Data.GetProperty("messageId").GetString()))
            let starts = records.Where(item -> item.Type == "session.run_started").ToArray()
            Assert.Equal(2, starts.Length)
            Assert.Equal(ids[2], starts[0].Snapshot().Data.GetProperty("originatingMessageId").GetString())
            Assert.Equal("continuation", starts[1].Snapshot().Data.GetProperty("kind").GetString())
            let later = await fixture.SendAsync("session.send",
                "{\"sessionId\":\"fixture\",\"prompt\":\"later\",\"wait\":true}")
            Assert.True(later.TryGetProperty("result", out _), later.GetRawText())
            let calls = fixture.Capture.Calls.ToArray()
            Assert.Equal(3, calls.Length)
            let path = Path.Combine(directory, "send-batch.requests.golden.json")
            let expected = JsonElement.Parse(File.ReadAllBytes(path))
            Assert.NotEqual("low", WireEffort(calls[0]))
            Assert.Equal(expected[1].GetProperty("reasoning_effort").GetString(), WireEffort(calls[1]))
            Assert.NotEqual("low", WireEffort(calls[2]))
            fixture.Capture.Requests.Matches(path, expected)
            Assert.Equal(0, fixture.Outbound)
        } finally { let _ = release.TrySetResult() }
    }

    @Fact
    public async func SteeringDuringBackoffJoinsTheRetriedRequestOfTheSameRun() Task {
        let clock = BackoffClock()
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "steering-anthropic.galaxy-replay.yaml"),
            transformReply: (index, reply) -> if index != 1 { reply } else {
                ModelReplayReply(503, Dictionary[string, []string]{["Content-Type"] = []string{"application/json"},
                    ["Retry-After"] = []string{"180"}},
                    Encoding.UTF8.GetBytes("{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Retry later\"}}"))
            }, clock: clock)
        let session = await fixture.ConnectAsync()
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        await fixture.Capture.Requests.RunAsync(Path.Combine(directory, "steering-mid-run.requests.golden.json"), async () -> {
            let first = await fixture.SendAsync("session.send", "{\"sessionId\":\"fixture\",\"prompt\":\"Where should I run the example?\"}")
            Assert.True(first.TryGetProperty("result", out _), first.GetRawText())
            await clock.BackoffArmed.Task.WaitAsync(TestWatchdog.Timeout)
            // Steering joins only a published run task; the drainer publishes it after the driver returns it.
            Assert.True(SpinWait.SpinUntil(() -> session.Route!!.QueueAndTurn.Drainer.SteeringConsumer != nil, TestWatchdog.Timeout))
            let steer = await fixture.SendAsync("session.send", "{\"sessionId\":\"fixture\"," +
                "\"prompt\":\"Run it from the repository root.\",\"mode\":\"immediate\",\"clientTurnId\":\"steer-turn\"}")
            Assert.True(steer.TryGetProperty("result", out _), steer.GetRawText())
            Assert.Equal(1, (await session.Route!!.QueueAndTurn.Queue.SnapshotAsync()).Immediate.Length)
            clock.FireBackoff()
            let _ = await ReadEventAsync(feed.Reader, "session.idle")
        })
        let records = core.Read(nil, 100)
        let users = records.Where(record -> record.Type == "user.message").Select(record -> record.Snapshot().Data).ToArray()
        Assert.Equal(2, users.Length)
        Assert.False(users[0].TryGetProperty("delivery", out _) && users[0].GetProperty("delivery").GetString() == "steering")
        Assert.Equal("steering", users[1].GetProperty("delivery").GetString())
        Assert.Equal("steer-turn", users[1].GetProperty("clientTurnId").GetString())
        Assert.Equal(users[0].GetProperty("interactionId").GetString(), users[1].GetProperty("interactionId").GetString())
        Assert.Single(records, record -> record.Type == "session.run_started")
        let snapshot = await session.Route!!.QueueAndTurn.Queue.SnapshotAsync()
        Assert.Empty(snapshot.Immediate)
        Assert.Empty(snapshot.InFlight)
        Assert.Equal(0, fixture.Outbound)
    }

    @Fact
    public func HarnessReportsAPlantedUserTextDiff() {
        let harness = RequestGoldenHarness()
        harness.Record(JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"planted\"}]}"))
        let error = Assert.Throws[XunitException](() -> harness.Matches("planted",
            JsonElement.Parse("[{\"messages\":[{\"role\":\"user\",\"content\":\"expected\"}]}]")))
        Assert.Contains(".messages[0].content", error.Message)
        Assert.Contains("expected", error.Message)
        Assert.Contains("planted", error.Message)
    }

    private func WireEffort(call ModelReplayRequest) string? {
        let body = JsonElement.Parse(call.WireRequest.Body.Span)
        return if body.TryGetProperty("output_config", out let output) && output.TryGetProperty("effort", out let value) {
            value.GetString()
        } else { nil }
    }

    private async func ReadEventAsync(feed ChannelReader[RecordedSessionEvent], type string) Task[RecordedSessionEvent] {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        while true {
            let item = await feed.ReadAsync(watchdog.Token)
            if item.Type == type { return item }
        }
    }

    private const ThreeReplies string = "  - messages:\n" +
        "      - {role: system, content: Stable system block}\n      - {role: system, content: Session system block}\n" +
        "      - {role: user, content: first}\n      - {role: assistant, content: Reply one.}\n" +
        "      - {role: user, content: second}\n      - {role: assistant, content: Reply two.}\n" +
        "      - {role: user, content: third}\n      - {role: assistant, content: Reply three.}\n"

    private func WriteRecording(directory TestTempDirectory, conversations string) string {
        let path = directory.ChildPath("report.galaxy-replay.yaml")
        File.WriteAllText(path, "format: 1\nruntimeVersion: fixture\n" +
            (if conversations == "" { "conversations: []\n" } else { "conversations:\n" + conversations }))
        return path
    }

    private async func AskAsync(fixture Fixture, session string, prompt string, matched bool = true) Task {
        let reply = await fixture.SendAsync("session.sendAndWait", "{\"sessionId\":\"$session\",\"prompt\":\"$prompt\"}")
        if matched { Assert.True(reply.TryGetProperty("result", out _), reply.GetRawText()) }
        else { Assert.Equal(InterfaceStrings.Format(StringKeys.S16_001), reply.GetProperty("error").GetProperty("message").GetString()) }
    }

    private async func FinishAsync(fixture Fixture) Task[JsonElement] {
        let reply = await fixture.SendAsync("replay.finish", "{}")
        Assert.True(reply.TryGetProperty("result", out let report), reply.GetRawText())
        return report
    }

    @Fact
    public async func ReplayFinishCountsARepeatedReplyEachTimeButItsPositionOnce() Task {
        using let directory = TestTempDirectory("replay-report")
        let recording = WriteRecording(directory, ThreeReplies)
        await using let fixture = Fixture(recording)
        let session = await fixture.ConnectAsync()
        using let other = fixture.OpenPeer()
        let connected = await other.SendAsync("connect", "{}")
        Assert.Contains(connected.GetProperty("result").GetProperty("features").EnumerateArray(), item -> item.ValueEquals("replay"))
        let created = await fixture.SendAsync("session.create", "{\"sessionId\":\"again\",\"availableTools\":[]," +
            "\"streaming\":true,\"model\":\"claude-sonnet-4.6\",\"provider\":{\"type\":\"anthropic\"," +
            "\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"test-only\"}}")
        Assert.True(created.TryGetProperty("result", out _), created.GetRawText())
        await AskAsync(fixture, "fixture", "first")
        await AskAsync(fixture, "again", "first")
        let first = await FinishAsync(fixture)
        Assert.Equal("replay", first.GetProperty("mode").GetString())
        Assert.Equal(recording, first.GetProperty("file").GetString())
        Assert.Equal(2, first.GetProperty("matched").GetInt64())
        Assert.Equal(2, first.GetProperty("unused").GetInt64())
        Assert.Equal(0, first.GetProperty("misses").GetArrayLength())
        Assert.Equal(0, first.GetProperty("stale").GetArrayLength())
        Assert.False(first.GetProperty("written").GetBoolean())
        // Fields owned by later slices are always present; creating eligible provider turns refuses nothing.
        Assert.Equal(0, first.GetProperty("captured").GetInt64())
        Assert.Equal(0, first.GetProperty("scripted").GetInt64())
        Assert.Equal(0, first.GetProperty("refused").GetInt64())
        // A finished run fails every model call with S16-001, even one the recording would answer.
        let route = session.Route!!
        await AskAsync(fixture, "fixture", "second", matched: false)
        let error = Assert.Single(route.Events.Read(nil, 100), item -> item.Type == "session.error").Snapshot().Data
        Assert.Equal("replay", error.GetProperty("errorType").GetString())
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_001), error.GetProperty("message").GetString())
        Assert.Equal(first.GetRawText(), (await FinishAsync(fixture)).GetRawText())
        Assert.Equal(2, fixture.Capture.Calls.Count)
    }

    @Fact
    public async func ReplayFinishReportsEveryPositionUsedAndAMissAtTheRecordingEnd() Task {
        using let directory = TestTempDirectory("replay-report")
        await using let fixture = Fixture(WriteRecording(directory, ThreeReplies))
        let _ = await fixture.ConnectAsync()
        await AskAsync(fixture, "fixture", "first")
        await AskAsync(fixture, "fixture", "second")
        await AskAsync(fixture, "fixture", "third")
        await AskAsync(fixture, "fixture", "fourth", matched: false)
        let report = await FinishAsync(fixture)
        Assert.Equal(3, report.GetProperty("matched").GetInt64())
        Assert.Equal(0, report.GetProperty("unused").GetInt64())
        let miss = Assert.Single(report.GetProperty("misses").EnumerateArray())
        Assert.Equal("fixture", miss.GetProperty("sessionId").GetString())
        Assert.Equal("anthropic", miss.GetProperty("wire").GetString())
        Assert.Equal(JsonValueKind.Number, miss.GetProperty("messages").ValueKind)
        Assert.Equal(9, miss.GetProperty("messages").GetInt64())
        let closest = miss.GetProperty("closest")
        Assert.Equal(0, closest.GetProperty("conversation").GetInt64())
        Assert.Equal(8, closest.GetProperty("position").GetInt64())
        Assert.Equal(JsonValueKind.Null, closest.GetProperty("expected").ValueKind)
        Assert.Equal("fourth", closest.GetProperty("actual").GetProperty("content").GetString())
    }

    @Fact
    public async func ReplayMissReportRedactsTheClosestRecordedAndLiveMessages() Task {
        let canary = "galaxy-canary-7f3c9d"
        using let directory = TestTempDirectory("replay-report")
        await using let fixture = Fixture(WriteRecording(directory, "  - messages:\n" +
            "      - {role: system, content: Stable system block}\n      - {role: system, content: Session system block}\n" +
            "      - {role: user, content: 'recorded $canary'}\n      - {role: assistant, content: Reply one.}\n"))
        let session = await fixture.ConnectAsync()
        using let mask = session.Engine.Process.Redaction.Register(canary)
        await AskAsync(fixture, "fixture", "live $canary", matched: false)
        let report = await FinishAsync(fixture)
        let miss = Assert.Single(report.GetProperty("misses").EnumerateArray())
        Assert.Equal(3, miss.GetProperty("messages").GetInt64())
        let closest = miss.GetProperty("closest")
        Assert.Equal(2, closest.GetProperty("position").GetInt64())
        Assert.Equal("recorded ******", closest.GetProperty("expected").GetProperty("content").GetString())
        Assert.Equal("live ******", closest.GetProperty("actual").GetProperty("content").GetString())
        Assert.DoesNotContain(canary, report.GetRawText(), StringComparison.Ordinal)
        Assert.Equal(1, report.GetProperty("unused").GetInt64())
    }

    @Fact
    public async func ReplayMissAgainstAnEmptyRecordingHasNoClosest() Task {
        using let directory = TestTempDirectory("replay-report")
        await using let fixture = Fixture(WriteRecording(directory, ""))
        let _ = await fixture.ConnectAsync()
        await AskAsync(fixture, "fixture", "first", matched: false)
        let report = await FinishAsync(fixture)
        let miss = Assert.Single(report.GetProperty("misses").EnumerateArray())
        Assert.Equal(3, miss.GetProperty("messages").GetInt64())
        Assert.False(miss.TryGetProperty("closest", out _))
        Assert.Equal(0, report.GetProperty("matched").GetInt64())
        Assert.Equal(0, report.GetProperty("unused").GetInt64())
    }

    @Fact
    public async func ReplayFinishIsUnavailableWithoutReplay() Task {
        await using let fixture = Fixture(nil)
        let connected = await fixture.SendAsync("connect", "{}")
        Assert.DoesNotContain(connected.GetProperty("result").GetProperty("features").EnumerateArray(),
            item -> item.ValueEquals("replay"))
        let reply = await fixture.SendAsync("replay.finish", "{}")
        Assert.Equal(-32601, reply.GetProperty("error").GetProperty("code").GetInt32())
    }

    private sealed class ReplayCapture(beforeReply Action[int32]?, transformReply Func[int32, ModelReplayReply?, ModelReplayReply?]?) : IModelReplayFactory {
        public prop FeatureId string -> "replay"
        internal let Requests RequestGoldenHarness = RequestGoldenHarness()
        internal let Calls ConcurrentQueue[ModelReplayRequest] = ConcurrentQueue[ModelReplayRequest]()
        private var callCount int32

        public func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]? {
            let replay = ReplayTransportFactory().Create(launch, redaction)!!
            return request -> {
                Requests.Record(request.CanonicalBody, ReplayNormalizationOptions(request.WorkingDirectory,
                    request.SessionDirectory, windowsPathFlavor: request.WindowsPathFlavor))
                Calls.Enqueue(request)
                let index = Interlocked.Increment(ref callCount)
                beforeReply?.Invoke(index)
                let reply = replay(request)
                return if let transform = transformReply { transform(index, reply) } else { reply }
            }
        }
    }

    private sealed class Fixture : IAsyncDisposable {
        private let data TestTempDirectory = TestTempDirectory()
        private let engine EngineScope
        private let primary RpcPeer
        private let allowedLoopbackPort int32?
        private var outbound int32
        private var lookups int32
        internal let Capture ReplayCapture
        internal prop Outbound int32 -> Volatile.Read(in outbound)
        internal prop Lookups int32 -> Volatile.Read(in lookups)
        private var createdSession string? = nil

        internal async func CaptureWindowAsync() Task[[]JsonElement] {
            let expected = Assert.IsType[string](createdSession)
            let notifications = await primary.CaptureWindowAsync()
            return notifications.Select(item -> {
                Assert.Equal(expected, item.GetProperty("sessionId").GetString())
                return item.GetProperty("event")
            }).ToArray()
        }

        internal init(recording string?, beforeReply Action[int32]? = nil, host IHostProtocolEngine? = nil,
                      transformReply Func[int32, ModelReplayReply?, ModelReplayReply?]? = nil, clock TimeProvider? = nil,
                      loopbackPort int32? = nil, captureThrough string? = nil, occurrence int32 = 1,
                      observeNotification Action[JsonElement]? = nil) {
            let args = List[string]{"--data-dir", WrapperArgumentTests.PrivateDataDirectory(data), "--offline"}
            if recording != nil {
                args.Add("--replay")
                args.Add(recording)
            }
            let (launch, error, _) = LaunchArguments.Parse(args.ToArray())
            Assert.Null(error)
            allowedLoopbackPort = loopbackPort
            Capture = ReplayCapture(beforeReply, transformReply)
            let process = ProcessScope(if host == nil { FeatureRegistrationCatalog.CreateRegistry() }
                else { HostScopeFixture.CreateRegistry(host) })
            let replay IModelReplayFactory? = if recording != nil { Capture } else { nil }
            engine = process.OpenEngineForReplayTest(launch!!, replay, DialForTest, ResolveForTest, clock)
            primary = RpcPeer(engine, captureThrough, occurrence, observeNotification)
        }

        private func DialForTest(addresses []IPAddress, port int32, token CancellationToken) ValueTask[Stream] {
            let _ = Interlocked.Increment(ref outbound)
            if allowedLoopbackPort == nil || port != allowedLoopbackPort || addresses.Length != 1 ||
                !IPAddress.Loopback.Equals(addresses[0]) {
                throw InvalidOperationException("Unexpected outbound socket dial.")
            }
            return ValueTask[Stream](DialA0Async(port, token))
        }

        private func ResolveForTest(host string, token CancellationToken) Task[[]IPAddress] {
            let _ = Interlocked.Increment(ref lookups)
            throw InvalidOperationException("Unexpected DNS lookup.")
        }

        internal func OpenPeer() RpcPeer -> RpcPeer(engine)

        internal func FindSession() SessionScope? -> engine.FindSession("fixture")

        internal async func ConnectAsync(experimental bool = false, peer RpcPeer? = nil,
                                        options string = "", baseUrl string = "https://provider.invalid",
                                        requireWrappedResponseSchema bool = false, availableTools string = "[]") Task[SessionScope] {
            let client = peer ?? primary
            let connected = await client.SendAsync("connect", if experimental { "{\"experimental\":true}" } else { "{}" })
            Assert.Contains(connected.GetProperty("result").GetProperty("features").EnumerateArray(),
                item -> item.ValueEquals("sendAndWait"))
            if requireWrappedResponseSchema {
                Assert.Contains(connected.GetProperty("result").GetProperty("features").EnumerateArray(),
                    item -> item.ValueEquals("sendResponseSchemaEnvelope"))
            }
            let created = await client.SendAsync("session.create", "{\"sessionId\":\"fixture\",\"availableTools\":$availableTools," +
                "\"streaming\":true,\"model\":\"claude-sonnet-4.6\",\"provider\":{\"type\":\"anthropic\",\"baseUrl\":\"$baseUrl\"," +
                "\"apiKey\":\"test-only\"}" + options + "}")
            Assert.True(created.TryGetProperty("result", out let result), created.GetRawText())
            createdSession = result.GetProperty("sessionId").GetString()
            return engine.FindSession("fixture")!!
        }

        internal func SendAsync(method string, args string, envelopeFields string = "") Task[JsonElement] ->
            primary.SendAsync(method, args, envelopeFields)

        private async func DialA0Async(port int32, token CancellationToken) Task[Stream] {
            let socket = Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)
            try {
                await socket.ConnectAsync(IPAddress.Loopback, port, token)
                return NetworkStream(socket, ownsSocket: true)
            } catch {
                socket.Dispose()
                rethrow
            }
        }

        public async func DisposeAsync() ValueTask {
            primary.Dispose()
            await engine.DisposeAsync()
            data.Dispose()
        }
    }

    private sealed class RpcPeer : IDisposable {
        private let engine EngineScope
        private let connection ConnectionScope
        private let replies ConcurrentDictionary[int32, TaskCompletionSource[JsonElement]] =
            ConcurrentDictionary[int32, TaskCompletionSource[JsonElement]]()
        private let output OutboundFrameWriter
        private var requestId int32
        private let events List[JsonElement] = List[JsonElement]()
        private let window TaskCompletionSource[[]JsonElement] =
            TaskCompletionSource[[]JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)

        internal init(engine EngineScope, captureThrough string? = nil, occurrence int32 = 1,
                      observeNotification Action[JsonElement]? = nil) {
            this.engine = engine
            connection = engine.OpenConnection()
            var remaining = occurrence
            output = connection.StartWriter(NdjsonCodec(Pipe().Reader), InProcessFrameSink(frame -> {
                let message = JsonElement.Parse(frame.Span)
                if message.TryGetProperty("id", out let id) {
                    // Concurrent requests on one peer must each receive their own reply.
                    if id.ValueKind == JsonValueKind.Number && replies.TryRemove(id.GetInt32(), out let reply) {
                        reply.SetResult(message)
                    }
                } else if (captureThrough != nil || observeNotification != nil) &&
                          message.TryGetProperty("method", out let method) && method.ValueEquals("session.event") {
                    let notification = message.GetProperty("params")
                    if captureThrough != nil && !window.Task.IsCompleted {
                        events.Add(notification)
                        if notification.GetProperty("event").GetProperty("type").ValueEquals(captureThrough) {
                            remaining--
                            if remaining == 0 { window.SetResult(events.ToArray()) }
                        }
                    }
                    observeNotification?.Invoke(notification)
                }
            }), error -> {
                for pending in replies.Values { let _ = pending.TrySetException(error ?? ChannelClosedException()) }
            })
        }

        internal func CaptureWindowAsync() Task[[]JsonElement] -> window.Task.WaitAsync(TestWatchdog.Timeout)

        internal async func SendAsync(method string, args string, envelopeFields string = "") Task[JsonElement] {
            requestId++
            let reply = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
            replies[requestId] = reply
            let request = Assert.IsType[Request](JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
                "{\"jsonrpc\":\"2.0\",\"id\":" + requestId.ToString() + ",\"method\":\"" + method + "\",\"params\":" + args + envelopeFields + "}")))
            let dispatch = engine.Requests.Start(connection, request, output)
            await dispatch.Completion.WaitAsync(TestWatchdog.Timeout)
            return await reply.Task.WaitAsync(TestWatchdog.Timeout)
        }

        public func Dispose() -> connection.Dispose()
    }

    private sealed class HeldIdleCallback : SessionHost, IHostProtocolEngine {
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        public prop FeatureId string -> "held-idle-test"
        public func CreateSessionHost() SessionHost -> this

        internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
            operation SessionConstructionOperation, token CancellationToken) SessionScope ->
            SessionCreate.Construct(connection, settings, operation, token)

        internal override func DispatchRecordedEventCallbacks(session SessionScope, record RecordedSessionEvent,
            envelope SessionEventEnvelope) {
            if envelope.Type != "session.idle" { return }
            Entered.SetResult()
            Release.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
        }
    }
}
