package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Ids
import System
import System.Collections.Generic

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

// The composition root publishes one process per loaded runtime. Separate
// instances let tests exercise the same registries without resetting globals.
public class ProcessScope {
    public let FeatureHooks SeamRegistry
    internal let Registries ScopeSlots = ScopeSlots()
    internal let HostEvents HostEventBus = HostEventBus()
    private let gate object = Object()
    private let servers IdTable[EngineScope] = IdTable[EngineScope]()
    private let hosts IdTable[EngineScope] = IdTable[EngineScope]()
    private let ids ConnectionIdCounter = ConnectionIdCounter()
    private let connections Dictionary[uint32, WeakReference[ConnectionScope]] =
        Dictionary[uint32, WeakReference[ConnectionScope]]()
    private var collection int32 = GC.CollectionCount(0)

    public init(featureHooks SeamRegistry) {
        ArgumentNullException.ThrowIfNull(featureHooks)
        let _ = featureHooks.Registrations()
        FeatureHooks = featureHooks
    }

    @ProcessGlobalMutator
    internal func OpenEngine(launch ILaunchConfiguration, clock TimeProvider? = nil, captureHostLogs bool = false) EngineScope {
        ArgumentNullException.ThrowIfNull(launch)
        lock gate {
            return EngineScope(this, launch, servers, hosts, clock ?? TimeProvider.System, captureHostLogs)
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
    internal func OpenConnection(engine EngineScope) ConnectionScope {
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
            let connection = ConnectionScope(engine, id)
            connections.Add(id, WeakReference[ConnectionScope](connection))
            return connection
        }
    }

    internal func FindConnectionEngine(id uint32) EngineScope? {
        lock gate {
            if connections.TryGetValue(id, out let weak) {
                if weak.TryGetTarget(out let connection) {
                    return connection.Engine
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

    internal func SnapshotConnections(engine EngineScope) List[ConnectionScope] {
        let live = List[ConnectionScope]()
        lock gate {
            for weak in connections.Values {
                if weak.TryGetTarget(out let connection) && Object.ReferenceEquals(connection.Engine, engine) {
                    live.Add(connection)
                }
            }
        }
        return live
    }

    // Use the weak index rather than letting a session retain its connections.
    internal func DetachSession(session SessionScope) {
        for connection in SnapshotConnections(session.Engine) {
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
            HostEvents.Detach(engine.HostEvents)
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
        for connection in closing {
            connection.Dispose()
        }
    }
}
