package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Tools
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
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
    internal prop LastClientName string? -> CreatingClientName
}

internal sealed class SessionModeState {
    internal var Current SessionMode = SessionMode.Interactive
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionModelState(providers ProviderRegistry, session SessionScope) {
    // Providers own the runtime-only ProviderCredential, never the incoming JSON.
    internal let Providers ProviderRegistry = providers
    internal prop SelectedModel string? -> session.ModelSelection.Model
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
    private var liveOptions ImmutableDictionary[string, JsonElement] = SessionOptionsPatch.Empty
    internal prop LiveOptions ImmutableDictionary[string, JsonElement] {
        get -> Volatile.Read(in liveOptions)
        set -> Volatile.Write(ref liveOptions, value)
    }

    internal func LiveOption(name string) JsonElement ->
        if LiveOptions.TryGetValue(name, out let value) { value } else { default(JsonElement) }

    internal func InlineBinaryLimit() int32? {
        let value = LiveOption("maxInlineBinaryBytes")
        return if value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out let bytes) && bytes >= 0 { bytes }
               else { nil }
    }
    internal var ToolCeiling SessionToolPolicy?
    internal var OptionEffectsForTest Action[SessionOptionEffects]?
}

internal data class SessionBuiltinTools(Definitions JsonElement, OfflineRemoved ImmutableArray[string])

internal data class ExternalToolRegistration(Owner WeakReference[ConnectionScope], Tools ImmutableArray[SessionTool],
                                             Reply ExternalToolReplyGate? = nil) {
    internal func LiveOwner() ConnectionScope? ->
        if Owner.TryGetTarget(out let target) && target.IsExternalToolOwnerLiveLocked { target } else { nil }
}

internal data class ExternalToolClaim(Owner ConnectionScope, Tool SessionTool, Reply ExternalToolReplyGate? = nil)

internal data class SessionToolConfiguration(Policy SessionToolPolicy, Inputs SessionToolInputs? = nil,
                                             Surface SessionToolSurface? = nil, Builtins SessionBuiltinTools? = nil,
                                             Registrations ImmutableArray[ExternalToolRegistration] = default(ImmutableArray[ExternalToolRegistration])) {
    internal func BuildSurface(route LiveSession, model ModelIdentity?, discoverMcp bool = false,
                               diagnostics bool = false) SessionToolConfiguration {
        guard let original = Inputs else { return this }
        let inputs = if discoverMcp { original.RefreshMcp() } else { original }
        let bound = if model != nil && model.Provider == nil {
            route.Model.Providers.ResolveModel(model.SelectionId)?.Identity
        } else { model }
        let (surface, builtins) = inputs.Build(inputs.ResolveFacts(route, bound, OperatingSystem.IsWindows()), Policy,
            route.AgentTree.Depth == 0, diagnostics: diagnostics)
        return this with { Inputs = inputs, Surface = surface, Builtins = builtins }
    }

    internal func WithRegistrations(registrations ImmutableArray[ExternalToolRegistration]) SessionToolConfiguration {
        let tools = if registrations.IsDefaultOrEmpty { ImmutableArray[SessionTool].Empty }
                    else { ImmutableArray.CreateRange(registrations.SelectMany(item -> item.Tools)) }
        return this with { Inputs = Inputs?.WithExternal(tools), Registrations = registrations }
    }
}

internal sealed class SessionToolState {
    internal let Slots ScopeSlots = ScopeSlots()
    internal var ExternalRevision int64
    internal var LastExternalUpdate ExternalToolUpdate?
    internal var ExternalReplacementTools ImmutableArray[SessionTool] = ImmutableArray[SessionTool].Empty
    private var configuration SessionToolConfiguration = SessionToolConfiguration(SessionToolPolicy.Empty)
    internal prop Configuration SessionToolConfiguration {
        get -> Volatile.Read(in configuration)
        set -> Volatile.Write(ref configuration, value)
    }
    internal prop Policy SessionToolPolicy {
        get -> Configuration.Policy
        set -> Configuration = Configuration with { Policy = value }
    }
    internal prop Inputs SessionToolInputs? {
        get -> Configuration.Inputs
        set -> Configuration = Configuration with { Inputs = value }
    }
    internal prop Builtins SessionBuiltinTools? -> Configuration.Builtins
    private var effectiveModel ModelIdentity? = nil
    internal prop EffectiveModel ModelIdentity? {
        get -> Volatile.Read(in effectiveModel)
        set { Volatile.Write(ref effectiveModel, value) }
    }

    internal func ReadConfiguration(route LiveSession) SessionToolConfiguration {
        lock route.Scope.Engine.SessionGate {
            PruneDeadLocked(route)
            return Configuration
        }
    }

    internal func ReplaceExternalLocked(route LiveSession, owner ConnectionScope, definitions ImmutableArray[SessionTool],
                                        reply ExternalToolReplyGate?) bool {
        let current = ReadConfiguration(route)
        let next = PlanExternalLocked(current, owner, definitions, reply)
        let updated = current.WithRegistrations(next).BuildSurface(route, EffectiveModel ?? route.Scope.ModelSelection.Identity)
        let previous = current.Inputs?.ExternalDefinitions ?? default(JsonElement)
        let replacement = updated.Inputs?.ExternalDefinitions ?? default(JsonElement)
        let changed = !OpaqueJsonEquality.Same(previous, replacement)
        Configuration = updated
        ExternalRevision++
        ExternalReplacementTools = updated.Inputs?.ExternalTools ?? ImmutableArray[SessionTool].Empty
        return changed
    }

    internal func PlanExternalLocked(current SessionToolConfiguration, owner ConnectionScope, definitions ImmutableArray[SessionTool],
                                     reply ExternalToolReplyGate? = nil)
                                     ImmutableArray[ExternalToolRegistration] {
        let names = HashSet[string](definitions.Select(tool -> tool.Name), StringComparer.Ordinal)
        let next = if current.Registrations.IsDefault { ImmutableArray.CreateBuilder[ExternalToolRegistration]() }
                   else { current.Registrations.ToBuilder() }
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
            if !owned.IsEmpty { next.Add(ExternalToolRegistration(WeakReference[ConnectionScope](owner), owned, reply)) }
        } else if owned.IsEmpty { next.RemoveAt(index) }
        else { next[index] = ExternalToolRegistration(WeakReference[ConnectionScope](owner), owned, reply) }
        return next.ToImmutable()
    }

    internal func RemoveExternalLocked(route LiveSession, owner ConnectionScope) {
        let current = Configuration
        if current.Registrations.IsDefaultOrEmpty { return }
        let remaining = current.Registrations.Where(item -> item.LiveOwner() is ConnectionScope target && target != owner).ToImmutableArray()
        if remaining.Length != current.Registrations.Length {
            Configuration = current.WithRegistrations(remaining).BuildSurface(route, EffectiveModel ?? route.Scope.ModelSelection.Identity)
        }
    }

    private func PruneDeadLocked(route LiveSession) {
        let current = Configuration
        if !current.Registrations.IsDefaultOrEmpty && current.Registrations.Any(item -> item.LiveOwner() == nil) {
            let remaining = current.Registrations.Where(item -> item.LiveOwner() != nil).ToImmutableArray()
            Configuration = current.WithRegistrations(remaining).BuildSurface(route, EffectiveModel ?? route.Scope.ModelSelection.Identity)
        }
    }

    internal func ClearExternalLocked(session SessionScope) {
        let current = Configuration
        if current.Registrations.IsDefaultOrEmpty { return }
        for registration in current.Registrations {
            if registration.Owner.TryGetTarget(out let owner) { owner.TrackDirectExternalToolsLocked(session, false) }
        }
        Configuration = current.WithRegistrations(ImmutableArray[ExternalToolRegistration].Empty) with { Surface = nil }
    }

    internal func ClaimExternalLocked(route LiveSession, name string, offeredOwner string?) ExternalToolClaim? {
        let registrations = ReadConfiguration(route).Registrations
        if registrations.IsDefaultOrEmpty { return nil }
        for registration in registrations {
            if let owner = registration.LiveOwner() {
                if owner.ExternalToolOwnerId != offeredOwner { continue }
                for tool in registration.Tools {
                    if tool.Name == name { return ExternalToolClaim(owner, tool, registration.Reply) }
                }
            }
        }
        return nil
    }

    internal func OfferedBuiltinsLocked(route LiveSession, model ModelIdentity?) SessionToolSurface {
        let current = Configuration
        guard let inputs = current.Inputs else { throw SessionCreate.Invalid("Session tools have not been initialized.") }
        let basis = inputs.WithExternal(ImmutableArray[SessionTool].Empty)
        return (current with { Inputs = basis }).BuildSurface(route, model).Surface!!
    }

    internal async func ReportConfigurationAsync(route LiveSession) Task {
        if let surface = Configuration.Surface {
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
    internal var TemporaryAllowAll bool
    internal prop Effective InitialPermissionMode -> if TemporaryAllowAll { InitialPermissionMode.AllowAll } else { Initial }
}

// The workspace slice supplies the resolved model; no workspace is inferred here.
internal interface IResolvedSessionWorkspace {
    func TargetForPath(path string) ExecutionTargetDescriptor;
}

internal interface IWorkspaceListingMetadata {
    // Resolve repository fields for the member containing this working directory, not the workspace root.
    func ReadListing(cwd string) (LocalSessionListingContext, SessionListingWorkspace?);
}

internal interface INativeDocumentWorkspacePolicy {
    // True grants the read, sandbox and exclusion checks; nil means policy is unavailable.
    func AuthorizeDocumentReadAsync(target ExecutionTargetDescriptor, path string, version DocumentFileVersion,
                                    token CancellationToken) ValueTask[bool?];
}

internal sealed class SessionWorkingDirectoryState(cwd string?) {
    private var context SessionDirectoryContext = SessionDirectoryContext(cwd ?? Directory.GetCurrentDirectory())
    internal prop Cwd string? -> Context.Cwd
    internal prop Context SessionDirectoryContext -> Volatile.Read(in context)
    // Both writes are serialized by the session state writer, including event sequencing.
    internal prop PersistVersion int64 { get; private set; }
    internal var RefreshForTest Func[string, CancellationToken, Task[SessionDirectoryContext]]?
    internal var Trusted bool
    internal let Workspace SetOnce[IResolvedSessionWorkspace] = SetOnce[IResolvedSessionWorkspace]()

    internal func Transition(directory string) int64 {
        PersistVersion = checked(PersistVersion + 1)
        Trusted = false
        Volatile.Write(ref context, SessionDirectoryContext(directory, Pending: true))
        return PersistVersion
    }

    internal func Settle(version int64, refreshed SessionDirectoryContext) bool {
        if version != PersistVersion { return false }
        Volatile.Write(ref context, refreshed)
        return true
    }

    internal func TargetForPath(execution ExecutionRouter, path string) BoundExecutionTarget {
        let target = if Workspace.TryGet(out let workspace) { workspace.TargetForPath(path) } else { nil }
        return execution.Bind(ExecutionPlacement.Workspace, target)
    }

    internal func ReadListing() (LocalSessionListingContext?, SessionListingWorkspace?) {
        guard let directory = Cwd else { return (nil, nil) }
        if Workspace.TryGet(out let workspace) {
            if let listing = workspace as IWorkspaceListingMetadata { return listing.ReadListing(directory) }
        }
        let current = Context
        return (LocalSessionListingContext{Cwd: current.Cwd, GitRoot: current.GitRoot,
            Repository: current.Repository, Branch: current.Branch, HostType: current.HostType,
            RepositoryHost: current.RepositoryHost}, nil)
    }

    internal func FilesForPath(execution ExecutionRouter, path string) IWorkspaceFiles {
        return TargetForPath(execution, path).Files()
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

internal sealed class SessionQueueAndTurnState(session SessionScope, cancellation SessionTurnCancellation,
                                              driver TurnLoopDriver, queue SessionQueue, drainer SessionQueueDrainer,
                                              admission SessionSendAdmission, activity SessionActivity) {
    internal prop Config TurnLoopConfig -> session.TurnLoop
    internal let Cancellation SessionTurnCancellation = cancellation
    internal let Driver TurnLoopDriver = driver
    internal let Queue SessionQueue = queue
    internal let Drainer SessionQueueDrainer = drainer
    internal let Admission SessionSendAdmission = admission
    internal let Activity SessionActivity = activity
    internal let AbortHooks SetOnce[SessionAbortHooks] = SetOnce[SessionAbortHooks]()
    internal var BeforeRunTokenForTest Func[Task]? = nil
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionAgentTreeState {
    internal let Slots ScopeSlots = ScopeSlots()
    internal var Depth int32
}
internal sealed class SessionPendingRequestState(store PendingRequestStore) {
    internal let Store PendingRequestStore = store
    // Runs after an external tool request is admitted and its requested event publication was attempted.
    internal var ExternalToolRequestedForTest Action[Guid]? = nil
    internal let Slots ScopeSlots = ScopeSlots()
}

internal sealed class SessionServicesState(hostEvents SessionHostEvents, tasks OwnedTaskScope, ownedShells ShellManager) {
    private var inheritedShells ShellManager?
    internal prop Shells ShellManager -> inheritedShells ?? ownedShells

    internal func ConfigureShells(options ShellOptions, parent ShellManager? = nil) {
        if parent != nil { inheritedShells = parent }
        if inheritedShells == nil { ownedShells.Configure(options) }
    }

    internal func CloseShellsAsync() Task -> ownedShells.CloseAsync()
    internal func SetShellNotifications(enabled bool) {
        if inheritedShells == nil { ownedShells.SetSystemNotifications(enabled) }
    }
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

// Root sessions that opt in before the first turn capture tool-path file changes (04 §14.1).
internal sealed class SessionRewindState {
    private var manager RewindCaptureManager? = nil
    private var subscription IDisposable? = nil

    internal prop Manager RewindCaptureManager? -> Volatile.Read(in manager)

    internal func Enable(conversation SessionEventCore, sessionDirectory string, clock TimeProvider) {
        if Manager != nil { return }
        let created = RewindCaptureManager(RewindBackupStore(sessionDirectory), clock)
        subscription = conversation.Listen(record -> Observe(created, record))
        Volatile.Write(ref manager, created)
    }

    internal func Dispose() {
        Interlocked.Exchange(ref subscription, nil)?.Dispose()
        Manager?.Fence()
    }

    shared {
        // A root, non-steering user message starts a turn; its event ID is the truncation boundary.
        internal func Observe(manager RewindCaptureManager, record RecordedSessionEvent) {
            if record.AgentId != nil || record.Ephemeral || record.Type != "user.message" { return }
            let data = record.Snapshot().Data
            if EventEmissionFields.Text(data, "delivery") == "steering" { return }
            manager.BeginTurn(record.Id, EventEmissionFields.Text(data, "content") ?? "")
        }
    }
}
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
    @SessionStateGroup("Rewind manager", SessionDurability.MemoryOnly)
    internal let Rewind SessionRewindState = SessionRewindState()

    internal let Scope SessionScope
    internal let Lifetime AdmissionGate = AdmissionGate()
    private let lifecycle SessionLifecyclePin
    internal prop StateLock RecursiveReadWriteLock -> Scope.StateLock
    internal let PromptInputs SessionPromptInputs
    internal let LargeOutput LargeOutputRegistry
    internal prop Key RegistryKey -> Identity.Key
    internal prop NativeId string -> Identity.NativeId
    internal prop StartedAt DateTimeOffset -> Identity.StartedAt
    internal prop LocalContext LocalSessionContext? -> Settings.SessionDirectory
    internal prop LastActivity int64 -> Scope.LastActivity
    internal prop Locks SessionLifecycleLocks -> lifecycle.Locks
    internal prop Events SessionEventCore -> Conversation
    internal prop TurnDriver TurnLoopDriver -> QueueAndTurn.Driver
    internal prop Phase LiveSessionPhase -> LifecycleFlags.Phase

    internal async func PublishPendingRequestAsync(kind string, plan PendingRequestPlan, token CancellationToken,
                                                   reply ExternalToolReplyGate? = nil) Task[RecordedSessionEvent] {
        var published RecordedSessionEvent?
        try {
            let emission = EventEmission(plan.Event.Type, plan.Event.Data) with { ExternalToolReply = reply }
            published = await Events.TryEmitClaimedAsync(emission,
                () -> PendingRequests.Store.TryClaimPublication(kind, plan.RequestId), token).ConfigureAwait(false)
        } catch {
            let _ = await PendingRequests.Store.CancelAsync(kind, plan.RequestId, "Requested event publication failed").ConfigureAwait(false)
            rethrow
        }
        return published ?? throw EventEmissionException("The request is no longer pending or has already been published.")
    }

    private func LargeOutputFor(context TurnAttemptContext) ITurnToolOutputProcessor? {
        let (policy, _) = OutputPolicy(context)
        return LargeOutputProcessor(LargeOutput, policy,
            LargeOutputProcessor.SourceName(Scope.Engine.Knobs.ReadExact(LargeOutputProcessor.SourceNameKnob)))
    }

    internal func InvokeViewAsync(context TurnAttemptContext, call TurnToolCall, token CancellationToken) Task[TurnToolEffect] {
        let (policy, promptLimit) = OutputPolicy(context)
        let processor = LargeOutputProcessor(LargeOutput, policy)
        let prompt = context.PreparedPrompt
        let overhead = processor.EstimateTokens(prompt?.SystemMessage ?? "") +
            processor.EstimateTokens(prompt?.Tools?.GetRawText() ?? "")
        let view = ViewTool(WorkingDirectory.Cwd, Path.GetTempPath(),
            (path string) -> WorkingDirectory.FilesForPath(Scope.Engine.Execution, path),
            (request ViewReadPermission, cancellation CancellationToken) ->
                ViewPermission.AskAsync(this, request, context.Origin?.AgentId, cancellation),
            policy, context.ModelTurn?.AcceptsPdfToolResults ?? false, Math.Max(0L, promptLimit - overhead),
            processor.EstimateTokens)
        return view.InvokeAsync(call, token)
    }

    private func OutputPolicy(context TurnAttemptContext) (LargeOutputPolicy, int64) {
        let session = Scope
        var profile string? = nil
        var promptLimit = 128000L
        if let identity = context.BoundModel {
            try {
                if let model = session.Providers.BoundCatalogModel(identity) {
                    profile = model.ContextProfile
                    promptLimit = model.PromptLimit
                }
            } catch (InvalidOperationException) { }
        }
        var grep = "grep"
        if let surface = context.PreparedPrompt?.Surface {
            for tool in surface.Tools { if tool.Name == "rg" { grep = "rg" } }
        }
        let policy = LargeOutputPolicy.Resolve(LargeOutput.Session, LargeOutputConfig.FromSettings(session.Settings),
            session.Engine.Knobs.ReadExact(LargeOutputPolicy.ThresholdKnob), profile, promptLimit, grep)
        return (policy, promptLimit)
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
                  cwd string?, creatingClientName string?, options JsonElement, streaming bool, largeOutput LargeOutputConfig) {
        Scope = session
        this.lifecycle = lifecycle
        let engine = session.Engine
        let logging = engine.Process.Logging
        let activity = SessionActivity(engine.Clock, startedAt)
        Model = SessionModelState(session.Providers, session)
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
            streaming: streaming, activity: activity)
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
            beginSetup: session.TurnCancellation.BeginSetup, clock: engine.Clock,
            finishSetup: session.TurnCancellation.ClearFinishedSetupAbort)
        // The event writer already holds an admission lease for this route's generation.
        let admission = SessionSendAdmission(key, queue, drainer,
            () -> Phase == LiveSessionPhase.LiveUnsaved && !Retiring && !session.IsClosing && !session.AttachmentCloseClaimed,
            () -> Mode.Current, engine.Clock)
        let seam = engine.Process.FeatureHooks.TurnToolPhase.Lookup()
        let toolPhase = if seam.IsCompiledOut { nil } else { seam.Provider.Create(engine.Clock) }
        PromptInputs = SessionPromptInputs(this, options, engine.Knobs.ReadExact, freezePhaseTools: toolPhase != nil)
        LargeOutput = LargeOutputRegistry(() -> engine.Execution.Bind(ExecutionPlacement.Host).Files(), engine.Clock,
            (message string) -> logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.LargeOutput", message, clock: engine.Clock),
            () -> engine.Knobs.ReadExact(LargeOutputPolicy.KeepFilesKnob) == "true", engine.Process.SpillCleanup)
        LargeOutput.Session = largeOutput
        QueueAndTurn = SessionQueueAndTurnState(session, session.TurnCancellation,
            TurnLoopDriver(Conversation, session.TurnCancellation, engine.Clock,
                flags: session.FeatureFlags, activity: activity,
                userMessages: UserMessagePreparation(engine.Clock, documentStage: NativeDocumentStage(
                    (path string, token CancellationToken) -> WorkingDirectory.AuthorizeDocumentAsync(engine.Execution, path, token),
                    readInlineLimit: Settings.InlineBinaryLimit)),
                prepareDispatch: (context TurnAttemptContext, result ModelAttemptResult, writer SessionEventCore.RunWriter,
                                 agentId string?, token CancellationToken) ->
                   ExternalToolDispatch.SettleAtCallStartAsync(this, context, result, writer, agentId, token),
                readMode: () -> Mode.Current.ToString().ToLowerInvariant(),
                clearPending: () -> queue.ClearForStopAsync(int64.MaxValue, CancellationToken.None),
                readModel: () -> session.ModelSelection.Identity, finalHistory: PromptInputs.FinalHistory,
                readEffort: () -> Model.InitialSelection?.ReasoningEffort,
                readSummary: () -> Model.InitialSelection?.ReasoningSummary,
                capturePromptAsync: PromptInputs.CaptureAsync,
                toolPhase: toolPhase,
                invokeTool: (context TurnAttemptContext, call TurnToolCall, writer SessionEventCore.RunWriter,
                    token CancellationToken) -> ExternalToolDispatch.InvokeTurnToolAsync(this, context.PreparedPrompt?.Surface, call, writer,
                     context.Origin?.AgentId, token, context),
                steering: queue, largeOutput: LargeOutputFor),
            queue, drainer, admission, activity)
        session.PendingRequests.Activity = activity
        session.PendingRequests.AbortInProgress = () -> drainer.HasUserAbort
        PendingRequests = SessionPendingRequestState(session.PendingRequests)
        let shells = ShellManager((path string) -> {
            let target = if WorkingDirectory.Workspace.TryGet(out let workspace) { workspace.TargetForPath(path) } else { nil }
            return engine.Execution.Bind(ExecutionPlacement.Workspace, target)
        }, engine.Process.ShellResolution, engine.Knobs,
            engine.Clock, ShellOptions.PlatformShell, ShellSessionContext(session.NativeId, engine.Process.Redaction,
                session.LocalContext?.StatePath, RipgrepDirectory: engine.RipgrepDirectory,
                Warn: (warning string) -> logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.Shell", warning, clock: engine.Clock),
                Publish: (emission EventEmission) -> Conversation.TryPublishAsync(key.Id, emission, CancellationToken.None),
                EnsureState: () -> {
                    if let context = session.LocalContext { engine.SessionStateFiles?.EnsureDirectory(context) }
                }, HasSystemNotifications: () -> engine.Process.SessionHost.HasSystemNotifications(session),
                Placement: () -> ShellPlacementStamp(WorkingDirectory.Cwd,
                    if WorkingDirectory.Workspace.TryGet(out let active) { active } else { nil })))
        Services = SessionServicesState(session.HostEvents, session.Tasks, shells)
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
        Rewind.Dispose()
        try { Events.Dispose() }
        finally { lifecycle.Dispose() }
    }
}
