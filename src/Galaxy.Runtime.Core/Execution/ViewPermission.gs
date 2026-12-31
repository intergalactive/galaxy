package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import System
import System.Buffers
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal shared class ViewPermission {
    private let route HostRequestRoute = HostRequestRouting.Get(HostRequestKind.Permission)
    internal let Kind PendingRequestKind = PendingRequestKind("permission", route.EventName, "permission.completed",
        route.Settlement, PrepareAnswer, (id Guid) -> Completion(id, "cancelled"))
    private let accepted JsonElement = JsonElement.Parse("{\"success\":true}")
    private let ignored JsonElement = JsonElement.Parse("{\"success\":false}")

    internal func Register(registry NativeHandlerRegistry) {
        registry.RegisterSessionWithConnection(Kind.AnswerMethod, AnswerAsync)
        registry.RegisterSessionWithConnection("session.permissions.pendingRequests", PendingAsync)
    }

    internal async func AskAsync(live LiveSession, request ViewReadPermission, agentId string?, token CancellationToken)
        Task[bool] {
        token.ThrowIfCancellationRequested()
        using let owner = LockOwnerScope.ResetForIndependentWork()
        let (allowed, opening) = Open(live, request, agentId)
        if allowed { return true }
        guard let plan = opening?.Plan else { return false }
        let handling = RequestAsync(live, plan, opening!!, token)
        return await handling.ConfigureAwait(false)
    }

    private func Open(live LiveSession, request ViewReadPermission, agentId string?) (bool, PendingRequestOpening?) {
        let session = live.Scope
        lock session.Engine.SessionGate {
            if !session.Engine.IsSessionLiveLocked(session) || !object.ReferenceEquals(session.Route, live) { return (false, nil) }
            if live.Permissions.Effective == InitialPermissionMode.AllowAll { return (true, nil) }
            for connection in session.Attachments.Snapshot() {
                if Eligible(connection, session) {
                    return (false, live.PendingRequests.Store.Open(Kind.Name, request.ToolCallId, Payload(request, agentId),
                        hasDirectResponder: true, responder: PendingRequestResponder(connection.ConnectionId)))
                }
            }
        }
        return (false, nil)
    }

    private async func RequestAsync(live LiveSession, plan PendingRequestPlan, opening PendingRequestOpening,
                                    token CancellationToken) Task[bool] {
        try {
            let publication = live.PublishPendingRequestAsync(Kind.Name, plan, token)
            let _ = await publication.ConfigureAwait(false)
        } catch (EventEmissionException) { return false }
        let completion = WaitAsync(live, plan.RequestId, opening, token)
        let result = await completion.ConfigureAwait(false)
        let decision = Decision(result.Answer)
        if result.CancellationReason != InterfaceStrings.Format(StringKeys.S05_033) {
            let status = switch decision {
                case "approve-once": "approved"
                case "reject": "denied-interactively-by-user"
                case "user-not-available": "denied-no-approval-rule-and-could-not-request-from-user"
                default: "cancelled"
            }
            let publication = PublishCompletionAsync(live, plan.RequestId, status)
            await publication.ConfigureAwait(false)
        }
        return decision == "approve-once"
    }

    private async func WaitAsync(live LiveSession, id Guid, opening PendingRequestOpening, token CancellationToken)
        Task[PendingRequestCompletion] {
        try {
            let reply = opening.Response.WaitAsync(token)
            return await reply.ConfigureAwait(false)
        } catch (OperationCanceledException) {
            let cancellation = CancelAsync(live, id)
            await cancellation.ConfigureAwait(false)
            rethrow
        }
    }

    private async func CancelAsync(live LiveSession, id Guid) Task {
        let cancellation = live.PendingRequests.Store.CancelAsync(Kind.Name, id, "Tool execution cancelled")
        if await cancellation.ConfigureAwait(false) {
            let publication = PublishCompletionAsync(live, id, "cancelled")
            await publication.ConfigureAwait(false)
        }
    }

    private async func PublishCompletionAsync(live LiveSession, id Guid, result string) Task {
        try {
            let publication = live.Events.TryEmitAsync(live.Key.Id,
                EventEmission(Kind.CompletedEvent, Completion(id, result)), CancellationToken.None)
            let _ = await publication.ConfigureAwait(false)
        } catch (EventEmissionException) { }
    }

    private func Completion(id Guid, result string) JsonElement {
        let details = if result == "cancelled" { ",\"reason\":\"Tool execution cancelled\"" }
            else if result == "denied-interactively-by-user" { ",\"forceReject\":false" } else { "" }
        return JsonElement.Parse("{\"requestId\":\"$id\",\"result\":{\"kind\":\"$result\"$details}}",
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    private func Payload(request ViewReadPermission, agentId string?) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        {
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            writer.WriteStartObject("permissionRequest")
            writer.WriteString("kind", request.Kind)
            writer.WriteString("path", request.Path)
            writer.WriteString("intention", request.Intention)
            writer.WriteString("toolCallId", request.ToolCallId)
            writer.WriteEndObject()
            if agentId != nil { writer.WriteString("agentId", agentId) }
            writer.WriteEndObject()
        }
        return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    private func AnswerAsync(connection ConnectionScope, session SessionScope, args JsonElement, token CancellationToken)
        Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        if !args.TryGetProperty("requestId", out let value) || value.ValueKind != JsonValueKind.String {
            throw SessionCreate.Invalid("requestId must be a string.")
        }
        if !Guid.TryParse(SessionId.ReadString(value), out let id) { return Task.FromResult(ignored) }
        var result PendingRequestAnswer
        lock session.Engine.SessionGate {
            if !Eligible(connection, session) { return Task.FromResult(ignored) }
            result = session.PendingRequests.TryAnswer(Kind.AnswerMethod, id, args)
        }
        if result == PendingRequestAnswer.Invalid { throw SessionCreate.Invalid("Expected a one-time read permission decision.") }
        return Task.FromResult(if result == PendingRequestAnswer.Accepted { accepted } else { ignored })
    }

    private func PendingAsync(connection ConnectionScope, session SessionScope, _ JsonElement, token CancellationToken)
        Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let buffer = ArrayBufferWriter[uint8]()
        {
            using let writer = Utf8JsonWriter(buffer)
            writer.WriteStartObject()
            writer.WriteStartArray("items")
            lock session.Engine.SessionGate {
                if Eligible(connection, session) {
                    for pending in session.PendingRequests.ListPending(Kind.Name) {
                        writer.WriteStartObject()
                        writer.WriteString("requestId", pending.RequestId)
                        writer.WritePropertyName("request")
                        pending.Payload.GetProperty("permissionRequest").WriteTo(writer)
                        writer.WriteEndObject()
                    }
                }
            }
            writer.WriteEndArray()
            writer.WriteEndObject()
        }
        return Task.FromResult(JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting}))
    }

    private func Eligible(connection ConnectionScope, session SessionScope) bool {
        let attachment = connection.FindAttachmentLocked(session)
        return !connection.IsExtension && attachment != nil && !attachment.Borrowed &&
            !attachment.IsProvisional && attachment.CallbackFlags.Contains("requestPermission")
    }

    private func PrepareAnswer(value JsonElement) JsonElement? ->
        if Decision(value) is ("approve-once" or "reject" or "user-not-available") { value } else { nil }

    private func Decision(value JsonElement?) string? ->
        if value is JsonElement payload && payload.ValueKind == JsonValueKind.Object &&
           payload.TryGetProperty("result", out let result) && result.ValueKind == JsonValueKind.Object &&
           result.TryGetProperty("kind", out let tag) && tag.ValueKind == JsonValueKind.String {
            SessionId.ReadString(tag)
        } else { nil }
}
