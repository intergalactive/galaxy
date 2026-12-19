package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Base.Ids
import Galaxy.Base.Redaction
import Galaxy.Contracts
import System
import System.Collections.Generic

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("SeamHost")

// The composition root publishes one process per loaded runtime. Separate
// instances let tests exercise the same registries without resetting globals.
public class ProcessScope {
    public let FeatureHooks SeamRegistry
    internal let Redaction RedactionFilter = RedactionFilter(RuntimeCore.CreateDefaultClock())
    internal let Registries ScopeSlots = ScopeSlots()
    private let gate object = Object()
    private let servers IdTable[EngineScope] = IdTable[EngineScope]()
    private let hosts IdTable[EngineScope] = IdTable[EngineScope]()
    private let ids ConnectionIdCounter = ConnectionIdCounter()
    private let connections Dictionary[uint32, WeakReference[ConnectionScope]] =
        Dictionary[uint32, WeakReference[ConnectionScope]]()
    private var collection int32 = GC.CollectionCount(0)
    private let beforeClosingConnections Action?

    public convenience init(featureHooks SeamRegistry) {
        init(featureHooks, nil)
    }

    internal init(featureHooks SeamRegistry, beforeClosingConnections Action?) {
        ArgumentNullException.ThrowIfNull(featureHooks)
        let _ = featureHooks.Registrations()
        FeatureHooks = featureHooks
        this.beforeClosingConnections = beforeClosingConnections
    }

    @ProcessGlobalMutator
    internal func OpenEngine(launch LaunchConfiguration, flagSettings IReadOnlyDictionary[string, bool]? = nil,
                             contract IReadOnlyList[NativeContractRoute]? = nil, clock TimeProvider? = nil,
                             requestHooks RequestPipelineHooks? = nil) EngineScope {
        ArgumentNullException.ThrowIfNull(launch)
        let providerGates = FeatureFlagResolver.ResolveProviderGates(flagSettings)
        let registry = NativeHandlerRegistry()
        for registrar in FeatureHooks.NativeHandlerRegistrars.Lookup() {
            registrar.RegisterNativeHandlers(registry)
        }
        let routes = contract ?? NativeRouterTable.All
        let engineClock = clock ?? TimeProvider.System
        let queries = if Object.ReferenceEquals(routes, NativeRouterTable.All) { ServerQueries(engineClock) } else { nil }
        queries?.Register(registry)
        if queries != nil { Handshake.Register(registry, Redaction) }
        let router = NativeRouter(routes, registry)
        lock gate {
            return EngineScope(this, launch, providerGates, router, servers, hosts, engineClock, requestHooks, queries)
        }
    }

    internal func FindServer(id uint32) EngineScope? {
        lock gate {
            if servers.TryGet(id, out let engine) {
                return engine
            }
            return nil
        }
    }

    internal func FindHost(id uint32) EngineScope? {
        lock gate {
            if hosts.TryGet(id, out let engine) {
                return engine
            }
            return nil
        }
    }

    @ProcessGlobalMutator
    internal func OpenConnection(engine EngineScope, authenticated bool, extension bool, transport ConnectionTransport,
                                 supervisedHost bool, tokenRequired bool) ConnectionScope {
        lock gate {
            if !servers.TryGet(engine.ServerId, out let live) || !Object.ReferenceEquals(live, engine) {
                throw ObjectDisposedException("EngineScope")
            }
            // Sweep unqueried keys only after the GC has had a chance to clear weak values.
            let now = GC.CollectionCount(0)
            if now != collection {
                collection = now
                for entry in connections {
                    if !entry.Value.TryGetTarget(out _) {
                        let _ = connections.Remove(entry.Key)
                    }
                }
            }
            var id = ids.Next()
            while connections.ContainsKey(id) {
                id = ids.Next()
            }
            let connection = ConnectionScope(engine, id, authenticated, extension, transport, supervisedHost, tokenRequired)
            connections.Add(id, WeakReference[ConnectionScope](connection))
            return connection
        }
    }

    internal func FindConnectionEngine(id uint32) EngineScope? -> FindConnection(id)?.Engine

    internal func FindConnection(id uint32) ConnectionScope? {
        lock gate {
            if connections.TryGetValue(id, out let weak) {
                if weak.TryGetTarget(out let connection) {
                    return connection
                }
                let _ = connections.Remove(id)
            }
            return nil
        }
    }

    @ProcessGlobalMutator
    internal func CloseConnection(connection ConnectionScope) {
        lock gate {
            let id = connection.ConnectionId
            if connections.TryGetValue(id, out let weak) && weak.TryGetTarget(out let live) &&
                    Object.ReferenceEquals(live, connection) {
                let _ = connections.Remove(id)
            }
        }
    }

    // Use the weak index rather than letting a session retain its connections.
    internal func DetachSession(session SessionScope) {
        let live = List[ConnectionScope]()
        lock gate {
            for weak in connections.Values {
                if weak.TryGetTarget(out let connection) && Object.ReferenceEquals(connection.Engine, session.Engine) {
                    live.Add(connection)
                }
            }
        }
        for connection in live {
            connection.DetachSession(session)
        }
    }

    @ProcessGlobalMutator
    internal func CloseEngine(engine EngineScope) {
        let closing = List[ConnectionScope]()
        lock gate {
            if !servers.TryGet(engine.ServerId, out let live) || !Object.ReferenceEquals(live, engine) {
                return
            }
            let _ = servers.Release(engine.ServerId)
            let _ = hosts.Release(engine.HostId)
            for entry in connections {
                if !entry.Value.TryGetTarget(out let connection) {
                    let _ = connections.Remove(entry.Key)
                } else if Object.ReferenceEquals(connection.Engine, engine) {
                    closing.Add(connection)
                    let _ = connections.Remove(entry.Key)
                }
            }
        }
        beforeClosingConnections?.Invoke()
        for connection in closing {
            connection.Dispose()
        }
    }
}
