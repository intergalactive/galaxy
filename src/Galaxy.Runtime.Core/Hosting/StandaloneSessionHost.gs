package Galaxy.Runtime.Core.Hosting

import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

internal sealed class StandaloneSessionHost : SessionHost {
    shared {
        private let capabilityKey ScopeKey[CapabilityConnections] = ScopeKey[CapabilityConnections]()
    }

    private let routes SessionHostEffectRouting

    internal init(routes SessionHostEffectRouting? = nil) {
        this.routes = routes ?? SessionHostEffectRouting.Standalone
    }

    internal override func SessionRouteRegistered(session SessionScope) {
        // The per-engine pump already drains both P02.09 queues. Register its push handoff, not another worker.
        try {
            let _ = session.HostEvents.Register(BoundsEventDelivery)
        } catch (ObjectDisposedException) {
            if !session.CallerCancellation.IsCancellationRequested && !session.Tasks.IsShuttingDown { rethrow }
        }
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
                let target = FindCapability(session, route.Capability) ?? throw FallThrough()
                return await SendRequestAsync(target, route.Method, request.Params, token).ConfigureAwait(false)
            }
            case route is NativeEffect {
                return await route.InvokeAsync(session, request, token).ConfigureAwait(false)
            }
            case _ { throw FallThrough() }
        }
    }

    internal func DeclareCapability(target SessionAttachment, capability string) {
        ArgumentException.ThrowIfNullOrEmpty(capability)
        let session = target.Session
        lock session.Engine.SessionGate {
            if target.Borrowed || target.Connection.IsExtension || !target.Connection.Authenticated ||
                !target.IsAttached || !session.Engine.IsSessionLiveLocked(session) {
                throw InvalidOperationException("A session capability requires a live owning connection.")
            }
            let slot = session.State.Get(capabilityKey)
            let connections = slot.HasValue ? slot.Value : slot.GetOrSet(CapabilityConnections())
            connections.Declare(target, capability)
        }
    }

    // The returned attachment pins the exact provider generation. A dismissal can use it with
    // SendRequestAsync instead of resolving the capability again.
    internal func FindCapability(session SessionScope, capability string) SessionAttachment? {
        lock session.Engine.SessionGate {
            if !session.Engine.IsSessionLiveLocked(session) { return nil }
            let slot = session.State.Get(capabilityKey)
            return slot.HasValue ? slot.Value.Find(capability) : nil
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
            let _ = connections.RemoveAll(entry -> !entry.TryGetTarget(out let prior) || !prior.IsAttached ||
                object.ReferenceEquals(prior, target))
            connections.Add(WeakReference[SessionAttachment](target))
        }

        internal func Find(capability string) SessionAttachment? {
            if !entries.TryGetValue(capability, out let connections) { return nil }
            while connections.Count != 0 {
                let index = connections.Count - 1
                if connections[index].TryGetTarget(out let target) && target.IsAttached { return target }
                connections.RemoveAt(index)
            }
            let _ = entries.Remove(capability)
            return nil
        }
    }
}
