package Galaxy.Runtime.Core.Events

import Galaxy.Base.Concurrency
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class RecordedSessionEvent(key RegistryKey, ordinal int64, envelope SessionEventEnvelope,
                                    ticket PublicationTicket?, controls UserMessageControls? = nil,
                                    assets IReadOnlyDictionary[string, JsonElement]? = nil, resumeReplyConnection uint32? = nil,
                                    externalToolReply ExternalToolReplyGate? = nil, abortDropped int32 = 0) {
    internal let Key RegistryKey = key
    internal let Ordinal int64 = ordinal
    internal let ResumeReplyConnection uint32? = resumeReplyConnection
    internal let ExternalToolReply ExternalToolReplyGate? = externalToolReply
    internal let AbortDropped int32 = abortDropped
    internal prop Id string -> envelope.Id
    internal prop ParentId string? -> envelope.ParentId
    internal prop Type string -> envelope.Type
    internal prop Timestamp string -> envelope.Timestamp
    internal prop AgentId string? -> envelope.AgentId
    internal prop Ephemeral bool -> envelope.Ephemeral == true
    internal prop DeliveryPayloadBytes int64 {
        get {
            var bytes = RawJsonBytes(envelope.Data) + Encoding.UTF8.GetByteCount(envelope.Type) +
                Utf8Bytes(envelope.AgentId)
            if let privateControls = Controls {
                bytes += RawJsonBytes(privateControls.ContinuationCount) + RawJsonBytes(privateControls.ContinuationLease) +
                    Utf8Bytes(privateControls.OriginatingMessageId)
            }
            return bytes
        }
    }
    internal func Snapshot() SessionEventEnvelope -> envelope.CopyForRecord(envelope.Type, envelope.Data)
    internal let Publication Task = ticket?.Completion.Task ?? Task.CompletedTask
    internal let Controls UserMessageControls? = controls
    internal let Assets IReadOnlyDictionary[string, JsonElement]? = assets

    shared {
        private func RawJsonBytes(value JsonElement) int64 ->
            if value.ValueKind == JsonValueKind.Undefined { 0L } else { int64(JsonMarshal.GetRawUtf8Value(value).Length) }

        private func Utf8Bytes(value string?) int32 ->
            if value == nil { 0 } else { Encoding.UTF8.GetByteCount(value) }
    }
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
    followUp Func[RecordedSessionEvent, CancellationToken, Task]? = nil,
    retire Action[[]RecordedSessionEvent]? = nil) : IDisposable {
    private const QueueWarningThreshold int32 = 1024
    private let gate object = Object()
    private let tasks OwnedTaskScope = workerScope ?? OwnedTaskScope(clock)
    private let wake Channel[bool] = Channel.CreateBounded[bool](1)
    private let pending Queue[PublicationTicket] = Queue[PublicationTicket]()
    private let subscribers EventFanout = EventFanout()
    private let typedSubscribers BroadcastEventFanout = BroadcastEventFanout()
    private let durableIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private var last PublicationTicket?
    private var worker OwnedTaskHandle?
    private var firstFailure Exception?
    private var closed bool
    private var lastWarning int64?
    private var activeWriter IDurableEventWriter?
    private var writerOpened bool

    internal func Subscribe(after int64 = 0, filter EventFilter? = nil) EventSubscription ->
        subscribers.Subscribe(after, filter)

    internal func SubscribeTyped(after int64, filter EventFilter) BroadcastEventSubscription ->
        typedSubscribers.Subscribe(after, filter)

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
        typedSubscribers.Close()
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
            retire?.Invoke(next.Records)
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
        if durableIds.Contains(record.Id) { return }
        if !record.Ephemeral {
            Write(record)
            let _ = durableIds.Add(record.Id)
        }
        let queued = publisher.Offer(record, subscribers, Report)
        typedSubscribers.Offer(record)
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

    private func Report(error Exception) {
        try { reportFault?.Invoke(error) } catch (Exception) {}
    }
}
