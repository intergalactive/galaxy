package Galaxy.Sdk

import Galaxy.Base.Protocol
import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SdkRpcRequests {
    private let transport SdkJsonTransport
    private let clock TimeProvider
    private let serializeRequest Func[SdkOutboundRequest, []uint8]?
    private let serializeCallbackResult Func[SdkCallbackReply, []uint8]?
    private let scheduleCallback Action[Func[Task]]?
    private let timing SdkDispatchTiming?
    private let beforeEnvelopeLookup Action[JsonElement, string]?
    private let beforeMemberCompare Action[JsonProperty]?
    private let gate object = Object()
    private let ready SemaphoreSlim = SemaphoreSlim(0)
    private let pending Dictionary[int64, PendingSdkRequest] = Dictionary[int64, PendingSdkRequest]()
    private let callbacks Dictionary[string, SdkInboundCall] = Dictionary[string, SdkInboundCall](StringComparer.Ordinal)
    private let resolveCallback Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?]?
    private let notify Action[string, JsonElement?]?
    private let termination TaskCompletionSource[Exception?] = TaskCompletionSource[Exception?](TaskCreationOptions.RunContinuationsAsynchronously)
    private let suppressWrites CancellationTokenSource = CancellationTokenSource()
    private let childExited Func[bool]?
    private let connectionExit Task?
    private let describeWriteLoss Func[Exception, Exception]?
    private let recordWriteLoss Action[Exception]?
    private let initialization SdkSessionInitialization?
    private let outgoing LinkedList[SdkWireWrite] = LinkedList[SdkWireWrite]()
    private var nextId int64
    private var started bool
    private var supportsWrappedResponseSchema bool
    private var supportsServerSendAndWait bool
    private var closed Exception?
    private var lifecycleWritesInvalidated bool

    shared {
        private let parseError []uint8 = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error\"}}")
        private let invalidRequest []uint8 = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32600,\"message\":\"Invalid Request\"}}")
    }

    internal init(transport SdkJsonTransport, resolveCallback Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?]? = nil,
                  serializeRequest Func[SdkOutboundRequest, []uint8]? = nil,
                  serializeCallbackResult Func[SdkCallbackReply, []uint8]? = nil,
                  scheduleCallback Action[Func[Task]]? = nil,
                  logger ILogger? = nil,
                  beforeEnvelopeLookup Action[JsonElement, string]? = nil,
                  beforeMemberCompare Action[JsonProperty]? = nil, notify Action[string, JsonElement?]? = nil,
                  childExited Func[bool]? = nil, clock TimeProvider? = nil,
                  describeWriteLoss Func[Exception, Exception]? = nil, recordWriteLoss Action[Exception]? = nil,
                  initialization SdkSessionInitialization? = nil, connectionExit Task? = nil) {
        this.transport = transport
        this.clock = clock ?? TimeProvider.System
        this.serializeRequest = serializeRequest
        this.serializeCallbackResult = serializeCallbackResult
        this.scheduleCallback = scheduleCallback
        this.beforeEnvelopeLookup = beforeEnvelopeLookup
        this.beforeMemberCompare = beforeMemberCompare
        timing = logger == nil ? nil : SdkDispatchTiming(logger)
        this.resolveCallback = resolveCallback
        this.notify = notify
        this.childExited = childExited
        this.connectionExit = connectionExit
        this.describeWriteLoss = describeWriteLoss
        this.recordWriteLoss = recordWriteLoss
        this.initialization = initialization
        Termination = termination.Task
    }

    internal let Termination Task[Exception?]
    internal prop ClosedError Exception? { get { lock gate { return closed } } }
    // A write failure can claim closed before it publishes Termination; stop fences writes before detaching sessions.
    internal prop SessionTrafficEnded bool {
        get { lock gate { return Termination.IsCompleted || connectionExit?.IsCompleted == true || LifecycleWritesUnavailableLocked() } }
    }
    internal prop WriterCompletion Task? { get; private set; }

    internal func InvalidateLifecycleWrites() {
        lock gate { lifecycleWritesInvalidated = true }
    }

    private func LifecycleWritesUnavailableLocked() bool ->
        lifecycleWritesInvalidated || closed != nil || suppressWrites.IsCancellationRequested

    internal func SuppressWrites() {
        try { suppressWrites.Cancel() }
        catch (ObjectDisposedException) { }
    }

    // The connection owner awaits this task and completes its pipes afterwards.
    internal func RunAsync(cancellationToken CancellationToken = default(CancellationToken)) Task {
        lock gate {
            if started { throw InvalidOperationException("The SDK request engine has already started.") }
            started = true
        }
        let stop = CancellationTokenSource()
        let writes = CancellationTokenSource.CreateLinkedTokenSource(stop.Token, suppressWrites.Token)
        let stopping = cancellationToken.Register(() -> {
            let _ = Close(stop, GalaxyProtocolException("The SDK connection was stopped."))
        })
        return RunAndCloseAsync(stop, writes, stopping)
    }

    private async func RunAndCloseAsync(stop CancellationTokenSource, writes CancellationTokenSource,
                                        stopping CancellationTokenRegistration) Task {
        let failure = await SdkClientConnection.CaptureFailureAsync(RunLoops(stop, writes.Token)).ConfigureAwait(false)
        stopping.Dispose()
        writes.Dispose()
        stop.Dispose()
        ready.Dispose()
        suppressWrites.Dispose()
        failure?.Throw()
    }

    private func RunLoops(stop CancellationTokenSource, writeToken CancellationToken) Task {
        let reader = ReadLoopAsync(stop)
        let writer = WriteLoopAsync(stop, writeToken)
        WriterCompletion = writer
        return Task.WhenAll(reader, writer)
    }

    internal func EnableWrappedResponseSchema(features IReadOnlyList[string]) {
        lock gate {
            for feature in features {
                if feature == SdkMessageSend.WrappedResponseSchemaFeature {
                    supportsWrappedResponseSchema = true
                    break
                }
            }
        }
    }

    internal prop Clock TimeProvider -> clock

    internal func EnableServerSendAndWait(features IReadOnlyList[string]) {
        let supported = SdkSessionWire.UseServerSendAndWait(features)
        lock gate { supportsServerSendAndWait = supported }
    }

    // A -32601 from a runtime that listed the feature disables the completion RPC for this connection.
    internal prop UsesServerSendAndWait bool { get { lock gate { return supportsServerSendAndWait } } }

    internal func MarkServerSendAndWaitUnsupported() {
        lock gate { supportsServerSendAndWait = false }
    }

    internal func CallAsync(method string, parameters JsonElement?, token CancellationToken,
                            timeoutMilliseconds int32 = SdkTimeouts.SendAndWaitMilliseconds,
                            handshake SdkConnectDeadline? = nil, escalation SdkStopEscalation? = nil,
                            wrappedResponseSchema bool = false, notifyCancellation bool = true) Task[JsonElement] ->
        CallCoreAsync(method, parameters, token, timeoutMilliseconds, handshake, escalation, nil, nil,
            wrappedResponseSchema, notifyCancellation)

    internal func CallDetachAsync(parameters JsonElement, token CancellationToken,
                                  holdSlot Action[Task], settlement SdkRpcSettlement) Task[JsonElement] ->
        CallCoreAsync("session.detach", parameters, token, SdkTimeouts.SendAndWaitMilliseconds, nil, nil, settlement, holdSlot,
            wrappedResponseSchema: false, notifyCancellation: true)

    internal func CallLifecycleAsync(method string, parameters JsonElement, token CancellationToken,
                                     holdSlot Action[Task], settlement SdkRpcSettlement? = nil) Task[JsonElement] ->
        CallCoreAsync(method, parameters, token, SdkTimeouts.SendAndWaitMilliseconds, nil, nil, settlement, holdSlot, false, true)

    private async func CallCoreAsync(method string, parameters JsonElement?, token CancellationToken, timeoutMilliseconds int32,
                                     handshake SdkConnectDeadline?, escalation SdkStopEscalation?,
                                     settlement SdkRpcSettlement?, holdSlot Action[Task]?, wrappedResponseSchema bool,
                                     notifyCancellation bool) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let ownedParameters = parameters?.Clone()
        let startedAt = timing == nil ? 0L : SdkDispatchTiming.Start()
        var call PendingSdkRequest
        lock gate {
            if escalation?.Requested == true { throw OperationCanceledException(escalation.Token) }
            if holdSlot != nil && settlement?.ApplyLate != true && LifecycleWritesUnavailableLocked() {
                throw SdkErrorMessages.InitializationInterrupted()
            }
            if let error = closed { throw error }
            if suppressWrites.IsCancellationRequested { throw GalaxyProtocolException("The SDK connection no longer accepts writes.") }
            if !started { throw InvalidOperationException("The SDK request engine is not running.") }
            if wrappedResponseSchema && !supportsWrappedResponseSchema {
                throw FeatureUnavailableException(SdkMessageSend.WrappedResponseSchemaFeature)
            }
            if nextId == int64.MaxValue { throw InvalidOperationException("SDK request IDs exhausted.") }
            nextId += 1L
            let id = nextId
            call = PendingSdkRequest(id, token, handshake, escalation, settlement, holdSlot != nil)
            if let wire = call.WireSettled { holdSlot!!.Invoke(wire.Task) }
            pending.Add(id, call)
            call.QueuedWrite = Enqueue(RequestWrite(SdkRequestWrite(call,
                SdkOutboundRequest(id, method, ownedParameters, wrappedResponseSchema))))
        }
        try {
            using let registration = token.Register(() -> ScheduleCancellation(call, notifyCancellation))
            using let timer = handshake != nil || timeoutMilliseconds == Timeout.Infinite ? nil :
                clock.CreateTimer(_ -> FailRequest(call, timeoutMilliseconds == SdkTimeouts.SendAndWaitMilliseconds ?
                RpcErrors.SendAndWaitTimeout() : TimeoutException("The runtime did not reply to $method before the deadline."),
                retainAdmittedLifecycle: true), nil,
                TimeSpan.FromMilliseconds(timeoutMilliseconds), Timeout.InfiniteTimeSpan)
            return await call.Completion.Task.ConfigureAwait(false)
        } finally {
            call.HandshakeTimer?.Dispose()
            timing?.Record(startedAt, false)
        }
    }

    private func Enqueue(work SdkWireWrite) LinkedListNode[SdkWireWrite] {
        let node = outgoing.AddLast(work)
        let _ = ready.Release()
        return node
    }

    private func ScheduleCancellation(call PendingSdkRequest, notifyCancellation bool) {
        lock gate {
            if !IsPending(call) || RejectBeforeAdmissionLocked(call) { return }
            if notifyCancellation {
                EnqueueCancellationLocked(call)
            } else {
                let _ = pending.Remove(call.Id)
                let _ = call.Completion.TrySetCanceled(call.Token)
            }
        }
    }

    private func EnqueueCancellationLocked(call PendingSdkRequest) {
        if call.CancelQueued { return }
        call.CancelQueued = true
        let _ = Enqueue(RequestWrite(SdkRequestWrite(call, nil)))
    }

    private func ScheduleParseError() {
        lock gate {
            if closed == nil { let _ = Enqueue(ParseErrorWrite{}) }
        }
    }

    // Called with the gate held and only while this call owns its pending entry.
    private func RejectBeforeAdmissionLocked(call PendingSdkRequest) bool {
        if !TryCompleteUnsentLocked(call) { return false }
        let _ = pending.Remove(call.Id)
        RemoveQueuedWriteLocked(call)
        return true
    }

    private func TryCompleteUnsentLocked(call PendingSdkRequest) bool {
        if call.Admitted { return false }
        if call.Token.IsCancellationRequested {
            let _ = call.Completion.TrySetCanceled(call.Token)
        } else if call.Escalation?.Requested == true {
            let _ = call.Completion.TrySetCanceled(call.Escalation.Token)
        } else if call.WireSettled != nil && call.Settlement?.ApplyLate != true && LifecycleWritesUnavailableLocked() {
            let _ = call.Completion.TrySetException(SdkErrorMessages.InitializationInterrupted())
        } else {
            return false
        }
        call.FinishWire()
        return true
    }

    private func RemoveQueuedWriteLocked(call PendingSdkRequest) {
        if let node = call.QueuedWrite {
            outgoing.Remove(node)
            call.QueuedWrite = nil
            // The writer may already have consumed the wake-up for this node.
            let _ = ready.Wait(0)
        }
    }

    private func IsPending(call PendingSdkRequest) bool ->
        pending.TryGetValue(call.Id, out let current) && Object.ReferenceEquals(call, current)

    private func FailRequest(call PendingSdkRequest, error Exception, retainAdmittedLifecycle bool = false) {
        if let settlement = call.Settlement {
            // Claim and roll back under the routing lock. The reader releases the RPC lock
            // before routing notifications, so it cannot see an unsettled failed mapping.
            lock settlement.Gate {
                FailPendingRequest(call, error, retainAdmittedLifecycle)
            }
        } else {
            FailPendingRequest(call, error, retainAdmittedLifecycle)
        }
    }

    private func FailPendingRequest(call PendingSdkRequest, error Exception, retainAdmittedLifecycle bool) {
        var retained bool
        lock gate {
            if !IsPending(call) || call.TimedOut || RejectBeforeAdmissionLocked(call) { return }
            retained = retainAdmittedLifecycle && call.Admitted && call.WireSettled != nil
            if retained {
                // The caller is done, but the runtime still owns this session's operation.
                call.TimedOut = true
                if call.Settlement?.ApplyLate != true { EnqueueCancellationLocked(call) }
            } else {
                let _ = pending.Remove(call.Id)
                RemoveQueuedWriteLocked(call)
            }
        }
        if retained { call.Settlement?.OnAdmittedTimeout?.Invoke() }
        call.Fail(error)
        if !retained { call.FinishWire() }
    }

    private func CheckHandshakeDeadline(call PendingSdkRequest) {
        lock gate {
            if !IsPending(call) { return }
            let remaining = call.Handshake!!.Remaining()
            if remaining > TimeSpan.Zero {
                let _ = call.HandshakeTimer!!.Change(TimeSpan.FromMilliseconds(Math.Ceiling(remaining.TotalMilliseconds)),
                    Timeout.InfiniteTimeSpan)
            } else if call.Handshake!!.MissedCutoff() {
                let _ = pending.Remove(call.Id)
                let _ = call.Completion.TrySetException(SdkHandshakeTimeoutException())
            }
        }
    }

    private func Close(stop CancellationTokenSource, error Exception, eof bool = false, writeLoss bool = false) bool {
        var remaining List[PendingSdkRequest]
        var activeCallbacks List[SdkInboundCall]
        lock gate {
            if closed != nil || (writeLoss && suppressWrites.IsCancellationRequested) { return false }
            closed = error
            if !writeLoss { let _ = termination.TrySetResult(eof ? nil : error) }
            remaining = List[PendingSdkRequest]()
            for call in pending.Values {
                call.QueuedWrite = nil
                if TryCompleteUnsentLocked(call) { continue }
                if call.Handshake?.MissedCutoff() == true { let _ = call.Completion.TrySetException(SdkHandshakeTimeoutException()) }
                else { remaining.Add(call) }
            }
            activeCallbacks = List[SdkInboundCall](callbacks.Values)
            for callback in activeCallbacks {
                callback.Context?.Dispose()
                callback.Abandon()
            }
            for write in outgoing {
                if let reply = write as CallbackWrite { reply.Context?.Dispose() }
            }
            pending.Clear()
            callbacks.Clear()
            outgoing.Clear()
        }
        if writeLoss {
            // Record the loss before waking callers, without nesting the RPC and lifecycle gates.
            recordWriteLoss?.Invoke(error)
            let _ = termination.TrySetResult(error)
        }
        for call in remaining {
            if !call.TimedOut { let _ = call.Completion.TrySetException(error) }
            call.FinishWire()
        }
        for callback in activeCallbacks { callback.SignalCancellation() }
        stop.Cancel()
        return true
    }

    private async func WriteLoopAsync(stop CancellationTokenSource, token CancellationToken) Task {
        let failure = await SdkClientConnection.CaptureFailureAsync(WriteFramesAsync(stop, token)).ConfigureAwait(false)
        if failure == nil { return }
        let ex = failure.SourceException
        let outputLost = ex is IOException || ex is ObjectDisposedException || ex is OperationCanceledException
        if outputLost && KeepReadingAfterWriteLoss() { return }
        let error = outputLost ? describeWriteLoss?.Invoke(ex) ?? ex : ex
        if !Close(stop, error, writeLoss: outputLost) && outputLost { return }
        failure.Throw()
    }

    private func KeepReadingAfterWriteLoss() bool {
        if suppressWrites.IsCancellationRequested { return true }
        if childExited?.Invoke() == true {
            SuppressWrites()
            return true
        }
        return false
    }

    private async func WriteFramesAsync(stop CancellationTokenSource, token CancellationToken) Task {
        for {
            await ready.WaitAsync(token).ConfigureAwait(false)
            var work SdkWireWrite
            lock gate {
                if closed != nil { return }
                let node = outgoing.First
                if node == nil { continue }
                work = node.Value
                outgoing.RemoveFirst()
                switch work {
                    case original is RequestWrite {
                        if original.Work.Request != nil { original.Work.Call.QueuedWrite = nil }
                    }
                    default { }
                }
            }
            var frame ReadOnlyMemory[uint8]
            var request SdkRequestWrite? = nil
            using let callbackContext = if let reply = work as CallbackWrite { reply.Context } else { nil }
            switch work {
                case outbound is RequestWrite {
                    if !TryPrepareRequest(outbound.Work, out frame) { continue }
                    request = outbound.Work
                }
                case response is CallbackWrite {
                    if let prepared = PrepareReply(response.Reply) { frame = prepared }
                    else { continue }
                }
                case _ is ParseErrorWrite { frame = transport.PrepareFrame(parseError) }
                case _ is InvalidRequestWrite { frame = transport.PrepareFrame(invalidRequest) }
                default { throw InvalidOperationException("Unknown SDK writer item.") }
            }
            // Claim against close, confirmed exit and lifecycle invalidation without holding the gate during I/O.
            var exited bool
            lock gate {
                if closed != nil { return }
                exited = childExited?.Invoke() == true
                if !exited {
                    if let write = request {
                        let call = write.Call
                        if !IsPending(call) || RejectBeforeAdmissionLocked(call) { continue }
                        if write.Request != nil {
                            call.Admitted = true
                            if let handshake = call.Handshake {
                                handshake.MarkSent()
                                call.HandshakeTimer = clock.CreateTimer(_ -> CheckHandshakeDeadline(call), nil,
                                    SdkConnectDeadline.Budget, Timeout.InfiniteTimeSpan)
                            }
                        }
                    }
                }
            }
            if exited {
                SuppressWrites()
                return
            }
            token.ThrowIfCancellationRequested()
            let flush = await transport.WriteFrameAsync(frame, token).ConfigureAwait(false)
            if flush.IsCompleted || flush.IsCanceled {
                if KeepReadingAfterWriteLoss() { return }
                let error = GalaxyProtocolException("The SDK request output closed.")
                if Close(stop, describeWriteLoss?.Invoke(error) ?? error, writeLoss: true) { throw error }
                return
            }
        }
    }

    private func TryPrepareRequest(work SdkRequestWrite, out frame ReadOnlyMemory[uint8]) bool {
        let call = work.Call
        frame = ReadOnlyMemory[uint8].Empty
        lock gate { if !IsPending(call) || RejectBeforeAdmissionLocked(call) { return false } }
        if let request = work.Request {
            try {
                let serializer = serializeRequest
                let bytes = serializer != nil ? serializer.Invoke(request) :
                    JsonSerializer.SerializeToUtf8Bytes(request, SdkJsonContext.Outgoing.SdkOutboundRequest)
                frame = transport.PrepareFrame(bytes)
            } catch (ex Exception) {
                if !IsSerializationFailure(ex) { rethrow }
                FailRequest(call, ex)
                return false
            }
            return true
        }
        let notification = SdkOutboundCancellation(SdkCancellationId(call.Id))
        frame = transport.PrepareFrame(JsonSerializer.SerializeToUtf8Bytes(notification, SdkJsonContext.Outgoing.SdkOutboundCancellation))
        return true
    }

    private func PrepareReply(reply SdkCallbackReply) ReadOnlyMemory[uint8]? {
        let info = SdkJsonContext.Outgoing.SdkCallbackReply
        try {
            let serializer = serializeCallbackResult
            let bytes = reply.Error == nil && serializer != nil ? serializer.Invoke(reply) :
                JsonSerializer.SerializeToUtf8Bytes(reply, info)
            return transport.PrepareFrame(bytes)
        } catch (ex Exception) {
            if !IsSerializationFailure(ex) { rethrow }
        }
        try {
            return transport.PrepareFrame(JsonSerializer.SerializeToUtf8Bytes(SdkCallbackReply.SerializationFailure(reply.Id), info))
        } catch (ex Exception) {
            if !IsSerializationFailure(ex) { rethrow }
            return nil
        }
    }

    private func IsSerializationFailure(error Exception) bool ->
        error is JsonException || error is InvalidOperationException || error is ArgumentException ||
            error is NotSupportedException || error is InvalidDataException

    private async func ReadLoopAsync(stop CancellationTokenSource) Task {
        try {
            await ReadFramesAsync(stop.Token).ConfigureAwait(false)
            let _ = Close(stop, GalaxyProtocolException("The SDK request input closed."), eof: true)
        } catch (ex Exception) {
            if stop.IsCancellationRequested && ex is OperationCanceledException { return }
            let _ = Close(stop, ex)
            rethrow
        }
    }

    private async func ReadFramesAsync(token CancellationToken) Task {
        for {
            if let message = await transport.ReadAsync(token, ScheduleParseError).ConfigureAwait(false) {
                Receive(message)
            } else {
                return
            }
        }
    }

    private func Receive(message JsonElement) {
        switch ClassifyEnvelope(message) {
            case response is InboundResponse { ReceiveResponse(response, message) }
            case callback is InboundCallback { StartCallback(callback.Key, callback.Id, callback.Method, callback.Parameters) }
            case cancellation is InboundCancellation { CancelCallback(cancellation.Key) }
            case notification is InboundNotification { notify?.Invoke(notification.Method, notification.Parameters) }
            case _ is InvalidInboundRequest {
                lock gate { if closed == nil { let _ = Enqueue(InvalidRequestWrite{}) } }
            }
            case _ is IgnoreEnvelope { }
        }
    }

    private func ClassifyEnvelope(message JsonElement) SdkIncomingEnvelope {
        var recognizedRequest = false
        try {
            if message.ValueKind != JsonValueKind.Object { return IgnoreEnvelope{} }
            let members = SdkRpcMembers.Scan(message, SdkRpcObjectKind.Envelope, beforeMemberCompare)
            if members.Method != nil {
                if members.Result != nil { return InvalidInboundRequest{} }
                if let error = members.Error {
                    if IsTruthy(error) { return InvalidInboundRequest{} }
                }
            }
            let methodState = InspectEnvelopeMember(message, "method", members.Method, out let rawMethod)
            let idState = InspectEnvelopeMember(message, "id", members.Id, out let id)
            if idState == SdkEnvelopeMember.Unreadable { return IgnoreEnvelope{} }
            if methodState != SdkEnvelopeMember.Present || rawMethod.ValueKind != JsonValueKind.String {
                if idState == SdkEnvelopeMember.Present && id.ValueKind == JsonValueKind.Number &&
                    id.TryGetInt64(out let responseKey) {
                    return ClassifyResponse(message, members, responseKey, methodState != SdkEnvelopeMember.Missing)
                }
                return IgnoreEnvelope{}
            }
            let hasId = idState == SdkEnvelopeMember.Present
            recognizedRequest = hasId && (id.ValueKind == JsonValueKind.String || id.ValueKind == JsonValueKind.Number)
            let key = recognizedRequest ? SdkCallbackId.ComparisonKey(id) : nil
            if recognizedRequest && key == nil { return InvalidInboundRequest{} }
            let method = rawMethod.GetString()!!
            if !HasVersion(message, members.Version) { return recognizedRequest ? InvalidInboundRequest{} : IgnoreEnvelope{} }
            let hasParams = LookupScannedMember(message, "params", members.Parameters, out let parameters)
            if method == "$/cancelRequest" {
                if !hasId && hasParams && parameters.ValueKind == JsonValueKind.Object {
                    let cancellation = SdkRpcMembers.Scan(parameters, SdkRpcObjectKind.Cancellation, beforeMemberCompare)
                    if LookupScannedMember(parameters, "id", cancellation.Id, out let target) {
                        if let targetKey = SdkCallbackId.ComparisonKey(target) { return InboundCancellation(targetKey) }
                    }
                }
                return IgnoreEnvelope{}
            }
            let payload JsonElement? = hasParams && parameters.ValueKind != JsonValueKind.Null ? parameters : nil
            if let callbackKey = key {
                return InboundCallback(callbackKey, id, method, payload)
            }
            return hasId ? IgnoreEnvelope{} : InboundNotification(method, payload)
        } catch (ex Exception) {
            if !(ex is InvalidOperationException || ex is JsonException) { rethrow }
            return recognizedRequest ? InvalidInboundRequest{} : IgnoreEnvelope{}
        }
    }

    private func ClassifyResponse(message JsonElement, members SdkRpcMembers, key int64, malformedMethod bool) SdkIncomingEnvelope {
        let resultState = InspectEnvelopeMember(message, "result", members.Result, out let result)
        let errorState = InspectEnvelopeMember(message, "error", members.Error, out let error)
        let hasResult = resultState == SdkEnvelopeMember.Present
        let hasError = errorState == SdkEnvelopeMember.Present
        if !hasResult && !(hasError && IsTruthy(error)) { return IgnoreEnvelope{} }
        let malformed = malformedMethod || resultState == SdkEnvelopeMember.Unreadable || errorState == SdkEnvelopeMember.Unreadable
        return InboundResponse(key, hasResult ? result : nil, hasError ? error : nil, members.Version, malformed)
    }

    private func InspectEnvelopeMember(message JsonElement, name string, value JsonElement?, out property JsonElement) SdkEnvelopeMember {
        property = default(JsonElement)
        try {
            return LookupScannedMember(message, name, value, out property) ? SdkEnvelopeMember.Present : SdkEnvelopeMember.Missing
        } catch (ex Exception) {
            if !(ex is InvalidOperationException || ex is JsonException) { rethrow }
            return SdkEnvelopeMember.Unreadable
        }
    }

    private func IsTruthy(value JsonElement) bool {
        switch value.ValueKind {
            case JsonValueKind.False { return false }
            case JsonValueKind.Null { return false }
            case JsonValueKind.String { return !value.ValueEquals("") }
            case JsonValueKind.Number {
                // Only the significand matters for exact zero, regardless of exponent.
                for digit in value.GetRawText() {
                    if digit == 'e' || digit == 'E' { break }
                    if digit >= '1' && digit <= '9' { return true }
                }
                return false
            }
            default { return true }
        }
    }

    private func LookupScannedMember(message JsonElement, name string, value JsonElement?, out property JsonElement) bool {
        beforeEnvelopeLookup?.Invoke(message, name)
        property = value ?? default(JsonElement)
        return value != nil
    }

    private func ReceiveResponse(response InboundResponse, message JsonElement) {
        var call PendingSdkRequest
        lock gate {
            if !pending.TryGetValue(response.Key, out let current) || !current.Admitted { return }
            call = current
            let _ = pending.Remove(response.Key)
            if call.Handshake?.ObserveReply() == true {
                let _ = call.Completion.TrySetException(SdkHandshakeTimeoutException())
                return
            }
        }
        if !call.TimedOut || call.Settlement?.ApplyLate == true {
            call.Settle(() -> {
                if response.Malformed { throw GalaxyProtocolException("Invalid SDK RPC response.") }
                return ReadResponse(call.Token, message, response)
            })
        }
        call.FinishWire()
    }

    private func StartCallback(key string, id JsonElement, method string, payload JsonElement?) {
        var call SdkInboundCall
        lock gate {
            if closed != nil || callbacks.ContainsKey(key) { return }
            let context = if SdkCallbackRoutes.Scope(method) == SdkCallbackScope.ClientSession {
                initialization?.CaptureCallback(payload)
            } else { nil }
            call = SdkInboundCall(key, id, method, FinishCallback, context)
            callbacks.Add(key, call)
        }
        call.Start(resolveCallback, payload, TryClaimCallbackStart, scheduleCallback, timing)
    }

    private func TryClaimCallbackStart(call SdkInboundCall) bool {
        lock gate {
            // Only the worker claims invocation, after routing and before calling the handler without the lock.
            return callbacks.TryGetValue(call.Key, out let active) && Object.ReferenceEquals(call, active)
        }
    }

    private func FinishCallback(call SdkInboundCall, reply SdkCallbackReply) {
        lock gate {
            if callbacks.TryGetValue(call.Key, out let active) && Object.ReferenceEquals(call, active) {
                let _ = callbacks.Remove(call.Key)
                let _ = Enqueue(CallbackWrite(reply, call.Context))
            }
        }
    }

    private func CancelCallback(key string) {
        var call SdkInboundCall
        lock gate {
            if !callbacks.TryGetValue(key, out let active) { return }
            call = active
            let _ = callbacks.Remove(key)
            call.Abandon()
            let reply = SdkCallbackReply(call.Id, nil, SdkCallbackError(-32800, SdkErrorMessages.RequestCancelled()))
            let _ = Enqueue(CallbackWrite(reply, call.Context))
        }
        call.SignalCancellation()
    }

    private func ReadString(value JsonElement) string? {
        if value.ValueKind != JsonValueKind.String { return nil }
        try { return value.GetString() }
        catch (InvalidOperationException) { return nil }
    }

    private func HasVersion(message JsonElement, scannedVersion JsonElement?) bool ->
        LookupScannedMember(message, "jsonrpc", scannedVersion, out let version) &&
            version.ValueKind == JsonValueKind.String && version.ValueEquals("2.0")

    private func ReadResponse(token CancellationToken, message JsonElement, response InboundResponse) JsonElement {
        if HasVersion(message, response.Version) {
            if let failure = response.Error {
                if failure.ValueKind != JsonValueKind.Null {
                    if response.Result == nil && failure.ValueKind == JsonValueKind.Object {
                        let error = SdkRpcMembers.Scan(failure, SdkRpcObjectKind.Error, beforeMemberCompare)
                        if let code = error.Code {
                            if code.ValueKind == JsonValueKind.Number && code.TryGetInt32(out let number) {
                                if let text = error.Message {
                                    if let description = ReadString(text) {
                                        try { throw RpcErrors.FromResponse(number, description, error.Data, token) }
                                        catch (InvalidOperationException) { }
                                    }
                                }
                            }
                        }
                    }
                    throw GalaxyProtocolException("Invalid SDK RPC response.")
                }
            }
            if let value = response.Result { return value }
        }
        throw GalaxyProtocolException("Invalid SDK RPC response.")
    }
}

internal data class SdkRpcSettlement(Gate object, Apply Action[JsonElement?], OnAdmittedTimeout Action? = nil) {
    internal prop ApplyLate bool -> OnAdmittedTimeout != nil
}

internal class PendingSdkRequest {
    internal prop Id int64 { get; }
    internal prop Token CancellationToken { get; }
    internal let Completion TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var QueuedWrite LinkedListNode[SdkWireWrite]?
    internal var Admitted bool
    internal var CancelQueued bool
    internal var TimedOut bool
    internal let Handshake SdkConnectDeadline?
    internal let Escalation SdkStopEscalation?
    internal let Settlement SdkRpcSettlement?
    internal let WireSettled TaskCompletionSource[bool]?
    internal var HandshakeTimer ITimer?

    internal init(id int64, token CancellationToken, handshake SdkConnectDeadline? = nil, escalation SdkStopEscalation? = nil,
                  settlement SdkRpcSettlement? = nil, trackWireSettlement bool = false) {
        Id = id
        Token = token
        Handshake = handshake
        Escalation = escalation
        Settlement = settlement
        if trackWireSettlement { WireSettled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously) }
    }

    internal class SdkHandshakeTimeoutException : TimeoutException { }

    internal func FinishWire() {
        let _ = WireSettled?.TrySetResult(true)
    }

    internal func Settle(read Func[JsonElement]) {
        try {
            let reply = read.Invoke()
            Settlement?.Apply.Invoke(reply)
            if !TimedOut { let _ = Completion.TrySetResult(reply) }
        } catch (ex Exception) {
            if !TimedOut { Fail(ex) }
        }
    }

    internal func Fail(error Exception) {
        Settlement?.Apply.Invoke(nil)
        let _ = Completion.TrySetException(error)
    }
}

internal data class SdkRequestWrite(Call PendingSdkRequest, Request SdkOutboundRequest?)

internal enum SdkEnvelopeMember { Missing, Present, Unreadable }

internal enum SdkIncomingEnvelope {
    IgnoreEnvelope;
    InboundResponse(Key int64, Result JsonElement?, Error JsonElement?, Version JsonElement?, Malformed bool);
    InboundCallback(Key string, Id JsonElement, Method string, Parameters JsonElement?);
    InboundCancellation(Key string);
    InboundNotification(Method string, Parameters JsonElement?);
    InvalidInboundRequest
}

internal enum SdkWireWrite {
    RequestWrite(Work SdkRequestWrite);
    CallbackWrite(Reply SdkCallbackReply, Context SdkSessionInitialization.CallbackContext?);
    ParseErrorWrite;
    InvalidRequestWrite
}
