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
    private data class Entry(Record RecordedSessionEvent?, Start int64, Barrier TaskCompletionSource? = nil, PayloadBytes int64 = 0)
    private class Pending(ordinal int64, start int64, body []uint8) {
        internal prop Ordinal int64 -> ordinal
        internal prop Start int64 -> start
        internal prop Body []uint8 -> body
        internal var References int32
        internal var FanningOut bool = true
    }
    private data class DrainBarrier(Ordinal int64, Completion TaskCompletionSource)
    private data class Withdrawal(Recipient SessionEventRecipient, After int64, Through int64, Timestamp int64)
    private data class Fanout(Envelope SessionEventEnvelope, Owner SessionEventRecipient?, Recipients List[SessionEventRecipient], Delivery Pending)

    private let tasks OwnedTaskScope = session.Engine.CreateOwnedTaskScope()
    private let queue Channel[Entry] = Channel.CreateUnbounded[Entry](UnboundedChannelOptions{
        AllowSynchronousContinuations: false
    })
    private var worker OwnedTaskHandle?
    private let pending Dictionary[SessionEventRecipient, Queue[Pending]] = Dictionary[SessionEventRecipient, Queue[Pending]]()
    private let retained SortedSet[Pending] =
        SortedSet[Pending](Comparer[Pending].Create((left, right) -> left.Ordinal.CompareTo(right.Ordinal)))
    private let barriers Queue[DrainBarrier] = Queue[DrainBarrier]()
    private let withdrawals Queue[Withdrawal] = Queue[Withdrawal]()
    private var evaluated int64
    private var lastOffered int64
    // One entry per unselected publication, then one per pending recipient
    // (at least one while fanout still owns the body).
    private var backlogEntries int32
    private var backlogBytes int64
    private var wakeQueued bool
    private var sealedDelivery bool
    private var expiredWithdrawal bool
    private var withdrawalOverflow bool
    private var stopped bool
    private var failed int32
    private prop Bounded bool -> session.Engine.Process.SessionHost.BoundsEventDelivery
    internal let IdleCommitGate object = Object()
    internal prop HasFailed bool -> Volatile.Read(in failed) != 0
    internal var OnEncodeForTest Action? = nil
    internal var BeforeSelectionForTest Action? = nil
    internal var BeforeHandoffForTest Action[SessionAttachment]? = nil
    internal var BetweenFanoutBatchesForTest Action? = nil
    internal var BeforeFailureCloseForTest Action? = nil
    // Callers hold the session gate.
    internal prop PendingRecipientsForTest int32 -> pending.Count
    internal var MaxPendingEntries int32 = EventCoreLimits.PendingDeliveryEntries
    internal var MaxPendingBytes int64 = EventCoreLimits.PendingDeliveryBytes

    // Admission, attachment changes, and hand-off share the engine's routing gate.
    internal func OfferLocked(record RecordedSessionEvent, start int64, bytes int64) {
        if stopped || sealedDelivery { return }
        if backlogEntries >= MaxPendingEntries || bytes > MaxPendingBytes - backlogBytes { PruneCollectedLocked() }
        if backlogEntries >= MaxPendingEntries || bytes > MaxPendingBytes - backlogBytes {
            FailLocked(BacklogExceeded())
            return
        }
        if worker == nil { worker = StartWork(RunAsync) }
        backlogEntries++
        backlogBytes += bytes
        lastOffered = Math.Max(lastOffered, record.Ordinal)
        let _ = queue.Writer.TryWrite(Entry(record, start, PayloadBytes: bytes))
    }

    private func StartWork(work Func[CancellationToken, Task]) OwnedTaskHandle {
        if ExecutionContext.IsFlowSuppressed() { return tasks.Spawn(work) }
        using let flow = ExecutionContext.SuppressFlow()
        return tasks.Spawn(work)
    }

    internal func RoutingChangedLocked() {
        if stopped || wakeQueued || pending.Count == 0 { return }
        wakeQueued = queue.Writer.TryWrite(Entry(nil, 0))
    }

    internal func WithdrawLocked(target SessionAttachment) {
        if stopped { return }
        // The attachment may leave before an offered event reaches recipient selection.
        let after = Math.Max(evaluated, target.LastDeliveredSequence)
        let recipient = target.EventRecipient
        let hasBacklog = pending.TryGetValue(recipient, out let deliveries)
        if Bounded && (hasBacklog || after < lastOffered) {
            let clock = session.Engine.Clock
            let timestamp = clock.GetTimestamp()
            if deliveries != nil && clock.GetElapsedTime(deliveries.Peek().Start, timestamp) >= Limits.SessionHostEventDeliveryDeadline {
                expiredWithdrawal = true
            }
            if after < lastOffered {
                if withdrawals.Count >= EventCoreLimits.PendingDeliveryEntries { withdrawalOverflow = true }
                else { withdrawals.Enqueue(Withdrawal(recipient, after, lastOffered, timestamp)) }
            }
        }
        if deliveries != nil {
            RoutingChangedLocked()
            RemovePendingLocked(recipient, deliveries)
            if !expiredWithdrawal && !withdrawalOverflow { ResolveBarriersLocked() }
        }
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
            retained.Clear()
            withdrawals.Clear()
            backlogEntries = 0
            backlogBytes = 0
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
            if IsCurrent(record, entry.PayloadBytes) { Deliver(record, entry.Start, entry.PayloadBytes) }
        }
        lock session.Engine.SessionGate {
            if stopped {
                entry.Barrier?.SetResult()
                return nil
            }
            if entry.Record == nil && entry.Barrier == nil { wakeQueued = false }
            if let barrier = entry.Barrier { barriers.Enqueue(DrainBarrier(evaluated, barrier)) }
            CheckExpiryLocked()
            FlushBatchLocked()
            ResolveBarriersLocked()
            return if Bounded { OldestStartLocked() } else { nil }
        }
    }

    private func FlushBatchLocked() {
        var remaining = EventCoreLimits.DeliveryBatchSize
        for item in pending {
            let deliveries = item.Value
            if !item.Key.Target.TryGetTarget(out let target) {
                RemovePendingLocked(item.Key, deliveries)
                continue
            }
            while remaining != 0 && deliveries.TryPeek(out let next) && HandoffLocked(target, next) {
                let _ = deliveries.Dequeue()
                ReleaseLocked(next)
                remaining--
            }
            if deliveries.Count == 0 { let _ = pending.Remove(item.Key) }
            if remaining == 0 {
                RoutingChangedLocked()
                return
            }
        }
    }

    private func RemovePendingLocked(recipient SessionEventRecipient, deliveries Queue[Pending]) {
        let _ = pending.Remove(recipient)
        while deliveries.TryDequeue(out let delivery) { ReleaseLocked(delivery) }
    }

    private func PruneCollectedLocked() {
        for item in pending {
            if !item.Key.Target.TryGetTarget(out _) { RemovePendingLocked(item.Key, item.Value) }
        }
    }

    private func TryRetainLocked(deliveries Queue[Pending], delivery Pending) bool {
        if backlogEntries >= MaxPendingEntries { PruneCollectedLocked() }
        // The first pending recipient takes over the fanout's entry reservation.
        if delivery.References != 0 {
            if backlogEntries >= MaxPendingEntries {
                FailLocked(BacklogExceeded())
                return false
            }
            backlogEntries++
        }
        deliveries.Enqueue(delivery)
        if delivery.References == 0 { let _ = retained.Add(delivery) }
        delivery.References++
        return true
    }

    private func ReleaseLocked(delivery Pending) {
        delivery.References--
        if delivery.References == 0 {
            let _ = retained.Remove(delivery)
            if delivery.FanningOut { return }
            backlogBytes -= delivery.Body.LongLength
        }
        backlogEntries--
    }

    private func ReleasePublicationLocked(bytes int64) {
        backlogEntries--
        backlogBytes -= bytes
    }

    private func TryTransferToFanoutLocked(payloadBytes int64, delivery Pending) bool {
        let growth = delivery.Body.LongLength - payloadBytes
        if growth > MaxPendingBytes - backlogBytes { PruneCollectedLocked() }
        if growth > MaxPendingBytes - backlogBytes {
            FailLocked(BacklogExceeded())
            return false
        }
        backlogBytes += growth
        return true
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

    // Recorded publications for a session arrive in ordinal (and timestamp) order.
    private func OldestStartLocked() int64? -> retained.Min?.Start

    private func CheckExpiryLocked() {
        PruneCollectedLocked()
        if expiredWithdrawal { throw DeadlineExceeded() }
        if withdrawalOverflow { throw BacklogExceeded() }
        if Bounded && OldestStartLocked() is int64 start &&
           session.Engine.Clock.GetElapsedTime(start) >= Limits.SessionHostEventDeliveryDeadline {
            throw DeadlineExceeded()
        }
    }

    private func Fail(error Exception) {
        lock session.Engine.SessionGate { FailLocked(error) }
    }

    private func FailLocked(error Exception) {
        if stopped { return }
        lock IdleCommitGate {
            stopped = true
            Volatile.Write(ref failed, 1)
        }
        // Close must not run on the publisher or depend on the selection worker.
        let _ = StartWork(_ -> {
            CloseAfterFailure(error)
            return Task.CompletedTask
        })
    }

    private func CloseAfterFailure(error Exception) {
        BeforeFailureCloseForTest?.Invoke()
        session.Dispose()
        Report(error)
    }

    private func IsCurrent(record RecordedSessionEvent, payloadBytes int64) bool {
        lock session.Engine.SessionGate {
            if stopped { return false }
            CheckExpiryLocked()
            if record.Ordinal > evaluated && session.Engine.Routes.IsRegistered(record.Key) { return true }
            ReleasePublicationLocked(payloadBytes)
            return false
        }
    }

    private func Deliver(record RecordedSessionEvent, start int64, payloadBytes int64) {
        guard let fanout = SelectFanout(record, start, payloadBytes) else { return }
        let delivery = fanout.Delivery
        let recipients = fanout.Recipients
        var rawReservation int64? = payloadBytes
        var index = 0
        while index < recipients.Count {
            lock session.Engine.SessionGate {
                if stopped { return }
                CheckExpiryLocked()
                EvaluateWithdrawalsLocked(delivery.Ordinal, start, fanout.Envelope, fanout.Owner)
                let end = Math.Min(index + EventCoreLimits.DeliveryBatchSize, recipients.Count)
                while index < end {
                    if !OfferRecipientLocked(recipients[index], delivery, ref rawReservation) { return }
                    index++
                }
                if index == recipients.Count {
                    delivery.FanningOut = false
                    if delivery.References == 0 { ReleasePublicationLocked(rawReservation ?? delivery.Body.LongLength) }
                    evaluated = delivery.Ordinal
                }
            }
            if index < recipients.Count { BetweenFanoutBatchesForTest?.Invoke() }
        }
    }

    private func SelectFanout(record RecordedSessionEvent, start int64, payloadBytes int64) Fanout? {
        let host = session.Engine.Process.SessionHost
        let envelope = session.Route!!.Events.ExternalizeLive(record)
        var owner SessionAttachment? = nil
        if envelope != nil {
            host.DispatchRecordedEventCallbacks(session, record, envelope)
            if envelope.Type == "external_tool.requested" { owner = host.FindExternalToolEventOwner(session, envelope) }
        }
        BeforeSelectionForTest?.Invoke()
        var ownerRecipient SessionEventRecipient? = nil
        let recipients = List[SessionEventRecipient]()
        lock session.Engine.SessionGate {
            if stopped { return nil }
            CheckExpiryLocked()
            if owner != nil && Object.ReferenceEquals(owner.Session, session) { ownerRecipient = owner.EventRecipient }
            EvaluateWithdrawalsLocked(record.Ordinal, start, envelope, ownerRecipient)
            if envelope == nil {
                ReleasePublicationLocked(payloadBytes)
                evaluated = record.Ordinal
                return nil
            }
            let eligibleOwner = if owner != nil && owner.Connection.IsEventRecipientLocked(owner) { ownerRecipient } else { nil }
            for connection in session.Attachments.Snapshot() {
                if let recipient = connection.FindEventRecipientLocked(session, record, envelope, eligibleOwner) {
                    recipients.Add(recipient)
                }
            }
            if recipients.Count == 0 {
                ReleasePublicationLocked(payloadBytes)
                evaluated = record.Ordinal
                return nil
            }
        }
        OnEncodeForTest?.Invoke()
        let publicEnvelope = envelope!!
        return Fanout(publicEnvelope, ownerRecipient, recipients, Pending(record.Ordinal, start, Encode(session.PublicId, publicEnvelope)))
    }

    private func OfferRecipientLocked(recipient SessionEventRecipient, delivery Pending, ref rawReservation int64?) bool {
        if !recipient.Target.TryGetTarget(out let target) || !target.Connection.IsEventRecipientLocked(target) ||
           delivery.Ordinal <= target.LastDeliveredSequence { return true }
        if let bytes = rawReservation {
            if !TryTransferToFanoutLocked(bytes, delivery) { return false }
            rawReservation = nil
        }
        if pending.TryGetValue(recipient, out let backlog) {
            if !TryRetainLocked(backlog, delivery) { return false }
        } else if !HandoffLocked(target, delivery) {
            let deliveries = Queue[Pending]()
            if !TryRetainLocked(deliveries, delivery) { return false }
            pending.Add(recipient, deliveries)
        }
        GC.KeepAlive(target)
        return true
    }

    private func EvaluateWithdrawalsLocked(ordinal int64, start int64, envelope SessionEventEnvelope?, owner SessionEventRecipient?) {
        if envelope != nil {
            for withdrawal in withdrawals {
                if ordinal > withdrawal.After && ordinal <= withdrawal.Through &&
                   withdrawal.Recipient.IncludesEvent(envelope, owner) &&
                   session.Engine.Clock.GetElapsedTime(start, withdrawal.Timestamp) >= Limits.SessionHostEventDeliveryDeadline {
                    throw DeadlineExceeded()
                }
            }
        }
        while withdrawals.TryPeek(out let withdrawal) && withdrawal.Through <= ordinal {
            let _ = withdrawals.Dequeue()
        }
    }

    private func HandoffLocked(target SessionAttachment, delivery Pending) bool {
        BeforeHandoffForTest?.Invoke(target)
        if expiredWithdrawal { throw DeadlineExceeded() }
        if withdrawalOverflow { throw BacklogExceeded() }
        let clock = if Bounded { session.Engine.Clock } else { nil }
        var start = delivery.Start
        if clock != nil {
            start = Math.Min(delivery.Start, OldestStartLocked() ?? delivery.Start)
            if clock.GetElapsedTime(start) >= Limits.SessionHostEventDeliveryDeadline {
                CheckExpiryLocked()
                start = Math.Min(delivery.Start, OldestStartLocked() ?? delivery.Start)
                if clock.GetElapsedTime(start) >= Limits.SessionHostEventDeliveryDeadline { throw DeadlineExceeded() }
            }
        }
        // Check the same session-wide deadline at the actual enqueue, not just at the start of the drain.
        return target.Connection.HandoffSessionEventLocked(target, delivery.Ordinal, delivery.Body, clock, start)
    }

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

        private func BacklogExceeded() InvalidOperationException ->
            InvalidOperationException("Session event delivery exceeded its retained backlog budget.")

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
