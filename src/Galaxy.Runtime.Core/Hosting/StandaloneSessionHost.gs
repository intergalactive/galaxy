package Galaxy.Runtime.Core.Hosting

import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class StandaloneSessionHost : SessionHost, IHostProtocolEngine {
    shared {
        private let capabilityKey ScopeKey[CapabilityConnections] = ScopeKey[CapabilityConnections]("Host capabilities")
        private let shellPromptsKey ScopeKey[ShellPrompts] = ScopeKey[ShellPrompts]()

        private func IsCapabilityAttachmentLiveLocked(target SessionAttachment) bool ->
            target.Connection.CanRouteHostCapabilityLocked && target.IsAttached
    }

    private let routes SessionHostEffectRouting

    internal init(routes SessionHostEffectRouting? = nil) {
        this.routes = routes ?? SessionHostEffectRouting.Standalone
    }

    public prop FeatureId string -> "standalone"
    public func CreateSessionHost() SessionHost -> this

    internal override func CreateSession(connection ConnectionScope, settings SessionCreatePlan,
                                         operation SessionConstructionOperation, token CancellationToken) SessionScope ->
        SessionCreate.Construct(connection, settings, operation, token)

    internal override func PrepareSessionRoute(session SessionScope) {
        // The per-engine pump already drains both P02.09 queues. Register its push handoff, not another worker.
        try {
            let _ = session.HostEvents.Register(BoundsEventDelivery)
        } catch (ObjectDisposedException) {
            if !session.CallerCancellation.IsCancellationRequested && !session.Tasks.IsShuttingDown { rethrow }
        }
    }

    internal override func ResumeLiveSession(connection ConnectionScope, session SessionScope, options JsonElement,
                                             token CancellationToken) SessionScope {
        token.ThrowIfCancellationRequested()
        let _ = session.HostEvents.RegisterForResume(BoundsEventDelivery)
        return session
    }

    internal override func TryForwardSessionEvent(session SessionScope, delivery ISessionEventDelivery) bool {
        let engine = session.Engine
        lock engine.SessionGate {
            if !CanForwardLocked(session) { return false }
        }
        return engine.HostEvents.TryPost(() -> {
            lock engine.SessionGate {
                if CanForwardLocked(session) { delivery.Handoff(session) }
            }
        })
    }

    private func CanForwardLocked(session SessionScope) bool ->
        !session.CallerCancellation.IsCancellationRequested && session.Engine.IsSessionLiveLocked(session)

    internal override async func InvokeAsync(session SessionScope, request SessionHostEffectRequest,
                                             token CancellationToken) Task[CallbackReply] {
        token.ThrowIfCancellationRequested()
        if request.SessionId != session.PublicId {
            throw ArgumentException("Effect session id does not match its owner.", nameof(request))
        }
        switch routes.Find(request.Effect) {
            case route is ForwardEffect {
                if route.ShellPrompt != ShellPromptPhase.None {
                    return await AwaitRequestAsync(QueueShellPrompt(session, route, request.Params, token)).ConfigureAwait(false)
                }
                let target = FindCapability(session, route.Capability) ?? throw FallThrough()
                return await SendRequestAsync(target, route.Method, request.Params, token).ConfigureAwait(false)
            }
            case route is NativeEffect {
                return await route.InvokeAsync(session, request, token).ConfigureAwait(false)
            }
            case _ { throw FallThrough() }
        }
    }

    private func QueueShellPrompt(session SessionScope, route ForwardEffect, args JsonElement,
                                  token CancellationToken) Task[CallbackReply] {
        if args.ValueKind != JsonValueKind.Object || !args.TryGetProperty("requestId", out let value) ||
            value.ValueKind != JsonValueKind.String || String.IsNullOrEmpty(value.GetString()) {
            throw ArgumentException("Shell authentication requires a request id.", nameof(args))
        }
        let id = value.GetString()!!
        let slot = session.Route!!.PendingRequests.Slots.Get(shellPromptsKey)
        if route.ShellPrompt == ShellPromptPhase.Dismissal {
            if !slot.TryGet(out let bindings) { throw OutboundCallback.ClosedError() }
            lock bindings.Gate {
                let target = bindings.TakeLocked(id) ?? throw OutboundCallback.ClosedError()
                let (_, pending) = QueueRequest(target, route.Method, args, token)
                return pending
            }
        }

        let selected = FindCapability(session, route.Capability) ?? throw FallThrough()
        let prompts = slot.HasValue ? slot.Value : slot.GetOrSet(ShellPrompts())
        // The attachment object is the generation checked at writer hand-off. Publish it
        // before issue, and don't let dismissal overtake the synchronous enqueue.
        lock prompts.Gate {
            if !prompts.Pending.TryAdd(id, WeakReference[SessionAttachment](selected)) {
                throw InvalidOperationException("The shell authentication request id is already pending.")
            }
            var queued = false
            try {
                let (accepted, pending) = QueueRequest(selected, route.Method, args, token)
                queued = accepted
                return pending
            } finally {
                if !queued { let _ = prompts.Pending.Remove(id) }
            }
        }
    }

    internal func ForgetShellPrompt(session SessionScope, requestId string) {
        let service = session.Route!!.PendingRequests.Slots.Lookup(shellPromptsKey)
        if !service.IsCompiledOut {
            let prompts = service.Provider
            lock prompts.Gate { let _ = prompts.Pending.Remove(requestId) }
        }
    }

    internal func DeclareCapability(target SessionAttachment, capability string) {
        ArgumentException.ThrowIfNullOrEmpty(capability)
        let session = target.Session
        lock session.Engine.SessionGate {
            if target.Borrowed || target.Connection.IsExtension || !target.Connection.Authenticated ||
                !IsCapabilityAttachmentLiveLocked(target) || !session.Engine.IsSessionLiveLocked(session) {
                throw InvalidOperationException("A session capability requires a live owning connection.")
            }
            let slot = session.Route!!.Services.Slots.Get(capabilityKey)
            let connections = slot.HasValue ? slot.Value : slot.GetOrSet(CapabilityConnections())
            connections.Declare(target, capability)
        }
    }

    internal override func HasSystemNotifications(session SessionScope) bool ->
        FindCapability(session, "system-notifications") != nil

    private func FindCapability(session SessionScope, capability string) SessionAttachment? {
        lock session.Engine.SessionGate {
            if !session.Engine.IsSessionLiveLocked(session) { return nil }
            let service = session.Route!!.Services.Slots.Lookup(capabilityKey)
            return if service.IsCompiledOut { nil } else { service.Provider.Find(capability) }
        }
    }

    private class ShellPrompts {
        internal let Gate object = Object()
        internal let Pending Dictionary[string, WeakReference[SessionAttachment]] =
            Dictionary[string, WeakReference[SessionAttachment]](StringComparer.Ordinal)

        internal func TakeLocked(id string) SessionAttachment? {
            if Pending.Remove(id, out let found) && found.TryGetTarget(out let target) { return target }
            return nil
        }
    }

    private class CapabilityConnections {
        private let entries Dictionary[string, List[WeakReference[SessionAttachment]]] =
            Dictionary[string, List[WeakReference[SessionAttachment]]](StringComparer.Ordinal)

        internal func Declare(target SessionAttachment, capability string) {
            if !entries.TryGetValue(capability, out var connections) {
                connections = List[WeakReference[SessionAttachment]]()
                entries.Add(capability, connections)
            }
            let _ = connections.RemoveAll(entry -> !entry.TryGetTarget(out let prior) || !IsCapabilityAttachmentLiveLocked(prior) ||
                object.ReferenceEquals(prior, target))
            connections.Add(WeakReference[SessionAttachment](target))
        }

        internal func Find(capability string) SessionAttachment? {
            if !entries.TryGetValue(capability, out let connections) { return nil }
            while connections.Count != 0 {
                let index = connections.Count - 1
                if connections[index].TryGetTarget(out let target) && IsCapabilityAttachmentLiveLocked(target) { return target }
                connections.RemoveAt(index)
            }
            let _ = entries.Remove(capability)
            return nil
        }
    }
}
