package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import System
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum SessionShutdownKind { ServerShutdown }

internal class SessionScope : IDisposable, IAsyncDisposable {
    internal let Engine EngineScope
    internal let CallerCancellation CancellationToken
    internal let HostEvents SessionHostEvents
    internal let Attachments WeakConnectionIndex = WeakConnectionIndex()
    internal let FeatureFlags SessionFeatureFlags
    internal let Settings SettingsSnapshot
    internal let Repository RepositorySettings
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope
    internal let MirroredState JsonElement
    internal let LocalContext LocalSessionContext?
    internal let PublicId string
    internal let NativeId string
    internal prop LastActivity int64 -> Volatile.Read(in lastActivity)
    private var lastActivity int64
    private let registration CancellationTokenRegistration
    private let disposeResource Func[SessionShutdownKind, CancellationToken, Task]?
    private let requests AdmissionGate = AdmissionGate()
    private var settlements AdmissionGate = AdmissionGate()
    private var settlementsSealed bool
    private var resourceReleased bool
    private let drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var closing int32 = 0
    internal var OrphanNotifiedLocked bool
    internal prop IsClosing bool -> Volatile.Read(in closing) != 0

    internal init(engine EngineScope, featureFlags SessionFeatureFlags, caller CancellationToken,
                  mirroredState JsonElement, localContext LocalSessionContext?, publicId string, nativeId string,
                  disposeResource Func[SessionShutdownKind, CancellationToken, Task]?,
                  settings SettingsSnapshot, repository RepositorySettings) {
        ValidatePublicId(publicId)
        Engine = engine
        FeatureFlags = featureFlags
        Settings = settings
        Repository = repository
        MirroredState = if mirroredState.ValueKind == JsonValueKind.Undefined { mirroredState } else { mirroredState.Clone() }
        LocalContext = localContext
        PublicId = publicId
        NativeId = nativeId
        this.disposeResource = disposeResource
        lastActivity = engine.Clock.GetTimestamp()
        Tasks = engine.CreateOwnedTaskScope()
        CallerCancellation = caller
        HostEvents = engine.HostEvents.CreateSessionQueue(this)
        // A linked CTS can wait for a running parent callback during disposal.
        // RequestShutdown dispatches callbacks asynchronously on our own source.
        let _ = Tasks.Token.Register(HostEvents.Dispose)
        registration = caller.Register(() -> Tasks.RequestShutdown())
    }

    private func ValidatePublicId(publicId string) {
        ArgumentException.ThrowIfNullOrEmpty(publicId)
        var index = 0
        while index < publicId.Length {
            if Char.IsSurrogate(publicId[index]) {
                if !Char.IsSurrogatePair(publicId, index) {
                    throw ArgumentException("Session IDs must contain well-formed UTF-16.", "publicId")
                }
                index += 2
            } else {
                index += 1
            }
        }
    }

    internal func TryPublishHostEvent(kind string, payload JsonElement) bool {
        return !CallerCancellation.IsCancellationRequested && !Tasks.IsShuttingDown &&
            Engine.HostEvents.CanPublishKind(kind) &&
            Engine.HostEvents.IsAddressed &&
            Engine.Process.SessionHost.TryPublishHostEvent(Engine.Process, HostEvent(kind, payload, this))
    }

    internal func InvokeHostEffectAsync(effect string, args JsonElement, token CancellationToken,
                                        callerExtensionId string? = nil) Task[CallbackReply] ->
        Engine.Process.SessionHost.InvokeAsync(this,
            SessionHostEffectRequest(PublicId, effect, args, callerExtensionId), token)

    internal func TouchActivityLocked() {
        Volatile.Write(ref lastActivity, Engine.Clock.GetTimestamp())
    }

    internal func TryLeaseRequest(settlement bool) AdmissionLease? ->
        if settlement { settlements.TryAdmit() } else { requests.TryAdmit() }

    public func Dispose() {
        BeginClose()
    }

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeProvider.System)

    internal func DisposeAsync(clock TimeProvider) ValueTask -> DisposeAsync(TimeSpan.FromSeconds(30), clock)

    internal async func ShutdownAsync(kind SessionShutdownKind, token CancellationToken) Task {
        await requests.RetireWhenIdleAsync(token).ConfigureAwait(false)
        token.ThrowIfCancellationRequested()
        if settlementsSealed && !resourceReleased {
            // An unfinished session can receive settlements again on retry.
            lock Engine.SessionGate { settlements = AdmissionGate() }
        }
        var failure ExceptionDispatchInfo? = nil
        if !resourceReleased {
            failure = await CaptureDisposalFailureAsync(StartResourceDisposal(kind, token)).ConfigureAwait(false)
            resourceReleased = failure == nil
        }
        settlementsSealed = true
        // The outer shutdown drain cutoff bounds this wait, not the initial cancellation.
        await settlements.RetireAsync(CancellationToken.None).ConfigureAwait(false)
        failure?.Throw()
        token.ThrowIfCancellationRequested()
        BeginClose()
        await drained.Task.WaitAsync(token).ConfigureAwait(false)
    }

    private func StartResourceDisposal(kind SessionShutdownKind, token CancellationToken) Task {
        if IsClosing || disposeResource == nil { return Task.CompletedTask }
        try {
            return disposeResource.Invoke(kind, token)
        } catch (error Exception) {
            return Task.FromException(error)
        }
    }

    private async func CaptureDisposalFailureAsync(disposal Task) Task[ExceptionDispatchInfo?] {
        try {
            await disposal.ConfigureAwait(false)
            return nil
        } catch (error Exception) {
            return ExceptionDispatchInfo.Capture(error)
        }
    }

    internal async func DisposeAsync(budget TimeSpan, clock TimeProvider) ValueTask {
        ArgumentNullException.ThrowIfNull(clock)
        if budget < TimeSpan.Zero {
            throw ArgumentOutOfRangeException("budget")
        }
        Tasks.ThrowIfReentrantShutdown()
        BeginClose()
        let report = await BoundedTeardown.DrainAsync(
            "session tasks", budget, clock, drained.Task
        ).ConfigureAwait(false)
        if report.FaultedSteps.Count != 0 {
            ExceptionDispatchInfo.Capture(report.FaultedSteps[0].Fault!!).Throw()
        }
        if report.TimedOut {
            throw TimeoutException(report.FormatSummary())
        }
    }

    private func BeginClose() {
        if Interlocked.Exchange(ref closing, 1) != 0 {
            return
        }
        let _ = registration.Unregister()
        let completion = Tasks.RequestDisposal()
        HostEvents.Dispose()
        lock Engine.SessionGate {
            for connection in Attachments.Snapshot() { connection.DetachSession(this) }
        }
        if completion.IsCompleted {
            FinishClose()
        } else {
            completion.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(FinishClose)
        }
    }

    private func FinishClose() {
        Engine.RemoveSession(this)
        drained.SetResult()
    }
}
