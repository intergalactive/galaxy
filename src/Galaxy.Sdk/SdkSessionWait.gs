package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Correlates one sendAndWait request with the session's root events. The dispatch consumer calls Observe after
// the event's local subscribers have run, so a completion never runs ahead of the application's handlers.
internal class SdkSessionWait : IDisposable {
    private let gate object = Object()
    private let structured bool
    private let correlate bool
    private let remove Action[SdkSessionWait]
    private let completion TaskCompletionSource[SessionEvent?] =
        TaskCompletionSource[SessionEvent?](TaskCreationOptions.RunContinuationsAsynchronously)
    private let dispatched HashSet[string]?
    private var buffered List[SessionEvent]?
    private var messageId string?
    private var started bool
    private var candidate SessionEvent?
    private var drainId string?
    private var drained TaskCompletionSource[bool]?
    private var lost GalaxyError?

    internal init(messageId string?, structured bool, remove Action[SdkSessionWait], correlate bool = true,
                  recordDispatched bool = false) {
        this.messageId = messageId
        this.structured = structured
        this.remove = remove
        this.correlate = correlate
        buffered = if messageId == nil && correlate { List[SessionEvent]() } else { nil }
        dispatched = if recordDispatched { HashSet[string](StringComparer.Ordinal) } else { nil }
        // A disconnect faults the completion even when no caller awaits it any more.
        SdkClientConnection.Observe(completion.Task)
    }

    internal prop MessageId string? { get { lock gate { return messageId } } }
    internal prop Completion Task[SessionEvent?] -> completion.Task
    internal prop IsCompleted bool -> completion.Task.IsCompleted
    internal prop IsFaulted bool -> completion.Task.IsFaulted

    // Path B learns its message id from session.send; events observed before then are replayed in order.
    internal func Start(id string) {
        var done = false
        lock gate {
            if messageId != nil { return }
            messageId = id
            if let pending = buffered {
                buffered = nil
                for event in pending {
                    if done { break }
                    done = Apply(event, id)
                }
            }
        }
        if done { remove.Invoke(this) }
    }

    internal func Observe(event SessionEvent) {
        if !string.IsNullOrEmpty(event.Envelope.AgentId) { return }
        var done = false
        lock gate {
            if let seen = dispatched {
                let id = event.Envelope.Id
                if !string.IsNullOrEmpty(id) {
                    let _ = seen.Add(id)
                    if string.Equals(id, drainId, StringComparison.Ordinal) { let _ = drained?.TrySetResult(true) }
                }
            }
            if !correlate || completion.Task.IsCompleted { return }
            if let id = messageId {
                done = Apply(event, id)
            } else {
                buffered?.Add(event)
            }
        }
        if done { remove.Invoke(this) }
    }

    // Completes once the root event with this id has been dispatched to every local subscriber.
    internal func DispatchedAsync(eventId string) Task[bool] {
        lock gate {
            guard let seen = dispatched else { throw InvalidOperationException("This wait does not record dispatched events.") }
            if seen.Contains(eventId) { return Task.FromResult(true) }
            // A drain requested after the disconnect can never be satisfied.
            if let error = lost { return Task.FromException[bool](error) }
            if let pending = drained {
                if string.Equals(drainId, eventId, StringComparison.Ordinal) { return pending.Task }
                throw InvalidOperationException("This wait is already draining another event.")
            }
            let next = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            SdkClientConnection.Observe(next.Task)
            drained = next
            drainId = eventId
            return next.Task
        }
    }

    private func Apply(event SessionEvent, id string) bool {
        if let user = event as UserMessageEvent {
            if string.Equals(user.Data.MessageId, id, StringComparison.Ordinal) { started = true }
            return false
        }
        if let message = event as AssistantMessageEvent {
            let origin = message.Data.OriginatingMessageId
            let owned = string.Equals(origin, id, StringComparison.Ordinal)
            if structured {
                if owned && Qualifies(message) { candidate = message }
            } else if owned || (origin == nil && started) {
                candidate = message
            }
            return false
        }
        if let idle = event as SessionIdleEvent {
            if !started || string.Equals(idle.Data.Mode, "autopilot", StringComparison.Ordinal) { return false }
            if idle.Data.Aborted == true { return Fail(GalaxyRunAbortedException()) }
            return completion.TrySetResult(candidate)
        }
        if let error = event as SessionErrorEvent {
            let origin = error.Data.OriginatingMessageId
            if origin != nil && !string.Equals(origin, id, StringComparison.Ordinal) { return false }
            return Fail(GalaxySessionException(error.Data.Message, error.RawData, error.Data.Stack))
        }
        let data = event.RawData
        if event.Type == "session.warning" {
            if ReadString(data, "warningType") == "policy_blocked" &&
                string.Equals(ReadString(data, "originatingMessageId"), id, StringComparison.Ordinal) { started = true }
            return false
        }
        if event.Type == "session.autopilot_stopped" {
            if !string.Equals(ReadString(data, "requestId"), id, StringComparison.Ordinal) { return false }
            let reason = ReadString(data, "reason")
            if reason == "error" { return Fail(SdkErrorMessages.AutopilotFailed()) }
            if reason == "aborted" { return Fail(GalaxyRunAbortedException()) }
            return completion.TrySetResult(candidate)
        }
        return false
    }

    private func Fail(error Exception) bool -> completion.TrySetException(error)

    internal func DisconnectedError() GalaxyError -> SdkErrorMessages.DisconnectedWait(structured)

    internal func FailDisconnected() {
        let error = DisconnectedError()
        var pending TaskCompletionSource[bool]? = nil
        lock gate {
            lost = error
            pending = drained
        }
        let _ = completion.TrySetException(error)
        let _ = pending?.TrySetException(error)
    }

    public func Dispose() {
        var pending TaskCompletionSource[bool]? = nil
        lock gate { pending = drained }
        let _ = completion.TrySetCanceled()
        let _ = pending?.TrySetCanceled()
        remove.Invoke(this)
    }

    shared {
        // The selection rule for structured output: a final root message with text and no tool requests.
        internal func Qualifies(message AssistantMessageEvent) bool {
            if let requests = message.Data.ToolRequests {
                if requests.Count != 0 { return false }
            }
            return !string.IsNullOrWhiteSpace(message.Data.Content)
        }

        internal func ReadString(data JsonElement, name string) string? {
            if data.ValueKind != JsonValueKind.Object { return nil }
            guard let value = SdkJsonMembers.FindLast(data, name) else { return nil }
            return if value.ValueKind == JsonValueKind.String { value.GetString() } else { nil }
        }
    }
}
