package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum SessionShutdownKind { ServerShutdown, LastOwnerDetached, Destroy, TimedOut }
internal enum SessionDisposalStage { OwnedGraph, Executions, Notifications, Shells, TaskState, Policy, Backends }
internal enum CreateGeneration { Committed, AwaitingReply, Aborted }

// A claim identifies the ownership revision until another eligible owner arrives.
internal class OrphanRetirementClaim(key RegistryKey) {
    private let obsolete CancellationTokenSource = CancellationTokenSource()
    internal prop Key RegistryKey -> key
    internal prop Token CancellationToken -> obsolete.Token
    internal var Retry OwnedTaskHandle? = nil
    internal var LifecycleWaitRegisteredForTest TaskCompletionSource? = nil
    internal var ProgressWaitRegisteredForTest TaskCompletionSource? = nil

    internal func Invalidate() {
        // Cancellation must not run lifecycle and admission wait callbacks under SessionGate.
        // There is no timer or wait handle to dispose; waiters can still link to this token.
        let cancelled = obsolete.CancelAsync()
        cancelled.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = cancelled.Exception })
    }
}

internal class SessionScope : IDisposable, IAsyncDisposable {
    private data class OrphanRetirementWait(Released Task, RunStarted Task)

    internal let Engine EngineScope
    internal let CallerCancellation CancellationToken
    internal let HostEvents SessionHostEvents
    internal let EventDelivery SessionEventDelivery
    internal let Attachments WeakConnectionIndex = WeakConnectionIndex()
    internal let FeatureFlags SessionFeatureFlags
    private let flagRegistration IDisposable
    internal let Settings SettingsSnapshot
    internal let Repository RepositorySettings
    internal let Providers ProviderRegistry
    private var modelSelection ModelSelectionResult
    internal prop ModelSelection ModelSelectionResult {
        get -> Volatile.Read(in modelSelection)
        set -> Volatile.Write(ref modelSelection, value)
    }
    private var turnConfig TurnLoopConfig
    internal prop TurnLoop TurnLoopConfig {
        get -> Volatile.Read(in turnConfig)
        set -> Volatile.Write(ref turnConfig, value)
    }
    internal let TurnCancellation SessionTurnCancellation = SessionTurnCancellation()
    internal let PendingRequests PendingRequestStore = PendingRequestStore()
    // Shared by every attachment and dispatch adopting this generation.
    internal var CreateGenerationLocked CreateGeneration = CreateGeneration.Committed
    internal var PendingCreateClaimsLocked int32
    internal var PendingCreateLifecycleLocked CreateEventGate?
    internal let Tasks OwnedTaskScope
    internal let MirroredState JsonElement
    internal let LocalContext LocalSessionContext?
    internal var Route LiveSession? = nil
    internal let StateLock RecursiveReadWriteLock
    internal let ManagedSettingsMutex OrderedMutex
    internal let PublicId string
    internal let NativeId string
    internal prop LastActivity int64 -> Volatile.Read(in lastActivity)
    private var lastActivity int64
    private let registration CancellationTokenRegistration
    private let disposeResource Func[SessionShutdownKind, CancellationToken, Task]?
    private let requests AdmissionGate = AdmissionGate()
    private var settlements AdmissionGate = AdmissionGate()
    private var resourceReleased bool
    private let hostCleanupGate object = Object()
    private var hostCleanup Lazy[Task]? = nil
    private let drained TaskCompletionSource[Task] = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let disposal Task
    internal var WorkerJoinReachedForTest TaskCompletionSource? = nil
    private var closing int32 = 0
    // Written once under SessionGate when the close is claimed.
    private var closeErrorReason string? = nil
    private var attachmentCloseClaimed bool
    private var ownershipChanged TaskCompletionSource? = nil
    internal var OrphanNotifiedLocked bool
    private var orphanClaim OrphanRetirementClaim? = nil
    internal prop IsClosing bool -> Volatile.Read(in closing) != 0
    internal prop AttachmentCloseClaimed bool -> Volatile.Read(in attachmentCloseClaimed)

    internal init(engine EngineScope, featureFlags SessionFeatureFlags, caller CancellationToken,
                  mirroredState JsonElement, localContext LocalSessionContext?, publicId string, nativeId string,
                  disposeResource Func[SessionShutdownKind, CancellationToken, Task]?,
                  settings SettingsSnapshot, repository RepositorySettings, turnLoop TurnLoopConfig,
                  providers ProviderRegistry, selection ModelSelectionResult) {
        Engine = engine
        FeatureFlags = featureFlags
        Settings = settings
        Repository = repository
        modelSelection = selection
        Providers = providers
        turnConfig = turnLoop
        MirroredState = if mirroredState.ValueKind == JsonValueKind.Undefined { mirroredState } else { mirroredState.Clone() }
        LocalContext = localContext
        PublicId = publicId
        NativeId = nativeId
        StateLock = RecursiveReadWriteLock.CreateSessionLock(engine.Clock)
        ManagedSettingsMutex = OrderedMutex.CreateManagedSettingsCommitGate(engine.Clock)
        disposal = drained.Task.Unwrap()
        this.disposeResource = disposeResource
        lastActivity = engine.Clock.GetTimestamp()
        Tasks = engine.CreateOwnedTaskScope()
        CallerCancellation = caller
        HostEvents = engine.HostEvents.CreateSessionQueue(this)
        EventDelivery = SessionEventDelivery(this)
        // A linked CTS can wait for a running parent callback during disposal.
        // RequestShutdown dispatches callbacks asynchronously on our own source.
        let _ = Tasks.Token.Register(HostEvents.Dispose)
        registration = caller.Register(() -> Tasks.RequestShutdown())
        flagRegistration = engine.SessionFlags.Register(publicId, featureFlags)
    }

    internal func TryPublishHostEvent(kind string, payload JsonElement) bool {
        return !CallerCancellation.IsCancellationRequested && !Tasks.IsShuttingDown &&
            Engine.HostEvents.CanPublishKind(kind) &&
            Engine.HostEvents.IsAddressed &&
            Engine.Process.SessionHost.TryPublishHostEvent(Engine.Process, HostEvent(kind, payload, this))
    }

    internal func InvokeHostEffectAsync(effect string, args JsonElement, token CancellationToken,
                                        callerExtensionId string? = nil,
                                        recordedEvent RecordedSessionEvent? = nil) Task[CallbackReply] ->
        Engine.InvokeWorkAsync[CallbackReply](() -> Engine.Process.SessionHost.InvokeAsync(this,
            SessionHostEffectRequest(PublicId, effect, args, callerExtensionId, recordedEvent), token))

    internal func TouchActivityLocked() {
        Volatile.Write(ref lastActivity, Engine.Clock.GetTimestamp())
    }

    internal func OwnerAttachedLocked() {
        NotifyOwnershipChangedLocked()
        orphanClaim?.Invalidate()
        orphanClaim = nil
        OrphanNotifiedLocked = false
    }

    internal func NotifyOwnershipChangedLocked() {
        ownershipChanged?.SetResult()
        ownershipChanged = nil
    }

    internal func ClaimOrphanRetirementLocked() OrphanRetirementClaim {
        orphanClaim ??= OrphanRetirementClaim(Route!!.Key)
        return orphanClaim!!
    }

    // Called under SessionGate after rechecking the running session and its binding.
    internal func TryLeaseRequest(settlement bool) IDisposable? {
        let request = if settlement { settlements.TryAdmit() } else { requests.TryAdmit() }
        if request == nil { return nil }
        let route = Engine.Routes.TryAdmit(Route!!.Key)
        if route == nil {
            request.Dispose()
            return nil
        }
        return RequestLease(request, route)
    }

    private class RequestLease(request AdmissionLease, route AdmissionLease) : IDisposable {
        public func Dispose() {
            request.Dispose()
            route.Dispose()
        }
    }

    public func Dispose() {
        BeginClose()
    }

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeProvider.System)

    // Completes after work and publication drain and the generation stops routing.
    internal prop CloseCompletion Task -> disposal

    internal func DisposeAsync(clock TimeProvider) ValueTask -> DisposeAsync(TimeSpan.FromSeconds(30), clock)

    internal async func ShutdownAsync(kind SessionShutdownKind, token CancellationToken, checkActive Action? = nil,
                                trackClose Action[Task]? = nil, shutdownType string = "routine",
                                errorReason string? = nil) Task {
        Route!!.TurnDriver.ThrowIfReentrantClose()
        let decision = Engine.Routes.Lifecycle.RunSessionAsync[bool](PublicId, false, true,
            _ -> ShutdownUnderLifecycleAsync(kind, token, checkActive, trackClose, shutdownType, errorReason), token)
        let _ = await decision.ConfigureAwait(false)
        await disposal.WaitAsync(token).ConfigureAwait(false)
    }

    internal func ReleaseAttachmentAsync(target SessionAttachment, kind SessionShutdownKind,
                                         token CancellationToken) Task[bool] {
        Route!!.TurnDriver.ThrowIfReentrantClose()
        return Engine.Routes.Lifecycle.RunSessionAsync[bool](PublicId, false, true,
            _ -> ReleaseAttachmentUnderLifecycleAsync(target, kind, token), token)
    }

    private async func ReleaseAttachmentUnderLifecycleAsync(target SessionAttachment, kind SessionShutdownKind,
                                                             token CancellationToken) Task[bool] {
        let connection = target.Connection
        var close = false
        var orphaned = false
        for {
            var pending Task? = nil
            lock Engine.SessionGate {
                token.ThrowIfCancellationRequested()
                if !connection.HasAttachmentLocked(target) || target.IsProvisional ||
                   CreateGenerationLocked != CreateGeneration.Committed || !Engine.IsSessionLiveLocked(this) {
                    return kind == SessionShutdownKind.LastOwnerDetached
                }
                if !Engine.Routes.HasRetentions(Route!!.Key) {
                    close = Attachments.IsLastOwner(target, out let hasProvisionalOwners)
                    if hasProvisionalOwners {
                        // Reply commit and rollback only need SessionGate, not the lifecycle writer.
                        pending = (ownershipChanged ??= TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).Task
                    }
                }
                if close {
                    Volatile.Write(ref attachmentCloseClaimed, true)
                    Route!!.TurnDriver.StopAccepting()
                    requests.Close()
                } else if pending == nil {
                    orphaned = connection.DetachLifecycleAttachmentLocked(target)
                }
            }
            if pending == nil { break }
            await pending.WaitAsync(token).ConfigureAwait(false)
        }
        if !close {
            if orphaned { connection.NotifyOrphaned(this) }
            let _ = await PendingRequests.RejectDetachedToolsAsync(connection.ConnectionId).ConfigureAwait(false)
            await Engine.InvokeWorkAsync(() -> Engine.Process.SessionHost.ResolveDetachedPromptsAsync(target)).ConfigureAwait(false)
            return true
        }
        // Once the last-owner decision is committed, cancellation cannot reopen the session.
        let failure = await CaptureCloseFailureAsync(ShutdownUnderLifecycleAsync(kind,
            CancellationToken.None, nil, nil, "routine", nil)).ConfigureAwait(false)
        if failure != nil { BeginClose(kind: kind, shutdownType: "error") }
        await disposal.ConfigureAwait(false)
        failure?.Throw()
        return true
    }

    internal async func RetireOrphanAsync(claim OrphanRetirementClaim) Task {
        if claim.Token.IsCancellationRequested { return }
        using let deadline = CancellationTokenSource(Limits.ConnectionCloseCleanupTimeout, Engine.Clock)
        using let stopping = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token, Tasks.Token, claim.Token)
        try {
            await RetireOrphanUntilDoneAsync(claim, stopping.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            if !stopping.IsCancellationRequested { rethrow }
            if deadline.IsCancellationRequested { RetryOrphanRetirement(claim) }
        }
    }

    private func RetryOrphanRetirement(claim OrphanRetirementClaim) {
        lock Engine.SessionGate {
            if claim.Retry != nil || !CanRetireOrphanLocked(claim) { return }
            try {
                claim.Retry = Tasks.Spawn(token -> RetireOrphanUntilDoneAsync(claim, token, deferred: true), claim.Token)
            } catch (ObjectDisposedException) when (Tasks.IsShuttingDown) {
                // Caller cancellation can stop the scope without taking SessionGate.
            }
        }
    }

    private async func RetireOrphanUntilDoneAsync(claim OrphanRetirementClaim, token CancellationToken,
                                                 deferred bool = false) Task {
        for {
            let attempt = Engine.Routes.Lifecycle.RunSessionAsync[OrphanRetirementWait?](claim.Key.Id, false, true,
                _ -> Task.FromResult(TryCloseOrphan(claim, token)), token)
            if deferred { SignalPendingWaitForTest(attempt, claim.LifecycleWaitRegisteredForTest) }
            let pending = await attempt.ConfigureAwait(false)
            if pending == nil { return }
            // A queued run may acquire admission while ordinary work is draining.
            let progress = WaitForOrphanProgressAsync(pending, token)
            if deferred { SignalPendingWaitForTest(progress, claim.ProgressWaitRegisteredForTest) }
            await progress.ConfigureAwait(false)
        }
    }

    private func SignalPendingWaitForTest(pending Task, entered TaskCompletionSource?) {
        if entered != nil && !pending.IsCompleted { let _ = entered.TrySetResult() }
    }

    private async func WaitForOrphanProgressAsync(pending OrphanRetirementWait, token CancellationToken) Task {
        using let race = CancellationTokenSource.CreateLinkedTokenSource(token)
        try {
            let ready = await Task.WhenAny(pending.Released.WaitAsync(race.Token),
                pending.RunStarted.WaitAsync(race.Token)).ConfigureAwait(false)
            await ready.ConfigureAwait(false)
        } finally {
            // Unregister the losing wait even when its signal stays pending.
            race.Cancel()
        }
    }

    private func CanRetireOrphanLocked(claim OrphanRetirementClaim) bool ->
        Object.ReferenceEquals(orphanClaim, claim) && Engine.ShutdownPhase == RequestShutdownPhase.Running &&
        Route!!.Key.Generation == claim.Key.Generation && Engine.IsSessionLiveLocked(this) &&
        !Engine.Routes.HasReferences(claim.Key)

    private func TryCloseOrphan(claim OrphanRetirementClaim, token CancellationToken) OrphanRetirementWait? {
        lock Engine.SessionGate {
            token.ThrowIfCancellationRequested()
            if !CanRetireOrphanLocked(claim) { return nil }
            if !TurnCancellation.TryObserveActiveRun(out let started) {
                let admitted = Task.WhenAll(requests.WaitForDrainAsync(token), settlements.WaitForDrainAsync(token))
                if !admitted.IsCompletedSuccessfully { return OrphanRetirementWait(admitted, started) }
                let retirement = Engine.Routes.TryBeginRetirement(claim.Key, out let released)
                if retirement == SessionRetirement.AdmissionBusy { return OrphanRetirementWait(released!!, started) }
                if retirement != SessionRetirement.Started { return nil }
            }
            if !TryClaimCloseLocked() { return nil }
        }
        // A run can hold its admission until cancellation; the session owns the drain.
        StartClose(SessionShutdownKind.LastOwnerDetached)
        return nil
    }

    // The idle sweep observed this generation; a replacement under the same id never matches it.
    internal func TimeOutIfIdleAsync(observed RegistryKey, timeout TimeSpan, token CancellationToken) Task[bool] {
        if Route == nil || Route!!.Key.Generation != observed.Generation { return Task.FromResult(false) }
        return Engine.Routes.Lifecycle.RunSessionAsync[bool](PublicId, false, true,
            _ -> TimeOutUnderLifecycleAsync(observed, timeout, token), token)
    }

    private async func TimeOutUnderLifecycleAsync(observed RegistryKey, timeout TimeSpan, token CancellationToken) Task[bool] {
        lock Engine.SessionGate {
            token.ThrowIfCancellationRequested()
            if !CanTimeOutLocked(observed) || Engine.Clock.GetElapsedTime(LastActivity) < timeout { return false }
            // Busy sessions, including background agents and shells (04 §7.9), count as active; admission
            // retires only when no routed request is in flight.
            let queueAndTurn = Route!!.QueueAndTurn
            if TurnCancellation.HasActiveRun || queueAndTurn.Queue.HasIdleBlockingWork || queueAndTurn.Drainer.HasBackground ||
                !requests.TryRetireIfIdle() {
                TouchActivityLocked()
                return false
            }
            Volatile.Write(ref attachmentCloseClaimed, true)
            Route!!.TurnDriver.StopAccepting()
        }
        // Once claimed, the timeout cannot be undone by a racing request or resume.
        let failure = await CaptureCloseFailureAsync(ShutdownUnderLifecycleAsync(SessionShutdownKind.TimedOut,
            CancellationToken.None, nil, nil, "routine", nil)).ConfigureAwait(false)
        if failure != nil { BeginClose(kind: SessionShutdownKind.TimedOut, shutdownType: "error") }
        await disposal.ConfigureAwait(false)
        failure?.Throw()
        return true
    }

    private func CanTimeOutLocked(observed RegistryKey) bool {
        if Engine.ShutdownPhase != RequestShutdownPhase.Running || AttachmentCloseClaimed ||
            CreateGenerationLocked != CreateGeneration.Committed || !Engine.IsSessionLiveLocked(this) ||
            Route!!.Key.Generation != observed.Generation || !Engine.Routes.MatchesGeneration(observed) ||
            Engine.Routes.HasRetentions(observed) {
            return false
        }
        // Ownerless sessions follow their own timer.
        return Engine.LaunchConfiguration.KeepOwnerlessSessions <= TimeSpan.Zero || Attachments.HasOwners
    }

    internal func ClaimConstructionRollback() Func[Task] {
        var start bool
        lock Engine.SessionGate { start = TryClaimCloseLocked(rollback: true) }
        return () -> {
            if start { return CloseAfterRejectedCreateAsync() }
            return CloseCompletion
        }
    }

    internal func TryClaimFailedCreateReplyLocked() bool ->
        CreateGenerationLocked == CreateGeneration.AwaitingReply && PendingCreateClaimsLocked == 0 &&
        Engine.IsSessionLiveLocked(this) && !Attachments.HasOwners && TryClaimCloseLocked()

    internal func CloseAfterRejectedCreateAsync() Task {
        StartClose()
        return CloseCompletion
    }

    internal func AbortUnpublished(constructionGuard WriteLockGuard) {
        let rollback = ClaimConstructionRollback()
        constructionGuard.Dispose()
        rollback().GetAwaiter().GetResult()
    }

    private async func ShutdownUnderLifecycleAsync(kind SessionShutdownKind, token CancellationToken, checkActive Action?,
                                                   trackClose Action[Task]?, shutdownType string,
                                                   errorReason string?) Task[bool] {
        if IsClosing {
            trackClose?.Invoke(disposal)
            return true
        }
        if let drainer = Route?.QueueAndTurn.Drainer {
            let active = drainer.StopStartingSends()
            try {
                // Cancel setup too: an item may have been popped just before the close fence.
                let abort = TurnCancellation.AbortAsync()
                await AwaitCloseStepAsync(abort, token).ConfigureAwait(false)
                await AwaitCloseStepAsync(active, token).ConfigureAwait(false)
            } finally {
                drainer.ReleaseSendWaits()
            }
        }
        await requests.RetireWhenIdleAsync(token).ConfigureAwait(false)
        var failure ExceptionDispatchInfo? = nil
        if !resourceReleased {
            await BeginDisposalAdmissionAsync(token).ConfigureAwait(false)
            checkActive?.Invoke()
            token.ThrowIfCancellationRequested()
            if kind != SessionShutdownKind.Destroy && !IsClosing {
                await AwaitCloseStepAsync(GetHostCleanupAsync(), token).ConfigureAwait(false)
            }
            failure = await CaptureDisposalFailureAsync(kind, token).ConfigureAwait(false)
        }
        // Seal admission before draining settlements from the disposer. Request-owned
        // handlers can outlive this wait; the next attempt must drain the same gate.
        var drain Task
        lock Engine.SessionGate { drain = settlements.RetireAsync(token) }
        await drain.ConfigureAwait(false)
        failure?.Throw()
        checkActive?.Invoke()
        token.ThrowIfCancellationRequested()
        BeginClose(trackClose, kind, shutdownType, errorReason)
        return true
    }

    private async func AwaitCloseStepAsync(step Task, token CancellationToken) Task {
        await step.WaitAsync(token).ConfigureAwait(false)
    }

    private func GetHostCleanupAsync() Task {
        var attempt Lazy[Task]
        lock hostCleanupGate {
            let cached = hostCleanup
            let previous = if cached != nil && cached.IsValueCreated { cached.Value } else { nil }
            if previous != nil && previous.IsCompleted && !previous.IsCompletedSuccessfully {
                let _ = previous.Exception
                hostCleanup = nil
            }
            attempt = hostCleanup ??= Lazy[Task](() -> Engine.InvokeWorkAsync(() ->
                Engine.Process.SessionHost.CleanupSessionAsync(this)))
        }
        // Run the host hook outside the cache lock.
        return attempt.Value
    }

    private async func BeginDisposalAdmissionAsync(token CancellationToken) Task {
        for {
            var drain Task
            lock Engine.SessionGate {
                token.ThrowIfCancellationRequested()
                if settlements.TryRetireIfIdle() {
                    // This is the disposal claim. Earlier settlements are done;
                    // later ones can settle callbacks made by the disposer.
                    settlements = AdmissionGate()
                    return
                }
                drain = settlements.WaitForDrainAsync(token)
            }
            await drain.ConfigureAwait(false)
        }
    }

    private async func CaptureDisposalFailureAsync(kind SessionShutdownKind, token CancellationToken) Task[ExceptionDispatchInfo?] {
        if IsClosing { return nil }
        let host = Engine.Process.SessionHost
        let pending = Engine.InvokeWorkAsync(() -> {
            if kind == SessionShutdownKind.LastOwnerDetached { return host.DetachSessionAsync(this, token) }
            if kind == SessionShutdownKind.Destroy { return host.DestroySessionAsync(this, token) }
            if kind == SessionShutdownKind.TimedOut { return host.TimeOutSessionAsync(this, token) }
            return host.ShutdownSessionAsync(this, token)
        })
        let failure = await CaptureCloseFailureAsync(pending).ConfigureAwait(false)
        if failure == nil { resourceReleased = true }
        return failure
    }

    private async func CaptureCloseFailureAsync(pending Task) Task[ExceptionDispatchInfo?] {
        try {
            await pending.ConfigureAwait(false)
            return nil
        } catch (error Exception) {
            return ExceptionDispatchInfo.Capture(error)
        }
    }

    internal func ReleaseHostResourceAsync(kind SessionShutdownKind, token CancellationToken) Task {
        if let release = disposeResource { return release(kind, token) }
        return Task.CompletedTask
    }

    internal async func DisposeAsync(budget TimeSpan, clock TimeProvider) ValueTask {
        ArgumentNullException.ThrowIfNull(clock)
        if budget < TimeSpan.Zero {
            throw ArgumentOutOfRangeException("budget")
        }
        Tasks.ThrowIfReentrantShutdown()
        Route!!.TurnDriver.ThrowIfReentrantClose()
        BeginClose()
        let report = await BoundedTeardown.DrainAsync(
            "session tasks", budget, clock, disposal
        ).ConfigureAwait(false)
        if report.FaultedSteps.Count != 0 {
            ExceptionDispatchInfo.Capture(report.FaultedSteps[0].Fault!!).Throw()
        }
        if report.TimedOut {
            throw TimeoutException(report.FormatSummary())
        }
    }

    private func BeginClose(trackClose Action[Task]? = nil, kind SessionShutdownKind? = nil, shutdownType string = "routine",
                            errorReason string? = nil) {
        trackClose?.Invoke(disposal)
        lock Engine.SessionGate {
            if !TryClaimCloseLocked() { return }
            closeErrorReason = errorReason
        }
        StartClose(kind, shutdownType)
    }

    private func TryClaimCloseLocked(rollback bool = false) bool {
        if Interlocked.Exchange(ref closing, 1) != 0 { return false }
        NotifyOwnershipChangedLocked()
        if rollback || CreateGenerationLocked == CreateGeneration.AwaitingReply {
            CreateGenerationLocked = CreateGeneration.Aborted
            PendingCreateLifecycleLocked = nil
        }
        Route?.TurnDriver.StopAccepting()
        Route?.QueueAndTurn.Drainer.ReleaseSendWaits()
        return true
    }

    private func StartClose(kind SessionShutdownKind? = nil, shutdownType string = "routine") {
        let _ = registration.Unregister()
        let notifyWaiters = PendingRequests.SealForClose()
        TurnCancellation.Dispose()
        Route?.Model.Replay.Close()
        Tasks.RequestShutdown()
        using let independent = LockOwnerScope.ResetForIndependentWork()
        // A synchronous rollback may be blocking the caller's synchronization context.
        let route = Route
        let finishing = Task.Run(() -> FinishCloseAsync(route, kind, shutdownType, notifyWaiters))
        drained.SetResult(finishing)
    }

    private async func FinishCloseAsync(route LiveSession?, kind SessionShutdownKind?, shutdownType string,
                                         notifyWaiters Func[Task]) Task {
        if route == nil {
            let failure = await DrainExecutionsAsync(notifyWaiters).ConfigureAwait(false)
            EventDelivery.Stop()
            HostEvents.Dispose()
            Providers.Dispose()
            flagRegistration.Dispose()
            failure?.Throw()
            return
        }
        let failure = await CaptureCloseFailureAsync(FinishRouteCloseAsync(route, kind, shutdownType, notifyWaiters))
            .ConfigureAwait(false)
        // Provider credentials stay registered for redaction until tasks and event delivery drain.
        Providers.Dispose()
        failure?.Throw()
    }

    private async func FinishRouteCloseAsync(route LiveSession, kind SessionShutdownKind?, shutdownType string,
                                             notifyWaiters Func[Task]) Task {
        if !IsDisposalCurrent(route) { return }
        let failure = await CaptureCloseFailureAsync(CloseRouteAsync(route, kind, shutdownType, notifyWaiters)).ConfigureAwait(false)
        if IsDisposalCurrent(route) { await FinishRoutingAsync(route.Key).ConfigureAwait(false) }
        failure?.Throw()
    }

    private async func CloseRouteAsync(route LiveSession, kind SessionShutdownKind?, shutdownType string,
                                      notifyWaiters Func[Task]) Task {
        var failure ExceptionDispatchInfo? = nil
        if kind != nil {
            // Let admitted event producers finish before writing the terminal record.
            let notifications = CaptureCloseFailureAsync(notifyWaiters())
            await route.Lifetime.RetireWhenIdleAsync(CancellationToken.None).ConfigureAwait(false)
            failure = await notifications.ConfigureAwait(false)
            if !IsDisposalCurrent(route) { return }
            let prepared = await CloseBeforeDisposalAsync(route, kind, shutdownType).ConfigureAwait(false)
            failure ??= prepared
        }
        let disposed = await RunDisposalLadderAsync(route, kind, notifyWaiters).ConfigureAwait(false)
        (failure ?? disposed)?.Throw()
    }

    private async func RunDisposalLadderAsync(route LiveSession, kind SessionShutdownKind?, notifyWaiters Func[Task])
                                                Task[ExceptionDispatchInfo?] {
        let host = Engine.Process.SessionHost
        var failure ExceptionDispatchInfo? = nil
        for stage in []SessionDisposalStage{SessionDisposalStage.OwnedGraph, SessionDisposalStage.Executions,
            SessionDisposalStage.Notifications, SessionDisposalStage.Shells, SessionDisposalStage.TaskState,
            SessionDisposalStage.Policy, SessionDisposalStage.Backends} {
            if !IsDisposalCurrent(route) { break }
            let hook = await CaptureCloseFailureAsync(Engine.InvokeWorkAsync(() ->
                host.DisposeSessionStageAsync(this, stage))).ConfigureAwait(false)
            failure ??= hook
            if !IsDisposalCurrent(route) { break }
            let core = await CaptureCloseFailureAsync(DisposeStageAsync(stage, route, kind, notifyWaiters)).ConfigureAwait(false)
            failure ??= core
        }
        return failure
    }

    private async func DisposeStageAsync(stage SessionDisposalStage, route LiveSession, kind SessionShutdownKind?,
                                         notifyWaiters Func[Task]) Task {
        switch stage {
            case SessionDisposalStage.Executions {
                let execution = await DrainExecutionsAsync(
                    if kind == nil { notifyWaiters } else { () -> Task.CompletedTask }).ConfigureAwait(false)
                if kind == nil && IsDisposalCurrent(route) {
                    await route.Lifetime.RetireWhenIdleAsync(CancellationToken.None).ConfigureAwait(false)
                    if IsDisposalCurrent(route) {
                        let rollback = await CloseBeforeDisposalAsync(route, nil, "routine").ConfigureAwait(false)
                        (execution ?? rollback)?.Throw()
                    }
                }
                execution?.Throw()
            }
            case SessionDisposalStage.Notifications { HostEvents.Dispose() }
            case SessionDisposalStage.Policy { flagRegistration.Dispose() }
            default {}
        }
    }

    private func IsDisposalCurrent(route LiveSession) bool -> Engine.Routes.MatchesGeneration(route.Key)

    private async func DrainExecutionsAsync(notifyWaiters Func[Task]) Task[ExceptionDispatchInfo?] {
        let notified = await CaptureCloseFailureAsync(notifyWaiters()).ConfigureAwait(false)
        let _ = WorkerJoinReachedForTest?.TrySetResult()
        let drained = await CaptureCloseFailureAsync(Task.WhenAll(Tasks.RequestDisposal(),
            Route?.Services.CloseShellsAsync() ?? Task.CompletedTask)).ConfigureAwait(false)
        return notified ?? drained
    }

    private async func FinishRoutingAsync(key RegistryKey) Task {
        try {
            await EventDelivery.DrainAsync().ConfigureAwait(false)
        } finally {
            EventDelivery.Stop()
            lock Engine.SessionGate {
                Route?.Tools.ClearExternalLocked(this)
                for connection in Attachments.Snapshot() { connection.DetachSession(this) }
            }
            await Engine.Routes.CompleteDisposalAsync(key).ConfigureAwait(false)
            await Engine.Process.SpillCleanup.RetryAsync().ConfigureAwait(false)
        }
    }

    private async func CloseBeforeDisposalAsync(route LiveSession, kind SessionShutdownKind?, shutdownType string)
                                                  Task[ExceptionDispatchInfo?] {
        let host = Engine.Process.SessionHost
        var mustDestroy bool
        lock Engine.SessionGate {
            mustDestroy = CreateGenerationLocked == CreateGeneration.Aborted || route.Phase == LiveSessionPhase.Constructing
        }
        var failure ExceptionDispatchInfo? = nil
        if kind != SessionShutdownKind.Destroy && !mustDestroy {
            failure = await CaptureCloseFailureAsync(GetHostCleanupAsync()).ConfigureAwait(false)
        }
        if !IsDisposalCurrent(route) { return failure }
        // Let an in-flight shutdown finish releasing its resources before deciding whether to destroy.
        let released = mustDestroy && kind == nil && await Engine.Routes.Lifecycle.RunSessionAsync[bool](PublicId, false, false,
            _ -> Task.FromResult(resourceReleased), CancellationToken.None).ConfigureAwait(false)
        if !IsDisposalCurrent(route) { return failure }
        if mustDestroy && !released && kind == nil {
            let destroy = await CaptureCloseFailureAsync(Engine.InvokeWorkAsync(() ->
                host.DestroySessionAsync(this, CancellationToken.None))).ConfigureAwait(false)
            failure ??= destroy
        } else if kind != nil && !mustDestroy {
            var reason string?
            lock Engine.SessionGate { reason = closeErrorReason }
            let shutdown = await CaptureCloseFailureAsync(route.Events.EmitShutdownAsync(route.StartedAt, shutdownType,
                Engine.RuntimeInstanceId.ToString("D"), reason)).ConfigureAwait(false)
            failure ??= shutdown
        }
        if !IsDisposalCurrent(route) { return failure }
        let drain = await CaptureCloseFailureAsync(route.Events.DrainAsync()).ConfigureAwait(false)
        failure ??= drain
        if !IsDisposalCurrent(route) { return failure }
        if kind == SessionShutdownKind.Destroy || mustDestroy {
            let cleanup = await CaptureCloseFailureAsync(GetHostCleanupAsync()).ConfigureAwait(false)
            failure ??= cleanup
        }
        if !IsDisposalCurrent(route) { return failure }
        // Large-output cleanup follows every final teardown of the root session, with or without a close reason.
        let largeOutput = await CaptureCloseFailureAsync(Engine.InvokeWorkAsync(() ->
            host.CleanupLargeOutputAsync(this))).ConfigureAwait(false)
        failure ??= largeOutput
        if !IsDisposalCurrent(route) { return failure }
        let finalize = await CaptureCloseFailureAsync(Engine.InvokeWorkAsync(() ->
            host.FinalizeSessionCloseAsync(this))).ConfigureAwait(false)
        return failure ?? finalize
    }
}
