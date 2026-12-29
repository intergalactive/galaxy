package Galaxy.Runtime.Core

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal abstract class NativeDispatch { }

internal sealed class NativeUnknown : NativeDispatch {
    internal let Code int32
    internal init(code int32) { Code = code }
}

internal sealed class NativeEngine : NativeDispatch {
    internal let Route NativeContractRoute
    internal init(route NativeContractRoute) { Route = route }
}

internal sealed class NativeResult : NativeDispatch {
    internal let Response Task[JsonElement]
    internal init(response Task[JsonElement]) { Response = response }
}

internal data class BoundRoute(Metadata NativeContractRoute?, Handler NativeHandler?) {
    internal func Invoke(connection ConnectionScope, session SessionScope?, args JsonElement, token CancellationToken,
                         wrappedResponseSchema bool = false) NativeDispatch {
        if let native = Handler {
            let parameters = if Metadata?.DeclaresParams == false { default(JsonElement) } else { args }
            if Metadata?.WireName == ServerShutdown.Method {
                return NativeResult(native.Body(connection, session, parameters, token, wrappedResponseSchema))
            }
            return NativeResult(connection.Engine.InvokeWorkAsync[JsonElement](() ->
                native.Body(connection, session, parameters, token, wrappedResponseSchema)))
        }
        return NativeEngine(Metadata!!)
    }

}

internal sealed class NativeRouter {
    private let incoming Dictionary[string, NativeContractRoute] = Dictionary[string, NativeContractRoute](StringComparer.Ordinal)
    private let outbound Dictionary[string, NativeContractRoute] = Dictionary[string, NativeContractRoute](StringComparer.Ordinal)
    private let outboundRequests Dictionary[string, NativeContractRoute] = Dictionary[string, NativeContractRoute](StringComparer.Ordinal)
    private let installed Dictionary[string, BoundRoute] = Dictionary[string, BoundRoute](StringComparer.Ordinal)
    private let direct Dictionary[string, BoundRoute] = Dictionary[string, BoundRoute](StringComparer.Ordinal)
    internal let Features IReadOnlyList[string]
    internal let StableFeatures IReadOnlyList[string]
    private let implementedFeatures HashSet[string]

    internal init(contract IReadOnlyList[NativeContractRoute], registry NativeHandlerRegistry) {
        let outgoing = Dictionary[string, NativeContractRoute](StringComparer.Ordinal)
        let byScope = Dictionary[(string, string), NativeContractRoute]()
        for route in contract {
            if !route.IsInbound && !IsOutboundScope(route.Scope) {
                throw InvalidOperationException("Unknown contract scope '${route.Scope}'.")
            }
            if IsInProcessOnly(route.WireName) {
                throw InvalidOperationException("In-process method '${route.WireName}' cannot appear in the wire contract.")
            }
            let direction = if route.IsInbound { incoming } else { outgoing }
            if !direction.TryAdd(route.WireName, route) {
                throw InvalidOperationException("Duplicate contract method '${route.WireName}' in one direction.")
            }
            byScope.Add((route.Scope, route.WireName), route)
        }
        for name, handler in registry.Handlers {
            if IsInProcessOnly(name) {
                if handler.Kind == NativeHandlerKind.Server {
                    throw InvalidOperationException("In-process method '$name' has a scope mismatch (registered as 'server').")
                }
                direct.Add(name, BoundRoute(nil, handler))
                continue
            }
            if !incoming.TryGetValue(name, out let route) && !outgoing.ContainsKey(name) {
                throw InvalidOperationException("Unknown native handler '$name'.")
            }
            let methodScope = if handler.Kind == NativeHandlerKind.Server { "server" } else { "session" }
            let declaration = route
            if declaration == nil || declaration.Scope != methodScope {
                throw InvalidOperationException("Native handler '$name' has a scope mismatch (registered as '$methodScope').")
            }
            if declaration.EngineHandled {
                throw InvalidOperationException("Native handler '$name' is reserved for the engine.")
            }
            installed.Add(name, BoundRoute(declaration, handler))
        }
        for key in registry.LeafProvided {
            if !byScope.ContainsKey(key) {
                throw InvalidOperationException("Unknown leaf-provided registration or scope mismatch '$key'.")
            }
        }
        for key in registry.Outbound {
            let (methodScope, _) = key
            if !IsOutboundScope(methodScope) || !byScope.TryGetValue(key, out let route) || route.EngineHandled {
                throw InvalidOperationException("Unknown outbound registration or scope mismatch '$key'.")
            }
        }
        for key in registry.EngineHandled {
            if !byScope.TryGetValue(key, out let route) || !route.EngineHandled {
                throw InvalidOperationException("Unknown engine registration or scope mismatch '$key'.")
            }
            if route.IsInbound {
                installed.Add(route.WireName, BoundRoute(route, nil))
            }
        }
        for key in registry.EngineRequests {
            let route = byScope[key]
            if route.IsInbound || IsEngineNotification(route.WireName) {
                throw InvalidOperationException("Engine request registration is not an outbound request '$key'.")
            }
        }
        let complete = SortedSet[string](StringComparer.Ordinal)
        let incomplete = HashSet[string](StringComparer.Ordinal)
        let stable = HashSet[string](StringComparer.Ordinal)
        let core = HashSet[(bool, string)]()
        for route in contract {
            let key = (route.Scope, route.WireName)
            let implemented = if route.IsInbound { installed.ContainsKey(route.WireName) }
                else { registry.EngineHandled.Contains(key) || registry.Outbound.Contains(key) }
            if implemented {
                let _ = complete.Add(route.Feature)
                if route.Stability == "stable" { let _ = stable.Add(route.Feature) }
                if !route.IsInbound {
                    outbound.Add(route.WireName, route)
                    if !IsEngineNotification(route.WireName) &&
                        (!route.EngineHandled || registry.EngineRequests.Contains(key)) {
                        outboundRequests.Add(route.WireName, route)
                    }
                }
                if route.Feature == "core" &&
                   (route.IsInbound || route.EngineHandled || !RequiresEngineNotification(route.WireName)) {
                    let _ = core.Add((route.IsInbound, route.WireName))
                }
            } else {
                if !route.EngineHandled && !registry.LeafProvided.Contains(key) {
                    throw InvalidOperationException("Missing required method '${route.WireName}' in '${route.Scope}'.")
                }
                let _ = incomplete.Add(route.Feature)
            }
        }
        complete.ExceptWith(incomplete)
        if !NativeRouterTable.RequiredCore.All(method -> core.Contains(method)) {
            let _ = complete.Remove("core")
        }
        if installed.GetValueOrDefault("session.send")?.Handler?.Kind == NativeHandlerKind.SessionSendWithResponseSchema {
            let _ = complete.Add(SessionSendRpc.WrappedResponseSchemaFeature)
            let _ = stable.Add(SessionSendRpc.WrappedResponseSchemaFeature)
        }
        Features = Array.AsReadOnly(complete.ToArray())
        StableFeatures = Array.AsReadOnly(complete.Where(stable.Contains).ToArray())
        implementedFeatures = HashSet[string](complete, StringComparer.Ordinal)
    }

    internal func HasFeature(feature string) bool -> implementedFeatures.Contains(feature)

    // Admission may inspect direction-specific metadata before resolving the session.
    internal func FindInbound(method string) NativeContractRoute? -> incoming.GetValueOrDefault(method)

    internal func HasInboundBinding(method string) bool -> installed.ContainsKey(method)

    internal func FindOutbound(method string) NativeContractRoute? -> outbound.GetValueOrDefault(method)

    internal func FindOutboundRequest(method string) NativeContractRoute? -> outboundRequests.GetValueOrDefault(method)

    internal func Resolve(connection ConnectionScope, method string, session SessionScope?) BoundRoute? {
        if session != nil && !object.ReferenceEquals(session.Engine, connection.Engine) {
            return nil
        }
        if !installed.TryGetValue(method, out var route) {
            if !connection.IsDirect || !direct.TryGetValue(method, out route) {
                return nil
            }
        }
        if route.Metadata?.Access.OwnerOnly == true && (session == nil || !connection.HasOwningAttachment(session)) {
            return nil
        }
        if let handler = route.Handler {
            if (handler.Kind != NativeHandlerKind.Server && session == nil) ||
               (handler.Kind == NativeHandlerKind.SessionWithContext && session?.LocalContext == nil) {
                return nil
            }
        }
        return route
    }

    private func IsOutboundScope(methodScope string) bool -> methodScope == "clientSession" || methodScope == "clientGlobal"

    private func RequiresEngineNotification(method string) bool ->
        method is "session.event" or "session.lifecycle" or "session.resyncRequired"

    private func IsEngineNotification(method string) bool ->
        RequiresEngineNotification(method) || method == HostEventWire.Method || method == "$$/cancelRequest"

    private func IsInProcessOnly(method string) bool -> NativeRouterTable.InProcessOnly.Contains(method, StringComparer.Ordinal)
}
