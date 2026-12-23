package Galaxy.Runtime.Core.Events

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Contracts
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class SessionEventDelivery(session SessionScope) {
    private data class Entry(Record RecordedSessionEvent?, Start int64, Barrier TaskCompletionSource? = nil)
    private data class Pending(Ordinal int64, Start int64, Body []uint8)
    private data class DrainBarrier(Ordinal int64, Completion TaskCompletionSource)

    private let tasks OwnedTaskScope = session.Engine.CreateOwnedTaskScope()
    private let queue Channel[Entry] = Channel.CreateUnbounded[Entry](UnboundedChannelOptions{
        AllowSynchronousContinuations: false
    })
    private var worker OwnedTaskHandle?
    private let pending Dictionary[SessionAttachment, Queue[Pending]] = Dictionary[SessionAttachment, Queue[Pending]]()
    private let barriers Queue[DrainBarrier] = Queue[DrainBarrier]()
    private var delivered int64
    private var wakeQueued bool
    private var sealedDelivery bool
    private var expiredWithdrawal bool
    private var stopped bool
    private var failed int32
    private prop Bounded bool -> session.Engine.Process.SessionHost.BoundsEventDelivery
    internal prop HasFailed bool -> Volatile.Read(in failed) != 0
    internal var OnEncodeForTest Action? = nil

    // Admission, attachment changes, and hand-off share the engine's routing gate.
    internal func OfferLocked(record RecordedSessionEvent, start int64) {
        if stopped || sealedDelivery { return }
        if worker == nil { worker = StartWorker() }
        let _ = queue.Writer.TryWrite(Entry(record, start))
    }

    private func StartWorker() OwnedTaskHandle {
        if ExecutionContext.IsFlowSuppressed() { return tasks.Spawn(RunAsync) }
        using let flow = ExecutionContext.SuppressFlow()
        return tasks.Spawn(RunAsync)
    }

    internal func RoutingChangedLocked() {
        if stopped || wakeQueued || pending.Count == 0 { return }
        wakeQueued = queue.Writer.TryWrite(Entry(nil, 0))
    }

    internal func WithdrawLocked(target SessionAttachment) {
        if !pending.TryGetValue(target, out let deliveries) { return }
        // A withdrawal only excuses hand-offs that had not yet expired when routing was withdrawn.
        if Bounded && session.Engine.Clock.GetElapsedTime(deliveries.Peek().Start) >= Limits.SessionHostEventDeliveryDeadline {
            expiredWithdrawal = true
        }
        RoutingChangedLocked()
        let _ = pending.Remove(target)
        if !expiredWithdrawal { ResolveBarriersLocked() }
    }

    // Resume can wait for the in-flight prefix without sealing the live path.
    internal func DrainBeforeReplayAsync() Task {
        let barrier = NewSignal()
        lock session.Engine.SessionGate {
            if stopped || worker == nil || !queue.Writer.TryWrite(Entry(nil, 0, barrier)) { return Task.CompletedTask }
        }
        return WaitForDrainAsync(barrier.Task)
    }

    internal func DrainAsync() Task {
        lock session.Engine.SessionGate {
            sealedDelivery = true
        }
        return DrainBeforeReplayAsync()
    }

    internal func Stop() {
        // Routing may be removed now; an old worker cannot hand off after this fence.
        lock session.Engine.SessionGate {
            stopped = true
            let _ = queue.Writer.TryComplete()
            pending.Clear()
            while barriers.TryDequeue(out let barrier) { barrier.Completion.SetResult() }
        }
        while queue.Reader.TryRead(out let entry) { entry.Barrier?.SetResult() }
        tasks.Dispose()
    }

    private async func WaitForDrainAsync(completion Task) Task {
        try {
            await completion.WaitAsync(TimeSpan.FromSeconds(5), session.Engine.Clock).ConfigureAwait(false)
        } catch (TimeoutException) {}
    }

    private async func RunAsync(token CancellationToken) Task {
        var deadline BudgetDeadline? = nil
        var armed int64? = nil
        try {
            try {
                let reader = queue.Reader
                while await reader.WaitToReadAsync(token).ConfigureAwait(false) {
                    while reader.TryRead(out let entry) {
                        let oldest = ProcessEntry(entry)
                        if oldest != armed {
                            deadline?.Dispose()
                            deadline = nil
                            armed = oldest
                            if let start = oldest {
                                deadline = BudgetDeadline(session.Engine.Clock, start, Limits.SessionHostEventDeliveryDeadline,
                                    SignalRoutingChange, onCallbackFailure: Fail)
                                deadline.Arm()
                            }
                        }
                    }
                }
            } finally { deadline?.Dispose() }
        } catch (error Exception) {
            if !token.IsCancellationRequested { Fail(error) }
        }
    }

    private func ProcessEntry(entry Entry) int64? {
        if let record = entry.Record {
            if IsCurrent(record) { Deliver(record, entry.Start) }
        }
        lock session.Engine.SessionGate {
            if stopped {
                entry.Barrier?.SetResult()
                return nil
            }
            if entry.Record == nil && entry.Barrier == nil { wakeQueued = false }
            if let barrier = entry.Barrier { barriers.Enqueue(DrainBarrier(delivered, barrier)) }
            CheckExpiryLocked()
            for item in pending {
                let deliveries = item.Value
                while deliveries.TryPeek(out let next) && HandoffLocked(item.Key, next) {
                    let _ = deliveries.Dequeue()
                }
                if deliveries.Count == 0 { let _ = pending.Remove(item.Key) }
            }
            ResolveBarriersLocked()
            return if Bounded { OldestStartLocked() } else { nil }
        }
    }

    private func ResolveBarriersLocked() {
        while barriers.TryPeek(out let barrier) {
            for item in pending.Values {
                if item.Peek().Ordinal <= barrier.Ordinal { return }
            }
            let _ = barriers.Dequeue()
            barrier.Completion.SetResult()
        }
    }

    private func OldestStartLocked() int64? {
        var oldest int64? = nil
        for item in pending.Values {
            let start = item.Peek().Start
            if oldest == nil || start < oldest.Value { oldest = start }
        }
        return oldest
    }

    private func CheckExpiryLocked() {
        if expiredWithdrawal { throw DeadlineExceeded() }
        if Bounded && OldestStartLocked() is int64 start &&
           session.Engine.Clock.GetElapsedTime(start) >= Limits.SessionHostEventDeliveryDeadline {
            throw DeadlineExceeded()
        }
    }

    private func Fail(error Exception) {
        lock session.Engine.SessionGate {
            if stopped { return }
            stopped = true
            Volatile.Write(ref failed, 1)
        }
        session.Dispose()
        Report(error)
    }

    private func IsCurrent(record RecordedSessionEvent) bool {
        lock session.Engine.SessionGate {
            CheckExpiryLocked()
            return !stopped && record.Ordinal > delivered &&
                session.Engine.Routes.IsRegistered(record.Key)
        }
    }

    private func Deliver(record RecordedSessionEvent, start int64) {
        let host = session.Engine.Process.SessionHost
        let envelope = session.Route!!.Events.ExternalizeLive(record)
        if envelope == nil { return }
        host.DispatchRecordedEventCallbacks(session, record, envelope)
        let owner = if envelope.Type == "external_tool.requested" {
            host.FindExternalToolEventOwner(session, envelope)
        } else { nil }
        let recipients = List[SessionAttachment]()
        lock session.Engine.SessionGate {
            if stopped { return }
            CheckExpiryLocked()
            delivered = record.Ordinal
            for connection in session.Attachments.Snapshot() {
                if let target = connection.FindEventRecipientLocked(session, record, envelope, owner) {
                    recipients.Add(target)
                }
            }
            if recipients.Count == 0 { return }
            OnEncodeForTest?.Invoke()
            let delivery = Pending(record.Ordinal, start, Encode(session.PublicId, envelope))
            CheckExpiryLocked()
            for target in recipients {
                if pending.TryGetValue(target, out let backlog) {
                    backlog.Enqueue(delivery)
                } else if !HandoffLocked(target, delivery) {
                    let deliveries = Queue[Pending]()
                    deliveries.Enqueue(delivery)
                    pending.Add(target, deliveries)
                }
            }
        }
    }

    private func HandoffLocked(target SessionAttachment, delivery Pending) bool ->
        target.Connection.HandoffSessionEventLocked(target, delivery.Ordinal, delivery.Body,
            if Bounded { session.Engine.Clock } else { nil }, delivery.Start)

    private func SignalRoutingChange() {
        lock session.Engine.SessionGate { RoutingChangedLocked() }
    }

    private func Report(error Exception) ->
        session.Engine.Process.Logging.ReportDeliveryError("Galaxy.Runtime.Core.Events", error, session.Engine.Clock)

    shared {
        internal const Method string = "session.event"
        private func NewSignal() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func DeadlineExceeded() TimeoutException ->
            TimeoutException("Session event delivery did not reach the connection writer in time.")

        private func Encode(sessionId string, envelope SessionEventEnvelope) []uint8 {
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: EventCoreLimits.RecordNesting + 2})
            writer.WriteStartObject()
            writer.WriteString("jsonrpc", "2.0")
            writer.WriteString("method", Method)
            writer.WriteStartObject("params")
            writer.WriteString("sessionId", sessionId)
            writer.WriteStartObject("event")
            writer.WriteString("type", envelope.Type)
            writer.WritePropertyName("data")
            writer.WriteRawValue(envelope.Data.GetRawText(), skipInputValidation: true)
            if envelope.Ephemeral == true { writer.WriteBoolean("ephemeral", true) }
            if let agent = envelope.AgentId { writer.WriteString("agentId", agent) }
            writer.WriteString("id", envelope.Id)
            writer.WriteString("timestamp", envelope.Timestamp)
            writer.WriteString("parentId", envelope.ParentId)
            if let checkpoint = envelope.Checkpoint { writer.WriteBoolean("checkpoint", checkpoint) }
            writer.WriteEndObject()
            writer.WriteEndObject()
            writer.WriteEndObject()
            writer.Flush()
            return buffer.WrittenSpan.ToArray()
        }
    }
}
