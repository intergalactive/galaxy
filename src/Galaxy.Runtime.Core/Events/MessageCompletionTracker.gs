package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class MessageCompletionException(message string) : Exception(message) {}

internal class MessageCompletionTracker : IDisposable {
    private class Waiter(id string) {
        internal let Id string = id
        internal let Completion TaskCompletionSource[RecordedSessionEvent] =
            TaskCompletionSource[RecordedSessionEvent](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Started bool
    }

    private let gate object = Object()
    private let pending List[Waiter] = List[Waiter]()
    private var closed bool

    internal func WaitAsync(messageId string, token CancellationToken) Task[RecordedSessionEvent] {
        ArgumentException.ThrowIfNullOrEmpty(messageId)
        token.ThrowIfCancellationRequested()
        let waiter = Waiter(messageId)
        lock gate {
            if closed { throw ObjectDisposedException(nameof(MessageCompletionTracker)) }
            pending.Add(waiter)
        }
        return AwaitRemovalAsync(waiter, waiter.Completion.Task.WaitAsync(token))
    }

    private async func AwaitRemovalAsync(waiter Waiter, result Task[RecordedSessionEvent]) Task[RecordedSessionEvent] {
        try {
            return await result.ConfigureAwait(false)
        } finally {
            lock gate { let _ = pending.Remove(waiter) }
        }
    }

    internal func Observe(record RecordedSessionEvent, data JsonElement) {
        if record.AgentId != nil { return }
        lock gate {
            if pending.Count == 0 { return }
            let origin = EventEmissionFields.Text(data, "originatingMessageId")
            let request = if record.Type == "session.autopilot_stopped" {
                EventEmissionFields.Text(data, "requestId")
            } else { nil }
            let startId = if record.Type == "user.message" { EventEmissionFields.Text(data, "messageId") }
                else if record.Type == "assistant.message" ||
                    (record.Type == "session.warning" && EventEmissionFields.Text(data, "warningType") == "policy_blocked") {
                    origin
                } else { nil }
            let idle = record.Type == "session.idle" && EventEmissionFields.Text(data, "mode") != "autopilot"
            for var index = pending.Count - 1; index >= 0; index-- {
                let waiter = pending[index]
                if startId == waiter.Id { waiter.Started = true }
                if record.Type == "session.error" && (origin == nil || origin == waiter.Id) {
                    pending.RemoveAt(index)
                    waiter.Completion.SetException(MessageCompletionException(
                        EventEmissionFields.Text(record.Snapshot().Data, "message") ?? "Session request failed."))
                } else if (idle && waiter.Started && (origin == nil || origin == waiter.Id)) ||
                    (record.Type == "session.autopilot_stopped" && request == waiter.Id) {
                    pending.RemoveAt(index)
                    waiter.Completion.SetResult(record)
                }
            }
        }
    }

    public func Dispose() {
        lock gate {
            closed = true
            for waiter in pending { waiter.Completion.SetCanceled() }
            pending.Clear()
        }
    }
}
