package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading.Tasks

internal data class PendingRequestKind(Name string, RequestedEvent string, CompletedEvent string,
                                       AnswerMethod string, PrepareAnswer Func[JsonElement, JsonElement?],
                                       CancelledPayload Func[Guid, JsonElement]? = nil)
internal data class PendingRequestResponder(ConnectionId uint32, ResponderId string? = nil)
internal data class PendingRequestEvent(Type string, Data JsonElement)
internal data class PendingRequestPlan(RequestId Guid, Event PendingRequestEvent)
internal data class PendingRequestOpening(Plan PendingRequestPlan?, Response Task[PendingRequestCompletion])
internal data class PendingRequestCompletion(Answer JsonElement?, CancellationReason string?, Event PendingRequestEvent?)
internal data class PendingRequestInfo(RequestId Guid, ToolCallId string?, Payload JsonElement, HasDirectResponder bool)

internal enum PendingRequestAnswer { Accepted, NotPending, Invalid }

internal sealed class PendingRequestStore : IAsyncDisposable {
    private class KindState(Kind PendingRequestKind) {
        internal let Entries Dictionary[Guid, LinkedListNode[Entry]] = Dictionary[Guid, LinkedListNode[Entry]]()
        internal let Order LinkedList[Entry] = LinkedList[Entry]()
    }

    private class Entry(Info PendingRequestInfo, Responder PendingRequestResponder?, OwnerSessionId string?,
                        CompletedEvent PendingRequestEvent, ActivityLease IDisposable?) {
        internal let Response TaskCompletionSource[PendingRequestCompletion] =
            TaskCompletionSource[PendingRequestCompletion](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Published bool
    }

    private let gate object = Object()
    private let kinds Dictionary[string, KindState] = Dictionary[string, KindState](StringComparer.Ordinal)
    private let answerMethods Dictionary[string, KindState] = Dictionary[string, KindState](StringComparer.Ordinal)
    private var disposed bool
    internal var Activity SessionActivity? = nil
    internal var AbortInProgress Func[bool]? = nil

    internal init() {
        RegisterKind(ExternalToolPendingRequest.Kind)
        RegisterKind(ViewPermission.Kind)
    }

    internal func RegisterKind(kind PendingRequestKind) {
        lock gate {
            ObjectDisposedException.ThrowIf(disposed, this)
            if kinds.ContainsKey(kind.Name) || answerMethods.ContainsKey(kind.AnswerMethod) {
                throw ArgumentException("A pending request kind or its answer method is already registered.", nameof(kind))
            }

            let state = KindState(kind)
            kinds.Add(kind.Name, state)
            answerMethods.Add(kind.AnswerMethod, state)
        }
    }

    internal prop HasPending bool {
        get {
            lock gate {
                for state in kinds.Values { if state.Entries.Count != 0 { return true } }
                return false
            }
        }
    }

    internal func TryClaimPublication(kind string, requestId Guid) bool {
        lock gate {
            if !kinds[kind].Entries.TryGetValue(requestId, out let entry) || entry.Value.Published { return false }
            entry.Value.Published = true
            return true
        }
    }

    internal func Open(kind string, toolCallId string?, payload JsonElement, hasDirectResponder bool = false,
                       responder PendingRequestResponder? = nil, ownerSessionId string? = nil) PendingRequestOpening {
        if hasDirectResponder && responder == nil {
            throw ArgumentException("A direct responder needs an identity.", nameof(responder))
        }
        let id = Guid.NewGuid()
        let fields = BuildRequestData(payload, id, toolCallId)
        lock gate {
            ObjectDisposedException.ThrowIf(disposed, this)
            let state = kinds[kind]
            if AbortInProgress?.Invoke() == true {
                return PendingRequestOpening(nil, Task.FromResult(
                    PendingRequestCompletion(nil, InterfaceStrings.Format(StringKeys.S05_033), nil)))
            }
            let plan = PendingRequestPlan(id, PendingRequestEvent(state.Kind.RequestedEvent, fields))
            let completion = PendingRequestEvent(state.Kind.CompletedEvent,
                state.Kind.CancelledPayload?.Invoke(id) ?? JsonElement.Parse("{\"requestId\":\"$id\"}"))
            let entry = Entry(PendingRequestInfo(id, toolCallId, fields, hasDirectResponder), responder, ownerSessionId,
                completion,
                if ownerSessionId == nil { Activity?.Enter(Galaxy.Contracts.SessionMetadataActivityResultState.Client) } else { nil })
            let node = LinkedListNode[Entry](entry)
            state.Entries.Add(id, node)
            state.Order.AddLast(node)
            return PendingRequestOpening(plan, entry.Response.Task)
        }
    }

    private func BuildRequestData(payload JsonElement, id Guid, toolCallId string?) JsonElement {
        if payload.ValueKind != JsonValueKind.Object {
            throw ArgumentException("A request payload must be an object.", nameof(payload))
        }
        using let output = MemoryStream()
        {
            using let writer = Utf8JsonWriter(output)
            writer.WriteStartObject()
            writer.WriteString("requestId", id)
            if toolCallId != nil { writer.WriteString("toolCallId", toolCallId) }
        }
        let input = Encoding.UTF8.GetBytes(payload.GetRawText())
        var reader = Utf8JsonReader(input, JsonReaderOptions{MaxDepth: EventCoreLimits.RecordNesting})
        let _ = reader.Read()
        while reader.Read() && reader.TokenType == JsonTokenType.PropertyName {
            let start = int32(reader.TokenStartIndex)
            var reserved = false
            try {
                reserved = reader.ValueTextEquals("requestId") || reader.ValueTextEquals("toolCallId")
            } catch (InvalidOperationException) {
                // An undecodable name cannot match a reserved member.
            }
            let _ = reader.Read()
            reader.Skip()
            if !reserved {
                output.WriteByte(uint8(','))
                output.Write(input, start, int32(reader.BytesConsumed) - start)
            }
        }
        output.WriteByte(uint8('}'))
        return JsonElement.Parse(output.ToArray(), JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    internal func FindResponder(kind string, requestId Guid) PendingRequestResponder? {
        lock gate {
            return if kinds[kind].Entries.TryGetValue(requestId, out let entry) { entry.Value.Responder } else { nil }
        }
    }

    internal func ListPending(kind string) IReadOnlyList[PendingRequestInfo] {
        lock gate {
            let snapshot = List[PendingRequestInfo]()
            for entry in kinds[kind].Order { snapshot.Add(entry.Info) }
            return snapshot.AsReadOnly()
        }
    }

    internal func TryAnswer(answerMethod string, id Guid, answer JsonElement) PendingRequestAnswer {
        var state KindState
        lock gate {
            if !answerMethods.TryGetValue(answerMethod, out let found) || !found.Entries.ContainsKey(id) {
                return PendingRequestAnswer.NotPending
            }
            state = found
        }
        // A kind's validation and normalization never run under the store monitor.
        let snapshot = state.Kind.PrepareAnswer(answer)?.Clone()
        var entry Entry
        lock gate {
            if !state.Entries.TryGetValue(id, out let node) { return PendingRequestAnswer.NotPending }
            if snapshot == nil { return PendingRequestAnswer.Invalid }
            entry = RemoveLocked(state, node)
        }
        Complete(entry, snapshot, nil)
        return PendingRequestAnswer.Accepted
    }

    internal async func CancelAsync(kind string, id Guid, reason string) Task[bool] {
        var entry Entry
        lock gate {
            if !kinds.TryGetValue(kind, out let state) || !state.Entries.TryGetValue(id, out let node) { return false }
            entry = RemoveLocked(state, node)
        }
        await QueueCancellation(entry, reason).ConfigureAwait(false)
        return true
    }

    internal func CancelResponderAsync(responder PendingRequestResponder, reason string) Task[int32] ->
        CancelMatching(entry -> if let attached = entry.Responder {
            attached.ConnectionId == responder.ConnectionId &&
                String.Equals(attached.ResponderId, responder.ResponderId, StringComparison.Ordinal)
        } else { false }, reason)

    internal func CancelConnectionAsync(connectionId uint32, reason string) Task[int32] ->
        CancelMatching(entry -> entry.Responder?.ConnectionId == connectionId, reason)

    internal func RejectDetachedToolsAsync(connectionId uint32) Task[int32] {
        let removed = List[Entry]()
        lock gate {
            RemoveMatchingLocked(kinds[ExternalToolPendingRequest.Kind.Name],
                entry -> entry.Responder?.ConnectionId == connectionId, removed)
            RemoveMatchingLocked(kinds[ViewPermission.Kind.Name],
                entry -> entry.Responder?.ConnectionId == connectionId, removed)
        }
        return CompleteCancelled(removed, ExternalToolPendingRequest.OwnerGoneReason)
    }

    // The caller supplies descendant identities; the store does not own the session tree.
    internal func CancelDescendantAsync(ownerSessionId string, reason string) Task[int32] ->
        CancelMatching(entry -> entry.OwnerSessionId == ownerSessionId, reason)

    internal func DrainForAbortAsync(kind string) Task[int32] -> DrainAsync(kind, InterfaceStrings.Format(StringKeys.S05_033))

    // Remove every registered kind before cancellation callbacks can race to answer them.
    internal func ClaimAbort() Func[Func[PendingRequestEvent, Task], Task] {
        let removed = List[Entry]()
        lock gate {
            for state in kinds.Values { RemoveMatchingLocked(state, _ -> true, removed) }
        }
        return publish -> CompleteAbortAsync(removed, publish)
    }

    private async func CompleteAbortAsync(removed List[Entry], publish Func[PendingRequestEvent, Task]) Task {
        let reason = InterfaceStrings.Format(StringKeys.S05_033)
        try {
            for entry in removed {
                if entry.Published { await publish(entry.CompletedEvent).ConfigureAwait(false) }
            }
        } finally {
            let _ = await CompleteCancelled(removed, reason).ConfigureAwait(false)
        }
    }

    internal func DrainAsync(kind string, reason string) Task[int32] {
        let removed = List[Entry]()
        lock gate {
            RemoveMatchingLocked(kinds[kind], _ -> true, removed)
        }
        return CompleteCancelled(removed, reason)
    }

    private func CancelMatching(matches Func[Entry, bool], reason string) Task[int32] {
        let removed = List[Entry]()
        lock gate {
            for state in kinds.Values { RemoveMatchingLocked(state, matches, removed) }
        }
        return CompleteCancelled(removed, reason)
    }

    private func RemoveMatchingLocked(state KindState, matches Func[Entry, bool], removed List[Entry]) {
        var node = state.Order.First
        while node != nil {
            let next = node.Next
            if matches(node.Value) { removed.Add(RemoveLocked(state, node)) }
            node = next
        }
    }

    private func RemoveLocked(state KindState, node LinkedListNode[Entry]) Entry {
        let entry = node.Value
        let _ = state.Entries.Remove(entry.Info.RequestId)
        state.Order.Remove(node)
        entry.ActivityLease?.Dispose()
        return entry
    }

    private func Complete(entry Entry, answer JsonElement?, reason string?) {
        entry.Response.SetResult(PendingRequestCompletion(answer, reason, entry.CompletedEvent))
    }

    private func QueueCancellation(entry Entry, reason string) Task ->
        Task.Run(() -> Complete(entry, nil, reason))

    private async func CompleteCancelled(removed List[Entry], reason string) Task[int32] {
        let notifications = [removed.Count]Task
        for i in 0 ... removed.Count { notifications[i] = QueueCancellation(removed[i], reason) }
        await Task.WhenAll(notifications).ConfigureAwait(false)
        return removed.Count
    }

    internal func SealForClose() Func[Task] {
        let removed = List[Entry]()
        lock gate {
            if !disposed {
                disposed = true
                for state in kinds.Values { RemoveMatchingLocked(state, _ -> true, removed) }
            }
        }
        return () -> CompleteCancelled(removed, "Session closed")
    }

    public func DisposeAsync() ValueTask -> ValueTask(SealForClose().Invoke())
}

internal shared class ExternalToolPendingRequest {
    internal const OwnerGoneReason string = "Session attachment closed"
    private let route HostRequestRoute = HostRequestRouting.Get(HostRequestKind.ExternalTool)
    private let emptyAnswer JsonElement = JsonElement.Parse("{\"result\":\"\"}")
    internal let Kind PendingRequestKind =
        PendingRequestKind("external_tool", route.EventName, "external_tool.completed", route.Settlement, PrepareAnswer)

    private func PrepareAnswer(answer JsonElement) JsonElement? {
        if answer.ValueKind != JsonValueKind.Object { return nil }
        let result = FindMember(answer, "result")
        let error = FindMember(answer, "error")
        if let message = error {
            return if result == nil && message.ValueKind == JsonValueKind.String &&
                message.GetRawText().Length > 2 { answer } else { nil }
        }
        if let value = result {
            if value.ValueKind == JsonValueKind.Null { return emptyAnswer }
            if value.ValueKind == JsonValueKind.String ||
                (value.ValueKind == JsonValueKind.Object && FindMember(value, "textResultForLlm")?.ValueKind == JsonValueKind.String) {
                return answer
            }
        }
        return nil
    }

    private func FindMember(value JsonElement, name string) JsonElement? {
        try {
            return if value.TryGetProperty(name, out let member) { member } else { nil }
        } catch (InvalidOperationException) {
            // Skip undecodable names, while keeping the last matching member.
            var found JsonElement? = nil
            for property in value.EnumerateObject() {
                try {
                    if property.NameEquals(name) { found = property.Value }
                } catch (InvalidOperationException) { }
            }
            return found
        }
    }
}
