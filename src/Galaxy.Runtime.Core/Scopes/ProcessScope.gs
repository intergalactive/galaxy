package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Configuration
import Galaxy.Base.Ids
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Net
import System.Text.Json
import System.Threading
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")
@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("galaxy-bench")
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
    internal let ShellResolution ShellResolver = ShellResolver()
    internal let SessionHost SessionHost
    internal let SpillCleanup LargeOutputCleanup
    internal prop Catalog ModelCatalog -> catalog ?? ModelCatalog.BuiltIn
    private let catalog ModelCatalog?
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

    internal init(featureHooks SeamRegistry, beforeClosingConnections Action?, catalog ModelCatalog? = nil) {
        ArgumentNullException.ThrowIfNull(featureHooks)
        let _ = featureHooks.Registrations()
        FeatureHooks = featureHooks
        Logging = ProcessLogging(Redaction)
        SpillCleanup = LargeOutputCleanup((message string) ->
            Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.LargeOutput", message))
        let protocol = featureHooks.HostProtocolEngine.Lookup()
        SessionHost = if protocol.IsCompiledOut { SessionHost() } else { protocol.Provider.CreateSessionHost() }
        this.beforeClosingConnections = beforeClosingConnections
        this.catalog = catalog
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
    internal func OpenEngineForReplayTest(launch LaunchConfiguration, replay IModelReplayFactory?,
        dial Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]],
        resolve Func[string, CancellationToken, Task[[]IPAddress]], clock TimeProvider? = nil) EngineScope ->
        OpenEngine(launch, clock: clock, startupProxy: FetchProxyEnvironment(nil, nil, nil),
            replayOverride: replay, dialOverride: dial, resolveOverride: resolve)

    @ProcessGlobalMutator
    internal func OpenEngine(launch LaunchConfiguration, flagSettings IReadOnlyDictionary[string, bool]? = nil,
                             contract IReadOnlyList[NativeContractRoute]? = nil, clock TimeProvider? = nil,
                             requestHooks RequestPipelineHooks? = nil, captureHostLogs bool = false,
                             environment EnvironmentSnapshot? = nil, runtimeInstanceId Guid? = nil,
                             completeLaunch Func[EngineScope, LaunchConfiguration]? = nil, prepared EngineSettings? = nil,
                             connectionToken ConnectionToken? = nil, captureProviderProxy Func[FetchProxyEnvironment]? = nil,
                             startupProxy FetchProxyEnvironment? = nil, knobs EnvironmentKnobRegistry? = nil,
                             openPersistentSecrets Func[SecretStoreKind, ISecretStore]? = nil,
                             executionLaunchers ExecutionLaunchers? = nil,
                             replayOverride IModelReplayFactory? = nil,
                             dialOverride Func[[]IPAddress, int32, CancellationToken, ValueTask[Stream]]? = nil,
                             resolveOverride Func[string, CancellationToken, Task[[]IPAddress]]? = nil,
                             runtimeModulePath string? = nil) EngineScope {
        ArgumentNullException.ThrowIfNull(launch)
        let secrets = RuntimeSecrets.Open(launch, Redaction, openPersistentSecrets)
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
            SessionCreate.Register(registry)
            SessionResume.Register(registry)
            SessionClose.Register(registry)
            SessionQueries.Register(registry)
            SessionOptionsRpc.Register(registry)
            SessionSendRpc.Register(registry)
            SessionAbortRpc.Register(registry)
            SessionShutdownRpc.Register(registry)
            SessionLogRpc.Register(registry)
            FeatureFlagRpc.Register(registry)
            ModelQueries.Register(registry)
            ExternalToolRpc.Register(registry)
            ViewPermission.Register(registry)
            ReplayFinishRpc.Register(registry, launch)
        }
        for route in routes {
            if route.EngineHandled && route.Scope == "clientGlobal" &&
                route.WireName is (HostEventWire.Method or SessionLifecycleNotification.Method) {
                registry.RegisterEngineHandled(route.Scope, route.WireName)
            }
            if route.EngineHandled && route.Scope == "clientSession" && route.WireName == SessionEventDelivery.Method {
                registry.RegisterEngineHandled(route.Scope, route.WireName)
            }
        }
        let router = NativeRouter(routes, registry)
        let runtimeKnobs = knobs ?? EnvironmentKnobRegistry.Process
        let ripgrepDirectory = ShellEnvironment.RuntimeRipgrepDirectory(runtimeModulePath, launch.BundledBinaryRoot)
        let fetchStartup = FetchStartupEnvironment(environment, runtimeKnobs)
        let execution = ExecutionRouter(FeatureHooks, executionLaunchers ?? ExecutionLaunchers())
        let replay = FeatureHooks.ModelReplay.Lookup()
        let fetch = EngineFetch(launch, engineClock, fetchStartup.Read, fetchStartup.Warn, captureProviderProxy: captureProviderProxy,
            startupProxy: startupProxy, redaction: Redaction, credentialCommand: ProviderCredentialCommand(execution, secrets, engineClock),
            dial: dialOverride, resolve: resolveOverride,
            replayFactory: replayOverride ?? (if replay.IsCompiledOut { nil } else { replay.Provider }))
        var engine EngineScope
        try {
            lock gate {
                engine = EngineScope(this, launch, providerGates, router, servers, hosts, engineClock,
                    captureHostLogs, requestHooks, queries, environment, runtimeInstanceId ?? Guid.NewGuid(), completeLaunch != nil,
                    settings.Resolution, settings.Snapshot, settings.Sources, connectionToken, fetch, secrets,
                    execution, runtimeKnobs, ripgrepDirectory)
                if completeLaunch == nil { engine.IsPublished = true }
            }
        } catch (Exception) {
            fetch.Dispose()
            rethrow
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
        for key in fetchStartup.Warnings {
            Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.EngineFetch",
                "Could not load a TLS trust bundle configured by $key.", clock: engineClock)
        }
        if let ignored = engine.LaunchConfiguration.IgnoredSessionIdleTimeout {
            Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.SessionIdleSweep",
                "Ignoring --session-idle-timeout value '$ignored'; expected whole seconds.", clock: engineClock)
        }
        engine.StartIdleSweep()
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
        guard let engine = FindServer(serverId) else { return Task.FromResult(false) }
        if engine.IsInsideWork { return Task.FromResult(false) }
        try { engine.RequireExternalShutdownCaller() }
        catch (InvalidOperationException) { return Task.FromResult(false) }
        let start = engine.Clock.GetTimestamp()
        return ReportShutdownAsync(engine.Shutdown.WaitInProcessAsync(start))
    }

    @ProcessGlobalMutator
    internal func HostShutdownAsync(serverId uint32, completed Action[bool]? = nil) Task[bool] {
        var engine EngineScope
        var available bool
        lock gate {
            available = servers.TryGet(serverId, out engine) && engine.IsPublished &&
                hosts.TryGet(engine.HostId, out let host) && Object.ReferenceEquals(engine, host)
        }
        if !available {
            completed?.Invoke(false)
            return Task.FromResult(false)
        }
        return ReportShutdownAsync(engine.CloseHostAsync(completed))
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
    internal func ConnectionOpen(serverId uint32, deliver Action[ReadOnlyMemory[uint8]]?,
                                 completed Action? = nil, report Action[TeardownDiagnostic]? = nil) uint32 ->
        if deliver == nil { 0U } else {
            OpenManagedConnection(serverId, ConnectionTransport.InProcess, FramingKind.ContentLength,
                false, nil, completed, deliver, nil, report)
        }

    @ProcessGlobalMutator
    internal func ConnectionOpenTracked(serverId uint32, deliver Action[ReadOnlyMemory[uint8]]?,
                                        transport ConnectionTransport = ConnectionTransport.InProcess,
                                        framing FramingKind = FramingKind.ContentLength,
                                        inputEnded Action? = nil, completed Action? = nil,
                                        report Action[TeardownDiagnostic]? = nil, finalFrameLost Action? = nil) uint32 ->
        if deliver == nil { 0U } else {
            OpenManagedConnection(serverId, transport, framing, true, inputEnded, completed, deliver, nil, report,
                finalFrameLost)
        }

    @ProcessGlobalMutator
    internal func TcpConnectionOpenTracked(serverId uint32, sink IOutboundFrameSink, framing FramingKind,
                                           inputEnded Action, finalFrameLost Action?) uint32 ->
        OpenManagedConnection(serverId, ConnectionTransport.Tcp, framing, true, inputEnded, nil, nil, sink, nil,
            finalFrameLost)

    private func OpenManagedConnection(serverId uint32, transport ConnectionTransport, framing FramingKind, tracked bool,
                                       inputEnded Action?, completed Action?, deliver Action[ReadOnlyMemory[uint8]]?,
                                       sink IOutboundFrameSink?, report Action[TeardownDiagnostic]?,
                                       finalFrameLost Action? = nil) uint32 {
        if ManagedConnection.InCallback { return 0U }
        guard let engine = FindServer(serverId) else { return 0U }
        try {
            lock engine.SessionGate {
                let connection = engine.OpenConnection(authenticated: true, transport: transport)
                try {
                    let entry = ManagedConnection(connection, deliver, framing, tracked, inputEnded, completed, sink, report,
                        finalFrameLost)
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

    internal func ConnectionCloseAsync(id uint32) Task[bool] -> ReportCloseAsync(id, Limits.CAbiCloseQuiesceTimeout)

    internal func ConnectionCloseAndWaitAsync(id uint32, timeoutMs uint32) Task[bool] ->
        ReportCloseAsync(id, TimeSpan.FromMilliseconds(timeoutMs))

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

    private async func ReportCloseAsync(id uint32, budget TimeSpan) Task[bool] {
        if let entry = FindManaged(id) {
            if !(await entry.CloseAsync(budget).ConfigureAwait(false)) { return false }
            return RemoveManaged(id, entry)
        }
        return false
    }

    private func RemoveManaged(id uint32, entry ManagedConnection) bool ->
        managed.TryRemove(KeyValuePair[uint32, ManagedConnection](id, entry))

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
