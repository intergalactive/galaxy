package Galaxy.Sdk

import Galaxy.Contracts
import Microsoft.Extensions.AI
import System
import System.Collections.Generic
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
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
    private let tools SdkSessionTools
    private let callFeature Func[string, string, JsonElement?, int32, CancellationToken, Task[JsonElement]]?
    private let setToolsGate SemaphoreSlim = SemaphoreSlim(1, 1)
    private var toolBroadcasts bool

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
                  rpc SdkRpcRequests? = nil,
                  callFeature Func[string, string, JsonElement?, int32, CancellationToken, Task[JsonElement]]? = nil) {
        Id = id
        this.eventLog = eventLog
        this.detach = detach
        this.rpc = rpc
        this.callFeature = callFeature
        OnUserInputRequest = onUserInputRequest
        InvocationCancellation = invocationStop.Token
        tools = SdkSessionTools(id, rpc, callFeature, eventLog, invocationStop.Token,
            () -> Interlocked.CompareExchange(ref disconnected, 0, 0) != 0)
        StopSession = StopAdapter(this)
        SdkClientConnection.Observe(ConsumeAsync())
    }

    internal let InvocationCancellation CancellationToken
    internal let StopSession ISdkStopSession
    internal prop DispatchStopped Task -> dispatchStopped.Task

    // Let scripted tests order disconnect publication, RPC settlement, and drain registration.
    internal prop BeforeFaultingDisconnectedWaits Action?
    internal prop SendAndWaitDrainStarted Action?

    public func SendAsync(prompt string, cancellationToken CancellationToken = default(CancellationToken)) Task[string] ->
        SendAsync(MessageOptions(prompt), cancellationToken)

    public func SendAsync(options MessageOptions, cancellationToken CancellationToken = default(CancellationToken)) Task[string] {
        let parameters = SdkMessageSend.Parameters(Id, options)
        return SendCoreAsync(RequireRpc(), parameters, cancellationToken)
    }

    private async func SendCoreAsync(connection SdkRpcRequests, parameters JsonElement, token CancellationToken) Task[string] {
        let id = await SdkMessageSend.SendAsync(connection, parameters, token).ConfigureAwait(false)
        RequireSendConnected()
        return id
    }

    public func SendAndWaitAsync(prompt string, timeout TimeSpan? = nil,
                                 cancellationToken CancellationToken = default(CancellationToken)) Task[AssistantMessageEvent?] ->
        SendAndWaitAsync(MessageOptions(prompt), timeout, cancellationToken)

    // Resolves with this message's final root assistant.message, or nil when the run ended without one.
    // The timeout bounds only the wait; it never aborts the run.
    public func SendAndWaitAsync(options MessageOptions, timeout TimeSpan? = nil,
                                 cancellationToken CancellationToken = default(CancellationToken)) Task[AssistantMessageEvent?] {
        let parameters = SdkMessageSend.Parameters(Id, options)
        let milliseconds = SdkSendAndWait.Milliseconds(timeout)
        return SendAndWaitCoreAsync(RequireRpc(), parameters, false, milliseconds, cancellationToken)
    }

    @Experimental("GALAXY0001")
    public func SendAndWaitAsync[TResult](prompt string, timeout TimeSpan? = nil, serializerOptions JsonSerializerOptions? = nil,
                                          cancellationToken CancellationToken = default(CancellationToken)) Task[TResult] ->
        SendAndWaitAsync[TResult](MessageOptions(prompt), timeout, serializerOptions, cancellationToken)

    // The schema comes from TResult and the same serializer options read the reply. Parse failures are not retried.
    @Experimental("GALAXY0001")
    public func SendAndWaitAsync[TResult](options MessageOptions, timeout TimeSpan? = nil, serializerOptions JsonSerializerOptions? = nil,
                                          cancellationToken CancellationToken = default(CancellationToken)) Task[TResult] {
        if options == nil { throw ArgumentNullException(nameof(options)) }
        SdkMessageSend.ValidateSchemaOptions(options, typed: true)
        let json = serializerOptions ?? AIJsonUtilities.DefaultOptions
        let schema = SdkSendAndWait.ResponseSchema(typeof(TResult), json)
        let parameters = SdkMessageSend.Parameters(Id, options, schema)
        let milliseconds = SdkSendAndWait.Milliseconds(timeout)
        return ReadStructuredAsync[TResult](RequireRpc(), parameters, milliseconds, schema, json, cancellationToken)
    }

    private async func ReadStructuredAsync[TResult](connection SdkRpcRequests, parameters JsonElement, milliseconds int32,
                                                     schema JsonElement, json JsonSerializerOptions,
                                                     token CancellationToken) Task[TResult] {
        let message = await SendAndWaitCoreAsync(connection, parameters, true, milliseconds, token).ConfigureAwait(false)
        let result = SdkSendAndWait.ReadResult[TResult](message, schema, json)
        RequireSendConnected(true)
        return result
    }

    private func RequireRpc() SdkRpcRequests {
        guard let connection = rpc else { throw InvalidOperationException("The SDK session is disconnected.") }
        RequireConnected()
        return connection
    }

    private prop IsDisconnected bool -> Interlocked.CompareExchange(ref disconnected, 0, 0) != 0
    private prop SendHasEnded bool -> IsDisconnected || rpc?.SessionTrafficEnded == true

    // Terminal signals can be published before observers are faulted or queued subscribers finish draining.
    private func RequireSendConnected(structured bool? = nil) {
        if !SendHasEnded { return }
        if let typed = structured { throw SdkErrorMessages.DisconnectedWait(typed) }
        throw InvalidOperationException("The SDK session is disconnected.")
    }

    private async func SendAndWaitCoreAsync(connection SdkRpcRequests, parameters JsonElement, structured bool,
                                            milliseconds int32, token CancellationToken) Task[AssistantMessageEvent?] {
        let deadline = SdkSendAndWaitDeadline(connection.Clock, token, milliseconds)
        let message = await deadline.DisposeAfterAsync(SendAndWaitPathsAsync(connection, parameters, structured, deadline)).ConfigureAwait(false)
        RequireSendConnected(structured)
        return message
    }

    private async func SendAndWaitPathsAsync(connection SdkRpcRequests, parameters JsonElement, structured bool,
                                             deadline SdkSendAndWaitDeadline) Task[AssistantMessageEvent?] {
        if connection.UsesServerSendAndWait {
            if let reply = await CompleteOnServerAsync(connection, parameters, structured, deadline).ConfigureAwait(false) {
                return SdkSendAndWait.ReadResponse(reply, structured)
            }
        }
        return await CorrelateAsync(connection, parameters, structured, deadline).ConfigureAwait(false)
    }

    // Path A: returns nil when the runtime lacks the method, otherwise only after the completion event was dispatched.
    private async func CompleteOnServerAsync(connection SdkRpcRequests, parameters JsonElement, structured bool,
                                             deadline SdkSendAndWaitDeadline) Task[JsonElement?] {
        let tracker = deadline.Own(RegisterWait(nil, structured, correlate: false, recordDispatched: true))
        let call = connection.CallAsync(SdkSendAndWait.CompletionMethod, parameters, deadline.Token, Timeout.Infinite,
            wrappedResponseSchema: parameters.TryGetProperty("responseFormat", out _))
        await deadline.WaitAsync(call, tracker).ConfigureAwait(false)
        if let failure = await SdkClientConnection.CaptureFailureAsync(call).ConfigureAwait(false) {
            if let error = failure.SourceException as GalaxyRpcException {
                if error.Code == SdkSendAndWait.MethodNotFound {
                    connection.MarkServerSendAndWaitUnsupported()
                    return nil
                }
                if let id = SdkSendAndWait.CompletionEventId(error.Data) {
                    await DrainCompletionEventAsync(tracker, id, deadline).ConfigureAwait(false)
                }
            } else if LostWhileWaiting(tracker, failure.SourceException) {
                throw tracker.DisconnectedError()
            }
            failure.Throw()
        }
        let reply = await call.ConfigureAwait(false)
        if let id = SdkSendAndWait.CompletionEventId(reply) {
            await DrainCompletionEventAsync(tracker, id, deadline).ConfigureAwait(false)
        }
        RequireSendConnected(structured)
        return reply
    }

    private async func DrainCompletionEventAsync(tracker SdkSessionWait, id string, deadline SdkSendAndWaitDeadline) Task {
        let drain = tracker.DispatchedAsync(id)
        if !drain.IsCompleted { SendAndWaitDrainStarted?.Invoke() }
        await deadline.WaitAsync(drain, tracker).ConfigureAwait(false)
        let _ = await drain.ConfigureAwait(false)
    }

    // Path B: the observer exists before the send, so no event of this request can be missed.
    private async func CorrelateAsync(connection SdkRpcRequests, parameters JsonElement, structured bool,
                                      deadline SdkSendAndWaitDeadline) Task[AssistantMessageEvent?] {
        let wait = deadline.Own(RegisterWait(nil, structured))
        // The deadline ends only the local wait on path B: the send itself is never cancelled on the wire.
        let send = connection.CallAsync("session.send", parameters, deadline.Token, Timeout.Infinite,
            wrappedResponseSchema: parameters.TryGetProperty("responseFormat", out _), notifyCancellation: false)
        await deadline.WaitAsync(send, wait).ConfigureAwait(false)
        if let failure = await SdkClientConnection.CaptureFailureAsync(send).ConfigureAwait(false) {
            if LostWhileWaiting(wait, failure.SourceException) { throw wait.DisconnectedError() }
            failure.Throw()
        }
        wait.Start(SdkSendAndWait.ReadMessageId(await send.ConfigureAwait(false), "session.send"))
        let completion = wait.Completion
        await deadline.WaitAsync(completion).ConfigureAwait(false)
        return (await completion.ConfigureAwait(false)) as AssistantMessageEvent
    }

    // A transport failure after the connection closed or the session disconnected is a disconnected wait (16 §10.3).
    private func LostWhileWaiting(wait SdkSessionWait, error Exception) bool {
        if error is GalaxyRpcException || error is OperationCanceledException { return false }
        return SendHasEnded || wait.IsFaulted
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
            guard let call = callFeature else { throw InvalidOperationException("The SDK session is disconnected.") }
            if Interlocked.CompareExchange(ref disconnected, 0, 0) != 0 {
                throw InvalidOperationException("The SDK session is disconnected.")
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

    internal func RegisterWait(messageId string?, structured bool = false, correlate bool = true,
                               recordDispatched bool = false) SdkSessionWait {
        lock gate {
            RequireSendConnected(structured)
            let wait = SdkSessionWait(messageId, structured, RemoveWait, correlate, recordDispatched)
            let _ = waits.Add(wait)
            return wait
        }
    }

    internal func Enqueue(event SessionEvent) {
        lock gate {
            if disconnected != 0 { return }
            // Waits registered before this event observe it after its subscribers have run.
            let observers = if waits.Count == 0 { Array.Empty[SdkSessionWait]() } else { List[SdkSessionWait](waits).ToArray() }
            if broadcasts.TryGetValue(event.Type, out let handler) { StartBroadcast(handler, event) }
            let _ = subscriberQueue.Writer.TryWrite(SessionDelivery(event, subscribers, observers))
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
                if Interlocked.CompareExchange(ref disconnected, 0, 0) == 0 { Deliver(delivery) }
            }
        }
        MarkDisconnected()
    }

    private func Deliver(delivery SessionDelivery) {
        InvokeSubscribers(delivery, false)
        InvokeSubscribers(delivery, true)
        for wait in delivery.Observers { wait.Observe(delivery.Event) }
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
        if IsDisconnected { throw InvalidOperationException("The SDK session is disconnected.") }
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
        BeforeFaultingDisconnectedWaits?.Invoke()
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

    private data class SessionBroadcast(Start Action[SessionEvent]?, Work Func[SessionEvent, CancellationToken, Task]?,
                                        Claim Func[SessionEvent, Func[CancellationToken, Task]?]?) { }

    private data class SessionDelivery(Event SessionEvent, Subscribers []SessionSubscription, Observers []SdkSessionWait) { }
}
