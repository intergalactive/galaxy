package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Base.Ids
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Contracts
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Threading.Tasks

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
    private let managed ConcurrentDictionary[uint32, ManagedConnection] = ConcurrentDictionary[uint32, ManagedConnection]()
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
            while connections.ContainsKey(id) || managed.ContainsKey(id) {
                id = ids.Next()
            }

            let connection = ConnectionScope(engine, id, authenticated, extension, transport, supervisedHost, tokenRequired)
            connections.Add(id, WeakReference[ConnectionScope](connection))
            return connection
        }
    }

    @ProcessGlobalMutator
    internal func ConnectionOpenTracked(serverId uint32, deliver Action[ReadOnlyMemory[uint8]]?) uint32 {
        if deliver == nil || ManagedConnection.InCallback { return 0U }
        guard let engine = FindServer(serverId) else { return 0U }
        try {
            lock engine.SessionGate {
                let connection = engine.OpenConnection(authenticated: true, transport: ConnectionTransport.InProcess)
                try {
                    let entry = ManagedConnection(connection, deliver)
                    if !managed.TryAdd(connection.ConnectionId, entry) {
                        throw InvalidOperationException("Managed connection id already exists.")
                    }
                    return connection.ConnectionId
                } catch (Exception) {
                    connection.Dispose()
                    rethrow
                }
            }
        } catch (ObjectDisposedException) {
            return 0U
        }
    }

    internal func ConnectionWriteAsync(id uint32, bytes ReadOnlyMemory[uint8]) Task[bool] {
        if let entry = FindManaged(id) { return entry.WriteAsync(bytes) }
        return Task.FromResult(false)
    }

    internal func ConnectionCloseAsync(id uint32) Task[bool] -> ReportCloseAsync(id, false, Limits.CAbiCloseQuiesceTimeout)

    internal func ConnectionCloseAndWaitAsync(id uint32, timeoutMs uint32) Task[bool] ->
        ReportCloseAsync(id, true, TimeSpan.FromMilliseconds(timeoutMs))

    private func FindManaged(id uint32) ManagedConnection? -> managed.GetValueOrDefault(id)

    private async func ReportCloseAsync(id uint32, drain bool, budget TimeSpan) Task[bool] {
        if let entry = FindManaged(id) {
            if !(await entry.CloseAsync(drain, budget).ConfigureAwait(false)) { return false }
            let _ = managed.TryRemove(KeyValuePair[uint32, ManagedConnection](id, entry))
            return true
        }
        return false
    }

    internal func FindConnectionEngine(id uint32) EngineScope? -> FindConnection(id)?.Engine

    // Called with the engine's session gate held to fence reap against attachment.
    internal func HasSessionCleanupOwner(session SessionScope) bool {
        lock gate {
            for weak in connections.Values {
                if weak.TryGetTarget(out let connection) && Object.ReferenceEquals(connection.Engine, session.Engine) &&
                        connection.KeepsSessionAliveLocked(session) { return true }
            }
            return false
        }
    }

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
