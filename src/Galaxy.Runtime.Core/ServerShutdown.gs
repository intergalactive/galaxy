package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Contracts
import System
import System.Collections.Generic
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
            CheckReentrancy(connection, engine)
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
            let waitToken = waiter.Token
            await AuthorizeAsync(connection, waitToken).ConfigureAwait(false)
            waitToken.ThrowIfCancellationRequested()
            let attempt = await engine.Shutdown.SelectAsync(nil, waitToken).ConfigureAwait(false)
            await attempt.Completion.WaitAsync(waitToken).ConfigureAwait(false)
            return JsonSerializer.SerializeToElement(RuntimeShutdownResult(), RpcJsonContext.Default.RuntimeShutdownResult)
        }

        private func CheckReentrancy(connection ConnectionScope, engine EngineScope) {
            if engine.IsInsideWork { RejectReentrantShutdown() }
            if connection.IsDirect {
                try { engine.RequireExternalShutdownCaller() }
                catch (InvalidOperationException) { RejectReentrantShutdown() }
            }
        }

        private func RejectReentrantShutdown() {
            throw InvalidOperationException(InterfaceStrings.Format("S02-023"))
        }

        private async func AuthorizeAsync(connection ConnectionScope, waitToken CancellationToken) Task {
            let engine = connection.Engine
            // The scope observes late faults and cancels the hook without joining it.
            using let owner = engine.CreateOwnedTaskScope()
            let authorizing = owner.Spawn(hookToken -> {
                waitToken.ThrowIfCancellationRequested()
                return engine.InvokeWorkAsync(() -> engine.Process.SessionHost.AuthorizeRuntimeShutdownAsync(connection, hookToken))
            })
            await authorizing.Completion.WaitAsync(waitToken).ConfigureAwait(false)
        }

        private func ObserveFault(work Task) {
            work.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = work.Exception })
        }
    }

    internal sealed class Attempt {
        private let owner OwnedTaskScope
        private let engine EngineScope
        private let drainGate object = Object()
        private let drainExpired TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var sessionCloses List[Task]?
        private var drainDeadline BudgetDeadline?
        private var drainStart int64
        private var drainBudget TimeSpan
        private var earliestStart int64?
        private var finishedAt int64?
        private var succeeded bool
        private var cancelled bool
        private var cleanupFinished bool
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
                if succeeded { return true }
                if finishedAt != nil || Completion.IsCompleted { return false }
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

        internal func OutcomeWithin(start int64) bool? {
            lock drainGate {
                if let timestamp = finishedAt {
                    if engine.Clock.GetElapsedTime(start, timestamp) < Limits.ServerShutdownTimeout { return succeeded }
                }
                return nil
            }
        }

        internal func CancelAndDrainAsync(start int64, budget TimeSpan) Task {
            lock drainGate { CancelLocked(start, budget) }
            return Task.WhenAny(Stopped, drainExpired.Task)
        }

        internal func CancelAtDeadline(start int64) {
            lock drainGate {
                if !succeeded {
                    CancelForDeadlineLocked(start)
                }
            }
        }

        private func CancelForDeadlineLocked(start int64) {
            CancelLocked(start, Limits.ServerShutdownTimeout + Limits.AbortedShutdownDrainTimeout)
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
        }

        internal func TrackSessionClose(drain Task) {
            sessionCloses ??= List[Task]()
            sessionCloses!!.Add(drain)
        }

        private async func FinishAsync() Task {
            try { await Completion.ConfigureAwait(false) }
            catch (Exception) { } // The attempt's result and the scope's drain are independent.
            await owner.RequestDisposal().ConfigureAwait(false)
            // Only the worker appends drains, before publishing Completion.
            if let drains = sessionCloses {
                try { await Task.WhenAll(drains).ConfigureAwait(false) }
                finally { sessionCloses = nil }
            }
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
            try {
                await engine.Shutdown.RunAsync(this, token).ConfigureAwait(false)
                lock drainGate {
                    let now = engine.Clock.GetTimestamp()
                    CheckActiveLocked(token, now)
                    succeeded = true
                    finishedAt = now
                }
            } catch (Exception) {
                lock drainGate { finishedAt = engine.Clock.GetTimestamp() }
                rethrow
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
    private let gateWaiters object = Object()
    private var gateAvailable TaskCompletionSource?
    // Both attempt publication and session adoption use the routing gate.
    private var current Attempt?
    private let replyFlushed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var standaloneReplyObserver Action[int64]?
    internal prop ReplyFlushed Task -> replyFlushed.Task
    internal prop OnSelectionWait Action[Task]? { get; set; }

    internal init(engine EngineScope) { this.engine = engine }

    internal async func WaitInProcessAsync(start int64) Task[bool] {
        let clock = engine.Clock
        let call = EmbeddingCall(clock, start)
        using let deadline = BudgetDeadline(clock, start, Limits.ServerShutdownTimeout, call.Expire)
        deadline.Arm()
        let attempt = await SelectAsync(call, CancellationToken.None).ConfigureAwait(false)
        let _ = await Task.WhenAny(attempt.Completion, call.Expired.Task).ConfigureAwait(false)
        if let result = attempt.OutcomeWithin(start) { return result }
        if !call.HasExpired { return false }
        call.Expire()
        await call.Expired.Task.ConfigureAwait(false)
        if let result = attempt.OutcomeWithin(start) { return result }
        await WaitForCallerDrainAsync(attempt, start).ConfigureAwait(false)
        return false
    }

    private async func WaitForCallerDrainAsync(attempt Attempt, start int64) Task {
        if attempt.Stopped.IsCompleted { return }
        let cutoff = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let timer = BudgetDeadline(engine.Clock, start, Limits.ServerShutdownTimeout + Limits.AbortedShutdownDrainTimeout,
            () -> { let _ = cutoff.TrySetResult() })
        timer.Arm()
        let _ = await Task.WhenAny(attempt.Stopped, cutoff.Task).ConfigureAwait(false)
    }

    private async func SelectAsync(call EmbeddingCall?, caller CancellationToken) Task[Attempt] {
        // A contended routing gate must not block the deadline or the wire waiter.
        let selection = QueueSelection(call, caller)
        if !caller.CanBeCanceled { return await selection.ConfigureAwait(false) }
        ObserveFault(selection)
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
            CheckSelectionBudget(call, caller)
            let (attempt, pending) = TrySelect(call, caller)
            if attempt != nil { return attempt }
            await WaitForSelectionAsync(pending!!, call, caller).ConfigureAwait(false)
        }
    }

    private func TrySelect(call EmbeddingCall?, caller CancellationToken) (Attempt?, Task?) {
        if !Monitor.TryEnter(engine.SessionGate) { return (nil, WaitForRoutingGate()) }
        try {
            if call == nil { return SelectLocked(nil, caller) }
            lock call.Gate { return SelectLocked(call, caller) }
        } finally { Monitor.Exit(engine.SessionGate) }
    }

    private func WaitForRoutingGate() Task {
        lock gateWaiters {
            if let pending = gateAvailable { return pending.Task }
            let available = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            gateAvailable = available
            // Only this shared waiter enters the monitor synchronously. Each
            // caller can detach its own wait without leaving a blocked worker.
            let _ = ThreadPool.UnsafeQueueUserWorkItem((_ object?) -> {
                lock engine.SessionGate { }
                lock gateWaiters {
                    gateAvailable = nil
                    available.SetResult()
                }
            }, nil)
            return available.Task
        }
    }

    private async func WaitForSelectionAsync(pending Task, call EmbeddingCall?, caller CancellationToken) Task {
        if call == nil {
            await pending.WaitAsync(caller).ConfigureAwait(false)
        } else {
            let ready = Task.WhenAny(pending, call.Expired.Task)
            OnSelectionWait?.Invoke(pending)
            let _ = await ready.ConfigureAwait(false)
        }
    }

    private func CheckSelectionBudget(call EmbeddingCall?, caller CancellationToken) {
        caller.ThrowIfCancellationRequested()
        if call?.HasExpired == true || call?.Expired.Task.IsCompleted == true { throw TimeoutException() }
    }

    private func SelectLocked(call EmbeddingCall?, caller CancellationToken) (Attempt?, Task?) {
        CheckSelectionBudget(call, caller)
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
        if !replyFlushed.TrySetResult() { return }
        if let observer = Volatile.Read(in standaloneReplyObserver) {
            using let work = engine.EnterWork()
            observer.Invoke(timestamp)
        }
    }

    private async func RunAsync(attempt Attempt, token CancellationToken) Task {
        let host = engine.Process.SessionHost
        await FinishPreparationAsync(InvokeStage(() -> host.PrepareServerShutdownAsync(engine, token), attempt, token)).ConfigureAwait(false)

        // Release execution before waiting for session requests that may be blocked on a launch or child.
        var first = await CaptureFailureAsync(engine.Execution.CloseAsync().WaitAsync(token)).ConfigureAwait(false)
        attempt.CheckActive(token)
        for session in engine.SnapshotSessionsForShutdown() {
            attempt.CheckActive(token)
            let failure = await CaptureFailureAsync(session.ShutdownAsync(SessionShutdownKind.ServerShutdown, token,
                () -> attempt.CheckActive(token), attempt.TrackSessionClose)).ConfigureAwait(false)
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
