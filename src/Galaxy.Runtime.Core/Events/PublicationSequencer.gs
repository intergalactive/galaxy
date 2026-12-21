package Galaxy.Runtime.Core.Events

import Galaxy.Base.Concurrency
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Threading.Tasks

internal class RecordedSessionEvent(key RegistryKey, ordinal int64, envelope SessionEventEnvelope,
                                    ticket PublicationTicket) {
    internal let Key RegistryKey = key
    internal let Ordinal int64 = ordinal
    internal prop Id string -> envelope.Id
    internal prop Ephemeral bool -> envelope.Ephemeral == true
    internal func Snapshot() SessionEventEnvelope -> envelope.CopyForRecord(envelope.Type, envelope.Data)
    internal let Publication Task = ticket.Completion.Task
}

// Sinks only hand off work; they must not block or wait for clients.
internal interface IDurableEventWriter {
    func Offer(record RecordedSessionEvent);
}

internal interface IEventLogStore {
    func OpenWriter(key RegistryKey) IDurableEventWriter?;
}

internal class RecordedEventPublisher(store IEventLogStore? = nil, observe Action[RecordedSessionEvent]? = nil) {
    internal func OpenWriter(key RegistryKey) IDurableEventWriter? -> store?.OpenWriter(key)

    internal func Offer(record RecordedSessionEvent, writer Action?, subscribers EventFanout,
                        reportFault Action[Exception]) int32 {
        try { writer?.Invoke() } catch (error Exception) { reportFault(error) }
        try { observe?.Invoke(record) } catch (error Exception) { reportFault(error) }
        return subscribers.Offer(record)
    }
}

internal class PublicationTicket(owner PublicationSequencer) : IDisposable {
    internal let Completion TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Ready bool
    internal var Record RecordedSessionEvent?

    internal func Release(record RecordedSessionEvent) -> owner.Settle(this, record)
    public func Dispose() -> owner.Settle(this, nil)
}

internal class PublicationSequencer(
    clock TimeProvider, isCurrent Func[bool], publisher RecordedEventPublisher,
    queueWarning Action[int32]? = nil, reportFault Action[Exception]? = nil) {
    internal const PendingLimit int32 = 4096
    private const QueueWarningThreshold int32 = 1024
    private const EphemeralIdLimit int32 = 4096
    private let gate object = Object()
    private let pending Queue[PublicationTicket] = Queue[PublicationTicket]()
    private let subscribers EventFanout = EventFanout()
    private let durableIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let ephemeralIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let ephemeralOrder Queue[string] = Queue[string]()
    private var last PublicationTicket?
    private var publishing bool
    private var closed bool
    private var lastWarning int64?
    private var activeWriter IDurableEventWriter?
    private var writerOpened bool

    internal func Subscribe() EventSubscription -> subscribers.Subscribe()

    internal func Reserve() PublicationTicket {
        let ticket = PublicationTicket(this)
        lock gate {
            if closed { throw ObjectDisposedException(nameof(PublicationSequencer)) }
            if pending.Count >= PendingLimit { throw InvalidOperationException("Event publication reservation limit reached.") }
            pending.Enqueue(ticket)
            last = ticket
        }
        return ticket
    }

    internal func DrainAsync() Task {
        lock gate { return last?.Completion.Task ?? Task.CompletedTask }
    }

    internal func Settle(ticket PublicationTicket, record RecordedSessionEvent?) {
        lock gate {
            if ticket.Ready { return }
            ticket.Record = record
            ticket.Ready = true
            if publishing || !pending.Peek().Ready { return }
            publishing = true
        }
        Pump()
    }

    internal func Close() {
        lock gate { closed = true }
        subscribers.Close()
    }

    private func Pump() {
        for {
            var next PublicationTicket
            lock gate {
                if !pending.TryPeek(out let head) || !head.Ready {
                    publishing = false
                    return
                }
                next = head
            }
            try {
                if let record = next.Record { Publish(record) }
            } catch (error Exception) {
                Report(error)
            } finally {
                lock gate {
                    let _ = pending.Dequeue()
                    if pending.Count == 0 { last = nil }
                    next.Completion.SetResult()
                }
            }
        }
    }

    private func Publish(record RecordedSessionEvent) {
        if !isCurrent() || !Claim(record) { return }
        let queued = publisher.Offer(record, if record.Ephemeral { nil } else { () -> Write(record) },
            subscribers, Report)
        if queueWarning == nil || queued < QueueWarningThreshold { return }
        let now = clock.GetTimestamp()
        if lastWarning == nil || clock.GetElapsedTime(lastWarning.Value, now) >= TimeSpan.FromSeconds(30) {
            lastWarning = now
            queueWarning?.Invoke(queued)
        }
    }

    private func Write(record RecordedSessionEvent) {
        if !writerOpened {
            activeWriter = publisher.OpenWriter(record.Key)
            writerOpened = true
        }
        activeWriter?.Offer(record)
    }

    private func Claim(record RecordedSessionEvent) bool {
        let id = record.Id
        if String.IsNullOrEmpty(id) { return true }
        if record.Ephemeral {
            if durableIds.Contains(id) || !ephemeralIds.Add(id) { return false }
            if ephemeralOrder.Count == EphemeralIdLimit { let _ = ephemeralIds.Remove(ephemeralOrder.Dequeue()) }
            ephemeralOrder.Enqueue(id)
            return true
        }
        let added = durableIds.Add(id)
        return added && !ephemeralIds.Contains(id)
    }

    private func Report(error Exception) {
        try { reportFault?.Invoke(error) } catch (Exception) {}
    }
}
