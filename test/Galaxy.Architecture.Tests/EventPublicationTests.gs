package Galaxy.Architecture.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class EventPublicationTests {
    private let timeout TimeSpan = TimeSpan.FromSeconds(15)

    @Fact
    public async func ConcurrentEmittersPublishInCoreOrderAfterReleasingTheWriteGuard() Task {
        let clock = ManualTimeProvider()
        let writeLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        let key = RegistryKey.Issue("parallel")
        let writer = CapturingWriter(writeLock)
        let observed = List[int64]()
        using let core = SessionEventCore(key, writeLock, clock, () -> true,
            RecordedEventPublisher(writer, record -> observed.Add(record.Ordinal)))
        using let first = core.SubscribeRecorded()
        using let second = core.SubscribeRecorded()
        using let broadcast = core.SubscribeBroadcast()
        let pending = List[Task[RecordedSessionEvent]]()
        let attempted = List[Task]()
        let data = JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"test\"}")
        {
            using let owner = LockOwnerScope.Enter()
            using let held = await writeLock.AcquireWriteAsync()
            for i in 0 ... 16 {
                let ephemeral = i % 2 == 0
                let waiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                attempted.Add(waiting.Task)
                pending.Add(Task.Run[RecordedSessionEvent](() -> {
                    using let independent = LockOwnerScope.ResetForIndependentWork()
                    let emission = core.EmitAsync(key.Id, "session.info", data, ephemeral, nil, CancellationToken.None)
                    waiting.SetResult()
                    return emission
                }))
            }
            await Task.WhenAll(attempted).WaitAsync(timeout)
            Assert.Equal(pending.Count, writeLock.WaitingWriterCount)
        }
        let recorded = await Task.WhenAll(pending).WaitAsync(timeout)
        await core.DrainAsync().WaitAsync(timeout)

        let all = recorded.OrderBy(record -> record.Ordinal).ToArray()
        let expected = Enumerable.Range(1, all.Length).Select(i -> int64(i)).ToArray()
        for reader in []EventSubscription{first, second} {
            Assert.Equal[int64](expected, ReadSequences(reader))
        }
        let broadcastSequences = List[int64]()
        while broadcast.TryRead(out let item) { broadcastSequences.Add(item.Ordinal) }
        Assert.Equal[int64](expected, broadcastSequences)
        Assert.Equal[int64](expected, observed)
        let durable = all.Where(record -> !record.Ephemeral).ToArray()
        Assert.Equal[int64](durable.Select(record -> record.Ordinal), writer.Sequences)
        Assert.False(writer.HeldWriteGuard)
        Assert.Equal[RecordedSessionEvent](durable.Skip(1), core.Read(durable[0].Id, durable.Length))
        Assert.Same(durable[durable.Length - 1], Assert.Single(core.Tail(1)))
        var parent string? = nil
        for record in all {
            Assert.Equal(parent, record.Snapshot().ParentId)
            if !record.Ephemeral { parent = record.Id }
        }
    }

    @Fact
    public async func CancellationFromARecordingListenerDoesNotCancelPublication() Task {
        let clock = ManualTimeProvider()
        let key = RegistryKey.Issue("cancel")
        let writeLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        using let core = SessionEventCore(key, writeLock, clock, () -> true)
        using let cancellation = CancellationTokenSource()
        var listenerHeldWriteGuard = false
        using let listener = core.Listen(record -> {
            listenerHeldWriteGuard = writeLock.IsWriteLockHeldByCurrentFlow
            cancellation.Cancel()
        })
        using let reader = core.SubscribeRecorded()
        let record = await core.EmitAsync(key.Id, "session.info", JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"test\"}"),
            false, nil, cancellation.Token)
        Assert.True(cancellation.IsCancellationRequested)
        Assert.True(listenerHeldWriteGuard)
        Assert.Same(record, await reader.Reader.ReadAsync().AsTask().WaitAsync(timeout))
    }

    @Fact
    public async func ReservationsAreBoundedAndDrainSnapshotsTheOrderedWork() Task {
        let clock = ManualTimeProvider()
        let diagnostics = List[int32]()
        using let sequencer = PublicationSequencer(clock, () -> true, RecordedEventPublisher(), queueWarning: queued -> diagnostics.Add(queued))
        using let subscriber = sequencer.Subscribe()
        let tickets = List[PublicationTicket]()
        for _ in 0 ... 4096 { tickets.Add(sequencer.Reserve()) }
        Assert.Throws[InvalidOperationException](() -> { let _ = sequencer.Reserve() })
        let drain = sequencer.DrainAsync()
        let key = RegistryKey.Issue("backlog")
        let data = JsonElement.Parse("{}")
        for i in 1 ... 1024 { Release(tickets[i], key, i, data) }
        Assert.Empty(diagnostics)
        Assert.False(drain.IsCompleted)

        // A dropped head unblocks the settled suffix without consuming a live
        // sequence value. Keep the final ticket pending to check the drain fence.
        tickets[0].Dispose()
        await tickets[1023].Completion.Task.WaitAsync(timeout)
        Assert.Equal(1023, subscriber.Reader.Count)
        Assert.Empty(diagnostics)
        Release(tickets[1024], key, 1024, data)
        await tickets[1024].Completion.Task.WaitAsync(timeout)
        clock.Advance(TimeSpan.FromSeconds(29))
        Release(tickets[1025], key, 1025, data)
        await tickets[1025].Completion.Task.WaitAsync(timeout)
        Assert.Equal(1024, Assert.Single(diagnostics))
        clock.Advance(TimeSpan.FromSeconds(1))
        Release(tickets[1026], key, 1026, data)
        await tickets[1026].Completion.Task.WaitAsync(timeout)
        Assert.Equal[int32]([]int32{1024, 1026}, diagnostics)
        for i in 1027 ... (tickets.Count - 1) { Release(tickets[i], key, i, data) }
        Assert.False(drain.IsCompleted)

        using let later = sequencer.Reserve()
        Release(tickets[tickets.Count - 1], key, tickets.Count - 1, data)
        await drain.WaitAsync(timeout)
        Assert.Equal[int64](Enumerable.Range(1, tickets.Count - 1).Select(i -> int64(i)), ReadSequences(subscriber))
        Assert.False(sequencer.DrainAsync().IsCompleted)
        later.Release(RecordedSessionEvent(key, int64(tickets.Count), SessionEventEnvelope{Id: "1", Data: data}, later))
        await later.Completion.Task.WaitAsync(timeout)
        Assert.False(subscriber.Reader.TryRead(out _))
    }

    @Fact
    public async func ClosingRouteDrainsAnAdmittedRecordBeforeClosingItsFeed() Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory))
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "close-publication", suppressStart: true)
        let route = session.Route!!
        using let subscriber = route.Events.SubscribeRecorded()
        using let release = ManualResetEventSlim(false)
        let recorded = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let listener = route.Events.Listen(_ -> {
            recorded.SetResult()
            release.Wait()
        })
        let data = JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"close\"}")
        let emission = Task.Run[RecordedSessionEvent](() ->
            route.Events.EmitAsync(route.Key.Id, "session.info", data, false, nil, CancellationToken.None))
        try {
            await recorded.Task.WaitAsync(timeout)
            session.Dispose()
            Assert.False(engine.Routes.IsCurrent(route.Key))
            Assert.True(engine.Routes.IsRegistered(route.Key))
            Assert.False(engine.Routes.DrainEventsAsync(route.Key).IsCompleted)
            Assert.False(subscriber.Reader.TryRead(out _))
            let _ = await Assert.ThrowsAsync[ObjectDisposedException](() ->
                route.Events.EmitAsync(route.Key.Id, "session.info", data, false, nil, CancellationToken.None))
        } finally {
            release.Set()
        }
        let record = await emission.WaitAsync(timeout)
        await session.DisposeAsync().AsTask().WaitAsync(timeout)
        Assert.False(engine.Routes.IsRegistered(route.Key))
        Assert.Same(record, Assert.Single(route.Events.Tail(1)))
        Assert.Same(record, await subscriber.Reader.ReadAsync().AsTask().WaitAsync(timeout))
        await subscriber.Reader.Completion.WaitAsync(timeout)
    }

    @Fact
    public async func AStalledObserverDoesNotHoldEitherEmitter() Task {
        let clock = ManualTimeProvider()
        let key = RegistryKey.Issue("stalled-observer")
        using let release = ManualResetEventSlim(false)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let publisher = RecordedEventPublisher(observe: record -> {
            if record.Ordinal == 1L {
                entered.SetResult()
                release.Wait()
            }
        })
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, publisher)
        using let subscriber = core.SubscribeRecorded()
        let data = JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"queued\"}")
        let first = Task.Run[RecordedSessionEvent](() ->
            core.EmitAsync(key.Id, "session.info", data, false, nil, CancellationToken.None))
        try {
            await entered.Task.WaitAsync(timeout)
            let _ = await first.WaitAsync(timeout)
            let _ = await core.EmitAsync(key.Id, "session.info", data, false, nil, CancellationToken.None).WaitAsync(timeout)
            Assert.False(core.DrainAsync().IsCompleted)
        } finally {
            release.Set()
        }
        await core.DrainAsync().WaitAsync(timeout)
        Assert.Equal[int64]([]int64{1L, 2L}, ReadSequences(subscriber))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func HostShutdownJoinsCommittedPublicationWithinTheDeadline(expire bool) Task {
        let clock = ManualTimeProvider()
        let process = RuntimeHost.Process
        using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory), clock: clock)
        await using let session = engine.OpenSession(CancellationToken.None, publicId: "host-close-publication", suppressStart: true)
        let route = session.Route!!
        using let subscriber = route.Events.SubscribeRecorded()
        using let release = ManualResetEventSlim(false)
        let recorded = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let listener = route.Events.Listen(_ -> {
            recorded.SetResult()
            release.Wait()
        })
        let data = JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"host-close\"}")
        let emission = Task.Run[RecordedSessionEvent](() ->
            route.Events.EmitAsync(route.Key.Id, "session.info", data, false, nil, CancellationToken.None))
        let completed = TaskCompletionSource[(bool, bool)](TaskCreationOptions.RunContinuationsAsynchronously)
        try {
            await recorded.Task.WaitAsync(timeout)
            let closing = process.HostShutdownAsync(engine.ServerId,
                success -> completed.SetResult((success, subscriber.Reader.TryPeek(out _))))
            Assert.False(closing.IsCompleted)
            if expire {
                let tick = TimeSpan.FromTicks(1L)
                clock.Advance(Limits.ServerShutdownTimeout - tick)
                Assert.False(closing.IsCompleted)
                clock.Advance(tick)
            } else {
                release.Set()
            }
            Assert.Equal(!expire, await closing.WaitAsync(timeout))
            Assert.Equal((!expire, !expire), await completed.Task.WaitAsync(timeout))
        } finally {
            release.Set()
        }
        let record = await emission.WaitAsync(timeout)
        Assert.Same(record, await subscriber.Reader.ReadAsync().AsTask().WaitAsync(timeout))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func WriterFailureFaultsTheReceiptAndEveryAffectedDrain(failOpen bool) Task {
        let clock = ManualTimeProvider()
        let writer = FailingWriter(failOpen)
        using let sequencer = PublicationSequencer(clock, () -> true, RecordedEventPublisher(writer))
        using let subscriber = sequencer.Subscribe()
        using let first = sequencer.Reserve()
        using let second = sequencer.Reserve()
        let drain = sequencer.DrainAsync()
        let key = RegistryKey.Issue("writer-failure")
        let data = JsonElement.Parse("{}")
        Release(second, key, 2, data)
        Release(first, key, 1, data)
        Assert.Same(writer.Failure, await Assert.ThrowsAsync[InvalidOperationException](() -> first.Completion.Task.WaitAsync(timeout)))
        await second.Completion.Task.WaitAsync(timeout)
        Assert.Same(writer.Failure, await Assert.ThrowsAsync[InvalidOperationException](() -> drain.WaitAsync(timeout)))
        Assert.Same(writer.Failure, await Assert.ThrowsAsync[InvalidOperationException](() -> sequencer.DrainAsync().WaitAsync(timeout)))
        Assert.Equal(2L, Assert.Single(ReadSequences(subscriber)))
    }

    @Fact
    public async func DetachedHostRoundTripsAreSerializedAndDoNotDelayPublication() Task {
        let clock = ManualTimeProvider()
        let key = RegistryKey.Issue("stream")
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        await using let tasks = OwnedTaskScope(clock)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let seen = List[int64]()
        let worker = core.StartDetachedHostDelivery(tasks, async (record, token) -> {
            seen.Add(record.Ordinal)
            if record.Ordinal == 1L {
                entered.SetResult()
                await release.Task.WaitAsync(token)
            }
        })
        try {
            let data = JsonElement.Parse("{\"infoType\":\"test\",\"message\":\"chunk\"}")
            let _ = await core.EmitAsync(key.Id, "session.info", data, false, nil, CancellationToken.None)
            await entered.Task.WaitAsync(timeout)
            let receipt = await core.EmitAsync(key.Id, "session.run_ended",
                JsonElement.Parse("{\"originatingMessageId\":\"message\",\"outcome\":\"completed\"}"), nil, nil, CancellationToken.None)
            let next = await core.EmitAsync(key.Id, "session.info", data, false, nil, CancellationToken.None)
            await core.DrainAsync().WaitAsync(timeout)
            Assert.Equal(1L, Assert.Single(seen))
            Assert.Equal("session.run_ended", core.Read(nil, 3)[1].Type)
            Assert.DoesNotContain(core.ReadPublicHistory(), event -> event.Id == receipt.Id)
            Assert.Equal(next.Id, core.ReadPublicHistory()[1].Id)
        } finally {
            core.Dispose()
            let _ = release.TrySetResult()
            await worker.Completion.WaitAsync(timeout)
        }
        Assert.Equal[int64]([]int64{1L, 3L}, seen)
    }

    private func ReadSequences(subscription EventSubscription) List[int64] {
        let result = List[int64]()
        while subscription.Reader.TryRead(out let record) { result.Add(record.Ordinal) }
        return result
    }

    private func Release(ticket PublicationTicket, key RegistryKey, ordinal int32, data JsonElement) {
        ticket.Release(RecordedSessionEvent(key, int64(ordinal),
            SessionEventEnvelope{Id: ordinal.ToString(), Data: data}, ticket))
    }

    private class CapturingWriter(writeLock RecursiveReadWriteLock) : IEventLogStore, IDurableEventWriter {
        internal let Sequences List[int64] = List[int64]()
        internal var HeldWriteGuard bool
        public func OpenWriter(key RegistryKey) IDurableEventWriter -> this
        public func Offer(record RecordedSessionEvent) {
            HeldWriteGuard = HeldWriteGuard || writeLock.IsWriteLockHeldByCurrentFlow
            Sequences.Add(record.Ordinal)
        }
    }

    private class FailingWriter(failOpen bool) : IEventLogStore, IDurableEventWriter {
        internal let Failure InvalidOperationException = InvalidOperationException("Writer handoff failed.")
        private var attemptedOpen bool
        public func OpenWriter(key RegistryKey) IDurableEventWriter {
            if failOpen && !attemptedOpen {
                attemptedOpen = true
                throw Failure
            }
            return this
        }
        public func Offer(record RecordedSessionEvent) {
            if !failOpen && record.Ordinal == 1L { throw Failure }
        }
    }
}
