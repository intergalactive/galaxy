package Galaxy.Sdk

import Galaxy.Contracts
import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Text.Json
import System.Text.Json.Serialization.Metadata
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

public class GalaxySession {
    private const RoutingSealed int32 = 1
    private const DispatchClosed int32 = 2
    private let gate object = Object()
    private let eventLog SdkSessionEventLog?
    private let detach Func[CancellationToken, Task]?
    private let release Action[GalaxySession]?
    private let rpc SdkRpcRequests?
    private let initialization SdkSessionInitialization
    private let subscriberQueue Channel[SessionDelivery] =
        Channel.CreateUnbounded[SessionDelivery](UnboundedChannelOptions{SingleReader: true})
    private let broadcasts Dictionary[string, SessionBroadcast] = Dictionary[string, SessionBroadcast](StringComparer.Ordinal)
    private let waits HashSet[SdkSessionWait] = HashSet[SdkSessionWait]()
    private let invocationStop CancellationTokenSource = CancellationTokenSource()
    private let dispatchStopped TaskCompletionSource[bool] =
        TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private var subscribers []SessionSubscription = Array.Empty[SessionSubscription]()
    private var disconnected int32
    private var detaching TaskCompletionSource[bool]?
    private var creation SessionCreateResult?
    private let tools SdkSessionTools
    private let callFeature Func[string, string, JsonElement?, int32, CancellationToken, Task[JsonElement]]?
    private let setToolsGate SemaphoreSlim = SemaphoreSlim(1, 1)
    private var toolBroadcasts bool

    public let Id string
    // Generated session-scope methods bound to this session; each call fails with S16-027 once it is disconnected.
    public let Rpc SessionRpcProxy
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
                  rpc SdkRpcRequests? = nil,
                  callFeature Func[string, string, JsonElement?, int32, CancellationToken, Task[JsonElement]]? = nil,
                  release Action[GalaxySession]? = nil,
                  initialization SdkSessionInitialization? = nil) {
        Id = id
        this.release = release
        this.eventLog = eventLog
        this.detach = detach
        this.rpc = rpc
        this.initialization = initialization ?? SdkSessionInitialization()
        this.callFeature = callFeature
        OnUserInputRequest = onUserInputRequest
        InvocationCancellation = invocationStop.Token
        tools = SdkSessionTools(id, rpc, callFeature, eventLog, invocationStop.Token,
            () -> Interlocked.CompareExchange(ref disconnected, 0, 0) != 0)
        StopSession = StopAdapter(this)
        Rpc = SessionRpcProxy(SdkContractTransport(CallContractAsync), id)
        SdkClientConnection.Observe(ConsumeAsync())
    }

    internal let InvocationCancellation CancellationToken
    internal let StopSession ISdkStopSession
    internal prop DispatchStopped Task -> dispatchStopped.Task
    internal prop RoutingClosed bool -> Interlocked.CompareExchange(ref disconnected, 0, 0) != 0

    public func SendAsync(prompt string, cancellationToken CancellationToken = default(CancellationToken)) Task[string] ->
        SendAsync(MessageOptions(prompt), cancellationToken)

    public func SendAsync(options MessageOptions, cancellationToken CancellationToken = default(CancellationToken)) Task[string] {
        let parameters = SdkMessageSend.Parameters(Id, options)
        return SdkMessageSend.SendAsync(RequireRpc(), parameters, cancellationToken)
    }

    public func AbortAsync(cancellationToken CancellationToken = default(CancellationToken)) Task[SessionAbortResult] ->
        CallSessionAsync("session.abort",
            JsonSerializer.SerializeToElement(SessionAbortParams{SessionId: Id}, RpcJsonContext.Default.SessionAbortParams),
            RpcJsonContext.Default.SessionAbortResult, cancellationToken)

    // The persisted event history, through session.getMessages.
    public async func GetEventsAsync(cancellationToken CancellationToken = default(CancellationToken)) Task[IReadOnlyList[SessionEvent]] {
        let result = await CallSessionAsync("session.getMessages",
            JsonSerializer.SerializeToElement(SessionGetMessagesParams{SessionId: Id}, RpcJsonContext.Default.SessionGetMessagesParams),
            RpcJsonContext.Default.SessionGetMessagesResult, cancellationToken).ConfigureAwait(false)
        guard let events = result.Events else { return Array.Empty[SessionEvent]() }
        return events.AsReadOnly()
    }

    // Experimental like session.log. Returns the id of the timeline event.
    @Experimental("GALAXY0001")
    public async func LogAsync(message string, options SessionLogOptions? = nil,
                               cancellationToken CancellationToken = default(CancellationToken)) Task[string] {
        if message == nil { throw ArgumentNullException(nameof(message)) }
        let parameters = SessionLogParams{
            SessionId: Id, Message: message, Level: SdkSessionMetadata.LogLevel(options?.Level), Ephemeral: options?.Ephemeral
        }
        let payload = JsonSerializer.SerializeToElement(parameters, RpcJsonContext.Default.SessionLogParams)
        guard let call = callFeature else { throw SessionDisconnectedException() }
        let _ = RequireRpc()
        let reply = await call.Invoke("session", "session.log", payload, SdkTimeouts.SendAndWaitMilliseconds, cancellationToken)
            .ConfigureAwait(false)
        let result = reply.Deserialize(RpcJsonContext.Default.SessionLogResult) ??
            throw GalaxyProtocolException("The session.log response was null.")
        return result.EventId
    }

    // Sends session.detach, once more if the runtime answers success: false. The object is dead only after a success,
    // so a caller can retry a failed disconnect.
    public async func DisconnectAsync(closeIfIdle bool? = nil, cancellationToken CancellationToken = default(CancellationToken)) Task {
        await BeginDetach(closeIfIdle, cancellationToken, stopping: false).ConfigureAwait(false)
    }

    private func BeginDetach(closeIfIdle bool?, token CancellationToken, stopping bool) Task {
        var completion TaskCompletionSource[bool]
        lock gate {
            if let existing = detaching {
                return WaitForDetachAsync(existing.Task, token)
            }
            if stopping && disconnected != 0 { return Task.FromResult(true) }
            let _ = RequireRpc()
            token.ThrowIfCancellationRequested()
            completion = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
            detaching = completion
        }
        SdkClientConnection.Observe(completion.Task)
        SdkClientConnection.Observe(RunDetachAsync(closeIfIdle, stopping ? token : CancellationToken.None, stopping, completion))
        return WaitForDetachAsync(completion.Task, token)
    }

    private func WaitForDetachAsync(operation Task, token CancellationToken) Task ->
        token.CanBeCanceled ? operation.WaitAsync(Timeout.InfiniteTimeSpan, TimeProvider.System, token) : operation

    private async func RunDetachAsync(closeIfIdle bool?, token CancellationToken, stopping bool,
                                    completion TaskCompletionSource[bool]) Task {
        var failure Exception? = nil
        try {
            let _ = await initialization.RunDetachAsync(Id, token,
                (holdSlot, onAdmittedTimeout) -> DisconnectCoreAsync(closeIfIdle, token, stopping, holdSlot,
                    onAdmittedTimeout)).ConfigureAwait(false)
        }
        catch (error Exception) { failure = error }
        lock gate {
            detaching = nil
            if let cancelled = failure as OperationCanceledException {
                let _ = completion.TrySetCanceled(cancelled.CancellationToken)
            } else if failure != nil {
                let _ = completion.TrySetException(failure)
            } else {
                let _ = completion.TrySetResult(true)
            }
        }
    }

    private async func DisconnectCoreAsync(closeIfIdle bool?, token CancellationToken, stopping bool,
                                          holdSlot Action[Task], onAdmittedTimeout Action) Task[bool] {
        if stopping && RoutingClosed { return true }
        let payload = JsonSerializer.SerializeToElement(SessionDetachParams{SessionId: Id, CloseIfIdle: closeIfIdle},
            RpcJsonContext.Default.SessionDetachParams)
        var result = await DetachAsync(payload, token, holdSlot, onAdmittedTimeout).ConfigureAwait(false)
        if !result.Success { result = await DetachAsync(payload, token, holdSlot, onAdmittedTimeout).ConfigureAwait(false) }
        if !result.Success {
            throw GalaxyError(if string.IsNullOrEmpty(result.Error) { "The session.detach request did not succeed." } else { result.Error!! })
        }
        return true
    }

    private async func DetachAsync(payload JsonElement, token CancellationToken, holdSlot Action[Task],
                                   onAdmittedTimeout Action) Task[SessionDetachResult] {
        var decoded SessionDetachResult? = nil
        let settlement = SdkRpcSettlement(gate, (reply JsonElement?) -> {
            if let value = reply {
                let result = value.Deserialize(RpcJsonContext.Default.SessionDetachResult) ??
                    throw GalaxyProtocolException("The session.detach response was null.")
                decoded = result
                if result.Success { SealDetached() }
            }
        }, OnAdmittedTimeout: onAdmittedTimeout)
        let _ = await RequireRpc().CallDetachAsync(payload, token, holdSlot, settlement).ConfigureAwait(false)
        return decoded!!
    }

    private func SealDetached() {
        // Seal at wire settlement so later notifications cannot join the drain.
        var cancelInvocations = false
        lock gate {
            if disconnected == 0 {
                Volatile.Write(ref disconnected, RoutingSealed)
                cancelInvocations = true
            }
            let _ = subscriberQueue.Writer.TryComplete()
        }
        release?.Invoke(this)
        if cancelInvocations { SdkClientConnection.Observe(Task.Run(CancelInvocations)) }
    }

    private func CallContractAsync(method string, parameters JsonElement?, feature string?, token CancellationToken) Task[JsonElement] {
        let requests = RequireRpc()
        if feature == nil { return requests.CallAsync(method, parameters, token) }
        guard let call = callFeature else { throw SessionDisconnectedException() }
        return call.Invoke(feature, method, parameters, SdkTimeouts.SendAndWaitMilliseconds, token)
    }

    private async func CallSessionAsync[T class](method string, parameters JsonElement, type JsonTypeInfo[T],
                                                 token CancellationToken) Task[T] {
        let reply = await RequireRpc().CallAsync(method, parameters, token).ConfigureAwait(false)
        return reply.Deserialize(type) ?? throw GalaxyProtocolException("The $method response was null.")
    }

    private func RequireRpc() SdkRpcRequests {
        if RoutingClosed { throw SessionDisconnectedException() }
        return rpc ?? throw SessionDisconnectedException()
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
            broadcasts.Add(eventType, SessionBroadcast(start, work, nil))
        }
    }

    // Experimental like session.tools.set. Calls are queued; handlers change only after the runtime accepts the set.
    @Experimental("GALAXY0001")
    public async func SetToolsAsync(tools IReadOnlyList[AIFunctionDeclaration],
                                    cancellationToken CancellationToken = default(CancellationToken)) Task {
        if tools == nil { throw ArgumentNullException(nameof(tools)) }
        let declarations = SdkToolDeclarations.Serialize(tools, nameof(tools))!!
        let handlers = SdkToolDeclarations.Handlers(tools)
        let payload = JsonSerializer.SerializeToElement(SessionToolsSetParams{SessionId: Id, Tools: declarations},
            RpcJsonContext.Default.SessionToolsSetParams)
        await setToolsGate.WaitAsync(cancellationToken).ConfigureAwait(false)
        try {
            guard let call = callFeature else { throw SessionDisconnectedException() }
            if Interlocked.CompareExchange(ref disconnected, 0, 0) != 0 {
                throw SessionDisconnectedException()
            }
            if handlers.Count != 0 { RegisterToolBroadcasts() }
            this.tools.BeginSet(handlers)
            var applied = false
            try {
                // No client timeout: a cancellation after the request is sent only forwards $/cancelRequest,
                // and the runtime's reply decides the swap.
                let _ = await call.Invoke("session.tools", "session.tools.set", payload, Timeout.Infinite, cancellationToken)
                    .ConfigureAwait(false)
                applied = true
            } finally {
                this.tools.CompleteSet(applied)
            }
        } finally {
            let _ = setToolsGate.Release()
        }
    }

    internal func InstallTools(handlers Dictionary[string, AIFunction]) Dictionary[string, AIFunction] {
        if handlers.Count != 0 { RegisterToolBroadcasts() }
        return tools.Replace(handlers)
    }

    private func RegisterToolBroadcasts() {
        lock gate {
            RequireConnected()
            if !toolBroadcasts {
                // The claim runs at enqueue, under the gate, so deduplication and cancellation follow event order.
                broadcasts.Add("external_tool.requested", SessionBroadcast(nil, nil, tools.Claim))
                broadcasts.Add("external_tool.completed", SessionBroadcast(tools.MarkCompleted,
                    (event SessionEvent, _ CancellationToken) -> tools.CancelCompleted(event), nil))
                toolBroadcasts = true
            }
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
                // Subscribers must not inherit the trace of whoever constructed the session.
                Activity.Current = nil
                if Interlocked.CompareExchange(ref disconnected, 0, 0) != DispatchClosed { Deliver(delivery) }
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
        if let claim = broadcast.Claim {
            var claimed Func[CancellationToken, Task]? = nil
            try { claimed = claim.Invoke(event) }
            catch (error Exception) { eventLog?.ReportBroadcastStartError(event.Type, error) }
            if let owned = claimed {
                SdkClientConnection.Observe(Task.Run(() -> RunBroadcastAsync((_, token) -> owned.Invoke(token), event)))
            }
            return
        }
        try { broadcast.Start?.Invoke(event) }
        catch (error Exception) { eventLog?.ReportBroadcastStartError(event.Type, error) }
        SdkClientConnection.Observe(Task.Run(() -> RunBroadcastAsync(broadcast.Work!!, event)))
    }

    private func InvokeSubscribers(delivery SessionDelivery, wildcard bool) {
        for subscriber in delivery.Subscribers {
            if subscriber.Wildcard != wildcard || subscriber.Disposed { continue }
            try { subscriber.Invoke.Invoke(delivery.Event) }
            catch (error Exception) { eventLog?.LogCallbackError("subscriber", delivery.Event.Type, error) }
        }
    }

    private func RequireConnected() {
        if disconnected != 0 { throw SessionDisconnectedException() }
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

    internal func MarkDisconnected(drainDetached bool = false) {
        var pending List[SdkSessionWait]
        var cancelInvocations bool
        lock gate {
            if disconnected == DispatchClosed || (drainDetached && disconnected == RoutingSealed) { return }
            cancelInvocations = disconnected != RoutingSealed
            Volatile.Write(ref disconnected, DispatchClosed)
            let _ = subscriberQueue.Writer.TryComplete()
            for subscriber in subscribers { subscriber.Disable() }
            subscribers = Array.Empty[SessionSubscription]()
            broadcasts.Clear()
            pending = List[SdkSessionWait](waits)
            waits.Clear()
        }
        // Completing a wait may synchronously enter a captured context's Post.
        for wait in pending { wait.FailDisconnected() }
        if cancelInvocations { SdkClientConnection.Observe(Task.Run(CancelInvocations)) }
        let _ = dispatchStopped.TrySetResult(true)
    }

    private func CancelInvocations() {
        tools.DiscardHeld()
        try { invocationStop.Cancel() }
        catch (error AggregateException) { eventLog?.LogCallbackError("invocation cancellation", "", error) }
    }

    private class StopAdapter(session GalaxySession) : ISdkStopSession {
        public func DisconnectAsync(token CancellationToken) Task {
            if let callback = session.detach { return callback.Invoke(token) }
            return session.BeginDetach(nil, token, stopping: true)
        }

        public func MarkDisconnected() { session.MarkDisconnected(drainDetached: true) }
    }

    private class SessionSubscription(Wildcard bool, Invoke Action[SessionEvent], remove Action[SessionSubscription]) : IDisposable {
        private var disposed int32
        internal prop Disposed bool -> Interlocked.CompareExchange(ref disposed, 0, 0) != 0
        internal func Disable() { let _ = Interlocked.Exchange(ref disposed, 1) }
        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 { remove.Invoke(this) }
        }
    }

    private data class SessionBroadcast(Start Action[SessionEvent]?, Work Func[SessionEvent, CancellationToken, Task]?,
                                        Claim Func[SessionEvent, Func[CancellationToken, Task]?]?) { }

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
