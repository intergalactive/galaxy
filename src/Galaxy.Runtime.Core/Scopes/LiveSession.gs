package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

@Flags
internal enum SessionDurability {
    MemoryOnly = 0, Events = 1, SessionRecord = 2, UserSettings = 4,
    PendingWork = 8, OptInQueue = 16, RecordMirror = 32
}

@AttributeUsage(AttributeTargets.Field)
internal sealed class SessionStateGroupAttribute(owner string, durability SessionDurability) : Attribute {
    internal prop Owner string -> owner
    internal prop Durability SessionDurability -> durability
}

internal enum LiveSessionPhase { Constructing, LiveUnsaved, Disposed }
internal enum LiveSessionTransition { Activate, Rollback, Dispose }
internal enum SessionMode { Interactive, Plan, Autopilot }

internal sealed class SessionIdentityState(key RegistryKey, nativeId string, startedAt DateTimeOffset,
                                          metadata SessionRouteMetadata, events SessionEventCore,
                                          creatingClientName string?) {
    internal let Key RegistryKey = key
    internal let NativeId string = nativeId
    internal let StartedAt DateTimeOffset = startedAt
    internal prop ModifiedAt DateTimeOffset -> events.ModifiedAt()
    private var publishedMetadata SessionRouteMetadata = metadata
    internal prop Metadata SessionRouteMetadata {
        get -> Volatile.Read(in publishedMetadata)
        set -> Volatile.Write(ref publishedMetadata, value)
    }
    private var name string? = nil
    internal prop Name string? {
        get -> Volatile.Read(in name)
        set -> Volatile.Write(ref name, value)
    }
    internal let CreatingClientName string? = creatingClientName
}

internal sealed class SessionModeState {
    internal var Current SessionMode = SessionMode.Interactive
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionModelState(providers ProviderRegistry, selectedModel string?) {
    // Providers own the runtime-only ProviderCredential, never the incoming JSON.
    internal let Providers ProviderRegistry = providers
    internal let SelectedModel string? = selectedModel
    internal let Replay ModelReplaySession = ModelReplaySession()
    internal var InitialSelection EventModelSelection? = nil
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionSettingsState(settings SettingsSnapshot, repository RepositorySettings,
                                           flags SessionFeatureFlags, directory LocalSessionContext?) {
    internal let Snapshot SettingsSnapshot = settings
    internal let Repository RepositorySettings = repository
    internal let FeatureFlags SessionFeatureFlags = flags
    internal let SessionDirectory LocalSessionContext? = directory
    internal var SkipCustomInstructions bool = true
    internal var SkipEmbeddingRetrieval bool = true
    internal var InfiniteSessions bool = true
}

internal data class SessionBuiltinTools(Definitions JsonElement, OfflineRemoved ImmutableArray[string])

internal data class ExternalToolRegistration(Owner WeakReference[ConnectionScope], Tools ImmutableArray[SessionTool]) {
    internal func LiveOwner() ConnectionScope? ->
        if Owner.TryGetTarget(out let target) && target.IsExternalToolOwnerLiveLocked { target } else { nil }
}

internal data class ExternalToolClaim(Owner ConnectionScope, Tool SessionTool)

internal sealed class SessionToolState {
    internal let Slots ScopeSlots = ScopeSlots()
    internal var Policy SessionToolPolicy = SessionToolPolicy.Empty
    private var inputs SessionToolInputs? = nil
    internal prop Inputs SessionToolInputs? {
        get -> Volatile.Read(in inputs)
        set { Volatile.Write(ref inputs, value) }
    }
    private var effectiveModel ModelIdentity? = nil
    internal prop EffectiveModel ModelIdentity? {
        get -> Volatile.Read(in effectiveModel)
        set { Volatile.Write(ref effectiveModel, value) }
    }
    private var baseInputs SessionToolInputs? = nil
    // Mutations to registration ownership run under Engine.SessionGate.
    private var registrations ImmutableArray[ExternalToolRegistration] = ImmutableArray[ExternalToolRegistration].Empty
    internal var InitialSurface SessionToolSurface? = nil
    internal var Builtins SessionBuiltinTools? = nil

    internal func ReadInputs(route LiveSession) SessionToolInputs? {
        lock route.Scope.Engine.SessionGate {
            PruneDeadLocked()
            return Inputs
        }
    }

    internal func InitializeExternal(initial SessionToolInputs, owner ConnectionScope, definitions ImmutableArray[SessionTool]) {
        baseInputs = initial
        ReplaceExternalLocked(owner, definitions)
    }

    internal func ReplaceExternalLocked(owner ConnectionScope, definitions ImmutableArray[SessionTool]) {
        PruneDeadLocked()
        let names = HashSet[string](definitions.Select(tool -> tool.Name), StringComparer.Ordinal)
        let next = registrations.ToBuilder()
        var index = -1
        for i in 0 ... next.Count {
            let registration = next[i]
            guard let target = registration.LiveOwner() else { continue }
            if target == owner { index = i }
            else {
                for tool in registration.Tools {
                    if names.Contains(tool.Name) {
                        throw SessionCreate.Invalid("External tool '${tool.Name}' is already owned by another client.")
                    }
                }
            }
        }
        let owned = definitions.Select(tool -> tool with { ExternalOwnerId = owner.ExternalToolOwnerId }).ToImmutableArray()
        if index < 0 {
            if !owned.IsEmpty { next.Add(ExternalToolRegistration(WeakReference[ConnectionScope](owner), owned)) }
            else if Inputs != nil { return }
        } else if owned.IsEmpty { next.RemoveAt(index) }
        else { next[index] = ExternalToolRegistration(WeakReference[ConnectionScope](owner), owned) }
        PublishLocked(next.ToImmutable())
    }

    private func PublishLocked(effective ImmutableArray[ExternalToolRegistration]) {
        let basis = baseInputs ?? throw SessionCreate.Invalid("Session tools have not been initialized.")
        let combined = basis.WithExternal(ImmutableArray.CreateRange(effective.SelectMany(item -> item.Tools)))
        registrations = effective
        Volatile.Write(ref inputs, combined)
    }

    internal func RemoveExternalLocked(owner ConnectionScope) {
        let remaining = registrations.Where(item -> item.LiveOwner() is ConnectionScope target && target != owner).ToImmutableArray()
        if remaining.Length != registrations.Length { PublishLocked(remaining) }
    }

    private func PruneDeadLocked() {
        if registrations.Any(item -> item.LiveOwner() == nil) {
            PublishLocked(registrations.Where(item -> item.LiveOwner() != nil).ToImmutableArray())
        }
    }

    internal func ClearExternalLocked(session SessionScope) {
        if registrations.IsEmpty { return }
        for registration in registrations {
            if registration.Owner.TryGetTarget(out let owner) { owner.TrackDirectExternalToolsLocked(session, false) }
        }
        PublishLocked(ImmutableArray[ExternalToolRegistration].Empty)
    }

    internal func ClaimExternalLocked(name string, offeredOwner string?) ExternalToolClaim? {
        PruneDeadLocked()
        for registration in registrations {
            if let owner = registration.LiveOwner() {
                if owner.ExternalToolOwnerId != offeredOwner { continue }
                for tool in registration.Tools {
                    if tool.Name == name { return ExternalToolClaim(owner, tool) }
                }
            }
        }
        return nil
    }

    internal func OfferedBuiltinsLocked(route LiveSession, model ModelIdentity?) SessionToolSurface {
        let basis = baseInputs ?? throw SessionCreate.Invalid("Session tools have not been initialized.")
        let (surface, _) = basis.Build(basis.ResolveFacts(route, model, OperatingSystem.IsWindows()),
            Policy, route.AgentTree.Depth == 0, diagnostics: false)
        return surface
    }

    internal async func ReportConfigurationAsync(route LiveSession) Task {
        if let surface = InitialSurface {
            for message in surface.Diagnostics {
                await ReportWarningAsync(route, message).ConfigureAwait(false)
            }
        }
    }

    shared {
        internal async func ReportWarningAsync(route LiveSession, message string) Task {
            let info = SessionInfoEventBuilder(SessionInfoType(SessionInfoType.Configuration), message)
            let _ = await route.Events.TryEmitAsync(route.Key.Id,
                EventEmission(info.EventType, info.BuildRawData(), true), CancellationToken.None).ConfigureAwait(false)
        }
    }
}
internal sealed class SessionPermissionState {
    internal let Slots ScopeSlots = ScopeSlots()
    internal var Initial InitialPermissionMode = InitialPermissionMode.Manual
}

// The workspace slice supplies the resolved model; no workspace is inferred here.
internal interface IResolvedSessionWorkspace {
    func TargetForPath(path string) ExecutionTargetDescriptor;
}

internal interface INativeDocumentWorkspacePolicy {
    // True grants the read, sandbox and exclusion checks; nil means policy is unavailable.
    func AuthorizeDocumentReadAsync(target ExecutionTargetDescriptor, path string, version DocumentFileVersion,
                                    token CancellationToken) ValueTask[bool?];
}

internal sealed class SessionWorkingDirectoryState(cwd string?) {
    internal let Cwd string? = cwd
    internal var Trusted bool
    internal let Workspace SetOnce[IResolvedSessionWorkspace] = SetOnce[IResolvedSessionWorkspace]()

    internal func FilesForPath(execution ExecutionRouter, path string) IWorkspaceFiles {
        let target = if Workspace.TryGet(out let workspace) { workspace.TargetForPath(path) } else { nil }
        return execution.Bind(ExecutionPlacement.Workspace, target).Files()
    }

    internal func AuthorizeDocumentAsync(execution ExecutionRouter, path string, token CancellationToken) ValueTask[NativeDocumentAccess] {
        token.ThrowIfCancellationRequested()
        if !Workspace.TryGet(out let workspace) { return ValueTask.FromResult(NativeDocumentAccess()) }
        guard let policy = workspace as INativeDocumentWorkspacePolicy else {
            return ValueTask.FromResult(NativeDocumentAccess())
        }
        let target = workspace.TargetForPath(path)
        let files = execution.Bind(ExecutionPlacement.Workspace, target).Files() as IVersionedDocumentFiles
        return ValueTask.FromResult(NativeDocumentAccess(files, AuthorizeVersion:
            (version DocumentFileVersion, cancellation CancellationToken) ->
                policy.AuthorizeDocumentReadAsync(target, path, version, cancellation)))
    }
}

internal sealed class SessionQueueAndTurnState(config TurnLoopConfig, cancellation SessionTurnCancellation,
                                              driver TurnLoopDriver, queue SessionQueue, drainer SessionQueueDrainer,
                                              admission SessionSendAdmission) {
    internal let Config TurnLoopConfig = config
    internal let Cancellation SessionTurnCancellation = cancellation
    internal let Driver TurnLoopDriver = driver
    internal let Queue SessionQueue = queue
    internal let Drainer SessionQueueDrainer = drainer
    internal let Admission SessionSendAdmission = admission
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionAgentTreeState {
    internal let Slots ScopeSlots = ScopeSlots()
    internal var Depth int32
}
internal sealed class SessionPendingRequestState(store PendingRequestStore) {
    internal let Store PendingRequestStore = store
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionServicesState(hostEvents SessionHostEvents, tasks OwnedTaskScope) {
    internal let HostEvents SessionHostEvents = hostEvents
    internal let Tasks OwnedTaskScope = tasks
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionLifecycleState(session SessionScope) {
    internal var Phase LiveSessionPhase = LiveSessionPhase.Constructing
    internal prop ShutdownStarted bool -> session.IsClosing
    internal prop CloseCompletion Task -> session.CloseCompletion
}

internal sealed class SessionUsageState { internal let Slots ScopeSlots = ScopeSlots() }
internal sealed class SessionRecordSnapshotState { internal let Slots ScopeSlots = ScopeSlots() }

internal sealed class LiveSession : IDisposable {
    @SessionStateGroup("Session routing", SessionDurability.Events | SessionDurability.SessionRecord)
    internal let Identity SessionIdentityState
    @SessionStateGroup("Mode controller", SessionDurability.Events)
    internal let Mode SessionModeState = SessionModeState()
    @SessionStateGroup("Provider registry and model selection", SessionDurability.Events)
    internal let Model SessionModelState
    @SessionStateGroup("Settings resolution", SessionDurability.Events)
    internal let Settings SessionSettingsState
    @SessionStateGroup("Tool registry", SessionDurability.MemoryOnly)
    internal let Tools SessionToolState = SessionToolState()
    @SessionStateGroup("Permission service", SessionDurability.Events | SessionDurability.UserSettings)
    internal let Permissions SessionPermissionState = SessionPermissionState()
    @SessionStateGroup("Working-directory service", SessionDurability.SessionRecord | SessionDurability.Events)
    internal let WorkingDirectory SessionWorkingDirectoryState
    @SessionStateGroup("Conversation reducer", SessionDurability.Events)
    internal let Conversation SessionEventCore
    @SessionStateGroup("Turn driver and queue", SessionDurability.PendingWork | SessionDurability.OptInQueue | SessionDurability.Events)
    internal let QueueAndTurn SessionQueueAndTurnState
    @SessionStateGroup("Subagent coordinator", SessionDurability.Events)
    internal let AgentTree SessionAgentTreeState = SessionAgentTreeState()
    @SessionStateGroup("Host request router", SessionDurability.Events)
    internal let PendingRequests SessionPendingRequestState
    @SessionStateGroup("Session host", SessionDurability.MemoryOnly)
    internal let Services SessionServicesState
    @SessionStateGroup("Session lifecycle", SessionDurability.MemoryOnly)
    internal let LifecycleFlags SessionLifecycleState
    @SessionStateGroup("Usage tracker", SessionDurability.Events)
    internal let Usage SessionUsageState = SessionUsageState()
    @SessionStateGroup("Session-record store", SessionDurability.RecordMirror)
    internal let SessionRecord SessionRecordSnapshotState = SessionRecordSnapshotState()

    internal let Scope SessionScope
    internal let Lifetime AdmissionGate = AdmissionGate()
    private let lifecycle SessionLifecyclePin
    internal prop StateLock RecursiveReadWriteLock -> Scope.StateLock
    internal prop Key RegistryKey -> Identity.Key
    internal prop NativeId string -> Identity.NativeId
    internal prop StartedAt DateTimeOffset -> Identity.StartedAt
    internal prop LocalContext LocalSessionContext? -> Settings.SessionDirectory
    internal prop LastActivity int64 -> Scope.LastActivity
    internal prop Locks SessionLifecycleLocks -> lifecycle.Locks
    internal prop Events SessionEventCore -> Conversation
    internal prop TurnDriver TurnLoopDriver -> QueueAndTurn.Driver
    internal prop Phase LiveSessionPhase -> LifecycleFlags.Phase

    internal async func PublishPendingRequestAsync(kind string, plan PendingRequestPlan, token CancellationToken) Task[RecordedSessionEvent] {
        try {
            return await Events.EmitAsync(Key.Id, EventEmission(plan.Event.Type, plan.Event.Data), token).ConfigureAwait(false)
        } catch {
            let _ = await PendingRequests.Store.CancelAsync(kind, plan.RequestId, "Requested event publication failed").ConfigureAwait(false)
            rethrow
        }
    }

    // Routing counters are protected by the registry map lock, not the state lock.
    internal var ActiveReferences int32
    internal var Retentions int32
    internal var ResourcesDisposed bool
    private var retiring bool
    internal prop Retiring bool {
        get -> Volatile.Read(in retiring)
        set -> Volatile.Write(ref retiring, value)
    }

    internal init(key RegistryKey, session SessionScope, lifecycle SessionLifecyclePin,
                  startedAt DateTimeOffset, metadata SessionRouteMetadata, publisher RecordedEventPublisher,
                  cwd string?, creatingClientName string?, options JsonElement, streaming bool) {
        Scope = session
        this.lifecycle = lifecycle
        let engine = session.Engine
        let logging = engine.Process.Logging
        Model = SessionModelState(session.Providers, session.ModelSelection.Model)
        Conversation = SessionEventCore(key, StateLock, engine.Clock, () -> engine.Routes.IsCurrent(key), publisher,
            queueWarning: queued -> logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.Events",
                "Recorded event subscriber backlog: $queued.", clock: engine.Clock),
            reportFault: error -> logging.ReportDeliveryError("Galaxy.Runtime.Core.Events", error, engine.Clock),
            admit: () -> engine.Routes.TryAdmit(key), isRegistered: () -> engine.Routes.IsRegistered(key),
            workerScope: engine.CreateOwnedTaskScope(), redaction: engine.Process.Redaction,
            selection: () -> Model.InitialSelection ?? (if let selected = Model.SelectedModel {
                EventModelSelection(selected, nil, nil, nil, nil, nil)
            } else {
                nil
            }), admitFromBridge: () -> engine.TryAdmitRawHostEvent(session), delivery: session.EventDelivery,
            streaming: streaming)
        Identity = SessionIdentityState(key, session.NativeId, startedAt, metadata, Conversation, creatingClientName)
        Settings = SessionSettingsState(session.Settings, session.Repository, session.FeatureFlags, session.LocalContext)
        WorkingDirectory = SessionWorkingDirectoryState(cwd)
        let sessionName Func[string, string?] = id -> engine.FindSession(id)?.Route?.Identity.Name
        let queue = SessionQueue(Conversation, StateLock, sessionName,
            (path string) -> WorkingDirectory.FilesForPath(engine.Execution, path))
        let drainer = SessionQueueDrainer(queue, Conversation, session.Tasks,
            () -> engine.Routes.IsCurrent(key), () -> session.TurnCancellation.HasActiveRun,
            () -> switch Mode.Current {
                case SessionMode.Interactive: "interactive"
                case SessionMode.Plan: "plan"
                case SessionMode.Autopilot: "autopilot"
            }, engine.HostEvents.DrainPendingAsync,
            error -> logging.ReportDeliveryError("Galaxy.Runtime.Core.Queue", error, engine.Clock),
            beginSetup: session.TurnCancellation.BeginSetup, clock: engine.Clock)
        // The event writer already holds an admission lease for this route's generation.
        let admission = SessionSendAdmission(key, queue, drainer,
            () -> Phase == LiveSessionPhase.LiveUnsaved && !Retiring && !session.IsClosing && !session.AttachmentCloseClaimed,
            () -> Mode.Current, engine.Clock)
        QueueAndTurn = SessionQueueAndTurnState(session.TurnLoop, session.TurnCancellation,
            TurnLoopDriver(Conversation, session.TurnCancellation, engine.Clock,
                SessionPromptInputs(this, options, engine.Knobs.ReadExact).Capture, flags: session.FeatureFlags,
                userMessages: UserMessagePreparation(engine.Clock, documentStage: NativeDocumentStage(
                    (path string, token CancellationToken) -> WorkingDirectory.AuthorizeDocumentAsync(engine.Execution, path, token))),
                prepareDispatch: (context TurnAttemptContext, result ModelAttemptResult) ->
                    ExternalToolDispatch.SettleAtCallStart(this, context, result)),
            queue, drainer, admission)
        PendingRequests = SessionPendingRequestState(session.PendingRequests)
        Services = SessionServicesState(session.HostEvents, session.Tasks)
        LifecycleFlags = SessionLifecycleState(session)
    }

    internal prop Metadata SessionRouteMetadata {
        get {
            using let owner = LockOwnerScope.Enter()
            using let read = StateLock.TryAcquireRead() ?? throw InvalidOperationException("Session state is busy.")
            return Identity.Metadata
        }
    }

    internal func TryReplaceMetadata(metadata SessionRouteMetadata) bool {
        using let owner = LockOwnerScope.Enter()
        using let write = StateLock.TryAcquireWrite("replace session metadata")
        if write == nil { return false }
        Identity.Metadata = metadata.Snapshot()
        return true
    }

    internal func TransitionLocked(expected RegistryKey, transition LiveSessionTransition) {
        if !StateLock.IsWriteLockHeldByCurrentFlow { throw InvalidOperationException("Session write lock required.") }
        if expected != Key { throw InvalidOperationException("Session generation does not match.") }
        LifecycleFlags.Phase = NextPhase(Phase, transition)
    }

    shared {
        internal func NextPhase(phase LiveSessionPhase, transition LiveSessionTransition) LiveSessionPhase {
            if phase == LiveSessionPhase.Constructing {
                if transition == LiveSessionTransition.Activate { return LiveSessionPhase.LiveUnsaved }
                if transition == LiveSessionTransition.Rollback { return LiveSessionPhase.Disposed }
            }
            if phase == LiveSessionPhase.LiveUnsaved && transition == LiveSessionTransition.Dispose {
                return LiveSessionPhase.Disposed
            }
            throw InvalidOperationException("Illegal live session transition: $phase / $transition.")
        }
    }

    public func Dispose() {
        Model.Replay.Close()
        try { Events.Dispose() }
        finally { lifecycle.Dispose() }
    }
}
