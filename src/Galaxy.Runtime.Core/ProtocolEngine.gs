package Galaxy.Runtime.Core

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public sealed class ConnectionRegistry {
    public let ExternalTools IReadOnlyDictionary[string, JsonElement]
    public let Commands IReadOnlyDictionary[string, JsonElement]
    public let Workflows IReadOnlyDictionary[string, JsonElement]
    public let Providers IReadOnlyDictionary[string, JsonElement]
    public let CallbackFlags IReadOnlyDictionary[string, bool]
    public let PendingCallbackOwnership IReadOnlyDictionary[int64, string] = ReadOnlyDictionary[int64, string](Dictionary[int64, string]())

    internal init() {
        ExternalTools = Empty[JsonElement]()
        Commands = Empty[JsonElement]()
        Workflows = Empty[JsonElement]()
        Providers = Empty[JsonElement]()
        CallbackFlags = Empty[bool]()
    }

    private func Empty[T]() IReadOnlyDictionary[string, T] -> ReadOnlyDictionary[string, T](Dictionary[string, T](StringComparer.Ordinal))
}

public sealed class ProtocolConnection {
    internal let Engine ProtocolEngine
    internal let Direct bool
    internal let Authenticated bool
    internal let Extension bool
    public let Registry ConnectionRegistry = ConnectionRegistry()

    internal init(engine ProtocolEngine, direct bool, authenticated bool, extension bool) {
        Engine = engine
        Direct = direct
        Authenticated = authenticated
        Extension = extension
    }

    // Admission and session lookup supply resolved state; neither is a wire input to this seam.
    public func Dispatch(method string, args JsonElement, session ProtocolSession?, token CancellationToken) ProtocolDispatch {
        return Engine.Dispatch(this, method, args, session, token)
    }
}

public sealed class ProtocolDispatch {
    public let ErrorCode int32?
    public let EngineHandled bool
    public let Response Task[JsonElement]?

    internal init(errorCode int32?, engineHandled bool, response Task[JsonElement]?) {
        ErrorCode = errorCode
        EngineHandled = engineHandled
        Response = response
    }
}

public sealed class ProtocolEngine {
    private let routes Dictionary[string, NativeContractRoute] = Dictionary[string, NativeContractRoute](StringComparer.Ordinal)
    private let handlers Dictionary[string, NativeHandler]
    private let direct Dictionary[string, NativeHandler]
    private let engineHandled HashSet[(string, string)]
    public let Features IReadOnlyList[string]
    public let DirectConnection ProtocolConnection

    public convenience init(registry NativeHandlerRegistry) {
        init(NativeRouterTable.All, registry)
    }

    public init(contract IReadOnlyList[NativeContractRoute], registry NativeHandlerRegistry) {
        let byScope = Dictionary[(string, string), NativeContractRoute]()
        let outboundNames = HashSet[string](StringComparer.Ordinal)
        for route in contract {
            let key = (route.Scope, route.WireName)
            let inbound = IsInbound(route.Scope)
            if !inbound && !IsOutbound(route.Scope) {
                throw InvalidOperationException("Unknown contract scope '${route.Scope}'.")
            }
            if !byScope.TryAdd(key, route) {
                throw InvalidOperationException("Duplicate contract method '${route.WireName}' in '${route.Scope}'.")
            }
            if !(if inbound { routes.TryAdd(route.WireName, route) } else { outboundNames.Add(route.WireName) }) {
                throw InvalidOperationException("Ambiguous contract direction for '${route.WireName}'.")
            }
            if IsDirectMethod(route.WireName) {
                throw InvalidOperationException("In-process method '${route.WireName}' cannot appear in the wire contract.")
            }
        }
        handlers = Dictionary[string, NativeHandler](registry.Handlers, StringComparer.Ordinal)
        direct = Dictionary[string, NativeHandler](registry.Direct, StringComparer.Ordinal)
        engineHandled = HashSet[(string, string)](registry.EngineHandled)
        for method, handler in handlers {
            let methodScope = if handler.Kind == NativeHandlerKind.Server { "server" } else { "session" }
            if !routes.TryGetValue(method, out let route) && !outboundNames.Contains(method) {
                throw InvalidOperationException("Unknown native handler '$method'.")
            }
            if route == nil || route.Scope != methodScope {
                throw InvalidOperationException("Native handler '$method' has a scope mismatch (registered as '$methodScope').")
            }
            if route.Handling == "engine" {
                throw InvalidOperationException("Native handler '$method' is reserved for the engine.")
            }
        }
        for method in direct.Keys {
            if !IsDirectMethod(method) {
                throw InvalidOperationException("Unknown in-process method '$method'.")
            }
        }
        for key in registry.LeafProvided {
            if !byScope.ContainsKey(key) {
                throw InvalidOperationException("Unknown leaf-provided registration '$key'.")
            }
        }
        for key in registry.Outbound {
            let (methodScope, _) = key
            if !IsOutbound(methodScope) || !byScope.TryGetValue(key, out let route) || route.Handling == "engine" {
                throw InvalidOperationException("Unknown outbound registration or scope mismatch '$key'.")
            }
        }
        for key in engineHandled {
            if !byScope.TryGetValue(key, out let route) || route.Handling != "engine" {
                throw InvalidOperationException("Unknown engine-handled registration or scope mismatch '$key'.")
            }
        }
        let complete = SortedSet[string](StringComparer.Ordinal)
        let incomplete = HashSet[string](StringComparer.Ordinal)
        let implementedCore = HashSet[(bool, string)]()
        let coreEngineNotifications = HashSet[string](StringComparer.Ordinal)
        for route in contract {
            let key = (route.Scope, route.WireName)
            let inbound = IsInbound(route.Scope)
            let implemented = if route.Handling == "engine" { engineHandled.Contains(key) }
                else if inbound { handlers.ContainsKey(route.WireName) }
                else { registry.Outbound.Contains(key) }
            if implemented {
                let _ = complete.Add(route.Feature)
                if route.Feature == "core" {
                    let _ = implementedCore.Add((inbound, route.WireName))
                    if !inbound && route.Handling == "engine" {
                        let _ = coreEngineNotifications.Add(route.WireName)
                    }
                }
            } else {
                if route.Handling != "engine" && !registry.LeafProvided.Contains(key) {
                    throw InvalidOperationException("Missing required method '${route.WireName}' in '${route.Scope}'.")
                }
                let _ = incomplete.Add(route.Feature)
            }
        }
        complete.ExceptWith(incomplete)
        if complete.Contains("core") && !HasCanonicalCore(implementedCore, coreEngineNotifications) {
            let _ = complete.Remove("core")
        }
        Features = Array.AsReadOnly(complete.ToArray())
        DirectConnection = ProtocolConnection(this, true, true, false)
    }

    // Protocol §5.6 defines core membership independently of a partial schema.
    // Use the wire direction so the two cancellation notifications count separately.
    private func HasCanonicalCore(implemented HashSet[(bool, string)], engineNotifications HashSet[string]) bool {
        let inbound = []string{
            "connect", "ping", "status.get", "runtime.getSchema", "runtime.shutdown", "models.list",
            "session.create", "session.resume", "session.detach", "session.destroy", "session.delete",
            "session.list", "session.getMetadata", "session.getLastId", "session.getMessages",
            "session.send", "session.abort", "session.eventLog.read", "session.eventLog.tail",
            "session.tools.handlePendingToolCall", "session.tools.listPendingRequests",
            "session.permissions.handlePendingPermissionRequest", "session.permissions.pendingRequests",
            "sessions.open", "$/cancelRequest"
        }
        // §10.1 requires the engine itself to send these notifications.
        let engineOutbound = []string{"session.event", "session.lifecycle", "session.resyncRequired"}
        return inbound.All(method -> implemented.Contains((true, method))) &&
            implemented.Contains((false, "$/cancelRequest")) &&
            engineOutbound.All(method -> engineNotifications.Contains(method))
    }

    // The host supplies connection state; RPC parameters never set these flags.
    public func OpenTransportConnection(authenticated bool, extension bool = false) ProtocolConnection {
        return ProtocolConnection(this, false, authenticated, extension)
    }

    internal func Dispatch(connection ProtocolConnection, method string, args JsonElement,
                           session ProtocolSession?, token CancellationToken) ProtocolDispatch {
        if !routes.TryGetValue(method, out let route) {
            if connection.Direct && session != nil && direct.TryGetValue(method, out let implementation) {
                return ProtocolDispatch(nil, false, implementation.Body(session, args, token))
            }
            return NotFound()
        }
        if route.Access.OwnerOnly &&
           (!connection.Authenticated || connection.Extension || !object.ReferenceEquals(session?.Owner, connection)) {
            return NotFound()
        }
        if route.Handling == "engine" {
            return if engineHandled.Contains((route.Scope, method)) { ProtocolDispatch(nil, true, nil) } else { NotFound() }
        }
        if !handlers.TryGetValue(method, out let handler) ||
           (handler.Kind != NativeHandlerKind.Server && session == nil) ||
           (handler.Kind == NativeHandlerKind.SessionWithContext && session?.LocalContext == nil) {
            return NotFound()
        }
        return ProtocolDispatch(nil, false, handler.Body(session, if route.DeclaresParams { args } else { default(JsonElement) }, token))
    }

    private func NotFound() ProtocolDispatch -> ProtocolDispatch(-32601, false, nil)

    private func IsInbound(methodScope string) bool -> methodScope == "server" || methodScope == "session"

    private func IsOutbound(methodScope string) bool -> methodScope == "clientSession" || methodScope == "clientGlobal"

    private func IsDirectMethod(method string) bool -> method is
        "session.mcp.initializeForTurn" or "session.mcp.getAgentTools" or "session.mcp.getAgentToolsForTurn" or
        "session.mcp.invokeAgentTool" or "session.mcp.startServerWithConfig" or "session.mcp.replaceManagedServers" or
        "session.mcp.removeManagedServers" or "session.mcp.stopPluginServers" or "session.mcp.addAgentServer" or
        "session.mcp.stopAgentServer" or "session.mcp.awaitPendingToolsChanges"
}
