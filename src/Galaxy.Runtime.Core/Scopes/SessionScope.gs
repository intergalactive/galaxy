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

internal enum SessionShutdownKind { ServerShutdown, Detach, Destroy }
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
    internal let Settings SettingsSnapshot
    internal let Repository RepositorySettings
    internal let Providers ProviderRegistry
    internal let ModelSelection ModelSelectionResult
    internal let TurnLoop TurnLoopConfig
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
    private let drained TaskCompletionSource[Task] = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let disposal Task
    internal var WorkerJoinReachedForTest TaskCompletionSource? = nil
    private var closing int32 = 0
    internal var OrphanNotifiedLocked bool
    private var orphanClaim OrphanRetirementClaim? = nil
    internal prop IsClosing bool -> Volatile.Read(in closing) != 0

    internal init(engine EngineScope, featureFlags SessionFeatureFlags, caller CancellationToken,
                  mirroredState JsonElement, localContext LocalSessionContext?, publicId string, nativeId string,
                  disposeResource Func[SessionShutdownKind, CancellationToken, Task]?,
                  settings SettingsSnapshot, repository RepositorySettings, turnLoop TurnLoopConfig,
                  provider ProviderConfiguration?, selection ModelSelectionResult) {
        Engine = engine
        FeatureFlags = featureFlags
        Settings = settings
        Repository = repository
        ModelSelection = selection
        Providers = ProviderRegistry(if provider == nil { Array.Empty[ProviderInstance]() } else {
            []ProviderInstance{ProviderInstance.Single(provider, selection.Model)}
        }, engine.Fetch.Admission, engine.Process.Catalog)
        TurnLoop = turnLoop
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
        orphanClaim?.Invalidate()
        orphanClaim = nil
        OrphanNotifiedLocked = false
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

    // Completes only after admitted work and publication have drained and the route is removed.
    internal prop CloseCompletion Task -> disposal

    internal func DisposeAsync(clock TimeProvider) ValueTask -> DisposeAsync(TimeSpan.FromSeconds(30), clock)

    internal async func ShutdownAsync(kind SessionShutdownKind, token CancellationToken, checkActive Action? = nil,
                                trackClose Action[Task]? = nil) Task {
        Route!!.TurnDriver.ThrowIfReentrantClose()
        let decision = Engine.Routes.Lifecycle.RunSessionAsync[bool](PublicId, false, true,
            _ -> ShutdownUnderLifecycleAsync(kind, token, checkActive, trackClose), token)
        let _ = await decision.ConfigureAwait(false)
        await disposal.WaitAsync(token).ConfigureAwait(false)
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
        StartClose()
        return nil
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
                                                   trackClose Action[Task]?) Task[bool] {
        if IsClosing {
            trackClose?.Invoke(disposal)
            return true
        }
        await requests.RetireWhenIdleAsync(token).ConfigureAwait(false)
        var failure ExceptionDispatchInfo? = nil
        if !resourceReleased {
            await BeginDisposalAdmissionAsync(token).ConfigureAwait(false)
            checkActive?.Invoke()
            token.ThrowIfCancellationRequested()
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
        BeginClose(trackClose)
        return true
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
            if kind == SessionShutdownKind.Detach { return host.DetachSessionAsync(this, token) }
            if kind == SessionShutdownKind.Destroy { return host.DestroySessionAsync(this, token) }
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

    private func BeginClose(trackClose Action[Task]? = nil) {
        trackClose?.Invoke(disposal)
        lock Engine.SessionGate {
            if !TryClaimCloseLocked() { return }
        }
        StartClose()
    }

    private func TryClaimCloseLocked(rollback bool = false) bool {
        if Interlocked.Exchange(ref closing, 1) != 0 { return false }
        if rollback || CreateGenerationLocked == CreateGeneration.AwaitingReply {
            CreateGenerationLocked = CreateGeneration.Aborted
            PendingCreateLifecycleLocked = nil
        }
        Route?.TurnDriver.StopAccepting()
        return true
    }

    private func StartClose() {
        let _ = registration.Unregister()
        let notifyWaiters = PendingRequests.SealForClose()
        TurnCancellation.Dispose()
        let completion = Tasks.RequestDisposal()
        try {
            HostEvents.Dispose()
        } finally {
            using let independent = LockOwnerScope.ResetForIndependentWork()
            // A synchronous rollback may be blocking the caller's synchronization context.
            drained.SetResult(Task.Run(() -> FinishCloseAsync(Route, completion, notifyWaiters)))
        }
    }

    private async func FinishCloseAsync(route LiveSession?, completion Task, notifyWaiters Func[Task]) Task {
        await notifyWaiters().ConfigureAwait(false)
        let _ = WorkerJoinReachedForTest?.TrySetResult()
        await completion.ConfigureAwait(false)
        if route == nil {
            EventDelivery.Stop()
            Providers.Dispose()
            return
        }
        await route.Lifetime.RetireWhenIdleAsync(CancellationToken.None).ConfigureAwait(false)
        try {
            await DrainAndFinalizeAsync(route).ConfigureAwait(false)
        } finally {
            await FinishRoutingAsync(route.Key).ConfigureAwait(false)
        }
    }

    private async func FinishRoutingAsync(key RegistryKey) Task {
        try {
            await EventDelivery.DrainAsync().ConfigureAwait(false)
        } finally {
            EventDelivery.Stop()
            lock Engine.SessionGate {
                for connection in Attachments.Snapshot() { connection.DetachSession(this) }
            }
            await Engine.Routes.CompleteDisposalAsync(key).ConfigureAwait(false)
        }
    }

    private async func DrainAndFinalizeAsync(route LiveSession) Task {
        let host = Engine.Process.SessionHost
        let drain = await CaptureCloseFailureAsync(route.Events.DrainAsync()).ConfigureAwait(false)
        var mustDestroy bool
        lock Engine.SessionGate {
            mustDestroy = CreateGenerationLocked == CreateGeneration.Aborted || route.Phase == LiveSessionPhase.Constructing
        }
        // Let an in-flight shutdown finish releasing its resources before deciding whether to destroy.
        let released = mustDestroy && await Engine.Routes.Lifecycle.RunSessionAsync[bool](PublicId, false, false,
            _ -> Task.FromResult(resourceReleased), CancellationToken.None).ConfigureAwait(false)
        let destroy = await CaptureCloseFailureAsync(Engine.InvokeWorkAsync(() ->
            if mustDestroy && !released { host.DestroySessionAsync(this, CancellationToken.None) }
            else { Task.CompletedTask })).ConfigureAwait(false)
        let cleanup = await CaptureCloseFailureAsync(Engine.InvokeWorkAsync(() ->
            host.CleanupSessionAsync(this))).ConfigureAwait(false)
        let finalize = await CaptureCloseFailureAsync(Engine.InvokeWorkAsync(() ->
            host.FinalizeSessionCloseAsync(this))).ConfigureAwait(false)
        (drain ?? destroy ?? cleanup ?? finalize)?.Throw()
    }
}
