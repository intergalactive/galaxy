package Galaxy.Runtime.Core.Events

import Galaxy.Base.Concurrency
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class RecordedSessionEvent(key RegistryKey, ordinal int64, envelope SessionEventEnvelope,
                                    ticket PublicationTicket?, controls UserMessageControls? = nil) {
    internal let Key RegistryKey = key
    internal let Ordinal int64 = ordinal
    internal prop Id string -> envelope.Id
    internal prop Type string -> envelope.Type
    internal prop AgentId string? -> envelope.AgentId
    internal prop Ephemeral bool -> envelope.Ephemeral == true
    internal func Snapshot() SessionEventEnvelope -> envelope.CopyForRecord(envelope.Type, envelope.Data)
    internal let Publication Task = ticket?.Completion.Task ?? Task.CompletedTask
    internal let Controls UserMessageControls? = controls
}

// Sinks only hand off work; they must not block or wait for clients.
internal interface IDurableEventWriter {
    func Offer(record RecordedSessionEvent);
}

internal interface IEventLogStore {
    func OpenWriter(key RegistryKey) IDurableEventWriter;
}

internal class RecordedEventPublisher(store IEventLogStore? = nil, observe Action[RecordedSessionEvent]? = nil) {
    internal func OpenWriter(key RegistryKey) IDurableEventWriter? -> store?.OpenWriter(key)

    internal func Offer(record RecordedSessionEvent, subscribers EventFanout, reportFault Action[Exception]) int32 {
        try { observe?.Invoke(record) } catch (error Exception) { reportFault(error) }
        return subscribers.Offer(record)
    }
}

internal class PublicationTicket(owner PublicationSequencer) : IDisposable {
    internal let Completion TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Drain TaskCompletionSource?
    internal var Ready bool
    internal var Records []RecordedSessionEvent = []RecordedSessionEvent{}

    internal func Release(record RecordedSessionEvent) -> Release([]RecordedSessionEvent{record})
    internal func Release(records []RecordedSessionEvent) -> owner.Settle(this, records)
    public func Dispose() -> owner.Settle(this, []RecordedSessionEvent{})
}

internal class PublicationSequencer(
    clock TimeProvider, isRegistered Func[bool], publisher RecordedEventPublisher,
    queueWarning Action[int32]? = nil, reportFault Action[Exception]? = nil,
    workerScope OwnedTaskScope? = nil,
    followUp Func[RecordedSessionEvent, CancellationToken, Task]? = nil) : IDisposable {
    private const QueueWarningThreshold int32 = 1024
    private const EphemeralIdLimit int32 = 4096
    private let gate object = Object()
    private let tasks OwnedTaskScope = workerScope ?? OwnedTaskScope(clock)
    private let wake Channel[bool] = Channel.CreateBounded[bool](1)
    private let pending Queue[PublicationTicket] = Queue[PublicationTicket]()
    private let subscribers EventFanout = EventFanout()
    private let durableIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let ephemeralIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let ephemeralOrder Queue[string] = Queue[string]()
    private var last PublicationTicket?
    private var worker OwnedTaskHandle?
    private var firstFailure Exception?
    private var closed bool
    private var lastWarning int64?
    private var activeWriter IDurableEventWriter?
    private var writerOpened bool

    internal func Subscribe(after int64 = 0, filter EventFilter? = nil) EventSubscription ->
        subscribers.Subscribe(after, filter)

    internal func Reserve() PublicationTicket {
        let ticket = PublicationTicket(this)
        lock gate {
            if closed { throw ObjectDisposedException(nameof(PublicationSequencer)) }
            if pending.Count >= EventCoreLimits.PendingPublications {
                throw InvalidOperationException("Event publication reservation limit reached.")
            }
            if worker == nil { worker = StartWorker() }
            pending.Enqueue(ticket)
            last = ticket
        }
        return ticket
    }

    private func StartWorker() OwnedTaskHandle {
        if ExecutionContext.IsFlowSuppressed() { return tasks.Spawn(RunAsync) }
        using let flow = ExecutionContext.SuppressFlow()
        return tasks.Spawn(RunAsync)
    }

    internal func DrainAsync() Task {
        lock gate {
            if let tail = last {
                let drain = tail.Drain ?? TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                tail.Drain = drain
                return drain.Task
            }
            if let failure = firstFailure { return Task.FromException(failure) }
            return Task.CompletedTask
        }
    }

    internal func Settle(ticket PublicationTicket, records []RecordedSessionEvent) {
        lock gate {
            if ticket.Ready { return }
            ticket.Records = records
            ticket.Ready = true
            // A full signal slot already guarantees a wake.
            if pending.Peek().Ready { let _ = wake.Writer.TryWrite(true) }
        }
    }

    public func Dispose() {
        lock gate {
            closed = true
            let _ = wake.Writer.TryComplete()
        }
        subscribers.Close()
        tasks.Dispose()
    }

    private async func RunAsync(token CancellationToken) Task {
        let reader = wake.Reader
        while await reader.WaitToReadAsync(token).ConfigureAwait(false) {
            if reader.TryRead(out _) { await PumpAsync(token).ConfigureAwait(false) }
        }
    }

    private async func PumpAsync(token CancellationToken) Task {
        for {
            var next PublicationTicket
            lock gate {
                if !pending.TryPeek(out let head) || !head.Ready { return }
                next = head
            }
            var failure Exception? = nil
            for record in next.Records {
                try { Publish(record) } catch (error Exception) {
                    failure ??= error
                    Report(error)
                }
            }
            if let follow = followUp {
                for record in next.Records {
                    let error = await FollowOneAsync(follow, record, token).ConfigureAwait(false)
                    failure ??= error
                }
            }
            lock gate {
                let _ = pending.Dequeue()
                if pending.Count == 0 { last = nil }
                firstFailure ??= failure
                Finish(next.Completion, failure)
                if let drain = next.Drain { Finish(drain, firstFailure) }
            }
        }
    }

    private async func FollowOneAsync(follow Func[RecordedSessionEvent, CancellationToken, Task],
                                    record RecordedSessionEvent, token CancellationToken) Task[Exception?] {
        try {
            await follow(record, token).ConfigureAwait(false)
            return nil
        } catch (error Exception) {
            Report(error)
            return error
        }
    }

    private func Finish(completion TaskCompletionSource, failure Exception?) {
        if failure == nil {
            completion.SetResult()
        } else {
            completion.SetException(failure)
            // A caller can ignore the receipt; a later drain still reports the error.
            let _ = completion.Task.Exception
        }
    }

    private func Publish(record RecordedSessionEvent) {
        if !isRegistered() { throw InvalidOperationException("Recorded event outlived its route.") }
        if durableIds.Contains(record.Id) || ephemeralIds.Contains(record.Id) { return }
        if !record.Ephemeral { Write(record) }
        Claim(record)
        let queued = publisher.Offer(record, subscribers, Report)
        if queueWarning == nil || queued < QueueWarningThreshold { return }
        let now = clock.GetTimestamp()
        if lastWarning == nil || clock.GetElapsedTime(lastWarning.Value, now) >= TimeSpan.FromSeconds(30) {
            lastWarning = now
            try { queueWarning?.Invoke(queued) } catch (error Exception) { Report(error) }
        }
    }

    private func Write(record RecordedSessionEvent) {
        if !writerOpened {
            activeWriter = publisher.OpenWriter(record.Key)
            writerOpened = true
        }
        activeWriter?.Offer(record)
    }

    private func Claim(record RecordedSessionEvent) {
        let id = record.Id
        if String.IsNullOrEmpty(id) { return }
        if record.Ephemeral {
            let _ = ephemeralIds.Add(id)
            if ephemeralOrder.Count == EphemeralIdLimit { let _ = ephemeralIds.Remove(ephemeralOrder.Dequeue()) }
            ephemeralOrder.Enqueue(id)
        } else {
            let _ = durableIds.Add(id)
        }
    }

    private func Report(error Exception) {
        try { reportFault?.Invoke(error) } catch (Exception) {}
    }
}
