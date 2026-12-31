package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class SessionHostEffectRequest(SessionId string, Effect string, Params JsonElement,
                                            CallerExtensionId string? = nil, RecordedEvent RecordedSessionEvent? = nil)

internal data class ExternalToolStartResult(Error string, Dispatched bool)

// A nil owner with Broadcast set routes a direct owner's request to every subscriber.
internal data class ExternalToolEventRoute(Owner SessionAttachment?, Broadcast bool)

internal interface ISessionEventDelivery {
    // Runtime-owned writer hand-off only; runs under the session routing gate.
    func Handoff(session SessionScope);
}

public open class SessionHost {
    internal init() {}

    internal open prop OwnsNativeCallbackRuntime bool -> false
    internal open prop LaunchDirectoryGrants IReadOnlyList[string] -> Array.Empty[string]()
    internal open prop BoundsEventDelivery bool -> true
    internal open func PrepareSessionRoute(session SessionScope) {}
    internal open func ValidateCreateHandoff(connection ConnectionScope, options JsonElement) {}
    internal open func SessionCreated(session SessionScope) {}
    internal open func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                     operation SessionConstructionOperation, token CancellationToken) SessionScope ->
        throw FallThrough()
    internal open func ResumeLiveSession(connection ConnectionScope, session SessionScope, options JsonElement,
                                         token CancellationToken) SessionScope -> session
    internal open func AllowsResumePermissionMode(session SessionScope, mode InitialPermissionMode) bool ->
        mode == InitialPermissionMode.Manual
    internal open func ShutdownSessionAsync(session SessionScope, token CancellationToken) Task ->
        session.ReleaseHostResourceAsync(SessionShutdownKind.ServerShutdown, token)
    internal open func DetachSessionAsync(session SessionScope, token CancellationToken) Task ->
        session.ReleaseHostResourceAsync(SessionShutdownKind.LastOwnerDetached, token)
    internal open func DestroySessionAsync(session SessionScope, token CancellationToken) Task ->
        session.ReleaseHostResourceAsync(SessionShutdownKind.Destroy, token)
    internal open func TimeOutSessionAsync(session SessionScope, token CancellationToken) Task ->
        session.ReleaseHostResourceAsync(SessionShutdownKind.TimedOut, token)
    internal open func CleanupSessionAsync(session SessionScope) Task -> Task.CompletedTask
    internal open func CleanupLargeOutputAsync(session SessionScope) Task {
        guard let route = session.Route else { return Task.CompletedTask }
        return route.LargeOutput.CleanupAsync()
    }
    internal open func FinalizeSessionCloseAsync(session SessionScope) Task -> Task.CompletedTask
    internal open func DisposeSessionStageAsync(session SessionScope, stage SessionDisposalStage) Task -> Task.CompletedTask
    internal open func ResolveDetachedPromptsAsync(attachment SessionAttachment) Task -> Task.CompletedTask
    internal open func AuthorizeRuntimeShutdownAsync(connection ConnectionScope, token CancellationToken) Task -> Task.CompletedTask
    internal open func PrepareServerShutdownAsync(engine EngineScope, token CancellationToken) Task -> Task.CompletedTask
    internal open func ShutdownServerAsync(engine EngineScope, token CancellationToken) Task -> Task.CompletedTask
    internal open func FinalizeServerShutdownAsync(engine EngineScope) Task -> Task.CompletedTask
    internal open func ConnectionClosed(connection ConnectionScope) {}
    internal open func SessionOrphaned(session SessionScope) {}
    internal open func TryScheduleSignal(session SessionScope, request SessionHostEffectRequest) bool -> false
    internal open func HasExitPlanModeCallback(session SessionScope) bool -> false
    internal open func HasSystemNotifications(session SessionScope) bool -> false
    internal open func EnableExitPlanModeCallback(session SessionScope) {}
    internal open func TryForwardSessionEvent(session SessionScope, delivery ISessionEventDelivery) bool -> false
    // Dispatch only; any asynchronous callback settlement belongs to its request owner.
    internal open func DispatchRecordedEventCallbacks(session SessionScope, record RecordedSessionEvent,
                                                       envelope SessionEventEnvelope) {}
    internal open func FindExternalToolEventRoute(session SessionScope, envelope SessionEventEnvelope) ExternalToolEventRoute? {
        guard let text = EventEmissionFields.Text(envelope.Data, "requestId") else { return nil }
        if !Guid.TryParse(text, out let requestId) { return nil }
        guard let responder = session.PendingRequests.FindResponder(ExternalToolPendingRequest.Kind.Name, requestId) else {
            return nil
        }
        if responder.ConnectionId == 0U { return ExternalToolEventRoute(nil, true) }
        lock session.Engine.SessionGate {
            for connection in session.Attachments.Snapshot() {
                if connection.ConnectionId == responder.ConnectionId && connection.ExternalToolOwnerId == responder.ResponderId {
                    let attachment = connection.FindAttachmentLocked(session)
                    return if attachment == nil { nil } else { ExternalToolEventRoute(attachment, false) }
                }
            }
        }
        return nil
    }

    // Nil runs the external round trip; a host that settles the call itself returns its result.
    internal open func DispatchExternalToolAtCallStart(claim ExternalToolClaim, call ToolCall) ExternalToolStartResult? -> nil

    internal open func InvokeAsync(session SessionScope, request SessionHostEffectRequest,
                                   token CancellationToken) Task[CallbackReply] {
        if token.IsCancellationRequested { return Task.FromCanceled[CallbackReply](token) }
        return Task.FromException[CallbackReply](FallThrough())
    }

    internal async func SendRequestAsync(target SessionAttachment, method string, args JsonElement,
                                         token CancellationToken) Task[CallbackReply] {
        let (_, pending) = QueueRequest(target, method, args, token)
        return await AwaitRequestAsync(pending).ConfigureAwait(false)
    }

    internal func QueueRequest(target SessionAttachment, method string, args JsonElement,
                               token CancellationToken) (bool, Task[CallbackReply]) ->
        target.Session.Engine.Requests.QueueCallback(target.Connection, method, args, target.Session.PublicId, token, target)

    internal async func AwaitRequestAsync(pending Task[CallbackReply]) Task[CallbackReply] {
        let reply = await pending.ConfigureAwait(false)
        if reply is CallbackClosed { throw OutboundCallback.ClosedError() }
        return reply
    }

    internal func BroadcastRequestAsync(session SessionScope, kind HostRequestKind, args JsonElement,
                                        token CancellationToken) Task[CallbackReply] {
        let route = HostRequestRouting.Get(kind)
        if token.IsCancellationRequested { return Task.FromCanceled[CallbackReply](token) }
        return BroadcastAsync(session, route, args, token)
    }

    internal open func BroadcastAsync(session SessionScope, route HostRequestRoute, args JsonElement,
                                     token CancellationToken) Task[CallbackReply] {
        // The pending-request owner will publish and settle this event via its handlePending RPC.
        return Task.FromException[CallbackReply](FallThrough())
    }

    internal func SendPromptAsync(target SessionAttachment, kind HostRequestKind, args JsonElement,
                                  token CancellationToken) Task[CallbackReply] {
        let callback = HostRequestRouting.Get(kind).OptedInCallback
        if callback == nil {
            throw ArgumentException("Expected a request kind with a direct callback.", nameof(kind))
        }
        return SendRequestAsync(target, callback, args, token)
    }

    internal func TryPublishHostEvent(process ProcessScope, event HostEvent) bool {
        if let session = event.Session {
            return object.ReferenceEquals(session.Engine.Process, process) && session.HostEvents.TryEnqueue(event)
        }
        return process.HostEvents.TryPublish(event)
    }

    shared {
        internal func FallThrough() StructuredRequestException ->
            StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.MethodNotFound,
                InterfaceStrings.Format("S02-022"), nil))
    }
}
