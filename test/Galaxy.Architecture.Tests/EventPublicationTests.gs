package Galaxy.Architecture.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Contracts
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
        let core = SessionEventCore(key, writeLock, clock, () -> true,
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
        for reader in []EventSubscription{first, second, broadcast} {
            Assert.Equal[int64](expected, ReadSequences(reader))
        }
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
        let core = SessionEventCore(key, writeLock, clock, () -> true)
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
        let sequencer = PublicationSequencer(clock, () -> true, RecordedEventPublisher(), queueWarning: queued -> diagnostics.Add(queued))
        using let subscriber = sequencer.Subscribe()
        let tickets = List[PublicationTicket]()
        for _ in 0 ... PublicationSequencer.PendingLimit { tickets.Add(sequencer.Reserve()) }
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
        Assert.Equal(1023, subscriber.Reader.Count)
        Assert.Empty(diagnostics)
        Release(tickets[1024], key, 1024, data)
        clock.Advance(TimeSpan.FromSeconds(29))
        Release(tickets[1025], key, 1025, data)
        Assert.Equal(1024, Assert.Single(diagnostics))
        clock.Advance(TimeSpan.FromSeconds(1))
        Release(tickets[1026], key, 1026, data)
        Assert.Equal[int32]([]int32{1024, 1026}, diagnostics)
        for i in 1027 ... (tickets.Count - 1) { Release(tickets[i], key, i, data) }
        Assert.False(drain.IsCompleted)

        using let later = sequencer.Reserve()
        Release(tickets[tickets.Count - 1], key, tickets.Count - 1, data)
        await drain.WaitAsync(timeout)
        Assert.Equal[int64](Enumerable.Range(1, tickets.Count - 1).Select(i -> int64(i)), ReadSequences(subscriber))
        Assert.False(sequencer.DrainAsync().IsCompleted)
        later.Release(RecordedSessionEvent(key, int64(tickets.Count), SessionEventEnvelope{Id: "1", Data: data}, later))
        Assert.False(subscriber.Reader.TryRead(out _))
    }

    @Fact
    public async func DetachedHostRoundTripsAreSerializedAndDoNotDelayPublication() Task {
        let clock = ManualTimeProvider()
        let key = RegistryKey.Issue("stream")
        let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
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
            let _ = await core.EmitAsync(key.Id, "session.info", data, true, nil, CancellationToken.None)
            await entered.Task.WaitAsync(timeout)
            let _ = await core.EmitAsync(key.Id, "session.info", data, true, nil, CancellationToken.None)
            await core.DrainAsync().WaitAsync(timeout)
            Assert.Equal(1L, Assert.Single(seen))
        } finally {
            core.Close()
            let _ = release.TrySetResult()
            await worker.Completion.WaitAsync(timeout)
        }
        Assert.Equal[int64]([]int64{1L, 2L}, seen)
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
        public func OpenWriter(key RegistryKey) IDurableEventWriter? -> this
        public func Offer(record RecordedSessionEvent) {
            HeldWriteGuard = HeldWriteGuard || writeLock.IsWriteLockHeldByCurrentFlow
            Sequences.Add(record.Ordinal)
        }
    }
}
