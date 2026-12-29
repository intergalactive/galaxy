package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public class GalaxySession {
    private let gate object = Object()
    private let eventLog SdkSessionEventLog?
    private let detach Func[CancellationToken, Task]?
    private let rpc SdkRpcRequests?
    private let subscriberQueue Channel[SessionDelivery] =
        Channel.CreateUnbounded[SessionDelivery](UnboundedChannelOptions{SingleReader: true})
    private let broadcasts Dictionary[string, SessionBroadcast] = Dictionary[string, SessionBroadcast](StringComparer.Ordinal)
    private let waits HashSet[SdkSessionWait] = HashSet[SdkSessionWait]()
    private let invocationStop CancellationTokenSource = CancellationTokenSource()
    private let dispatchStopped TaskCompletionSource[bool] =
        TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private var subscribers []SessionSubscription = Array.Empty[SessionSubscription]()
    private var disconnected int32
    private var creation SessionCreateResult?

    public let Id string
    public prop Capabilities JsonElement? -> OptionalResult(ReadCreation()?.Capabilities)
    public prop SessionDirectory string? -> ReadCreation()?.SessionDirectory
    public prop PermissionModeResult JsonElement? -> OptionalResult(ReadCreation()?.PermissionModeResult)
    public prop SessionConfiguration JsonElement? -> OptionalResult(ReadCreation()?.SessionConfiguration)
    public prop ModelState SessionCreateModelState? -> ReadCreation()?.ModelState

    private func ReadCreation() SessionCreateResult? -> Interlocked.CompareExchange(ref creation, nil, nil)

    private func OptionalResult(value JsonElement?) JsonElement? ->
        if value?.ValueKind == JsonValueKind.Undefined { nil } else { value }

    internal func StoreCreation(result SessionCreateResult) { Volatile.Write(ref creation, result) }

    internal let OnUserInputRequest Func[JsonElement?, CancellationToken, Task[JsonElement]]?

    internal init(id string, eventLog SdkSessionEventLog?, detach Func[CancellationToken, Task]?,
                  onUserInputRequest Func[JsonElement?, CancellationToken, Task[JsonElement]]? = nil,
                  rpc SdkRpcRequests? = nil) {
        Id = id
        this.eventLog = eventLog
        this.detach = detach
        this.rpc = rpc
        OnUserInputRequest = onUserInputRequest
        InvocationCancellation = invocationStop.Token
        StopSession = StopAdapter(this)
        SdkClientConnection.Observe(ConsumeAsync())
    }

    internal let InvocationCancellation CancellationToken
    internal let StopSession ISdkStopSession
    internal prop DispatchStopped Task -> dispatchStopped.Task

    public func SendAsync(prompt string, cancellationToken CancellationToken = default(CancellationToken)) Task[string] ->
        SendAsync(MessageOptions(prompt), cancellationToken)

    public func SendAsync(options MessageOptions, cancellationToken CancellationToken = default(CancellationToken)) Task[string] {
        let parameters = SdkMessageSend.Parameters(Id, options)
        if rpc == nil || Interlocked.CompareExchange(ref disconnected, 0, 0) != 0 {
            throw InvalidOperationException("The SDK session is disconnected.")
        }
        return SdkMessageSend.SendAsync(rpc, parameters, cancellationToken)
    }

    public func On[T SessionEvent](handler Action[T]) IDisposable {
        if handler == nil { throw ArgumentNullException("handler") }
        let next = SessionSubscription(typeof(T) == typeof(SessionEvent), (event SessionEvent) -> {
            if let typed = event as T { handler.Invoke(typed) }
        }, RemoveSubscriber)
        lock gate {
            RequireConnected()
            let updated = List[SessionSubscription](subscribers)
            updated.Add(next)
            subscribers = updated.ToArray()
        }
        return next
    }

    internal func RegisterBroadcast(eventType string, work Func[SessionEvent, CancellationToken, Task],
                                    start Action[SessionEvent]? = nil) {
        // Only nonblocking SDK state updates belong in start; work runs independently.
        lock gate {
            RequireConnected()
            broadcasts.Add(eventType, SessionBroadcast(start, work))
        }
    }

    internal func RegisterWait(messageId string, structured bool = false) SdkSessionWait {
        lock gate {
            RequireConnected()
            let wait = SdkSessionWait(messageId, structured, RemoveWait)
            let _ = waits.Add(wait)
            return wait
        }
    }

    internal func Enqueue(event SessionEvent) {
        lock gate {
            if disconnected != 0 { return }
            var failure GalaxySessionException? = nil
            var matched []SdkSessionWait = Array.Empty[SdkSessionWait]()
            if string.IsNullOrEmpty(event.Envelope.AgentId) {
                if let error = event as SessionErrorEvent {
                    if waits.Count != 0 {
                        let origin = error.Data.OriginatingMessageId
                        let selected = List[SdkSessionWait]()
                        for wait in waits {
                            if origin == nil || string.Equals(origin, wait.MessageId, StringComparison.Ordinal) { selected.Add(wait) }
                        }
                        if selected.Count != 0 {
                            failure = GalaxySessionException(error.Data.Message, error.RawData, error.Data.Stack)
                            matched = selected.ToArray()
                        }
                    }
                }
            }
            if broadcasts.TryGetValue(event.Type, out let handler) { StartBroadcast(handler, event) }
            let _ = subscriberQueue.Writer.TryWrite(SessionDelivery(event, subscribers, matched, failure))
        }
    }

    private func RunBroadcastAsync(handler Func[SessionEvent, CancellationToken, Task], event SessionEvent) Task {
        if Interlocked.CompareExchange(ref disconnected, 0, 0) != 0 { return Task.FromResult(true) }
        return FinishBroadcastAsync(InvokeBroadcastWork(handler, event), event.Type)
    }

    private func InvokeBroadcastWork(handler Func[SessionEvent, CancellationToken, Task], event SessionEvent) Task {
        try {
            return handler.Invoke(event, InvocationCancellation)
        } catch (error Exception) {
            eventLog?.LogCallbackError("broadcast handler", event.Type, error)
            return Task.FromResult(true)
        }
    }

    private async func FinishBroadcastAsync(work Task, eventType string) Task {
        try { await work.ConfigureAwait(false) }
        catch (error Exception) { eventLog?.LogCallbackError("broadcast handler", eventType, error) }
    }

    private async func ConsumeAsync() Task {
        let reader = subscriberQueue.Reader
        while await reader.WaitToReadAsync().ConfigureAwait(false) {
            while reader.TryRead(out let delivery) {
                if Interlocked.CompareExchange(ref disconnected, 0, 0) == 0 { Deliver(delivery) }
            }
        }
        MarkDisconnected()
    }

    private func Deliver(delivery SessionDelivery) {
        InvokeSubscribers(delivery, false)
        InvokeSubscribers(delivery, true)
        if let failure = delivery.Failure {
            for wait in delivery.Matched { wait.Fail(failure) }
        }
    }

    private func StartBroadcast(broadcast SessionBroadcast, event SessionEvent) {
        try { broadcast.Start?.Invoke(event) }
        catch (error Exception) { eventLog?.ReportBroadcastStartError(event.Type, error) }
        SdkClientConnection.Observe(Task.Run(() -> RunBroadcastAsync(broadcast.Work, event)))
    }

    private func InvokeSubscribers(delivery SessionDelivery, wildcard bool) {
        for subscriber in delivery.Subscribers {
            if subscriber.Wildcard != wildcard || subscriber.Disposed { continue }
            try { subscriber.Invoke.Invoke(delivery.Event) }
            catch (error Exception) { eventLog?.LogCallbackError("subscriber", delivery.Event.Type, error) }
        }
    }

    private func RequireConnected() {
        if disconnected != 0 { throw InvalidOperationException("The SDK session is disconnected.") }
    }

    private func RemoveSubscriber(subscriber SessionSubscription) {
        lock gate {
            let updated = List[SessionSubscription](subscribers)
            if updated.Remove(subscriber) { subscribers = updated.ToArray() }
        }
    }

    private func RemoveWait(wait SdkSessionWait) {
        lock gate { let _ = waits.Remove(wait) }
    }

    internal func SealDispatch() {
        lock gate { let _ = subscriberQueue.Writer.TryComplete() }
    }

    internal func MarkDisconnected() {
        var pending List[SdkSessionWait]
        lock gate {
            if Interlocked.Exchange(ref disconnected, 1) != 0 { return }
            let _ = subscriberQueue.Writer.TryComplete()
            for subscriber in subscribers { subscriber.Disable() }
            subscribers = Array.Empty[SessionSubscription]()
            broadcasts.Clear()
            pending = List[SdkSessionWait](waits)
            waits.Clear()
        }
        // Completing a wait may synchronously enter a captured context's Post.
        for wait in pending { wait.FailDisconnected() }
        SdkClientConnection.Observe(Task.Run(CancelInvocations))
        let _ = dispatchStopped.TrySetResult(true)
    }

    private func CancelInvocations() {
        try { invocationStop.Cancel() }
        catch (error AggregateException) { eventLog?.LogCallbackError("invocation cancellation", "", error) }
    }

    private class StopAdapter(session GalaxySession) : ISdkStopSession {
        public func DisconnectAsync(token CancellationToken) Task {
            if let callback = session.detach { return callback.Invoke(token) }
            return Task.FromResult(true)
        }

        public func MarkDisconnected() { session.MarkDisconnected() }
    }

    private class SessionSubscription(Wildcard bool, Invoke Action[SessionEvent], remove Action[SessionSubscription]) : IDisposable {
        private var disposed int32
        internal prop Disposed bool -> Interlocked.CompareExchange(ref disposed, 0, 0) != 0
        internal func Disable() { let _ = Interlocked.Exchange(ref disposed, 1) }
        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 { remove.Invoke(this) }
        }
    }

    private data class SessionBroadcast(Start Action[SessionEvent]?, Work Func[SessionEvent, CancellationToken, Task]) { }

    private data class SessionDelivery(Event SessionEvent, Subscribers []SessionSubscription,
                                       Matched []SdkSessionWait, Failure GalaxySessionException?) { }
}

internal class SdkSessionWait(MessageId string, structured bool, remove Action[SdkSessionWait]) : IDisposable {
    private let completion TaskCompletionSource[SessionEvent?] =
        TaskCompletionSource[SessionEvent?](TaskCreationOptions.RunContinuationsAsynchronously)
    internal prop Completion Task[SessionEvent?] -> completion.Task

    internal func TryComplete(event SessionEvent?) bool {
        if !string.IsNullOrEmpty(event?.Envelope.AgentId) { return false }
        if !completion.TrySetResult(event) { return false }
        remove.Invoke(this)
        return true
    }

    internal func Fail(error Exception) {
        if completion.TrySetException(error) { remove.Invoke(this) }
    }

    internal func FailDisconnected() { let _ = completion.TrySetException(SdkErrorMessages.DisconnectedWait(structured)) }

    public func Dispose() {
        let _ = completion.TrySetCanceled()
        remove.Invoke(this)
    }
}
