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

    private let tasks OwnedTaskScope = session.Engine.CreateOwnedTaskScope()
    private let queue Channel[Entry] = Channel.CreateUnbounded[Entry](UnboundedChannelOptions{
        AllowSynchronousContinuations: false
    })
    private var worker OwnedTaskHandle?
    private var changed TaskCompletionSource = NewSignal()
    private var delivered int64
    private var stopped bool
    private var failed int32
    internal prop HasFailed bool -> Volatile.Read(in failed) != 0
    internal var OnEncodeForTest Action? = nil

    // Admission, attachment changes, and hand-off share the engine's routing gate.
    internal func OfferLocked(record RecordedSessionEvent, start int64) {
        if stopped { return }
        if worker == nil { worker = StartWorker() }
        let _ = queue.Writer.TryWrite(Entry(record, start))
    }

    private func StartWorker() OwnedTaskHandle {
        if ExecutionContext.IsFlowSuppressed() { return tasks.Spawn(RunAsync) }
        using let flow = ExecutionContext.SuppressFlow()
        return tasks.Spawn(RunAsync)
    }

    internal func RoutingChangedLocked() {
        let prior = changed
        changed = NewSignal()
        prior.SetResult()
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
        var completion Task
        lock session.Engine.SessionGate {
            let _ = queue.Writer.TryComplete()
            completion = worker?.Completion ?? Task.CompletedTask
        }
        return WaitForDrainAsync(completion)
    }

    internal func Stop() {
        // Routing may be removed now; an old worker cannot hand off after this fence.
        lock session.Engine.SessionGate {
            stopped = true
            let _ = queue.Writer.TryComplete()
            RoutingChangedLocked()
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
        let reader = queue.Reader
        while await reader.WaitToReadAsync(token).ConfigureAwait(false) {
            while reader.TryRead(out let entry) {
                if let record = entry.Record {
                    if !IsCurrent(record) { continue }
                    let succeeded = await TryDeliverAsync(record, entry.Start, token).ConfigureAwait(false)
                    if !succeeded { return }
                    delivered = record.Ordinal
                } else { entry.Barrier?.SetResult() }
            }
        }
    }

    private async func TryDeliverAsync(record RecordedSessionEvent, start int64, token CancellationToken) Task[bool] {
        try {
            await DeliverAsync(record, start, token).ConfigureAwait(false)
            return true
        } catch (error Exception) {
            if !token.IsCancellationRequested { Fail(error) }
            return false
        }
    }

    private func Fail(error Exception) {
        lock session.Engine.SessionGate {
            if stopped { return }
            stopped = true
            Volatile.Write(ref failed, 1)
            RoutingChangedLocked()
        }
        session.Dispose()
        Report(error)
    }

    private func IsCurrent(record RecordedSessionEvent) bool {
        lock session.Engine.SessionGate {
            return !stopped && record.Ordinal > delivered &&
                session.Engine.Routes.IsRegistered(record.Key)
        }
    }

    private func DeliverAsync(record RecordedSessionEvent, start int64, token CancellationToken) Task {
        let host = session.Engine.Process.SessionHost
        let envelope = session.Route!!.Events.ExternalizeLive(record)
        if envelope == nil { return Task.CompletedTask }
        host.DispatchRecordedEventCallbacks(session, record, envelope)
        let owner = if envelope.Type == "external_tool.requested" {
            host.FindExternalToolEventOwner(session, envelope)
        } else { nil }
        let recipients = List[SessionAttachment]()
        lock session.Engine.SessionGate {
            if stopped { return Task.CompletedTask }
            for connection in session.Attachments.Snapshot() {
                if let target = connection.FindEventRecipientLocked(session, record, envelope, owner) {
                    recipients.Add(target)
                }
            }
        }
        if recipients.Count == 0 { return Task.CompletedTask }
        OnEncodeForTest?.Invoke()
        let bytes = Encode(session.PublicId, envelope)
        let clock = if host.BoundsEventDelivery { session.Engine.Clock } else { nil }
        let ready = Handoff(recipients, record.Ordinal, bytes, clock, start)
        return if ready != nil { WaitForWritersAsync(recipients, record.Ordinal, bytes, clock, start, ready, token) } else { Task.CompletedTask }
    }

    private func Handoff(recipients List[SessionAttachment], ordinal int64, bytes []uint8,
                         clock TimeProvider?, start int64) TaskCompletionSource? {
        lock session.Engine.SessionGate {
            if stopped { return nil }
            let _ = recipients.RemoveAll(target -> target.Connection.HandoffSessionEventLocked(target, ordinal, bytes, clock, start))
            if recipients.Count == 0 { return nil }
            if clock != nil && clock.GetElapsedTime(start) >= Limits.SessionHostEventDeliveryDeadline {
                throw DeadlineExceeded()
            }
            return changed
        }
    }

    private async func WaitForWritersAsync(recipients List[SessionAttachment], ordinal int64, bytes []uint8,
                                          clock TimeProvider?, start int64, ready TaskCompletionSource, token CancellationToken) Task {
        using let deadline = if clock == nil { nil } else {
            BudgetDeadline(clock, start, Limits.SessionHostEventDeliveryDeadline, SignalRoutingChange, onCallbackFailure: Fail)
        }
        deadline?.Arm()
        var next TaskCompletionSource? = ready
        while let signal = next {
            await signal.Task.WaitAsync(token).ConfigureAwait(false)
            next = Handoff(recipients, ordinal, bytes, clock, start)
        }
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
