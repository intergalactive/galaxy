package Galaxy.Architecture.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Conformance.Patterns
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class EventSubscriptionTests {
    private sealed class GoldenClock : TimeProvider {
        public override prop LocalTimeZone TimeZoneInfo -> TimeZoneInfo.Utc
        public override func GetUtcNow() DateTimeOffset -> DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero)
        public override func GetTimestamp() int64 -> 0L
    }

    private sealed class GoldenRunDriver(driver TurnLoopDriver, cancellation SessionTurnCancellation, model IModelClient) : IRunDriver {
        public async func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] {
            using let run = cancellation.BeginRun()
            let result = await driver.RunAsync(TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(), Input: work), run)
            Assert.IsType[RunResult.Failed](result)
            return DrainStep.TurnCompleted()
        }
    }

    private let timeout TimeSpan = TimeSpan.FromSeconds(15)
    private let key RegistryKey = RegistryKey.Issue("subscriptions")
    private let data JsonElement = JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"recording\"}")

    @Fact
    public async func SlowBroadcastReaderReportsLossBeforeResumingAtOldestRetainedEvent() Task {
        using let core = CreateCore()
        using let slow = core.SubscribeBroadcast()
        using let fast = core.SubscribeBroadcast()
        for i in 1 ... (EventCoreLimits.BroadcastCapacity + 8) {
            let record = await EmitAsync(core, true)
            Assert.True(fast.TryRead(out let received))
            Assert.Same(record, received)
        }
        let lag = await Assert.ThrowsAsync[BroadcastLagException](async () -> {
            let _ = await slow.ReadAsync().AsTask().WaitAsync(timeout)
        })
        Assert.Equal(7L, lag.SkippedCount)
        for i in 8 ... (EventCoreLimits.BroadcastCapacity + 8) {
            Assert.True(slow.TryRead(out let record))
            Assert.Equal(int64(i), record.Ordinal)
        }
        Assert.False(slow.TryRead(out _))
        await core.DrainAsync().WaitAsync(timeout)
    }

    @Fact
    public async func TypedSubscriberLagsOnlyOnMatchingLiveEventsWhileHandlerRetainsThem() Task {
        using let core = CreateCore()
        let prior = await EmitAsync(core)
        using let typed = core.SubscribeTyped("session.info")
        using let handler = core.SubscribeHandler("session.info", EventHandlerTarget.Host)
        let capacity = EventCoreLimits.BroadcastCapacity
        let events = List[RecordedSessionEvent]()
        for _ in 0 ... (capacity + 3) {
            events.Add(await EmitAsync(core, true))
        }
        let _ = await core.EmitAsync(key.Id, "test.ignored", JsonElement.Parse("{}"), true, nil, CancellationToken.None)
        await core.DrainAsync().WaitAsync(timeout)

        let lag = await Assert.ThrowsAsync[BroadcastLagException](async () -> {
            let _ = await typed.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        })
        Assert.Equal(3L, lag.SkippedCount)
        Assert.Same(events[3], await typed.Reader.ReadAsync().AsTask().WaitAsync(timeout))
        Assert.Equal[RecordedSessionEvent](events, ReadAvailable(handler.Reader))
        Assert.Same(prior, Assert.Single(typed.Snapshot))
    }

    @Fact
    public async func TypedSnapshotAndLiveStreamMeetAtTheRecordingBoundaryEvenWithPendingPublications() Task {
        let publishing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releasePublication = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let publisher = RecordedEventPublisher(observe: record -> {
            if record.Ordinal == 1L {
                publishing.SetResult()
                releasePublication.Task.WaitAsync(timeout).GetAwaiter().GetResult()
            }
        })
        let clock = TimeProvider.System
        let writeLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        using let core = SessionEventCore(key, writeLock, clock, () -> true, publisher)
        try {
            let _ = await EmitAsync(core)
            await publishing.Task.WaitAsync(timeout)
            let earlierEphemeral = await EmitAsync(core, true)
            let _ = await EmitAsync(core)
            let pending = List[Task[RecordedSessionEvent]]()
            let attempted = List[Task]()
            var subscription TypedEventSubscription
            {
                using let owner = LockOwnerScope.Enter()
                using let held = await writeLock.AcquireWriteAsync()
                for i in 0 ... 12 {
                    let ephemeral = i % 2 == 0
                    let waiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                    attempted.Add(waiting.Task)
                    pending.Add(Task.Run[RecordedSessionEvent](() -> {
                        using let independent = LockOwnerScope.ResetForIndependentWork()
                        let emission = EmitAsync(core, ephemeral)
                        waiting.SetResult()
                        return emission
                    }))
                }
                await Task.WhenAll(attempted).WaitAsync(timeout)
                Assert.Equal(pending.Count, writeLock.WaitingWriterCount)
                subscription = core.SubscribeTyped()
            }
            using let typed = subscription
            let emitted = await Task.WhenAll(pending).WaitAsync(timeout)
            releasePublication.SetResult()
            await core.DrainAsync().WaitAsync(timeout)

            Assert.Equal[int64]([]int64{1L, 3L}, typed.Snapshot.Select(record -> record.Ordinal))
            Assert.Contains(earlierEphemeral, core.TailEphemeral())
            for record in emitted.OrderBy(record -> record.Ordinal) {
                Assert.True(typed.Reader.TryRead(out let received))
                Assert.Same(record, received)
            }
            Assert.False(typed.Reader.TryRead(out _))
        } finally {
            let _ = releasePublication.TrySetResult()
        }
    }

    @Fact
    public async func WriterCannotEnterBetweenTypedSnapshotAndLiveRegistration() Task {
        using let core = CreateCore()
        let prior = await EmitAsync(core)
        let captured = TaskCompletionSource[object](TaskCreationOptions.RunContinuationsAsynchronously)
        let register = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let opening = Task.Run[TypedEventSubscription](() -> core.SubscribeTyped(afterSnapshotForTest: gate -> {
            captured.SetResult(gate)
            register.Task.WaitAsync(timeout).GetAwaiter().GetResult()
        }))

        try {
            let gate = await captured.Task.WaitAsync(timeout)
            let attempted = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            let recording = Task.Run[RecordedSessionEvent](() -> {
                // Probe the recorder's gate, not task timing, while registration is paused.
                let canRecord = Monitor.TryEnter(gate)
                if canRecord { Monitor.Exit(gate) }
                attempted.SetResult(canRecord)
                return EmitAsync(core)
            })
            let writerCanRecord = await attempted.Task.WaitAsync(timeout)
            if writerCanRecord { let _ = await recording.WaitAsync(timeout) }
            register.SetResult()
            using let typed = await opening.WaitAsync(timeout)
            let next = await recording.WaitAsync(timeout)
            await core.DrainAsync().WaitAsync(timeout)

            Assert.False(writerCanRecord, "A writer could record after snapshot capture but before live registration.")
            Assert.Same(prior, Assert.Single(typed.Snapshot))
            Assert.True(typed.Reader.TryRead(out let received))
            Assert.Same(next, received)
            Assert.False(typed.Reader.TryRead(out _))
        } finally {
            let _ = register.TrySetResult()
        }
    }

    @Fact
    public async func HandlerFiltersSubagentEventsEvenForWildcardAndRetainsRoutingMetadata() Task {
        using let core = CreateCore()
        using let primary = core.SubscribeHandler("*", EventHandlerTarget.Host, false, "owner")
        using let all = core.SubscribeHandler("*", EventHandlerTarget.AutopilotObjective)
        using let exact = core.SubscribeHandler("session.warning", EventHandlerTarget.Host)
        using let exactWithChildren = core.SubscribeHandler("session.warning", EventHandlerTarget.Host, true)
        let warning = JsonElement.Parse("{\"warningType\":\"policy\",\"message\":\"test warning\"}")
        let child = await EmitAsync(core, agentId: "child")
        let root = await EmitAsync(core)
        let childWarning = await core.EmitAsync(key.Id, "session.warning", warning, false, "child", CancellationToken.None)
        let rootWarning = await core.EmitAsync(key.Id, "session.warning", warning, false, nil, CancellationToken.None)
        using let typed = core.SubscribeTyped("session.warning")
        using let typedWithChildren = core.SubscribeTyped("session.warning", includeSubAgents: true)
        let liveInfo = await EmitAsync(core)
        let liveChild = await core.EmitAsync(key.Id, "session.warning", warning, false, "child", CancellationToken.None)
        let liveRoot = await core.EmitAsync(key.Id, "session.warning", warning, false, nil, CancellationToken.None)
        await core.DrainAsync().WaitAsync(timeout)

        Assert.Equal("event-handler-1", primary.Handle)
        Assert.Equal("event-handler-2", all.Handle)
        Assert.Equal(EventHandlerTarget.Host, primary.Target)
        Assert.Equal("owner", primary.HostOwnerToken)
        Assert.Equal[RecordedSessionEvent]([]RecordedSessionEvent{root, rootWarning, liveInfo, liveRoot},
            ReadAvailable(primary.Reader))
        Assert.Equal[RecordedSessionEvent]([]RecordedSessionEvent{child, root, childWarning, rootWarning, liveInfo, liveChild, liveRoot},
            ReadAvailable(all.Reader))
        Assert.Equal[RecordedSessionEvent]([]RecordedSessionEvent{rootWarning, liveRoot}, ReadAvailable(exact.Reader))
        Assert.Equal[RecordedSessionEvent]([]RecordedSessionEvent{childWarning, rootWarning, liveChild, liveRoot},
            ReadAvailable(exactWithChildren.Reader))
        Assert.Same(rootWarning, Assert.Single(typed.Snapshot))
        Assert.Equal[RecordedSessionEvent]([]RecordedSessionEvent{childWarning, rootWarning}, typedWithChildren.Snapshot)
        Assert.Same(liveRoot, Assert.Single(ReadAvailable(typed.Reader)))
        Assert.Equal[RecordedSessionEvent]([]RecordedSessionEvent{liveChild, liveRoot}, ReadAvailable(typedWithChildren.Reader))
        primary.Dispose()
        using let replaced = core.SubscribeHandler("subagent.started", EventHandlerTarget.Host)
        using let overridden = core.SubscribeHandler("subagent.started", EventHandlerTarget.Host, false)
        Assert.Equal("event-handler-5", replaced.Handle)
        Assert.True(replaced.IncludeSubAgents)
        Assert.False(overridden.IncludeSubAgents)
    }

    @Fact
    public func LimitsMatchTheEventCoreContract() {
        Assert.Equal(1_024, EventCoreLimits.BroadcastCapacity)
        Assert.Equal(4_096, EventCoreLimits.PendingPublications)
        Assert.Equal(1_000, EventCoreLimits.RecordNesting)
    }

    @Fact
    public async func GoldenCaptureKeepsAllLiveEventsPastTheBroadcastCapacity() Task {
        using let core = CreateCore()
        let prior = await EmitAsync(core)
        let _ = await EmitAsync(core, true)
        let (snapshot, feed) = core.SubscribeForGoldenTest()
        using let lifetime = feed
        let expected = List[string]{prior.Id}
        let actual = await EventOrderGolden.CaptureAsync[RecordedSessionEvent](snapshot, feed.Reader, async () -> {
            for _ in 0 ... 1_025 { expected.Add((await EmitAsync(core, true)).Id) }
            await core.DrainAsync().WaitAsync(TestWatchdog.Timeout)
        }, record -> JsonSerializer.SerializeToElement(record.Snapshot(), SessionEventsJsonContext.Default.SessionEventEnvelope))

        Assert.Equal[string](expected, actual.Select(item -> item.GetProperty("id").GetString()!!))
    }

    @Fact
    public async func RecordedSessionMatchesEventOrderGolden() Task {
        let clock = GoldenClock()
        let stateLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        using let core = SessionEventCore(key, stateLock, clock, () -> true)
        let _ = await EmitAsync(core)
        let (snapshot, feed) = core.SubscribeForGoldenTest()
        using let lifetime = feed
        let actual = await EventOrderGolden.CaptureAsync[RecordedSessionEvent](snapshot, feed.Reader, async () -> {
            using let cancellation = SessionTurnCancellation()
            let inputs = JsonElement.Parse("{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\"}," +
                "\"variables\":{\"gitCommitTrailer\":" +
                "{\"sessionId\":\"subscriptions\",\"clientName\":\"test\"}}}")
            let driver = TurnLoopDriver(core, cancellation, clock, (_, _, _) -> PromptCapture(inputs))
            let model = ScriptedModelClient(clock, []ModelScript{
                ModelScript(AttemptOutcome.ContinuationAdded(nil)),
                ModelScript(AttemptOutcome.NonRetryableError(nil, "scripted failure"))
            })
            await using let tasks = OwnedTaskScope(clock)
            let queue = SessionQueue(core, stateLock)
            let _ = await queue.EnqueueMessageAsync(SendRequests.ReadSingle(
                JsonElement.Parse("{\"sessionId\":\"subscriptions\",\"prompt\":\"example\",\"mode\":\"enqueue\"}")))
            let drainer = SessionQueueDrainer(queue, core, tasks, () -> true, () -> cancellation.HasActiveRun,
                () -> "interactive", async (token CancellationToken) -> {
                    let _ = await core.EmitAsync(key.Id, "session.info",
                        JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"publication\"}"), true, nil, token)
                }, error -> { throw error }, beginSetup: cancellation.BeginSetup)
            drainer.Driver.SetOrThrow(GoldenRunDriver(driver, cancellation, model))
            Assert.True(await drainer.TryDrainAsync().WaitAsync(TestWatchdog.Timeout))
            await core.DrainAsync().WaitAsync(TestWatchdog.Timeout)
        }, record -> JsonSerializer.SerializeToElement(record.Snapshot(), SessionEventsJsonContext.Default.SessionEventEnvelope))
        let durable = core.Read(nil, 100).Select(record -> record.Id).ToHashSet()
        for record in actual {
            let type = record.GetProperty("type").GetString()!!
            let isEphemeral = record.TryGetProperty("ephemeral", out let value) && value.GetBoolean()
            let expected = switch type {
                case "session.info": record.GetProperty("data").GetProperty("message").GetString() == "publication"
                case "user.message" or "system.message" or "assistant.turn_start" or "assistant.turn_end" or "session.error" or
                     "session.run_started" or "session.run_ended" or "session.run_settled": false
                case "assistant.idle" or "session.idle" or "pending_messages.modified" or "model.call_failure": true
                default: throw InvalidDataException("Unclassified golden event: $type")
            }
            Assert.Equal(expected, isEphemeral)
            Assert.Equal(!expected, durable.Contains(record.GetProperty("id").GetString()!!))
        }
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Architecture.Tests", "Goldens", "record-and-publish.events.golden.json")
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(path, actual) }
        EventOrderGolden.MatchesFile(path, actual)
    }

    @Fact
    public async func LifecycleIdleMatchesEventOrderGolden() Task {
        using let core = CreateCore()
        let (snapshot, feed) = core.SubscribeForGoldenTest()
        using let lifetime = feed
        let actual = await EventOrderGolden.CaptureAsync[RecordedSessionEvent](snapshot, feed.Reader, async () -> {
            let _ = await core.EmitAssistantIdleAsync(false, CancellationToken.None)
            let _ = await core.EmitSessionIdleAsync(false, "interactive", CancellationToken.None)
            await core.DrainAsync().WaitAsync(TestWatchdog.Timeout)
        }, record -> JsonSerializer.SerializeToElement(record.Snapshot(), SessionEventsJsonContext.Default.SessionEventEnvelope))
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Architecture.Tests", "Goldens", "lifecycle-idle.events.golden.json")
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(path, actual) }
        EventOrderGolden.MatchesFile(path, actual)
    }

    private func CreateCore() SessionEventCore {
        let clock = TimeProvider.System
        return SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
    }

    private func ReadAvailable(reader ChannelReader[RecordedSessionEvent]) List[RecordedSessionEvent] {
        let records = List[RecordedSessionEvent]()
        while reader.TryRead(out let record) { records.Add(record) }
        return records
    }

    private func EmitAsync(core SessionEventCore, ephemeral bool? = nil, agentId string? = nil) Task[RecordedSessionEvent] ->
        core.EmitAsync(key.Id, "session.info", data, ephemeral, agentId, CancellationToken.None)
}
