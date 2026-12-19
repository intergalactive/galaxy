package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SessionScope : IDisposable, IAsyncDisposable {
    internal let Engine EngineScope
    internal let FeatureFlags SessionFeatureFlags
    internal let State ScopeSlots = ScopeSlots()
    internal let Tasks OwnedTaskScope
    internal let MirroredState JsonElement
    internal let LocalContext LocalSessionContext?
    internal let PublicId string
    internal let NativeId string
    internal prop LastActivity int64 -> Volatile.Read(in lastActivity)
    private var lastActivity int64
    private let registration CancellationTokenRegistration
    private let drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var closing int32 = 0
    internal prop IsClosing bool -> Volatile.Read(in closing) != 0

    internal init(engine EngineScope, featureFlags SessionFeatureFlags, caller CancellationToken,
                  mirroredState JsonElement, localContext LocalSessionContext?, publicId string, nativeId string) {
        Engine = engine
        FeatureFlags = featureFlags
        MirroredState = if mirroredState.ValueKind == JsonValueKind.Undefined { mirroredState } else { mirroredState.Clone() }
        LocalContext = localContext
        PublicId = publicId
        NativeId = nativeId
        lastActivity = engine.Clock.GetTimestamp()
        Tasks = engine.CreateOwnedTaskScope()
        // A linked CTS can wait for a running parent callback during disposal.
        // RequestShutdown dispatches callbacks asynchronously on our own source.
        registration = caller.Register(() -> Tasks.RequestShutdown())
    }

    internal func TouchActivityLocked() {
        Volatile.Write(ref lastActivity, Engine.Clock.GetTimestamp())
    }

    public func Dispose() {
        BeginClose()
    }

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeProvider.System)

    internal func DisposeAsync(clock TimeProvider) ValueTask -> DisposeAsync(TimeSpan.FromSeconds(30), clock)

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
        Engine.Process.DetachSession(this)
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
