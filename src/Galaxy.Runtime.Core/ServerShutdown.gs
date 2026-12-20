package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import System
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class ServerShutdown {
    shared {
        internal const Method string = "runtime.shutdown"

        internal func Register(registry NativeHandlerRegistry) {
            registry.RegisterServerWithConnection(Method, InvokeAsync)
        }

        private async func InvokeAsync(connection ConnectionScope, args JsonElement, token CancellationToken) Task[JsonElement] {
            let engine = connection.Engine
            if engine.IsInsideWork {
                throw InvalidOperationException(InterfaceStrings.Format("S02-023"))
            }
            if let error = RequestAdmission.CheckShutdownCaller(connection) {
                throw StructuredRequestException(error)
            }
            token.ThrowIfCancellationRequested()
            if args.ValueKind != JsonValueKind.Undefined &&
                (args.ValueKind != JsonValueKind.Object ||
                    (args.TryGetProperty("force", out let force) && !(force.ValueKind is JsonValueKind.True or JsonValueKind.False))) {
                throw StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Invalid params", nil))
            }
            using let waiter = CancellationTokenSource.CreateLinkedTokenSource(token, connection.LifetimeToken)
            let authorizing = engine.InvokeWorkAsync(() -> engine.Process.SessionHost.AuthorizeRuntimeShutdownAsync(connection, waiter.Token))
            await authorizing.ConfigureAwait(false)
            let attempt = await engine.Shutdown.SelectAsync(nil, waiter.Token).ConfigureAwait(false)
            await attempt.Completion.WaitAsync(waiter.Token).ConfigureAwait(false)
            return JsonSerializer.SerializeToElement(RuntimeShutdownResult(), RpcJsonContext.Default.RuntimeShutdownResult)
        }

    }

    internal sealed class Attempt {
        private let owner OwnedTaskScope
        private let engine EngineScope
        private let drainGate object = Object()
        private let drainExpired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let deadlineDrainExpired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var drainDeadline BudgetDeadline?
        private var drainStart int64
        private var drainBudget TimeSpan
        private var earliestStart int64?
        private var succeededAt int64?
        private var cancelled bool
        private var cleanupFinished bool
        private var deadlineCancelled int32
        internal prop DeadlineDrainExpired Task -> deadlineDrainExpired.Task
        internal prop Stopped Task { get; private set; }
        internal prop Completion Task { get; private set; }

        internal init(engine EngineScope, owner OwnedTaskScope) {
            this.engine = engine
            this.owner = owner
            Stopped = Task.CompletedTask
            Completion = Task.CompletedTask
        }

        internal func Start(start int64?) {
            lock drainGate {
                earliestStart = start
                Completion = owner.Spawn(RunAsync).Completion
                Stopped = FinishAsync()
            }
        }

        // Selection is serialized by SessionGate; completion and cancellation are not.
        internal func TryJoin(start int64?) bool {
            lock drainGate {
                let now = engine.Clock.GetTimestamp()
                if let timestamp = start {
                    if engine.Clock.GetElapsedTime(timestamp, now) >= Limits.ServerShutdownTimeout {
                        throw TimeoutException()
                    }
                }
                if succeededAt != nil { return true }
                if Completion.IsCompleted { return false }
                EnforceDeadlineLocked(now)
                if cancelled { return false }
                if let timestamp = start {
                    if earliestStart == nil || engine.Clock.GetElapsedTime(timestamp, earliestStart.Value) > TimeSpan.Zero {
                        earliestStart = timestamp
                    }
                }
                return true
            }
        }

        internal func SucceededWithin(start int64) bool {
            lock drainGate {
                return if let timestamp = succeededAt {
                    engine.Clock.GetElapsedTime(start, timestamp) < Limits.ServerShutdownTimeout
                } else { false }
            }
        }

        internal func CancelAndDrainAsync(start int64, budget TimeSpan) Task {
            lock drainGate { CancelLocked(start, budget) }
            return Task.WhenAny(Stopped, drainExpired.Task)
        }

        internal func CancelAtDeadline(start int64) {
            lock drainGate {
                if succeededAt == nil && !Completion.IsCompleted {
                    CancelForDeadlineLocked(start)
                }
            }
        }

        private func CancelForDeadlineLocked(start int64) {
            Volatile.Write(ref deadlineCancelled, 1)
            CancelLocked(start, Limits.ServerShutdownTimeout + Limits.AbortedShutdownDrainTimeout)
            if drainExpired.Task.IsCompleted { let _ = deadlineDrainExpired.TrySetResult() }
        }

        private func CancelLocked(start int64, budget TimeSpan) {
            if cleanupFinished { return }
            cancelled = true
            try { ArmDrainCutoffLocked(start, budget) }
            finally { let _ = owner.RequestDisposal() }
        }

        private func ArmDrainCutoffLocked(start int64, budget TimeSpan) {
            if drainExpired.Task.IsCompleted { return }
            let clock = engine.Clock
            let now = clock.GetTimestamp()
            if drainDeadline != nil &&
               drainBudget - clock.GetElapsedTime(drainStart, now) <= budget - clock.GetElapsedTime(start, now) { return }

            let deadline = BudgetDeadline(clock, start, budget, OnDrainExpired)
            try { deadline.Arm() }
            catch (Exception) {
                deadline.Dispose()
                rethrow
            }
            drainDeadline?.Dispose()
            drainDeadline = deadline
            drainStart = start
            drainBudget = budget
        }

        private func OnDrainExpired() {
            let _ = drainExpired.TrySetResult()
            if Volatile.Read(in deadlineCancelled) != 0 { let _ = deadlineDrainExpired.TrySetResult() }
        }

        private async func FinishAsync() Task {
            try { await Completion.ConfigureAwait(false) }
            catch (Exception) { } // The attempt's result and the scope's drain are independent.
            await owner.RequestDisposal().ConfigureAwait(false)
            var fenced bool
            lock drainGate {
                fenced = drainExpired.Task.IsCompleted ||
                    (drainDeadline != nil && engine.Clock.GetElapsedTime(drainStart) >= drainBudget)
                drainDeadline?.Dispose()
                drainDeadline = nil
                cleanupFinished = true
            }
            if fenced {
                engine.Process.Logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.ServerShutdown",
                    "Shutdown work ended.", clock: engine.Clock)
            }
        }

        internal func CheckActive(token CancellationToken) {
            lock drainGate { CheckActiveLocked(token, engine.Clock.GetTimestamp()) }
        }

        private func CheckActiveLocked(token CancellationToken, now int64) {
            EnforceDeadlineLocked(now)
            token.ThrowIfCancellationRequested()
        }

        private func EnforceDeadlineLocked(now int64) {
            if let start = earliestStart {
                if !cancelled && engine.Clock.GetElapsedTime(start, now) >= Limits.ServerShutdownTimeout {
                    CancelForDeadlineLocked(start)
                }
            }
        }

        private async func RunAsync(token CancellationToken) Task {
            await engine.Shutdown.RunAsync(this, token).ConfigureAwait(false)
            lock drainGate {
                let now = engine.Clock.GetTimestamp()
                CheckActiveLocked(token, now)
                succeededAt = now
            }
        }
    }

    private sealed class EmbeddingCall(clock TimeProvider, start int64) {
        internal let Start int64 = start
        internal let Gate object = Object()
        internal let Expired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Joined Attempt?

        internal prop HasExpired bool -> clock.GetElapsedTime(Start) >= Limits.ServerShutdownTimeout

        internal func Expire() {
            lock Gate {
                if Expired.Task.IsCompleted { return }
                try {
                    Joined?.CancelAtDeadline(Start)
                    let _ = Expired.TrySetResult()
                } catch (error Exception) {
                    let _ = Expired.TrySetException(error)
                }
            }
        }
    }

    private let engine EngineScope
    // Both attempt publication and session adoption use the routing gate.
    private var current Attempt?
    private let replyFlushed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var standaloneReplyObserver Action[int64]?
    internal prop ReplyFlushed Task -> replyFlushed.Task

    internal init(engine EngineScope) { this.engine = engine }

    internal async func WaitInProcessAsync(start int64) Task[bool] {
        let clock = engine.Clock
        let call = EmbeddingCall(clock, start)
        using let deadline = BudgetDeadline(clock, start, Limits.ServerShutdownTimeout, call.Expire)
        deadline.Arm()
        let selection = SelectAsync(call, CancellationToken.None)
        if Object.ReferenceEquals(await Task.WhenAny(selection, call.Expired.Task).ConfigureAwait(false), selection) {
            let attempt = await selection.ConfigureAwait(false)
            let result = await Task.WhenAny(attempt.Completion, call.Expired.Task, attempt.DeadlineDrainExpired).ConfigureAwait(false)
            if attempt.SucceededWithin(start) { return true }
            if Object.ReferenceEquals(result, attempt.DeadlineDrainExpired) { return false }
            if !call.HasExpired && !call.Expired.Task.IsCompleted { return false }
        } else {
            selection.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = selection.Exception })
        }
        call.Expire()
        await call.Expired.Task.ConfigureAwait(false)
        if let attempt = call.Joined {
            if attempt.SucceededWithin(start) { return true }
            await attempt.CancelAndDrainAsync(start, Limits.ServerShutdownTimeout + Limits.AbortedShutdownDrainTimeout).ConfigureAwait(false)
        }
        return false
    }

    private async func SelectAsync(call EmbeddingCall?, caller CancellationToken) Task[Attempt] {
        // A contended routing gate must not block the deadline or the wire waiter.
        let selection = QueueSelection(call, caller)
        if !caller.CanBeCanceled { return await selection.ConfigureAwait(false) }
        selection.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = selection.Exception })
        return await selection.WaitAsync(caller).ConfigureAwait(false)
    }

    private func QueueSelection(call EmbeddingCall?, caller CancellationToken) Task[Attempt] {
        let acquire Func[Task[Attempt]] = () -> SelectCoreAsync(call, caller)
        if ExecutionContext.IsFlowSuppressed() { return Task.Run[Attempt](acquire) }
        using let flow = ExecutionContext.SuppressFlow()
        return Task.Run[Attempt](acquire)
    }

    private async func SelectCoreAsync(call EmbeddingCall?, caller CancellationToken) Task[Attempt] {
        for {
            var selection (Attempt?, Task?)
            lock engine.SessionGate {
                if call != nil {
                    lock call.Gate { selection = SelectLocked(call, caller) }
                } else { selection = SelectLocked(nil, caller) }
            }
            let (attempt, prior) = selection
            if attempt != nil { return attempt }
            if call != nil {
                let _ = await Task.WhenAny(prior!!, call.Expired.Task).ConfigureAwait(false)
            } else { await prior!!.WaitAsync(caller).ConfigureAwait(false) }
        }
    }

    private func SelectLocked(call EmbeddingCall?, caller CancellationToken) (Attempt?, Task?) {
        caller.ThrowIfCancellationRequested()
        if call?.HasExpired == true { throw TimeoutException() }
        if engine.IsClosingLocked || engine.IsFinalizationClaimedLocked { throw ObjectDisposedException("EngineScope") }
        if let prior = current {
            if prior.TryJoin(call?.Start) {
                if call != nil { call.Joined = prior }
                return (prior, nil)
            }
            if !prior.Stopped.IsCompleted { return (nil, prior.Stopped) }
        }
        engine.BeginShutdownPreparation()
        let owner = engine.CreateOwnedTaskScope()
        try {
            using let origin = engine.HostEvents.EnterOrigin()
            using let request = RuntimeContext.Dispatch.Push(nil)
            using let client = RuntimeContext.CurrentClientRequest.Push(nil)
            let attempt = Attempt(engine, owner)
            attempt.Start(call?.Start)
            current = attempt
            if call != nil { call.Joined = attempt }
            return (attempt, nil)
        } catch (Exception) {
            owner.Dispose()
            engine.FinishShutdownPreparation()
            rethrow
        }
    }

    internal prop CurrentAttemptLocked Attempt? -> current

    internal func ObserveStandaloneReply(observer Action[int64]) {
        if Interlocked.CompareExchange(ref standaloneReplyObserver, observer, nil) != nil {
            throw InvalidOperationException("The standalone shutdown reply already has an observer.")
        }
    }

    internal func MarkReplyFlushed() {
        let timestamp = engine.Clock.GetTimestamp()
        if replyFlushed.TrySetResult() { Volatile.Read(in standaloneReplyObserver)?.Invoke(timestamp) }
    }

    private async func RunAsync(attempt Attempt, token CancellationToken) Task {
        let host = engine.Process.SessionHost
        await FinishPreparationAsync(InvokeStage(() -> host.PrepareServerShutdownAsync(engine, token), attempt, token)).ConfigureAwait(false)

        var first ExceptionDispatchInfo? = nil
        for session in engine.SnapshotSessionsForShutdown() {
            attempt.CheckActive(token)
            let failure = await CaptureFailureAsync(session.ShutdownAsync(SessionShutdownKind.ServerShutdown, token,
                () -> attempt.CheckActive(token))).ConfigureAwait(false)
            first ??= failure
        }
        let hostFailure = await CaptureFailureAsync(InvokeStage(() -> host.ShutdownServerAsync(engine, token), attempt, token)).ConfigureAwait(false)
        first ??= hostFailure
        attempt.CheckActive(token)
        let flushFailure = await CaptureFailureAsync(engine.HostEvents.DrainPendingAsync(token)).ConfigureAwait(false)
        first ??= flushFailure
        attempt.CheckActive(token)
        first?.Throw()
    }

    private async func FinishPreparationAsync(preparing Task) Task {
        try {
            await preparing.ConfigureAwait(false)
        } finally {
            engine.FinishShutdownPreparation()
        }
    }

    private func InvokeStage(run Func[Task], attempt Attempt, token CancellationToken) Task {
        return engine.InvokeWorkAsync(() -> {
            attempt.CheckActive(token)
            return run.Invoke()
        })
    }

    private async func CaptureFailureAsync(pending Task) Task[ExceptionDispatchInfo?] {
        try {
            await pending.ConfigureAwait(false)
            return nil
        } catch (error Exception) {
            return ExceptionDispatchInfo.Capture(error)
        }
    }
}
