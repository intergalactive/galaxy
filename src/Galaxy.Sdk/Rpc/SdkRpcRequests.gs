package Galaxy.Sdk

import Galaxy.Base.Protocol
import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SdkRpcRequests {
    private let transport SdkJsonTransport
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
    private let dispatch Func[string, JsonElement?, CancellationToken, Task[JsonElement]?]?
    private let outgoing LinkedList[SdkWireWrite] = LinkedList[SdkWireWrite]()
    private var nextId int64
    private var started bool
    private var closed Exception?

    shared {
        private let parseError []uint8 = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"Parse error\"}}")
        private let invalidRequest []uint8 = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32600,\"message\":\"Invalid Request\"}}")
    }

    internal init(transport SdkJsonTransport, dispatch Func[string, JsonElement?, CancellationToken, Task[JsonElement]?]? = nil,
                  serializeRequest Func[SdkOutboundRequest, []uint8]? = nil,
                  serializeCallbackResult Func[SdkCallbackReply, []uint8]? = nil,
                  scheduleCallback Action[Func[Task]]? = nil,
                  logger ILogger? = nil,
                  beforeEnvelopeLookup Action[JsonElement, string]? = nil,
                  beforeMemberCompare Action[JsonProperty]? = nil) {
        this.transport = transport
        this.serializeRequest = serializeRequest
        this.serializeCallbackResult = serializeCallbackResult
        this.scheduleCallback = scheduleCallback
        this.beforeEnvelopeLookup = beforeEnvelopeLookup
        this.beforeMemberCompare = beforeMemberCompare
        timing = logger == nil ? nil : SdkDispatchTiming(logger)
        this.dispatch = dispatch
    }

    // The connection owner awaits this task and completes its pipes afterwards.
    internal async func RunAsync(cancellationToken CancellationToken = default(CancellationToken)) Task {
        lock gate {
            if started { throw InvalidOperationException("The SDK request engine has already started.") }
            started = true
        }
        using let stop = CancellationTokenSource()
        using let stopping = cancellationToken.Register(() -> {
            let _ = Close(stop, GalaxyProtocolException("The SDK connection was stopped."))
        })
        try {
            await RunLoops(stop).ConfigureAwait(false)
        } finally {
            ready.Dispose()
        }
    }

    private func RunLoops(stop CancellationTokenSource) Task -> Task.WhenAll(ReadLoopAsync(stop), WriteLoopAsync(stop))

    internal async func CallAsync(method string, parameters JsonElement?, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let ownedParameters = parameters?.Clone()
        let startedAt = timing == nil ? 0L : SdkDispatchTiming.Start()
        var call PendingSdkRequest
        lock gate {
            if let error = closed { throw error }
            if !started { throw InvalidOperationException("The SDK request engine is not running.") }
            if nextId == int64.MaxValue { throw InvalidOperationException("SDK request IDs exhausted.") }
            nextId += 1L
            let id = nextId
            call = PendingSdkRequest(id, token)
            pending.Add(id, call)
            call.QueuedWrite = Enqueue(RequestWrite(SdkRequestWrite(call, SdkOutboundRequest(id, method, ownedParameters))))
        }
        try {
            using let registration = token.Register(() -> ScheduleCancellation(call))
            return await call.Completion.Task.ConfigureAwait(false)
        } finally {
            timing?.Record(startedAt, false)
        }
    }

    private func Enqueue(work SdkWireWrite) LinkedListNode[SdkWireWrite] {
        let node = outgoing.AddLast(work)
        let _ = ready.Release()
        return node
    }

    private func ScheduleCancellation(call PendingSdkRequest) {
        lock gate {
            if !IsPending(call) || CancelBeforeAdmissionLocked(call) || call.CancelQueued { return }
            call.CancelQueued = true
            let _ = Enqueue(RequestWrite(SdkRequestWrite(call, nil)))
        }
    }

    private func ScheduleParseError() {
        lock gate {
            if closed == nil { let _ = Enqueue(ParseErrorWrite{}) }
        }
    }

    private func WasCancelledBeforeAdmission(call PendingSdkRequest) bool ->
        !call.Admitted && call.Token.IsCancellationRequested

    // Called with the gate held and only while this call owns its pending entry.
    private func CancelBeforeAdmissionLocked(call PendingSdkRequest) bool {
        if !WasCancelledBeforeAdmission(call) { return false }
        let _ = pending.Remove(call.Id)
        if let node = call.QueuedWrite {
            outgoing.Remove(node)
            call.QueuedWrite = nil
            // The writer may already have consumed the wake-up for this node.
            let _ = ready.Wait(0)
        }
        let _ = call.Completion.TrySetCanceled(call.Token)
        return true
    }

    private func IsPending(call PendingSdkRequest) bool ->
        pending.TryGetValue(call.Id, out let current) && Object.ReferenceEquals(call, current)

    private func FailRequest(call PendingSdkRequest, error Exception) {
        lock gate {
            if !IsPending(call) || CancelBeforeAdmissionLocked(call) { return }
            let _ = pending.Remove(call.Id)
        }
        let _ = call.Completion.TrySetException(error)
    }

    private func Close(stop CancellationTokenSource, error Exception) bool {
        var remaining List[PendingSdkRequest]
        var activeCallbacks List[SdkInboundCall]
        lock gate {
            if closed != nil { return false }
            closed = error
            remaining = List[PendingSdkRequest]()
            for call in pending.Values {
                call.QueuedWrite = nil
                if WasCancelledBeforeAdmission(call) { let _ = call.Completion.TrySetCanceled(call.Token) }
                else { remaining.Add(call) }
            }
            activeCallbacks = List[SdkInboundCall](callbacks.Values)
            for callback in activeCallbacks { callback.Abandon() }
            pending.Clear()
            callbacks.Clear()
            outgoing.Clear()
        }
        for call in remaining {
            let _ = call.Completion.TrySetException(error)
        }
        for callback in activeCallbacks { callback.SignalCancellation() }
        stop.Cancel()
        return true
    }

    private async func WriteLoopAsync(stop CancellationTokenSource) Task {
        try {
            await WriteFramesAsync(stop).ConfigureAwait(false)
        } catch (ex Exception) {
            if !Close(stop, ex) && (ex is IOException || ex is ObjectDisposedException || ex is OperationCanceledException) {
                return
            }
            rethrow
        }
    }

    private async func WriteFramesAsync(stop CancellationTokenSource) Task {
        for {
            await ready.WaitAsync(stop.Token).ConfigureAwait(false)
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
            switch work {
                case outbound is RequestWrite {
                    if !TryPrepareRequest(outbound.Work, out frame) { continue }
                    request = outbound.Work
                }
                case response is CallbackWrite {
                    if let prepared = PrepareReply(response.Reply, response.Method) { frame = prepared }
                    else { continue }
                }
                case _ is ParseErrorWrite { frame = transport.PrepareFrame(parseError) }
                case _ is InvalidRequestWrite { frame = transport.PrepareFrame(invalidRequest) }
                default { throw InvalidOperationException("Unknown SDK writer item.") }
            }
            // Claim a prepared write against close, without holding the gate during I/O.
            lock gate {
                if closed != nil { return }
                if let write = request {
                    let call = write.Call
                    if !IsPending(call) || CancelBeforeAdmissionLocked(call) { continue }
                    if write.Request != nil { call.Admitted = true }
                }
            }
            stop.Token.ThrowIfCancellationRequested()
            let flush = await transport.WriteFrameAsync(frame, stop.Token).ConfigureAwait(false)
            if flush.IsCompleted || flush.IsCanceled {
                let error = GalaxyProtocolException("The SDK request output closed.")
                if Close(stop, error) { throw error }
                return
            }
        }
    }

    private func TryPrepareRequest(work SdkRequestWrite, out frame ReadOnlyMemory[uint8]) bool {
        let call = work.Call
        frame = ReadOnlyMemory[uint8].Empty
        lock gate { if !IsPending(call) || CancelBeforeAdmissionLocked(call) { return false } }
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

    private func PrepareReply(reply SdkCallbackReply, method string) ReadOnlyMemory[uint8]? {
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
            return transport.PrepareFrame(JsonSerializer.SerializeToUtf8Bytes(SdkCallbackReply.Failure(reply.Id, method), info))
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
            let _ = Close(stop, GalaxyProtocolException("The SDK request input closed."))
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
            let key = recognizedRequest ? CallbackKey(id) : nil
            if recognizedRequest && key == nil { return InvalidInboundRequest{} }
            let method = rawMethod.GetString()!!
            if !HasVersion(message, members.Version) { return recognizedRequest ? InvalidInboundRequest{} : IgnoreEnvelope{} }
            let hasParams = LookupScannedMember(message, "params", members.Parameters, out let parameters)
            if method == "$/cancelRequest" {
                if !hasId && hasParams && parameters.ValueKind == JsonValueKind.Object {
                    let cancellation = SdkRpcMembers.Scan(parameters, SdkRpcObjectKind.Cancellation, beforeMemberCompare)
                    if LookupScannedMember(parameters, "id", cancellation.Id, out let target) {
                        if let targetKey = CallbackKey(target) { return InboundCancellation(targetKey) }
                    }
                }
                return IgnoreEnvelope{}
            }
            if let callbackKey = key {
                let payload JsonElement? = hasParams && parameters.ValueKind != JsonValueKind.Null ? parameters : nil
                return InboundCallback(callbackKey, id, method, payload)
            }
            return IgnoreEnvelope{}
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
            case JsonValueKind.String { return value.GetRawText().Length != 2 }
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
        }
        call.Settle(() -> {
            if response.Malformed { throw GalaxyProtocolException("Invalid SDK RPC response.") }
            return ReadResponse(call.Token, message, response)
        })
    }

    private func StartCallback(key string, id JsonElement, method string, payload JsonElement?) {
        var call SdkInboundCall
        lock gate {
            if closed != nil || callbacks.ContainsKey(key) { return }
            call = SdkInboundCall(key, id, method, FinishCallback)
            callbacks.Add(key, call)
        }
        call.Start(dispatch, payload, TryClaimCallbackStart, scheduleCallback, timing)
    }

    private func TryClaimCallbackStart(call SdkInboundCall) bool {
        lock gate {
            // The sole worker claims start here, before calling the application without the lock.
            return callbacks.TryGetValue(call.Key, out let active) && Object.ReferenceEquals(call, active)
        }
    }

    private func FinishCallback(call SdkInboundCall, reply SdkCallbackReply) {
        lock gate {
            if callbacks.TryGetValue(call.Key, out let active) && Object.ReferenceEquals(call, active) {
                let _ = callbacks.Remove(call.Key)
                let _ = Enqueue(CallbackWrite(reply, call.Method))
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
            let _ = Enqueue(CallbackWrite(SdkCallbackReply(call.Id, nil, SdkCallbackError(-32800, SdkErrorMessages.RequestCancelled())), call.Method))
        }
        call.SignalCancellation()
    }

    private func CallbackKey(id JsonElement) string? {
        if id.ValueKind != JsonValueKind.String && id.ValueKind != JsonValueKind.Number { return nil }
        let raw = id.GetRawText()
        if Encoding.UTF8.GetByteCount(raw) > Limits.MaxRawRequestIdBytes { return nil }
        if id.ValueKind == JsonValueKind.Number {
            return "n:" + (id.TryGetInt64(out let number) ? number.ToString(CultureInfo.InvariantCulture) : raw)
        }
        if let text = ReadString(id) { return "s:" + text }
        // Sanitize only the comparison key. The reply still carries the original token.
        let repaired = JsonSurrogateRepair.Repair(Encoding.UTF8.GetBytes(raw))
        using let document = JsonDocument.Parse(ReadOnlyMemory[uint8](repaired))
        return "s:" + document.RootElement.GetString()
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

internal class PendingSdkRequest {
    internal prop Id int64 { get; }
    internal prop Token CancellationToken { get; }
    internal let Completion TaskCompletionSource[JsonElement] = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var QueuedWrite LinkedListNode[SdkWireWrite]?
    internal var Admitted bool
    internal var CancelQueued bool

    internal init(id int64, token CancellationToken) {
        Id = id
        Token = token
    }

    internal func Settle(read Func[JsonElement]) {
        try { let _ = Completion.TrySetResult(read.Invoke()) }
        catch (ex Exception) { let _ = Completion.TrySetException(ex) }
    }
}

internal data class SdkRequestWrite(Call PendingSdkRequest, Request SdkOutboundRequest?)

internal enum SdkEnvelopeMember { Missing, Present, Unreadable }

internal enum SdkIncomingEnvelope {
    IgnoreEnvelope;
    InboundResponse(Key int64, Result JsonElement?, Error JsonElement?, Version JsonElement?, Malformed bool);
    InboundCallback(Key string, Id JsonElement, Method string, Parameters JsonElement?);
    InboundCancellation(Key string);
    InvalidInboundRequest
}

internal enum SdkWireWrite {
    RequestWrite(Work SdkRequestWrite);
    CallbackWrite(Reply SdkCallbackReply, Method string);
    ParseErrorWrite;
    InvalidRequestWrite
}
