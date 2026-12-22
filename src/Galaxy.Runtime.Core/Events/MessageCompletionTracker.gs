package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class MessageCompletionException(message string) : Exception(message) {}

internal class MessageCompletionTracker : IDisposable {
    private const CompletedCapacity int32 = 128

    private class Request {
        internal let Completion TaskCompletionSource[RecordedSessionEvent] =
            TaskCompletionSource[RecordedSessionEvent](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Started bool
        internal var Finished bool
    }

    private let gate object = Object()
    private let requests Dictionary[string, Request] = Dictionary[string, Request](StringComparer.Ordinal)
    private let completed Queue[string] = Queue[string]()
    private var closed bool

    internal func Accept(messageId string) {
        ArgumentException.ThrowIfNullOrEmpty(messageId)
        lock gate {
            if closed { throw ObjectDisposedException(nameof(MessageCompletionTracker)) }
            let _ = GetOrAccept(messageId)
        }
    }

    internal func WaitAsync(messageId string, token CancellationToken) Task[RecordedSessionEvent] {
        ArgumentException.ThrowIfNullOrEmpty(messageId)
        token.ThrowIfCancellationRequested()
        let result = Find(messageId)
        return result.WaitAsync(token)
    }

    private func Find(messageId string) Task[RecordedSessionEvent] {
        lock gate {
            if closed { throw ObjectDisposedException(nameof(MessageCompletionTracker)) }
            if !requests.TryGetValue(messageId, out let request) { throw KeyNotFoundException("No retained message completion.") }
            return request.Completion.Task
        }
    }

    private func GetOrAccept(id string) Request {
        if requests.TryGetValue(id, out let request) { return request }
        let accepted = Request()
        requests.Add(id, accepted)
        return accepted
    }

    internal func Observe(record RecordedSessionEvent, data JsonElement) {
        if record.AgentId != nil { return }
        lock gate {
            if closed { return }
            let origin = EventEmissionFields.Text(data, "originatingMessageId")
            let request = if record.Type == "session.autopilot_stopped" {
                EventEmissionFields.Text(data, "requestId")
            } else { nil }
            let startId = if record.Type == "user.message" { EventEmissionFields.Text(data, "messageId") }
                else if record.Type == "assistant.message" ||
                    (record.Type == "session.warning" && EventEmissionFields.Text(data, "warningType") == "policy_blocked") {
                    origin
                } else { nil }
            if startId != nil && requests.TryGetValue(startId, out let started) { started.Started = true }
            let idle = record.Type == "session.idle" && EventEmissionFields.Text(data, "mode") != "autopilot"
            if !idle && record.Type != "session.error" && request == nil { return }
            for entry in requests {
                let id = entry.Key
                let outcome = entry.Value.Completion
                if entry.Value.Finished { continue }
                if record.Type == "session.error" && (origin == nil || origin == id) {
                    outcome.SetException(MessageCompletionException(
                        EventEmissionFields.Text(record.Snapshot().Data, "message") ?? "Session request failed."))
                    // Acceptance does not imply a waiter will attach.
                    let _ = outcome.Task.Exception
                } else if (idle && entry.Value.Started && (origin == nil || origin == id)) || request == id {
                    outcome.SetResult(record)
                } else { continue }
                entry.Value.Finished = true
                completed.Enqueue(id)
            }
            while completed.Count > CompletedCapacity { let _ = requests.Remove(completed.Dequeue()) }
        }
    }

    public func Dispose() {
        lock gate {
            closed = true
            for request in requests.Values { let _ = request.Completion.TrySetCanceled() }
            requests.Clear()
            completed.Clear()
        }
    }
}
