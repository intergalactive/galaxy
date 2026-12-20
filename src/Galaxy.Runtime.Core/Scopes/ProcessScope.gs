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
import System.Collections.Immutable
import System.Text.Json
import System.Threading
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("SeamHost")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("galaxy-conformance-dotnet")

internal data class EngineSettings(Resolution SettingsResolution, Snapshot SettingsSnapshot,
                                   Sources ImmutableArray[(string?, string)])

// The composition root publishes one process per loaded runtime. Separate
// instances let tests exercise the same registries without resetting globals.
public class ProcessScope {
    public let FeatureHooks SeamRegistry
    internal let Redaction RedactionFilter = RedactionFilter(RuntimeCore.CreateDefaultClock())
    internal let Logging ProcessLogging
    internal let Registries ScopeSlots = ScopeSlots()
    internal let HostEvents HostEventBus = HostEventBus()
    internal let SessionHost SessionHost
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
        Logging = ProcessLogging(Redaction)
        let protocol = featureHooks.HostProtocolEngine.Lookup()
        SessionHost = if protocol.IsCompiledOut { SessionHost() } else { protocol.Provider.CreateSessionHost() }
        this.beforeClosingConnections = beforeClosingConnections
    }

    internal func PrepareSettings(launch LaunchConfiguration) EngineSettings {
        let provider = FeatureHooks.DiscoveryManagedSettingsProvider.Lookup()
        let (machine, sources) = if provider.IsCompiledOut { (nil, Array.Empty[ManagedPolicySource]()) }
                                 else { provider.Provider.ReadSettings() }
        let normalizeFlags Func[JsonElement, JsonElement] = FeatureFlagResolver.NormalizeSettingsFlags
        let resolution = SettingsResolution(SettingsResolution.ReadUsers(launch.ConfigSources, normalizeFlags), machine, launch, normalizeFlags)
        let policySources = ImmutableArray.CreateBuilder[(string?, string)](sources.Count)
        for source in sources { policySources.Add((source.Kind?.Value, source.Location)) }
        return EngineSettings(resolution, resolution.Resolve(), policySources.MoveToImmutable())
    }

    @ProcessGlobalMutator
    internal func OpenEngine(launch LaunchConfiguration, flagSettings IReadOnlyDictionary[string, bool]? = nil,
                             contract IReadOnlyList[NativeContractRoute]? = nil, clock TimeProvider? = nil,
                             requestHooks RequestPipelineHooks? = nil, captureHostLogs bool = false,
                             environment EnvironmentSnapshot? = nil, runtimeInstanceId Guid? = nil,
                             completeLaunch Func[EngineScope, LaunchConfiguration]? = nil, prepared EngineSettings? = nil,
                             connectionToken ConnectionToken? = nil) EngineScope {
        ArgumentNullException.ThrowIfNull(launch)
        let settings = prepared ?? PrepareSettings(launch)
        let providerGates = FeatureFlagResolver.ResolveProviderGates(
            FeatureFlagResolver.CombineSettings(settings.Snapshot, flagSettings))
        let registry = NativeHandlerRegistry()
        for registrar in FeatureHooks.NativeHandlerRegistrars.Lookup() {
            registrar.RegisterNativeHandlers(registry)
        }
        let routes = contract ?? NativeRouterTable.All
        let engineClock = clock ?? TimeProvider.System
        let queries = if Object.ReferenceEquals(routes, NativeRouterTable.All) { ServerQueries(engineClock) } else { nil }
        queries?.Register(registry)
        if queries != nil {
            Handshake.Register(registry, Redaction)
            ServerShutdown.Register(registry)
        }
        for route in routes {
            if route.EngineHandled && route.Scope == "clientGlobal" && route.WireName == HostEventWire.Method {
                registry.RegisterEngineHandled(route.Scope, route.WireName)
            }
        }
        let router = NativeRouter(routes, registry)
        var engine EngineScope
        lock gate {
            engine = EngineScope(this, launch, providerGates, router, servers, hosts, engineClock,
                captureHostLogs, requestHooks, queries, environment, runtimeInstanceId ?? Guid.NewGuid(), completeLaunch != nil,
                settings.Resolution, settings.Snapshot, settings.Sources, connectionToken)
            if completeLaunch == nil { engine.IsPublished = true }
        }
        if completeLaunch != nil {
            // Reserve IDs during construction, but commit launch settings without the registry gate.
            try {
                engine.SetLaunchConfiguration(completeLaunch(engine))
            } catch (Exception) {
                engine.SetLaunchConfiguration(launch)
                engine.Dispose()
                rethrow
            }
            lock gate { engine.IsPublished = true }
        }
        return engine
    }

    internal func FindServer(id uint32) EngineScope? {
        lock gate {
            if servers.TryGet(id, out let engine) && engine.IsPublished {
                return engine
            }
            return nil
        }
    }

    internal func FindHost(id uint32) EngineScope? {
        lock gate {
            if hosts.TryGet(id, out let engine) && engine.IsPublished {
                return engine
            }
            return nil
        }
    }

    internal func ServerBeginShutdown(serverId uint32) bool {
        guard let engine = FindServer(serverId) else { return false }
        return engine.LatchShutdown()
    }

    internal func ServerShutdownAsync(serverId uint32) Task[bool] {
        if ManagedConnection.InCallback { return Task.FromResult(false) }
        guard let engine = FindServer(serverId) else { return Task.FromResult(false) }
        let start = engine.Clock.GetTimestamp()
        var attempt ServerShutdown.Attempt
        try {
            engine.RequireExternalShutdownCaller()
            attempt = engine.Shutdown.Start(CancellationToken.None)
        } catch (Exception) {
            return Task.FromResult(false)
        }
        return ReportShutdownAsync(AwaitServerShutdownAsync(attempt, engine.Clock, start))
    }

    private async func AwaitServerShutdownAsync(attempt ServerShutdown.Attempt, clock TimeProvider, start int64) Task[bool] {
        let completion = attempt.Completion
        if await attempt.CompletesBeforeTimeoutAsync(clock, start).ConfigureAwait(false) {
            return completion.IsCompletedSuccessfully
        }
        await attempt.WaitForDrainAsync().ConfigureAwait(false)
        return false
    }

    @ProcessGlobalMutator
    internal func HostShutdownAsync(serverId uint32) Task[bool] {
        var engine EngineScope
        lock gate {
            if !servers.TryGet(serverId, out engine) || !engine.IsPublished || !hosts.TryGet(engine.HostId, out let host) ||
                !Object.ReferenceEquals(engine, host) { return Task.FromResult(false) }
        }
        return ReportShutdownAsync(engine.CloseHostAsync())
    }

    private async func ReportShutdownAsync(closing Task[bool]) Task[bool] {
        try {
            return await closing.ConfigureAwait(false)
        } catch (Exception) {
            return false
        }
    }

    @ProcessGlobalMutator
    internal func OpenConnection(engine EngineScope, authenticated bool, extension bool, transport ConnectionTransport,
                                 supervisedHost bool) ConnectionScope {
        lock gate {
            if !engine.IsPublished || !servers.TryGet(engine.ServerId, out let live) || !Object.ReferenceEquals(live, engine) {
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

            let connection = ConnectionScope(engine, id, authenticated, extension, transport, supervisedHost)
            connections.Add(id, WeakReference[ConnectionScope](connection))
            return connection
        }
    }

    @ProcessGlobalMutator
    internal func ConnectionOpenTracked(serverId uint32, deliver Action[ReadOnlyMemory[uint8]]?,
                                        transport ConnectionTransport = ConnectionTransport.InProcess,
                                        framing FramingKind = FramingKind.ContentLength,
                                        inputEnded Action? = nil, completed Action? = nil) uint32 ->
        if deliver == nil { 0U } else { OpenTrackedConnection(serverId, transport, framing, inputEnded, completed, deliver, nil) }

    @ProcessGlobalMutator
    internal func TcpConnectionOpenTracked(serverId uint32, sink IOutboundFrameSink, framing FramingKind, inputEnded Action) uint32 ->
        OpenTrackedConnection(serverId, ConnectionTransport.Tcp, framing, inputEnded, nil, nil, sink)

    private func OpenTrackedConnection(serverId uint32, transport ConnectionTransport, framing FramingKind,
                                       inputEnded Action?, completed Action?, deliver Action[ReadOnlyMemory[uint8]]?,
                                       sink IOutboundFrameSink?) uint32 {
        if ManagedConnection.InCallback { return 0U }
        guard let engine = FindServer(serverId) else { return 0U }
        try {
            lock engine.SessionGate {
                let connection = engine.OpenConnection(authenticated: true, transport: transport)
                try {
                    let entry = ManagedConnection(connection, deliver, framing, inputEnded, completed, sink)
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

    internal func ConnectionWriteAsync(id uint32, bytes ReadOnlyMemory[uint8],
                                       cancellationToken CancellationToken = default(CancellationToken)) Task[bool] {
        if let entry = FindManaged(id) { return entry.WriteAsync(bytes, cancellationToken) }
        return Task.FromResult(false)
    }

    internal func ConnectionCompleteInput(id uint32) { FindManaged(id)?.CompleteInput() }

    internal func ConnectionCloseAsync(id uint32) Task[bool] -> ReportCloseAsync(id, false, Limits.CAbiCloseQuiesceTimeout)

    internal func ConnectionCloseAndWaitAsync(id uint32, timeoutMs uint32) Task[bool] ->
        ReportCloseAsync(id, true, TimeSpan.FromMilliseconds(timeoutMs))

    internal async func ShutdownInProcessAsync(serverId uint32, connectionId uint32,
                                               closeSessions Func[Task], requestShutdown Func[Task]) Task[bool] {
        if ManagedConnection.InCallback { return false }
        let sessionsClosed = await TryEmbeddingStageAsync(closeSessions).ConfigureAwait(false)
        let shutdownRequested = await TryEmbeddingStageAsync(requestShutdown).ConfigureAwait(false)
        let drained = await TryEmbeddingStageAsync(() -> DrainTrackedConnectionAsync(connectionId)).ConfigureAwait(false)
        let hostStopped = await HostShutdownAsync(serverId).ConfigureAwait(false)
        return sessionsClosed && shutdownRequested && drained && hostStopped
    }

    private async func DrainTrackedConnectionAsync(connectionId uint32) Task {
        while FindManaged(connectionId) != nil {
            let closed = await ConnectionCloseAndWaitAsync(connectionId, 1000U).ConfigureAwait(false)
            if closed { break }
        }
    }

    private async func TryEmbeddingStageAsync(stage Func[Task]) Task[bool] {
        try {
            await stage.Invoke().ConfigureAwait(false)
            return true
        } catch (Exception) {
            return false
        }
    }

    private func FindManaged(id uint32) ManagedConnection? -> managed.GetValueOrDefault(id)

    internal func RetireTcpConnection(id uint32) {
        if let entry = FindManaged(id) {
            entry.OnTcpQuiesced(() -> { let _ = RemoveManaged(id, entry) })
        }
    }

    private async func ReportCloseAsync(id uint32, drain bool, budget TimeSpan) Task[bool] {
        if let entry = FindManaged(id) {
            if !(await entry.CloseAsync(drain, budget).ConfigureAwait(false)) { return false }
            return RemoveManaged(id, entry)
        }
        return false
    }

    private func RemoveManaged(id uint32, entry ManagedConnection) bool ->
        managed.TryRemove(KeyValuePair[uint32, ManagedConnection](id, entry))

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

    @ProcessGlobalMutator
    internal func CloseEngine(engine EngineScope, closing List[ConnectionScope], drainHostEvents bool) {
        lock gate {
            if !servers.TryGet(engine.ServerId, out let live) || !Object.ReferenceEquals(live, engine) {
                return
            }
            let _ = servers.Release(engine.ServerId)
            HostEvents.Detach(engine.HostEvents, drainHostEvents)
            let _ = hosts.Release(engine.HostId)
            for connection in closing { CloseConnection(connection) }
        }
        beforeClosingConnections?.Invoke()
        for connection in closing {
            connection.Dispose()
        }
    }
}
