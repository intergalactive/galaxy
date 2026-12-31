package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Ids
import Galaxy.Base.Protocol
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
import System.Linq
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum RequestShutdownPhase { Running, Preparing, Finalizing }

internal class EngineScope : IDisposable, IAsyncDisposable {
    internal let Process ProcessScope
    internal let Knobs EnvironmentKnobRegistry
    internal let RipgrepDirectory string?
    internal let ServerId uint32
    internal let HostId uint32
    internal let RuntimeInstanceId Guid
    internal let SessionStateRoot string?
    internal let SessionStateFiles LocalSessionStateFiles?
    internal let CacheDirectory string?
    internal let GlobalState JsonFileStore?
    private let launchConfiguration SetOnce[LaunchConfiguration] = SetOnce[LaunchConfiguration]()
    internal prop LaunchConfiguration LaunchConfiguration -> launchConfiguration.Value
    internal let ProviderGates ProviderGates
    internal let RuntimeSettings SettingsSnapshot
    internal let ManagedPolicySources ImmutableArray[(string?, string)]
    private let settingsResolution SettingsResolution
    private let providerConfigSources ImmutableArray[string]
    internal prop PromptConfigSources ImmutableArray[string] -> providerConfigSources
    internal let PromptAdditionalDirectories ImmutableArray[string]
    internal let Clock TimeProvider
    internal let Fetch EngineFetch
    internal let Secrets RuntimeSecrets
    internal let HostEvents EngineHostEvents
    internal let Router NativeRouter
    internal let Requests RequestPipeline
    internal let Shutdown ServerShutdown
    internal let Execution ExecutionRouter
    internal let Queries ServerQueries?
    internal let Token ConnectionToken?
    private var requestShutdown int32 = 0
    internal prop ShutdownPhase RequestShutdownPhase -> RequestShutdownPhase(Volatile.Read(in requestShutdown))
    internal prop Features IReadOnlyList[string] -> Router.Features
    internal let Environment SetOnce[EnvironmentSnapshot] = SetOnce[EnvironmentSnapshot]()
    private let completeHostLaunch bool
    internal var HostStderr HostStderrDestination? = nil
    internal prop OwnedStderr StderrLogSink? -> HostStderr?.Owner
    // Guarded by the process registry gate.
    internal var IsPublished bool = false
    internal let State ScopeSlots = ScopeSlots()
    internal let SessionGate object = Object()
    internal let SessionFlags SessionFeatureFlagRegistry = SessionFeatureFlagRegistry()
    private let ownedWork OwnedTaskDomain = OwnedTaskDomain()
    internal let Routes SessionRoutingRegistry
    internal let Connections WeakConnectionIndex = WeakConnectionIndex()
    // Keep active writers discoverable through the weak routing index during shutdown.
    private let activeWriters HashSet[ConnectionScope] = HashSet[ConnectionScope]()
    private let connectionDrains HashSet[Task] = HashSet[Task]()
    private let connectionClose TaskCompletionSource[[]Task] =
        TaskCompletionSource[[]Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let rejectionClose TaskCompletionSource[Task] =
        TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let hostClose TaskCompletionSource[Task[CloseSnapshot]] =
        TaskCompletionSource[Task[CloseSnapshot]](TaskCreationOptions.RunContinuationsAsynchronously)
    private let activeWork AsyncLocal[WorkFrame?] = AsyncLocal[WorkFrame?]()
    private var closed bool = false
    internal prop IsClosingLocked bool -> closed
    internal prop IsFinalizationClaimedLocked bool { get; private set; }
    private var direct ConnectionScope? = nil

    private sealed class WorkFrame(context AsyncLocal[WorkFrame?], parent WorkFrame?, closeHook bool) : IDisposable {
        private var active int32 = 1
        internal let Parent WorkFrame? = parent
        internal let IsCloseHook bool = closeHook
        internal prop IsActive bool -> Volatile.Read(in active) != 0

        public func Dispose() {
            Volatile.Write(ref active, 0)
            context.Value = Parent
        }
    }

    internal prop IsInsideWork bool -> HasActiveWork(closeHooksOnly: false)

    private func HasActiveWork(closeHooksOnly bool) bool {
        var frame = activeWork.Value
        while frame != nil {
            if frame.IsActive && (!closeHooksOnly || frame.IsCloseHook) { return true }
            frame = frame.Parent
        }
        return false
    }

    internal func EnterWork() IDisposable -> PushWork(closeHook: false)

    internal func EnterCloseHook() IDisposable -> PushWork(closeHook: true)

    private func PushWork(closeHook bool) IDisposable {
        // A captured execution context may retain the frame, but not its active lifetime.
        let frame = WorkFrame(activeWork, activeWork.Value, closeHook)
        activeWork.Value = frame
        return frame
    }

    internal async func InvokeWorkAsync(invoke Func[Task]) Task {
        using let work = EnterWork()
        let pending = invoke()
        await pending.ConfigureAwait(false)
    }

    internal async func InvokeWorkAsync[T](invoke Func[Task[T]]) Task[T] {
        using let work = EnterWork()
        let pending = invoke()
        return await pending.ConfigureAwait(false)
    }

    private sealed class CloseSnapshot(sessions List[SessionScope], finalization Task) {
        internal let Sessions List[SessionScope] = sessions
        internal let Finalization Task = finalization
    }

    // Called under the process gate; neither id is observable until both are ready.
    internal init(process ProcessScope, launch LaunchConfiguration, providerGates ProviderGates, router NativeRouter,
                  servers IdTable[EngineScope], hosts IdTable[EngineScope], clock TimeProvider,
                  captureHostLogs bool, requestHooks RequestPipelineHooks?, queries ServerQueries?,
                  environment EnvironmentSnapshot?, runtimeInstanceId Guid, completeHostLaunch bool,
                  settingsResolution SettingsResolution, runtimeSettings SettingsSnapshot,
                  policySources ImmutableArray[(string?, string)], connectionToken ConnectionToken?, fetch EngineFetch,
                  secrets RuntimeSecrets, execution ExecutionRouter, knobs EnvironmentKnobRegistry,
                  ripgrepDirectory string?) {
        Process = process
        Knobs = knobs
        RipgrepDirectory = ripgrepDirectory
        Fetch = fetch
        Secrets = secrets
        Execution = execution
        this.completeHostLaunch = completeHostLaunch
        if !completeHostLaunch { SetLaunchConfiguration(launch) }
        RuntimeInstanceId = runtimeInstanceId
        if let data = launch.DataDirectory {
            SessionStateRoot = Path.Combine(data, PersistenceLayout.SessionState)
            SessionStateFiles = LocalSessionStateFiles(SessionStateRoot!!, execution)
            CacheDirectory = Path.Combine(data, PersistenceLayout.Cache)
            GlobalState = PersistenceLayout.OpenGlobalState(data, clock)
        } else {
            SessionStateRoot = nil
            SessionStateFiles = nil
            CacheDirectory = nil
            GlobalState = nil
        }
        if environment != nil { Environment.SetOrThrow(environment) }
        ProviderGates = providerGates
        this.settingsResolution = settingsResolution
        providerConfigSources = launch.ConfigSources.Select(path -> Path.GetFullPath(path)).ToImmutableArray()
        PromptAdditionalDirectories = launch.AdditionalDirectories
        RuntimeSettings = runtimeSettings
        ManagedPolicySources = policySources
        Clock = clock
        Routes = SessionRoutingRegistry(SessionGate, clock, observe: ForwardSessionEvent)
        Router = router
        Queries = queries
        Token = connectionToken
        Requests = RequestPipeline(this, requestHooks ?? RequestPipelineHooks())
        Shutdown = ServerShutdown(this)
        HostId = hosts.Allocate(this)
        try {
            ServerId = servers.Allocate(this)
        } catch (Exception) {
            let _ = hosts.Release(HostId)
            rethrow
        }
        try {
            HostEvents = process.HostEvents.Attach(this, captureHostLogs)
        } catch (Exception) {
            let _ = servers.Release(ServerId)
            let _ = hosts.Release(HostId)
            rethrow
        }
    }

    internal func SetLaunchConfiguration(config LaunchConfiguration) {
        ArgumentNullException.ThrowIfNull(config)
        launchConfiguration.SetOrThrow(config)
    }

    internal func CreateOwnedTaskScope() OwnedTaskScope -> ownedWork.CreateScope()

    private sealed class PowerShellWarmup(owner OwnedTaskScope) {
        private var work OwnedTaskHandle? = nil

        internal func Start(run Func[CancellationToken, Task]) {
            work = HostEventWorkers.Start(() -> owner.Spawn(run))
        }

        internal func RequestShutdown() {
            if let spawned = work {
                if !spawned.IsCompleted { owner.RequestShutdown() }
            }
        }

        internal func JoinAsync(clock TimeProvider) Task ->
            owner.RequestDisposal().WaitAsync(Limits.ServerShutdownTimeout, clock)
    }

    private var powerShellPrewarm PowerShellWarmup? = nil
    internal prop PowerShellPrewarmEnabled bool

    internal func StartPowerShellPrewarm() {
        if !PowerShellPrewarmEnabled { return }
        lock SessionGate {
            if IsFinalizationClaimedLocked || powerShellPrewarm != nil { return }
            let owner = CreateOwnedTaskScope()
            let prewarm = PowerShellWarmup(owner)
            try {
                prewarm.Start(PrewarmPowerShellAsync)
                powerShellPrewarm = prewarm
            } catch (TaskSchedulerException) {
                owner.Dispose()
            }
        }
    }

    private func PrewarmPowerShellAsync(token CancellationToken) Task {
        let environment = ShellResolver.ProbeEnvironment(Knobs)
        let path = ShellResolver.FindPowerShell(environment)
        if path == nil { return Task.CompletedTask }
        return Process.ShellResolution.PrewarmAsync(Execution.Bind(ExecutionPlacement.Host), path,
            AppContext.BaseDirectory, environment, Clock, token)
    }

    private var idleSweep SessionIdleSweep? = nil
    internal prop IdleSweep SessionIdleSweep? {
        get { lock SessionGate { return idleSweep } }
    }

    // Runs once the launch configuration is final; a closed engine never starts the sweep.
    internal func StartIdleSweep() {
        guard let timeout = LaunchConfiguration.SessionIdleTimeout else { return }
        let sweep = SessionIdleSweep(this, timeout)
        lock SessionGate {
            if closed || idleSweep != nil { return }
            idleSweep = sweep
        }
        sweep.Start()
    }

    private func ForwardSessionEvent(record RecordedSessionEvent) {
        if Router.FindOutbound(SessionEventDelivery.Method) == nil &&
            Router.FindOutbound(SessionLifecycleNotification.Method) == nil { return }
        let start = Clock.GetTimestamp()
        let payloadBytes = record.DeliveryPayloadBytes
        lock SessionGate {
            if let route = Routes.FindForDelivery(record.Key) {
                route.Scope.EventDelivery.OfferLocked(record, start, payloadBytes)
            }
        }
    }

    internal func BroadcastSessionUpdate(record RecordedSessionEvent) {
        lock SessionGate {
            if let route = Routes.FindForDelivery(record.Key) {
                BroadcastLifecycleLocked(route, "session.updated", record.Timestamp)
            }
        }
    }

    private func BroadcastLifecycleLocked(route LiveSession, type string, modifiedTime string) {
        if route.Scope.CreateGenerationLocked == CreateGeneration.Aborted ||
            Router.FindOutbound(SessionLifecycleNotification.Method) == nil { return }
        if let pending = route.Scope.PendingCreateLifecycleLocked {
            let body = SessionLifecycleNotification.Encode(route, type, modifiedTime)
            if !pending.TryAdd(body) {
                route.Scope.EventDelivery.FailCreateGateLocked()
                return
            }
            for connection in Connections.Snapshot() { connection.StageLifecycleForClaimLocked(route.Scope, body) }
            return
        }
        var body ReadOnlyMemory[uint8]? = nil
        for connection in Connections.Snapshot() {
            if connection.ReceivesLifecycleLocked {
                body ??= SessionLifecycleNotification.Encode(route, type, modifiedTime)
                connection.HandoffLifecycleLocked(route.Scope, body.Value)
            }
        }
    }

    internal func CommitCreateLifecycleLocked(session SessionScope, creator ConnectionScope) {
        if session.CreateGenerationLocked != CreateGeneration.AwaitingReply { return }
        session.CreateGenerationLocked = CreateGeneration.Committed
        let pending = session.PendingCreateLifecycleLocked!!
        session.PendingCreateLifecycleLocked = nil
        for connection in Connections.Snapshot() {
            if !Object.ReferenceEquals(connection, creator) { connection.CommitObservedLifecycleLocked(session, pending) }
        }
    }

    internal func BeginShutdownPreparation() {
        Volatile.Write(ref requestShutdown, int32(RequestShutdownPhase.Preparing))
    }

    internal func LatchShutdown() bool {
        lock SessionGate {
            if closed { return false }
            let _ = Interlocked.CompareExchange(ref requestShutdown, int32(RequestShutdownPhase.Finalizing), int32(RequestShutdownPhase.Running))
            return true
        }
    }

    internal func FinishShutdownPreparation() {
        let _ = Interlocked.Exchange(ref requestShutdown, int32(RequestShutdownPhase.Finalizing))
    }

    internal func OpenConnection(authenticated bool = false, extension bool = false,
        transport ConnectionTransport = ConnectionTransport.Tcp, supervisedHost bool = false) ConnectionScope {
        if supervisedHost && (transport != ConnectionTransport.InProcess || extension) {
            throw ArgumentException("Only a non-extension in-process connection can belong to a supervised host.", "transport")
        }
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            let connection = Process.OpenConnection(this, authenticated, extension, transport, supervisedHost)
            Connections.Add(connection)
            return connection
        }
    }

    internal func OpenDirectConnection() ConnectionScope {
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            if let connection = direct {
                return connection
            }
            let connection = ConnectionScope(this, 0U, true, false, ConnectionTransport.InProcess)
            direct = connection
            return connection
        }
    }

    internal func SnapshotConnections() List[ConnectionScope] {
        lock SessionGate { return Connections.Snapshot() }
    }

    internal func TrackConnectionWriterLocked(connection ConnectionScope, writer OutboundFrameWriter) {
        let _ = activeWriters.Add(connection)
        writer.OnCompleted(() -> {
            lock SessionGate {
                let _ = activeWriters.Remove(connection)
            }
        })
    }

    internal func ResolveFeatureFlags(isExperimentalMode bool?, hostBase IReadOnlyDictionary[string, bool]?,
                                      settings SettingsSnapshot, overlay IReadOnlyDictionary[string, bool]?,
                                      overrides IReadOnlyDictionary[string, bool]?) SessionFeatureFlags ->
        FeatureFlagResolver.ResolveSession(ProviderGates, isExperimentalMode ?? settingsResolution.NamedExperimental, hostBase,
            FeatureFlagResolver.CombineSettings(settings, overlay), overrides)

    internal func OpenSession(caller CancellationToken, isExperimentalMode bool? = nil,
                              hostBase IReadOnlyDictionary[string, bool]? = nil,
                              settings IReadOnlyDictionary[string, bool]? = nil,
                              overrides IReadOnlyDictionary[string, bool]? = nil, owner ConnectionScope? = nil,
                              mirroredState JsonElement = default(JsonElement), localContext LocalSessionContext? = nil,
                              publicId string? = nil, nativeId string? = nil,
                              disposeResource Func[SessionShutdownKind, CancellationToken, Task]? = nil,
                              cwd string? = nil, enableConfigDiscovery bool = false, trusted bool = false,
                              includeClaudeSettings bool = true, clientManagedSettings JsonElement? = nil,
                              enforceManagedModelDefaults bool = false, settingsOptions JsonElement? = nil,
                              allowNativeAlias bool = false, routeMetadata SessionRouteMetadata? = nil,
                              sessionOptions JsonElement? = nil, suppressStart bool = false,
                              operation SessionConstructionOperation? = nil,
                              construction SessionCreatePlan? = nil, dispatch RequestDispatch? = nil) SessionScope {
        caller.ThrowIfCancellationRequested()
        let largeOutput = construction?.LargeOutput ?? LargeOutputConfig.PrepareOption(sessionOptions) ?? LargeOutputConfig.Unset
        let provider = SessionProviderOptions.Read(sessionOptions)
        let id = publicId ?? nativeId ?? SessionId.Mint()
        let native = nativeId ?? id
        if !SessionId.IsValid(id) { throw ArgumentException("Invalid session id.", "publicId") }
        if !SessionId.IsValid(native) || (!allowNativeAlias && id != native) {
            throw ArgumentException("Invalid native id or native id differs from the public id.", "nativeId")
        }
        let reader = Process.FeatureHooks.RepositorySettingsReader.Lookup()
        var read Func[string, int32, ReadOnlyMemory[uint8]?]? = nil
        if !reader.IsCompiledOut { read = reader.Provider.ReadSettings }
        let repo = RepositorySettingsResolver.Resolve(cwd, enableConfigDiscovery, trusted, read, includeClaudeSettings)
        let resolved = if !enableConfigDiscovery && clientManagedSettings == nil && !enforceManagedModelDefaults && settingsOptions == nil {
            RuntimeSettings
        } else {
            let safeOptions = if let options = settingsOptions { WithoutProviderOptions(options) } else { nil }
            settingsResolution.Resolve(repo, safeOptions, clientManagedSettings, enforceManagedModelDefaults)
        }
        let flags = ResolveFeatureFlags(isExperimentalMode, hostBase, resolved, settings, overrides)
        var plan ProviderConfiguration? = nil
        var registry ProviderRegistry? = nil
        let warnings = List[string]()
        try {
            if provider != nil {
                plan = ValidateSessionProvider(provider, id, resolved, flags, warnings.Add)
            } else {
                registry = BuildNamedRegistry(sessionOptions, resolved, flags, id, warnings.Add)
            }
            let requested = provider?.Model ?? SessionProviderOptions.ExplicitModel(sessionOptions) ?? construction?.Model
            SessionProviderOptions.RequireTopLevelModel(requested, plan, Process.Catalog)
            let selection = registry?.SelectInitial(requested, settingsResolution.NamedModel) ??
                ModelSelection.Resolve(Process.Catalog, true, sessionModel: requested,
                    singleProvider: ProviderInstance.Single(plan!!), configModel: settingsResolution.NamedModel)
            if selection.Model != requested {
                SessionProviderOptions.RequireTopLevelModel(selection.Model, plan, Process.Catalog)
            }
            let wireApi = plan?.WireApi ?? (if let key = selection.Identity?.Provider { registry?.Resolve(key).Configuration.WireApi } else { nil })
            if registry == nil {
                registry = ProviderRegistry([]ProviderInstance{ProviderInstance.Single(plan!!, selection.Model)},
                    Fetch.Admission, Process.Catalog)
                plan = nil
            }
            let loop = TurnLoopConfig.Resolve(resolved, sessionOptions, wireApi, construction?.RetryCodes)
            let creatingClientName = if let options = sessionOptions { EventEmissionFields.Text(options, "clientName") } else { nil }
            let session = PublishSession(caller, owner, mirroredState, localContext, id, native, disposeResource, routeMetadata,
                flags, resolved, repo, loop, selection, cwd, creatingClientName, suppressStart,
                operation, construction, ref registry, dispatch, sessionOptions, largeOutput)
            WriteProviderWarnings(warnings, session.PublicId)
            selection.Report((level, message) -> WriteProviderDiagnostic(level, message, session.PublicId))
            return session
        } catch (Exception) {
            WriteProviderWarnings(warnings, nil)
            rethrow
        } finally {
            registry?.Dispose()
            plan?.Dispose()
        }
    }

    private func WithoutProviderOptions(options JsonElement) JsonElement ->
        SessionPreparation.WithoutMember(SessionPreparation.WithoutMember(
            SessionPreparation.WithoutMember(options, "provider"), "providers"), "models")

    internal func OpenServerProviderRegistry() ProviderRegistry ->
        BuildNamedRegistry(nil, RuntimeSettings, nil, nil, warning -> WriteProviderWarning(warning, nil))

    internal func SelectServerToolModel(providers ProviderRegistry, requested string?) ModelIdentity? ->
        if requested == nil { providers.BindRunModel(providers.SelectInitial(nil, settingsResolution.NamedModel).Identity, nil) }
        else { providers.BindRunModel(nil, requested) }

    private func BuildNamedRegistry(options JsonElement?, settings SettingsSnapshot, flags SessionFeatureFlags?,
                                    id string?, warning Action[string]) ProviderRegistry {
        let requestWarning = if id == nil { warning } else { Action[string](SessionProviderWarnings(this, id).Write) }
        return NamedProviderRows.Build(providerConfigSources, options, Process.Catalog, Fetch.Admission,
            config -> ProviderConfiguration.Validate(config, Process.Redaction, warning, warnRequest: requestWarning,
                modelFamily: settings.ModelFamily, flags: flags), warning, ProviderGates)
    }

    private func WriteProviderWarnings(warnings List[string], sessionId string?) {
        for warning in warnings { WriteProviderWarning(warning, sessionId) }
    }

    private func ValidateSessionProvider(provider SessionProviderOptions, id string, settings SettingsSnapshot,
                                         flags SessionFeatureFlags, warn Action[string]) ProviderConfiguration {
        try {
            return ProviderConfiguration.Validate(provider.Config, Process.Redaction, warn,
                warnRequest: SessionProviderWarnings(this, id).Write, modelFamily: settings.ModelFamily,
                flags: flags, singleProvider: true)
        } catch (error ProviderHttpConfigurationException) {
            throw SessionProviderOptions.Invalid(error.Message)
        }
    }

    private func WriteProviderWarning(warning string, sessionId string?) ->
        WriteProviderDiagnostic(RuntimeLogLevel.Warn, warning, sessionId)

    private func WriteProviderDiagnostic(level RuntimeLogLevel, message string, sessionId string?) {
        let fields = if sessionId == nil { default(JsonElement) } else {
            let encoded = JsonEncodedText.Encode(sessionId).ToString()
            JsonElement.Parse("{\"session_id\":\"$encoded\"}")
        }
        Process.Logging.Write(level, "provider", message, fields, engine: this)
    }

    private sealed class SessionProviderWarnings(engine EngineScope, sessionId string) {
        internal func Write(warning string) { engine.WriteProviderWarning(warning, sessionId) }
    }

    private func PublishSession(caller CancellationToken, owner ConnectionScope?, mirroredState JsonElement,
                                localContext LocalSessionContext?, id string, native string,
                                disposeResource Func[SessionShutdownKind, CancellationToken, Task]?,
                                routeMetadata SessionRouteMetadata?, flags SessionFeatureFlags,
                                resolved SettingsSnapshot, repo RepositorySettings, loop TurnLoopConfig,
                                selection ModelSelectionResult, cwd string?, creatingClientName string?, suppressStart bool,
                                operation SessionConstructionOperation?, construction SessionCreatePlan?,
                                ref registry ProviderRegistry?, dispatch RequestDispatch?, sessionOptions JsonElement?,
                                largeOutput LargeOutputConfig) SessionScope {
        let startedAt = Clock.GetUtcNow()
        using let work = EnterWork()
        using let lockOwner = LockOwnerScope.Enter()
        using let pin = Routes.Lifecycle.PinSession(id)
        if operation == nil && pin.Locks.Lifecycle.IsWriteLockHeldByCurrentFlow {
            throw InvalidOperationException("Cannot construct a session inside its lifecycle operation.")
        }
        operation?.RequireWriter(pin.Locks)
        using let lifecycle = if operation != nil { nil } else {
            pin.Locks.Lifecycle.TryAcquireWrite("construct session") ??
                throw InvalidOperationException("The session id already has a lifecycle operation.")
        }
        var session SessionScope? = nil
        try {
            {
                var preparation AdmissionLease
                lock SessionGate {
                    RequireSessionConstructionLocked(owner, caller)
                    Routes.RequireAvailable(id, native)
                    session = SessionScope(this, flags, if operation == nil { caller } else { CancellationToken.None },
                        mirroredState, localContext, id, native, disposeResource,
                        resolved, repo, loop, registry!!, selection)
                    registry = nil
                    let staged = session
                    operation?.Stage(staged, () -> ActivateConstructed(staged, owner, caller, startedAt, suppressStart, construction,
                        dispatch, sessionOptions, operation))
                    let route = Routes.Reserve(staged, startedAt, routeMetadata ?? SessionRouteMetadata(), cwd,
                        creatingClientName, largeOutput, sessionOptions ?? default(JsonElement), streaming: construction?.Streaming ?? true)
                    staged.Route = route
                    if construction != nil && owner != nil && !owner.IsDirect {
                        if dispatch != nil {
                            staged.CreateGenerationLocked = CreateGeneration.AwaitingReply
                            staged.PendingCreateLifecycleLocked = CreateEventGate()
                        }
                        owner.AddCreatedAttachmentLocked(staged, sessionOptions, dispatch, constructing: true,
                            callbackFlags: construction.CallbackFlags)
                    }
                    preparation = route.Lifetime.TryAdmit()!!
                    operation?.HoldPreparation(preparation)
                }
                // Operation-owned setup keeps its lease until the outer host call returns.
                using let preparing = if operation == nil { preparation } else { nil }
                construction?.Apply(session!!, owner)
                Process.SessionHost.PrepareSessionRoute(session!!)
            }
            let staged = session!!
            if operation == nil {
                ActivateConstructed(staged, owner, caller, startedAt, suppressStart, construction, dispatch, sessionOptions)
            }
            return staged
        } catch (error Exception) {
            if session != nil && operation == nil {
                try { session.AbortUnpublished(lifecycle!!) }
                catch (cleanup Exception) {
                    throw AggregateException("Session construction and rollback failed.", error, cleanup)
                }
            }
            rethrow
        }
    }

    private func ActivateConstructed(staged SessionScope, owner ConnectionScope?, caller CancellationToken,
                                     startedAt DateTimeOffset, suppressStart bool, construction SessionCreatePlan?,
                                     dispatch RequestDispatch?, sessionOptions JsonElement?,
                                     operation SessionConstructionOperation? = nil) {
        lock SessionGate {
            RequireSessionConstructionLocked(owner, caller)
            if staged.IsClosing || staged.Tasks.IsShuttingDown { throw ObjectDisposedException("SessionScope") }
            let route = staged.Route!!
            let start = if suppressStart { nil } else {
                SessionStartEventBuilder(staged.PublicId, 1, "galaxy", BuildIdentity.Version,
                    startedAt.UtcDateTime.ToString("O", CultureInfo.InvariantCulture))
            }
            if start != nil && construction != nil { construction.ConfigureStart(start) }
            if construction == nil && owner != nil && !owner.IsDirect {
                owner.AddCreatedAttachmentLocked(staged, sessionOptions, dispatch, constructing: true)
            }
            Routes.Activate(route.Key, start, caller)
            if construction != nil {
                try { Process.SessionHost.SessionCreated(staged) }
                catch (Exception) {
                    // Hide the activated route before releasing the gate. The lifecycle operation runs cleanup after releasing its writer.
                    let _ = operation?.ClaimRollback()
                    rethrow
                }
                BroadcastLifecycleLocked(route, "session.created",
                    route.Events.LastDurableTimestamp() ?? SessionLifecycleNotification.FormatTime(startedAt))
            }
        }
    }

    private func RequireSessionConstructionLocked(owner ConnectionScope?, caller CancellationToken) {
        caller.ThrowIfCancellationRequested()
        if closed { throw ObjectDisposedException("EngineScope") }
        if ShutdownPhase != RequestShutdownPhase.Running {
            throw StructuredRequestException(RequestAdmission.ShuttingDown())
        }
        if owner != nil && !object.ReferenceEquals(owner.Engine, this) {
            throw ArgumentException("Connection belongs to another engine.", "owner")
        }
        owner?.RequireRegistrationOpenLocked()
    }

    internal func FindSession(publicId string) SessionScope? {
        lock SessionGate { return FindSessionLocked(publicId) }
    }

    private var foreground (ConnectionScope, string)? = nil

    internal prop ForegroundSession string? {
        get { lock SessionGate { return foreground?.Item2 } }
    }

    internal func SetForeground(connection ConnectionScope, publicId string, token CancellationToken) {
        lock SessionGate {
            token.ThrowIfCancellationRequested()
            connection.RequireRegistrationOpenLocked()
            if FindOpenableSessionLocked(publicId) == nil { throw SessionQueries.Missing(publicId) }
            foreground = (connection, publicId)
        }
    }

    internal func ClearForegroundLocked(connection ConnectionScope) {
        if Object.ReferenceEquals(foreground?.Item1, connection) { foreground = nil }
    }

    internal func FindOpenableSession(publicId string) SessionScope? {
        lock SessionGate { return FindOpenableSessionLocked(publicId) }
    }

    internal func IsSessionRequestVisibleLocked(session SessionScope, method string) bool ->
        IsSessionLiveLocked(session) && (!SessionQueries.RequiresCommittedSession(method) ||
            (session.CreateGenerationLocked == CreateGeneration.Committed && !session.AttachmentCloseClaimed))

    private func FindOpenableSessionLocked(publicId string) SessionScope? {
        let session = FindSessionLocked(publicId)
        return if session != nil && session.CreateGenerationLocked == CreateGeneration.Committed &&
            !session.AttachmentCloseClaimed { session } else { nil }
    }

    internal func AttachLiveSessionAsync(id string, owner ConnectionScope, token CancellationToken) Task[SessionAttachResult] ->
        Routes.Lifecycle.RunSessionAsync[SessionAttachResult](id, false, false,
            _ -> Task.FromResult(AttachLiveSessionLocked(id, owner, token)), token)

    private func AttachLiveSessionLocked(id string, owner ConnectionScope, token CancellationToken) SessionAttachResult {
        lock SessionGate {
            RequireSessionConstructionLocked(owner, token)
            let session = FindOpenableSessionLocked(id)
            return if session == nil {
                SessionAttachResult("not_found")
            } else { SessionAttachResult("opened", owner.AttachLiveSessionLocked(session)) }
        }
    }

    internal func RequireResumeTargetLocked(session SessionScope, owner ConnectionScope, token CancellationToken) {
        RequireSessionConstructionLocked(owner, token)
        if FindOpenableSessionLocked(session.PublicId) != session {
            throw InvalidOperationException("active session handle changed")
        }
    }

    internal func RequireResumeCommitLocked(session SessionScope, route LiveSession, owner ConnectionScope, token CancellationToken) {
        RequireSessionConstructionLocked(owner, token)
        if session.Route != route || session.IsClosing || session.Tasks.IsShuttingDown || session.AttachmentCloseClaimed {
            throw InvalidOperationException("active session handle changed")
        }
    }

    internal func ResolveWarmResumeModel(session SessionScope, options JsonElement) ModelSelectionResult {
        if options.TryGetProperty("provider", out _) || SessionProviderOptions.HasNamedRows(options) {
            throw SessionCreate.Invalid("Cannot override provider bindings on warm resume.")
        }
        let requested = SessionProviderOptions.ExplicitModel(options)
        if requested == nil || requested == session.ModelSelection.Model { return session.ModelSelection }
        SessionProviderOptions.RequireTopLevelModel(requested, nil, Process.Catalog)
        return session.Providers.SelectInitial(requested, settingsResolution.NamedModel)
    }

    private func ValidateLiveProviderOptions(session SessionScope, options JsonElement) {
        if let provider = SessionProviderOptions.Read(options) {
            using let validated = ValidateSessionProvider(provider, session.PublicId, session.Settings, session.FeatureFlags, _ -> {})
            SessionProviderOptions.RequireTopLevelModel(provider.Model, validated, Process.Catalog)
        } else if SessionProviderOptions.HasNamedRows(options) {
            using let named = BuildNamedRegistry(options, session.Settings, session.FeatureFlags, session.PublicId, _ -> {})
            let _ = named.SelectInitial(SessionProviderOptions.ExplicitModel(options), settingsResolution.NamedModel)
        }
    }

    internal func AdoptCreatedSession(id string, owner ConnectionScope, trust bool, token CancellationToken,
                                     ceiling SessionToolPolicy?, settings SessionCreatePlan) JsonElement? {
        var live SessionScope?
        lock SessionGate {
            RequireSessionConstructionLocked(owner, token)
            live = FindSessionLocked(id)
            if live != nil && trust {
                throw SessionCreate.Invalid("trustWorkingDirectory cannot be set on an already-live session.")
            }
        }
        if live == nil {
            let _ = SessionProviderOptions.Read(settings.Options)
            return nil
        }
        ValidateLiveProviderOptions(live, settings.Options)
        let route = live.Route!!
        for {
            let tools = route.Tools.ReadConfiguration(route)
            if ceiling != nil && !tools.Policy.IsWithin(ceiling) {
                throw SessionCreate.Invalid("The live session's tool policy exceeds the creator's policy.")
            }
            let model = live.ModelSelection
            let effective = route.Tools.EffectiveModel
            let refreshed = tools.BuildSurface(route, effective ?? model.Identity, discoverMcp: true)
            lock SessionGate {
                RequireSessionConstructionLocked(owner, token)
                let session = FindSessionLocked(id)
                if session == nil { return nil }
                if !object.ReferenceEquals(live, session) {
                    throw InvalidOperationException("The session changed during create validation.")
                }
                if !object.ReferenceEquals(tools, route.Tools.ReadConfiguration(route)) ||
                    !object.ReferenceEquals(model, live.ModelSelection) || !object.ReferenceEquals(effective, route.Tools.EffectiveModel) {
                    continue
                }
                let descriptor = route.Metadata.Descriptor
                let result = if descriptor.ValueKind == JsonValueKind.Undefined {
                    SessionCreatePlan.Describe(route)
                } else { descriptor }
                let response = SessionCreatePlan.RefreshToolDescriptor(result, refreshed)
                if !owner.IsDirect { owner.AttachCreatedSessionLocked(session, settings) }
                return response
            }
        }
    }

    internal func TryOfferSessionLog(publicId string, mailbox HostLogMailbox, safeId string, payload []uint8) bool {
        if !Monitor.TryEnter(SessionGate) { return false }
        try {
            let session = FindSessionLocked(publicId)
            return session != nil && !session.CallerCancellation.IsCancellationRequested &&
                mailbox.TryOffer(safeId, payload)
        } finally {
            Monitor.Exit(SessionGate)
        }
    }

    internal func TryBridgeSessionLog(publicId string, notice SessionLogNotice) bool {
        if !Monitor.TryEnter(SessionGate) { return false }
        try {
            let session = FindSessionLocked(publicId)
            return session != nil && !session.CallerCancellation.IsCancellationRequested &&
                HostEvents.SessionLogs.TryOffer(session.Route!!, notice)
        } finally {
            Monitor.Exit(SessionGate)
        }
    }

    private func FindSessionLocked(publicId string) SessionScope? {
        if closed { return nil }
        let session = Routes.Find(publicId)?.Scope
        return if session != nil && !session.IsClosing && !session.Tasks.IsShuttingDown { session } else { nil }
    }

    // Admission and attachment publication share one short critical section.
    internal func RequireSessionLocked(session SessionScope) {
        if !Object.ReferenceEquals(session.Engine, this) {
            throw ArgumentException("Session belongs to another engine.", "session")
        }
        if !IsSessionLiveLocked(session) {
            throw ObjectDisposedException("SessionScope")
        }
    }

    internal func IsSessionLiveLocked(session SessionScope) bool ->
        !closed && !session.IsClosing && !session.Tasks.IsShuttingDown &&
        Routes.IsCurrent(session.Route!!.Key)

    internal func TryAdmitRawHostEvent(session SessionScope) AdmissionLease? {
        lock SessionGate {
            if !IsSessionLiveLocked(session) || session.CallerCancellation.IsCancellationRequested { return nil }
            return Routes.TryAdmit(session.Route!!.Key)
        }
    }

    internal func SnapshotSessionsForShutdown() []SessionScope {
        let snapshot = Routes.SnapshotScopes().ToArray()
        Array.Sort(snapshot, (left, right) -> StringComparer.Ordinal.Compare(left.PublicId, right.PublicId))
        return snapshot
    }

    internal func RequireExternalShutdownCaller() -> ownedWork.ThrowIfReentrantShutdown()

    internal func TrackConnectionDrainLocked(drain Task) {
        let _ = connectionDrains.Add(drain)
    }

    internal func RemoveConnectionDrain(drain Task) {
        lock SessionGate {
            let _ = connectionDrains.Remove(drain)
        }
    }

    private func SnapshotConnectionDrains() []Task {
        lock SessionGate {
            return connectionDrains.ToArray()
        }
    }

    private func BeginClaimedClose(flushHostEvents bool) List[SessionScope] {
        var closing List[SessionScope]
        var connections List[ConnectionScope]
        var directConnection ConnectionScope?
        var sweep SessionIdleSweep?
        lock SessionGate {
            closed = true
            directConnection = direct
            direct = nil
            closing = Routes.SnapshotScopes(includeConstructing: true)
            connections = Connections.Snapshot()
            sweep = idleSweep
        }
        sweep?.Dispose()
        powerShellPrewarm?.RequestShutdown()
        Fetch.Dispose()
        rejectionClose.SetResult(Requests.Stop())
        directConnection?.Dispose()
        Process.CloseEngine(this, connections, drainHostEvents: flushHostEvents)
        connectionClose.SetResult(SnapshotConnectionDrains())
        return closing
    }

    private func StartLoggingClose() Task {
        try {
            if completeHostLaunch { return Process.Logging.FlushHostLoggingAsync(HostStderr, Clock) }
            return Task.CompletedTask
        } catch (error Exception) {
            return Task.FromException(error)
        }
    }

    public func Dispose() {
        let _ = TryStartClose(flushHostEvents: false)
    }

    internal async func CloseHostAsync(completed Action[bool]? = nil) Task[bool] {
        var started = false
        try {
            if !IsInsideWork {
                RequireExternalShutdownCaller()
                started = TryStartClose(flushHostEvents: true, completed: completed)
            }
        } finally {
            if !started { completed?.Invoke(false) }
        }
        if !started { return false }
        let closing = await hostClose.Task.Unwrap().ConfigureAwait(false)
        await closing.Finalization.ConfigureAwait(false)
        return true
    }

    private func TryStartClose(flushHostEvents bool, deferClose bool = false, completed Action[bool]? = nil) bool {
        if !TryClaimHostFinalization(out let attempt) { return false }
        let closing = if deferClose {
            Task.Run[CloseSnapshot](() -> RunClaimedCloseAsync(attempt, flushHostEvents, completed))
        } else { RunClaimedCloseAsync(attempt, flushHostEvents, completed) }
        PublishHostClose(closing)
        return true
    }

    private func PublishHostClose(closing Task[CloseSnapshot]) {
        hostClose.SetResult(closing)
        ObserveClose(closing)
    }

    private func ObserveClose(closing Task) {
        closing.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = closing.Exception })
    }

    private async func RunClaimedCloseAsync(attempt ServerShutdown.Attempt?, flushHostEvents bool,
                                           completed Action[bool]?) Task[CloseSnapshot] {
        var sessions List[SessionScope]
        try {
            if attempt != nil {
                await attempt.CancelAndDrainAsync(Clock.GetTimestamp(), Limits.AbortedShutdownDrainTimeout).ConfigureAwait(false)
            }
            sessions = BeginClaimedClose(flushHostEvents)
        } catch (Exception) {
            completed?.Invoke(false)
            rethrow
        }
        return CaptureClose(sessions, StartFinalization(sessions, flushHostEvents, completed))
    }

    private func StartFinalization(sessions List[SessionScope], flushHostEvents bool, completed Action[bool]?) Task {
        let draining = if flushHostEvents { StartSessionPublicationDrain(sessions) } else { Task.CompletedTask }
        let finalizing = CaptureFinalizationFailureAsync(FinalizeHostAsync(sessions), flushHostEvents, draining)
        return FinishHostCloseAsync(finalizing, completed)
    }

    private func StartSessionPublicationDrain(sessions List[SessionScope]) Task {
        let closing = Task.WhenAll(sessions.Select(session -> session.CloseCompletion))
        // A timed-out join must not abandon observation of the underlying session closes.
        ObserveClose(closing)
        return closing.WaitAsync(Limits.ServerShutdownTimeout, Clock)
    }

    private func CaptureClose(sessions List[SessionScope], finalization Task) CloseSnapshot {
        ObserveClose(finalization)
        return CloseSnapshot(sessions, finalization)
    }

    private func TryClaimHostFinalization(out attempt ServerShutdown.Attempt?) bool {
        lock SessionGate {
            attempt = nil
            if closed || IsFinalizationClaimedLocked { return false }
            HostStderr?.BeginClose()
            IsFinalizationClaimedLocked = true
            FinishShutdownPreparation()
            attempt = Shutdown.CurrentAttemptLocked
            return true
        }
    }

    private async func FinalizeHostAsync(closing List[SessionScope]) Task {
        for session in closing { session.Dispose() }
        using let work = EnterCloseHook()
        let finalizing = Process.SessionHost.FinalizeServerShutdownAsync(this)
        await finalizing.ConfigureAwait(false)
    }

    private async func FinishHostCloseAsync(finalizing Task[ExceptionDispatchInfo?], completed Action[bool]?) Task {
        var succeeded = false
        try {
            var failure ExceptionDispatchInfo?
            var logging Task
            try {
                failure = await finalizing.ConfigureAwait(false)
            } finally {
                logging = StartLoggingClose()
            }
            let loggingFailure = await CaptureCloseFailureAsync(logging).ConfigureAwait(false)
            failure?.Throw()
            loggingFailure?.Throw()
            succeeded = true
        } finally {
            // Publish at the end of teardown, before completing the finalization task.
            completed?.Invoke(succeeded)
        }
    }

    private async func CaptureFinalizationFailureAsync(finalizing Task, flushHostEvents bool,
                                                       draining Task) Task[ExceptionDispatchInfo?] {
        let drainFailure = CaptureCloseFailureAsync(draining)
        let failure = await CaptureCloseFailureAsync(finalizing).ConfigureAwait(false)
        let prewarmFailure = if let prewarm = powerShellPrewarm {
            await CaptureCloseFailureAsync(prewarm.JoinAsync(Clock)).ConfigureAwait(false)
        } else { nil }
        let executionFailure = await CaptureCloseFailureAsync(Execution.CloseAsync().WaitAsync(Limits.ServerShutdownTimeout, Clock)).ConfigureAwait(false)
        let fetchFailure = await CaptureCloseFailureAsync(Fetch.DisposeAsync().AsTask()).ConfigureAwait(false)
        if !flushHostEvents { return failure ?? executionFailure ?? prewarmFailure ?? fetchFailure }
        let flushFailure = await CaptureCloseFailureAsync(ReleaseHostEventsAsync(StartHostEventsFlush())).ConfigureAwait(false)
        let publicationFailure = await drainFailure.ConfigureAwait(false)
        return failure ?? executionFailure ?? prewarmFailure ?? fetchFailure ?? flushFailure ?? publicationFailure
    }

    private func StartHostEventsFlush() Task {
        try { return HostEvents.FlushAsync(Limits.ServerShutdownTimeout, Clock) }
        catch (error Exception) { return Task.FromException(error) }
    }

    private async func ReleaseHostEventsAsync(flushing Task) Task {
        try { await flushing.ConfigureAwait(false) }
        finally { HostEvents.Dispose() }
    }

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeProvider.System)

    internal async func DisposeAsync(clock TimeProvider) ValueTask {
        ArgumentNullException.ThrowIfNull(clock)
        if HasActiveWork(closeHooksOnly: true) {
            // Claim closure without running or joining callbacks on the close hook's stack.
            let _ = TryStartClose(flushHostEvents: false, deferClose: true)
            return
        }
        RequireExternalShutdownCaller()
        if IsInsideWork { throw InvalidOperationException("Cannot await engine disposal from inside its own work.") }
        let _ = TryStartClose(flushHostEvents: false)
        let closing = await hostClose.Task.Unwrap().ConfigureAwait(false)
        let finalizerFailure = await CaptureCloseFailureAsync(closing.Finalization).ConfigureAwait(false)
        let drainFailure = await CaptureCloseFailureAsync(JoinCloseDrainsAsync(closing, clock)).ConfigureAwait(false)
        finalizerFailure?.Throw()
        drainFailure?.Throw()
    }

    private async func JoinCloseDrainsAsync(closing CloseSnapshot, clock TimeProvider) Task {
        let connections = await connectionClose.Task.ConfigureAwait(false)
        await Task.WhenAll(
            rejectionClose.Task.Unwrap(),
            Task.WhenAll(connections),
            Task.WhenAll(closing.Sessions.Select(session -> session.DisposeAsync(clock).AsTask())),
            HostEvents.WaitForShutdownAsync(clock)
        ).ConfigureAwait(false)
        await Process.SpillCleanup.RetryAsync().ConfigureAwait(false)
    }

    private async func CaptureCloseFailureAsync(work Task) Task[ExceptionDispatchInfo?] {
        try {
            await work.ConfigureAwait(false)
            return nil
        } catch (error Exception) {
            return ExceptionDispatchInfo.Capture(error)
        }
    }
}
