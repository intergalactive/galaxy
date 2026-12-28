package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class MessageCompletionException(message string, eventId string) : Exception(message) {
    internal let EventId string = eventId
}

internal data class MessageCompletion(Terminal RecordedSessionEvent?, Response RecordedSessionEvent?, Aborted bool)

internal class MessageCompletionTracker : IDisposable {
    private const CompletedCapacity int32 = 128

    private class Request {
        internal let Completion TaskCompletionSource[MessageCompletion] =
            TaskCompletionSource[MessageCompletion](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Started bool
        internal var Finished bool
        internal var AutopilotOwned bool
        internal var RunAborted bool?
        internal var Response RecordedSessionEvent?
    }

    private let gate object = Object()
    private let requests Dictionary[string, Request] = Dictionary[string, Request](StringComparer.Ordinal)
    private let completed Queue[string] = Queue[string]()
    private var closed bool

    internal func Accept(messageId string, autopilotOwned bool = false) {
        ArgumentException.ThrowIfNullOrEmpty(messageId)
        lock gate {
            if closed { throw ObjectDisposedException(nameof(MessageCompletionTracker)) }
            let request = GetOrAccept(messageId)
            if autopilotOwned { request.AutopilotOwned = true }
        }
    }

    internal func WaitAsync(messageId string, token CancellationToken) Task[RecordedSessionEvent] {
        ArgumentException.ThrowIfNullOrEmpty(messageId)
        token.ThrowIfCancellationRequested()
        return TerminalAsync(Find(messageId).WaitAsync(token))
    }

    private async func TerminalAsync(result Task[MessageCompletion]) Task[RecordedSessionEvent] {
        let completed = await result.ConfigureAwait(false)
        return completed.Terminal!!
    }

    internal func Watch(messageId string) Task[MessageCompletion] {
        lock gate {
            if closed { throw ObjectDisposedException(nameof(MessageCompletionTracker)) }
            return GetOrAccept(messageId).Completion.Task
        }
    }

    internal prop HasBackground bool {
        get {
            lock gate {
                for entry in requests.Values { if entry.AutopilotOwned && !entry.Finished { return true } }
                return false
            }
        }
    }

    internal func AbortBackground(record RecordedSessionEvent) {
        lock gate {
            for entry in requests {
                if !entry.Value.AutopilotOwned || entry.Value.Finished { continue }
                entry.Value.Completion.SetResult(MessageCompletion(record, entry.Value.Response, true))
                entry.Value.Finished = true
                completed.Enqueue(entry.Key)
            }
            while completed.Count > CompletedCapacity { let _ = requests.Remove(completed.Dequeue()) }
        }
    }

    internal func AtClose(messageId string) MessageCompletion {
        lock gate {
            if requests.TryGetValue(messageId, out let entry) {
                return MessageCompletion(nil, entry.Response, entry.RunAborted ?? true)
            }
            return MessageCompletion(nil, nil, true)
        }
    }

    internal func Remove(messageId string) {
        lock gate { RemoveLocked(messageId) }
    }

    private func RemoveLocked(messageId string) {
        if requests.TryGetValue(messageId, out let entry) && !entry.Finished {
            let _ = requests.Remove(messageId)
            entry.Completion.SetResult(MessageCompletion(nil, nil, true))
        }
    }

    private func Find(messageId string) Task[MessageCompletion] {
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
            if startId != nil && requests.TryGetValue(startId, out let started) && !started.Finished {
                started.Started = true
                if record.Type == "assistant.message" { started.Response = record }
            }
            if record.Type == "session.run_ended" && origin != nil && requests.TryGetValue(origin, out let ended) {
                ended.RunAborted = EventEmissionFields.Text(data, "outcome") == "aborted"
                // A reserved run may be aborted before it publishes its user message.
                if ended.RunAborted == true { ended.Started = true }
            }
            let idle = record.Type == "session.idle"
            if !idle && record.Type != "session.error" && request == nil { return }
            for entry in requests {
                let id = entry.Key
                let outcome = entry.Value.Completion
                if entry.Value.Finished { continue }
                if record.Type == "session.error" && (origin == nil || origin == id) {
                    outcome.SetException(MessageCompletionException(
                        EventEmissionFields.Text(record.Snapshot().Data, "message") ?? "Session request failed.", record.Id))
                    // Acceptance does not imply a waiter will attach.
                    let _ = outcome.Task.Exception
                } else if (idle && !entry.Value.AutopilotOwned &&
                    entry.Value.Started && (origin == nil || origin == id)) || request == id {
                    outcome.SetResult(MessageCompletion(record, entry.Value.Response,
                        entry.Value.RunAborted ?? EventEmissionFields.BooleanOption(data, "aborted", false)))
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
