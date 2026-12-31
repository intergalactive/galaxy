package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Contracts
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal enum SessionProcessingState { Idle, Draining, RunActive, IdleDeferred }
internal sealed class DrainAbortRequest {
    internal let Cleanup TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
}
internal data struct DrainStop(AbortRequest DrainAbortRequest? = nil, IsSuspended bool = false) {
    shared {
        internal prop None DrainStop -> default(DrainStop)
        internal prop Suspend DrainStop -> DrainStop(IsSuspended: true)
    }

    internal prop IsPending bool -> AbortRequest != nil || IsSuspended
}
internal enum BackgroundWorkSource { Shell, Agent, Host }

internal abstract class DrainStep {
    internal sealed class Continue : DrainStep {}
    internal sealed class TurnCompleted(salvagedUserPromptOrder int64? = nil, outcome RunOutcome? = nil,
                                         waitFailure MessageCompletionException? = nil) : DrainStep {
        internal let SalvagedUserPromptOrder int64? = salvagedUserPromptOrder
        internal let Outcome RunOutcome? = outcome
        internal let WaitFailure MessageCompletionException? = waitFailure
    }
    internal sealed class NotProcessed : DrainStep {}
    internal sealed class StopAndClearThrough(order int64) : DrainStep { internal let Order int64 = order }
    internal sealed class StopAndClearAll : DrainStep {}
}

internal interface IRunDriver {
    func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep];
}

internal data class DrainHooks(
    RewindActive Func[bool]? = nil,
    CheckManualCompactionAndRequestResume Func[bool]? = nil,
    AwaitMcpLoad Func[CancellationToken, Task]? = nil,
    SandboxBlockReason Func[CancellationToken, Task[string?]]? = nil,
    BudgetAllowsWork Func[bool]? = nil,
    AwaitAbortCleanup Func[CancellationToken, Task]? = nil,
    PendingStop Func[DrainStop]? = nil,
    CanPop Func[FifoWork, bool]? = nil,
    IsNotification Func[FifoWork, bool]? = nil,
    NotificationStart Func[FifoWork, CancellationToken, Task[bool]]? = nil,
    AfterItem Func[FifoWork, DrainStep, CancellationToken, Task]? = nil,
    ForegroundIdle Func[CancellationToken, Task]? = nil,
    Retire Func[int64?, CancellationToken, Task[bool]]? = nil,
    AbortAftermath Func[DrainAbortRequest, CancellationToken, Task]? = nil,
    SessionIdle Func[CancellationToken, Task[bool]]? = nil)

internal sealed class SessionQueueDrainer {
    private data class Scheduled(Completion TaskCompletionSource[bool]?, IdleOnly bool, AdmissionOrder int64,
                                 RequiresFifo bool, ClearGeneration int64,
                                 Reservation TaskCompletionSource[Exception?])
    private data class PopResult(Stop DrainStop, SalvageOrder int64?, Halted bool = false,
                                 ClearedThrough int64? = nil, Failure Exception? = nil, PartialClear bool = false,
                                 RateLimited bool = false, Declined bool = false, PauseBlocked bool = false)
    private data class CycleResult(Recheck bool = false, Restart bool = false,
                                   ClearedThrough int64? = nil, Failure Exception? = nil, ScanStopped bool = false,
                                   Declined bool = false, PauseBlocked bool = false, RestartSurvivors bool = false)
    private sealed class IdleProgress {
        internal var NeedsDetachedFlush bool = true
        internal var PolicyAttempted bool
        internal var LateAbort DrainAbortRequest?
    }

    private sealed class BackgroundLease(owner SessionQueueDrainer, source BackgroundWorkSource) : IDisposable {
        private var closed int32
        public func Dispose() {
            if Interlocked.Exchange(ref closed, 1) == 0 { owner.FinishBackgroundWork(source) }
        }
    }

    private let queue SessionQueue
    private let events SessionEventCore
    private let tasks OwnedTaskScope
    private let isCurrent Func[bool]
    private let turnActive Func[bool]
    private let mode Func[string?]
    private let flushDetached Func[CancellationToken, Task]
    private let flushWriter Func[CancellationToken, Task]
    private let reportFault Action[Exception]
    private let beginSetup Func[CancellationToken]?
    private let finishSetup Action?
    private let clock TimeProvider
    private let gate object = Object()
    private let sendWaitsClosed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var stoppingSends int32
    private let scheduled Channel[Scheduled] = Channel.CreateUnbounded[Scheduled](UnboundedChannelOptions{
        SingleReader: true, AllowSynchronousContinuations: false
    })
    private let epochs IdleEpochs = IdleEpochs()
    private let background Dictionary[BackgroundWorkSource, int32] = Dictionary[BackgroundWorkSource, int32]()
    private var state SessionProcessingState
    private var workerStarted bool
    private var reservedUntil TaskCompletionSource[Exception?]?
    private var steeringRun Task[DrainStep]?
    private var retiring bool
    private var admittedOrder int64
    private var ignoreAdmissionsThrough int64
    private var resumePending bool
    private var fifoResumePending bool
    private var survivorRestartPending bool
    private var idleCheckPending bool
    private var backgroundReleased bool
    private var backgroundBlockedQueue bool
    private var backgroundAdmissionOrder int64
    private var idleOwed bool
    private var foregroundIdleAnnounced bool
    private var aborted bool
    private var attemptedAbort DrainAbortRequest?
    private var userAbort DrainAbortRequest?

    internal let Driver SetOnce[IRunDriver] = SetOnce[IRunDriver]()
    internal let Hooks SetOnce[DrainHooks] = SetOnce[DrainHooks]()
    internal var RateLimitReleaseForTest Func[bool, Task]? = nil
    internal var BeforeRateLimitNoticeForTest Func[Task]? = nil

    internal init(queue SessionQueue, events SessionEventCore, tasks OwnedTaskScope,
                  isCurrent Func[bool], turnActive Func[bool], mode Func[string?],
                  flushDetached Func[CancellationToken, Task], reportFault Action[Exception],
                  flushWriter Func[CancellationToken, Task]? = nil, beginSetup Func[CancellationToken]? = nil,
                  clock TimeProvider? = nil, finishSetup Action? = nil) {
        this.queue = queue
        this.events = events
        this.tasks = tasks
        this.isCurrent = isCurrent
        this.turnActive = turnActive
        this.mode = mode
        this.flushDetached = flushDetached
        this.reportFault = reportFault
        this.beginSetup = beginSetup
        this.finishSetup = finishSetup
        this.clock = clock ?? TimeProvider.System
        this.flushWriter = flushWriter ?? FlushEventWriterAsync
        queue.WakeDrainer.SetOrThrow(Wake)
        queue.ConsumingDrain.SetOrThrow(ActiveReservationResult)
    }

    internal prop State SessionProcessingState {
        get { lock gate { return state } }
    }
    internal prop IsProcessing bool -> State != SessionProcessingState.Idle
    internal prop HasUserAbort bool -> Volatile.Read(in userAbort) != nil

    internal func BeginUserAbort() DrainAbortRequest {
        lock gate {
            let request = DrainAbortRequest()
            if reservedUntil == nil && !idleOwed { foregroundIdleAnnounced = true }
            if !idleOwed { let _ = epochs.BeginActivity() }
            idleOwed = true
            Volatile.Write(ref userAbort, request)
            return request
        }
    }

    internal func FinishUserAbortCleanup(request DrainAbortRequest) {
        let _ = request.Cleanup.TrySetResult()
        Wake(QueueWake.IdleCheck, 0L)
    }

    // The query holds the session-state read lock, which stabilizes accepted queue contents.
    internal func ReadProcessing() bool {
        lock gate { return state != SessionProcessingState.Idle || turnActive() || queue.HasIdleBlockingWork }
    }
    internal prop SteeringConsumer Task? {
        get { lock gate { return if steeringRun?.IsCompleted == false { steeringRun } else { nil } } }
    }

    internal func TryPublishSteering(consumer Task, publish Action) bool {
        lock gate {
            if steeringRun != consumer || consumer.IsCompleted { return false }
            publish()
            return true
        }
    }

    internal prop HasBackground bool {
        get { lock gate { return HasBackgroundWork() } }
    }

    internal func WakeAfterBackground(order int64) {
        lock gate {
            if HasBackgroundWork() {
                backgroundAdmissionOrder = Math.Max(backgroundAdmissionOrder, order)
                return
            }
        }
        Wake(QueueWake.Admission, order)
    }

    internal func BeginBackgroundWork(source BackgroundWorkSource) IDisposable {
        lock gate { background[source] = background.GetValueOrDefault(source) + 1 }
        return BackgroundLease(this, source)
    }

    private func FinishBackgroundWork(source BackgroundWorkSource) {
        var resume = false
        var idleCheck = false
        var admissionOrder = 0L
        lock gate {
            let count = background[source]
            if count == 1 { let _ = background.Remove(source) }
            else { background[source] = count - 1 }
            if !HasBackgroundWork() {
                admissionOrder = backgroundAdmissionOrder
                backgroundAdmissionOrder = 0L
                // The in-flight scan may not have published its rejection yet.
                if reservedUntil != nil { backgroundReleased = true }
                else {
                    resume = backgroundBlockedQueue
                    idleCheck = state == SessionProcessingState.IdleDeferred
                }
            }
        }
        if resume { Wake(QueueWake.Resume, 0L) }
        else if admissionOrder != 0L { Wake(QueueWake.Admission, admissionOrder) }
        if idleCheck { Wake(QueueWake.IdleCheck, 0L) }
    }

    private func HasBackgroundWork() bool -> background.Count != 0

    internal func TryDrainAsync() Task[bool] {
        let completion = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        return if TrySchedule(completion) { completion.Task } else { Task.FromResult(false) }
    }

    internal async func WaitForSendAsync(waiter SendDrainWait, token CancellationToken,
                                        reportRunFailure bool = true) Task {
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, tasks.Token)
        let waiting = waiter.Consumption
        if !await ReachesSendBoundaryAsync(waiting, linked.Token).ConfigureAwait(false) {
            throw SessionSendAdmission.QueueCleared()
        }
        let consumed = await waiting.ConfigureAwait(false)
        if consumed.Failure != nil && consumed.Failure is not MessageCompletionException { throw consumed.Failure }
        if let reservation = consumed.Reservation {
            let released = reservation.WaitAsync(linked.Token)
            let failure = await released.ConfigureAwait(false)
            if failure != nil && consumed.Failure == nil { throw failure }
        }
        let dispatched = events.DrainAsync().WaitAsync(linked.Token)
        await dispatched.ConfigureAwait(false)
        if reportRunFailure && consumed.Failure != nil { throw consumed.Failure }
    }

    internal func StopStartingSends() Task {
        lock gate {
            Volatile.Write(ref stoppingSends, 1)
            return reservedUntil?.Task ?? Task.CompletedTask
        }
    }

    internal func ReleaseSendWaits() {
        Volatile.Write(ref stoppingSends, 1)
        let _ = sendWaitsClosed.TrySetResult()
    }

    internal async func ReachesSendBoundaryAsync(boundary Task, token CancellationToken) Task[bool] {
        if !boundary.IsCompleted {
            let _ = await Task.WhenAny(boundary, sendWaitsClosed.Task).WaitAsync(token).ConfigureAwait(false)
        }
        token.ThrowIfCancellationRequested()
        return boundary.IsCompleted
    }

    internal func WaitForReservationReleaseAsync() Task -> ActiveReservationResult() as Task ?? Task.CompletedTask

    private func ActiveReservationResult() Task[Exception?]? {
        lock gate { return reservedUntil?.Task }
    }

    internal func StartSendInline(order int64) -> Wake(QueueWake.Admission, order, true)

    private func Wake(kind QueueWake, order int64) -> Wake(kind, order, false)

    private func Wake(kind QueueWake, order int64, inline bool) {
        lock gate {
            if reservedUntil != nil {
                RememberWake(kind, order)
                return
            }
        }
        try { let _ = TrySchedule(nil, kind, order, inline) }
        catch (error Exception) { reportFault(error) }
    }

    private func WakeSurvivors() {
        try {
            if !CanStart(false) { return }
            lock gate {
                // An existing reservation will recheck the intent when it completes.
                if reservedUntil == nil && survivorRestartPending {
                    let _ = Reserve(NewScheduled(nil, false, admittedOrder, true))
                }
            }
        } catch (error Exception) { reportFault(error) }
    }

    private func RememberWake(kind QueueWake, order int64) {
        if kind == QueueWake.IdleCheck { idleCheckPending = true }
        else {
            admittedOrder = Math.Max(admittedOrder, order)
            if kind == QueueWake.Resume { resumePending = true }
            if kind == QueueWake.ResumeFifo { fifoResumePending = true }
        }
    }

    private func CanStart(idleOnly bool) bool {
        if Volatile.Read(in stoppingSends) != 0 { return false }
        if !isCurrent() || tasks.Token.IsCancellationRequested || (!idleOnly && !Driver.HasValue) || turnActive() { return false }
        if Hooks.TryGet(out let hooks) && hooks.CheckManualCompactionAndRequestResume?.Invoke() == true { return false }
        return idleOnly || !queue.IsPaused
    }

    private func TrySchedule(completion TaskCompletionSource[bool]?, kind QueueWake = QueueWake.Resume, order int64 = 0L,
                             inline bool = false) bool {
        let idleOnly = kind == QueueWake.IdleCheck
        if !CanStart(idleOnly) { return false }
        var work Scheduled
        lock gate {
            if kind == QueueWake.Admission && order <= ignoreAdmissionsThrough { return false }
            if reservedUntil != nil {
                if completion == nil || retiring { RememberWake(kind, order) }
                return false
            }
            if idleOnly && !idleOwed { return false }
            let carriedOrder = if idleOnly { 0L } else { admittedOrder }
            work = NewScheduled(completion, idleOnly, Math.Max(order, carriedOrder),
                kind == QueueWake.ResumeFifo || carriedOrder != 0L || (!idleOnly && survivorRestartPending))
            if !Reserve(work, inline) { return false }
        }
        if inline {
            try { let _ = tasks.StartInline(token -> ExecuteAsync(work, token)) }
            catch (ObjectDisposedException) {
                ReleaseUnstarted(work, tasks.Token)
                return false
            }
        }
        return true
    }

    private func NewScheduled(completion TaskCompletionSource[bool]?, idleOnly bool, order int64, requiresFifo bool) Scheduled ->
        Scheduled(completion, idleOnly, order, requiresFifo, queue.LastFullClear.Generation,
            TaskCompletionSource[Exception?](TaskCreationOptions.RunContinuationsAsynchronously))

    // The caller holds gate, so no other wake can take the pending admission between reservations.
    private func Reserve(work Scheduled, inline bool = false) bool {
        if Volatile.Read(in stoppingSends) != 0 || tasks.Token.IsCancellationRequested ||
            (!work.IdleOnly && queue.IsPaused) { return false }
        if !inline && !EnsureWorker() { return false }
        if !inline && !scheduled.Writer.TryWrite(work) { return false }
        if work.AdmissionOrder != 0L { admittedOrder = 0L }
        reservedUntil = work.Reservation
        if state == SessionProcessingState.Idle { state = SessionProcessingState.Draining }
        return true
    }

    private func EnsureWorker() bool {
        if workerStarted { return true }
        try { let _ = tasks.Spawn(PumpAsync) }
        catch (ObjectDisposedException) { return false }
        workerStarted = true
        return true
    }

    private async func PumpAsync(token CancellationToken) Task {
        try {
            while await scheduled.Reader.WaitToReadAsync(token).ConfigureAwait(false) {
                if scheduled.Reader.TryRead(out let work) { await ExecuteAsync(work, token).ConfigureAwait(false) }
            }
        } catch (OperationCanceledException) {
            if !token.IsCancellationRequested { rethrow }
        } finally {
            lock gate { let _ = scheduled.Writer.TryComplete() }
            while scheduled.Reader.TryRead(out let leftover) { ReleaseUnstarted(leftover, token) }
        }
    }

    private func ReleaseUnstarted(work Scheduled, token CancellationToken) {
        lock gate {
            if Object.ReferenceEquals(reservedUntil, work.Reservation) {
                reservedUntil = nil
                if !idleOwed { state = SessionProcessingState.Idle }
            }
        }
        let _ = work.Reservation.TrySetResult(nil)
        let _ = work.Completion?.TrySetCanceled(token)
    }

    private async func ExecuteAsync(work Scheduled, token CancellationToken) Task {
        var ran = false
        var result = CycleResult()
        var failure Exception? = nil
        var restoreOrder = false
        let hooks = if Hooks.TryGet(out let installed) { installed } else { DrainHooks() }
        try {
            if CanStart(work.IdleOnly) {
                using let admission = events.AdmitRun()
                if admission != nil {
                    if work.RequiresFifo && !await queue.HasQueuedFifoAsync(token).ConfigureAwait(false) {
                        result = CycleResult(Recheck: true)
                    } else {
                        ran = true
                        result = await RunCycleAsync(hooks, work, token).ConfigureAwait(false)
                        failure = result.Failure
                        if work.AdmissionOrder != 0L && ((result.ScanStopped && !result.Declined) || result.PauseBlocked) &&
                            await queue.HasQueuedFifoAsync(token).ConfigureAwait(false) {
                            lock gate { RememberWake(QueueWake.Admission, work.AdmissionOrder) }
                        }
                    }
                }
            } else { restoreOrder = work.AdmissionOrder != 0L }
        } catch (error Exception) {
            if error is OperationCanceledException && token.IsCancellationRequested { ran = false }
            else { failure = CombineFailures(failure, error) }
        } finally {
            CompleteCycle(work, hooks, result, ran, restoreOrder, failure)
        }
    }

    private func CompleteCycle(work Scheduled, hooks DrainHooks, result CycleResult, ran bool, restoreOrder bool,
                               earlierFailure Exception?) {
        var failure = earlierFailure
        var resume bool
        var resumeFifo bool
        var replaySurvivors = false
        var idleCheck bool
        var order = 0L
        lock gate {
            reservedUntil = nil
            retiring = false
            if userAbort != nil && object.ReferenceEquals(userAbort, attemptedAbort) {
                Volatile.Write(ref userAbort, nil)
            }
            if !idleOwed { state = SessionProcessingState.Idle }
            // A direct clear in abort cleanup has the same ordering boundary as a stop result.
            let fullClear = queue.LastFullClear
            var clearedThrough = result.ClearedThrough
            if fullClear.Generation != work.ClearGeneration {
                clearedThrough = Math.Max(clearedThrough ?? 0L, fullClear.ThroughOrder)
            }
            if let boundary = clearedThrough { ignoreAdmissionsThrough = Math.Max(ignoreAdmissionsThrough, boundary) }
            // A partial-clear restart has no admission order; only a non-blocked FIFO scan consumes it.
            if !work.IdleOnly && (ran || result.Recheck) && !result.ScanStopped && !result.PauseBlocked {
                survivorRestartPending = false
            }
            if result.RestartSurvivors { survivorRestartPending = true }
            resume = result.Restart || resumePending || (backgroundReleased && backgroundBlockedQueue)
            resumeFifo = fifoResumePending
            idleCheck = idleOwed && (idleCheckPending ||
                (state == SessionProcessingState.IdleDeferred && !HasBackgroundWork()))
            if restoreOrder { RememberWake(QueueWake.Admission, work.AdmissionOrder) }
            if admittedOrder <= ignoreAdmissionsThrough { admittedOrder = 0L }
            if (ran && (idleOwed || survivorRestartPending)) || (admittedOrder != 0L && !restoreOrder) {
                try {
                    let stop = GetStop(hooks)
                    replaySurvivors = !stop.IsPending && ran && survivorRestartPending && !result.PauseBlocked
                    if stop.IsPending {
                        if ran && idleOwed && stop.AbortRequest != nil &&
                            !object.ReferenceEquals(attemptedAbort, stop.AbortRequest) {
                            // Immediate work can block the idle claim without waking the drainer.
                            idleCheck = true
                        }
                    } else if admittedOrder != 0L && !restoreOrder {
                        if result.PauseBlocked {
                            // The release wake may not have arrived yet, even if the pause is gone.
                            if resume || resumeFifo { order = admittedOrder }
                        } else if result.Recheck || clearedThrough != nil { order = admittedOrder }
                        else { admittedOrder = 0L }
                    }
                } catch (error Exception) { failure = CombineFailures(failure, error) }
            }
            resumePending = false
            fifoResumePending = false
            idleCheckPending = false
            backgroundReleased = false
            if order != 0L || (resume && result.Declined) {
                if order != 0L || idleOwed { let _ = Reserve(NewScheduled(nil, false, order, true)) }
                resume = false
                if order != 0L { resumeFifo = false }
            }
        }
        // Release observers only need completion; send receipts also read the outcome.
        let _ = work.Reservation.TrySetResult(failure)
        if failure != nil { reportFault(failure) }
        if resume { Wake(QueueWake.Resume, 0L) }
        else if resumeFifo { Wake(QueueWake.ResumeFifo, 0L) }
        if replaySurvivors { WakeSurvivors() }
        if idleCheck { Wake(QueueWake.IdleCheck, 0L) }
        if failure == nil { let _ = work.Completion?.TrySetResult(ran) }
        else { let _ = work.Completion?.TrySetException(failure) }
    }

    private async func RunCycleAsync(hooks DrainHooks, work Scheduled, token CancellationToken) Task[CycleResult] {
        lock gate {
            state = SessionProcessingState.Draining
            if work.IdleOnly { retiring = true }
            else {
                backgroundBlockedQueue = false
                if !idleOwed && !work.RequiresFifo { foregroundIdleAnnounced = false }
            }
        }
        if work.IdleOnly {
            let stop = GetStop(hooks)
            if stop.AbortRequest == nil && await queue.HasIdleBlockingWorkAsync(token).ConfigureAwait(false) {
                return CycleResult(Recheck: true)
            }
            return await RetireEpochAsync(hooks, PopResult(stop, nil), true, token).ConfigureAwait(false)
        }
        return await DrainAsync(hooks, token).ConfigureAwait(false)
    }

    private async func DrainAsync(hooks DrainHooks, token CancellationToken) Task[CycleResult] {
        if hooks.RewindActive?.Invoke() == true { return CycleResult() }
        if !await CheckPolicyAsync(hooks, token).ConfigureAwait(false) { return CycleResult(PauseBlocked: true) }

        var stop = GetStop(hooks)
        if !stop.IsPending { stop = await WaitForSetupAsync(hooks, token).ConfigureAwait(false) }
        var result = PopResult(stop, nil)
        if !stop.IsPending {
            result = await DrainItemsAsync(hooks, token).ConfigureAwait(false)
        }

        return await RetireEpochAsync(hooks, result, false, token).ConfigureAwait(false)
    }

    private async func RetireEpochAsync(hooks DrainHooks, result PopResult, idleOnly bool, token CancellationToken) Task[CycleResult] {
        lock gate { retiring = true }
        let terminal = CycleResult(ClearedThrough: result.ClearedThrough, Failure: result.Failure)
        if !isCurrent() { return terminal }
        let retire = hooks.Retire
        var (reenter, failure) = await SalvageSteeringAsync(result.Failure, token).ConfigureAwait(false)
        if retire != nil && (!idleOnly || result.Stop.AbortRequest != nil) {
            try { reenter = await retire(result.SalvageOrder, token).ConfigureAwait(false) || reenter }
            catch (error Exception) {
                token.ThrowIfCancellationRequested()
                // The idle claim still checks the queue and background leases after a salvage fault.
                failure = CombineFailures(failure, error)
            }
        }
        try {
            return await FinishEpochAsync(hooks, result, idleOnly, reenter, failure, token).ConfigureAwait(false)
        } catch (error Exception) {
            token.ThrowIfCancellationRequested()
            return CycleResult(ClearedThrough: result.ClearedThrough, Failure: CombineFailures(failure, error),
                PauseBlocked: result.PauseBlocked)
        }
    }

    // Late steering left in the lane at retirement re-enters the drain from the FIFO.
    private async func SalvageSteeringAsync(earlier Exception?, token CancellationToken) Task[(bool, Exception?)] {
        try { return (await queue.SalvageSteeringAsync(token).ConfigureAwait(false) != nil, earlier) }
        catch (error Exception) {
            token.ThrowIfCancellationRequested()
            return (false, CombineFailures(earlier, error))
        }
    }

    private func CombineFailures(earlier Exception?, error Exception) Exception ->
        if earlier != nil { AggregateException(earlier, error) } else { error }

    private async func FinishEpochAsync(hooks DrainHooks, result PopResult, idleOnly bool, reenter bool,
                                       failure Exception?, token CancellationToken) Task[CycleResult] {
        let terminal = CycleResult(ClearedThrough: result.ClearedThrough, Failure: failure)
        if !isCurrent() { return terminal }
        let initialStop = if result.Stop.IsPending { result.Stop } else { GetStop(hooks) }
        if !idleOnly && !initialStop.IsPending && !result.PauseBlocked && !queue.IsPaused && reenter && !result.Halted {
            return CycleResult(Restart: true, Failure: failure)
        }
        let retirementFailure = await SettleEpochAsync(hooks, initialStop, failure, token).ConfigureAwait(false)
        var hasQueuedFifo = false
        if !idleOnly && isCurrent() && (result.PartialClear ||
            (result.Failure != nil && !queue.IsPaused && !GetStop(hooks).IsPending)) {
            hasQueuedFifo = await queue.HasQueuedFifoAsync(token).ConfigureAwait(false)
        }
        let recheck = !result.Halted || result.Declined || result.Failure != nil || (result.RateLimited && !queue.IsPaused)
        let scanStopped = if result.Declined { initialStop.IsPending } else { result.Stop.IsPending && !result.Halted }
        return CycleResult(recheck, hasQueuedFifo && !result.PartialClear, result.ClearedThrough, retirementFailure,
            ScanStopped: !idleOnly && scanStopped, Declined: result.Declined,
            PauseBlocked: result.PauseBlocked, RestartSurvivors: hasQueuedFifo && result.PartialClear)
    }

    private async func SettleEpochAsync(hooks DrainHooks, initialStop DrainStop, earlierFailure Exception?,
                                       token CancellationToken) Task[Exception?] {
        let progress = IdleProgress()
        var stop = initialStop
        var failure = earlierFailure
        var retried = false
        while isCurrent() {
            if let request = stop.AbortRequest {
                if idleOwed { aborted = true }
                if !object.ReferenceEquals(attemptedAbort, request) {
                    MarkActivity(SessionProcessingState.Draining)
                    aborted = true
                    attemptedAbort = request
                    failure = await RunAbortAftermathAsync(hooks, request, failure, token).ConfigureAwait(false)
                    progress.NeedsDetachedFlush = true
                }
            }
            if !isCurrent() { break }
            try { await CoordinateIdleAsync(hooks, stop, progress, token).ConfigureAwait(false) }
            catch (error Exception) {
                token.ThrowIfCancellationRequested()
                failure = CombineFailures(failure, error)
                if retried { break }
                retried = true
                continue
            }
            if let lateAbort = progress.LateAbort { stop = DrainStop(lateAbort) }
            else { break }
            progress.LateAbort = nil
        }
        return failure
    }

    private async func RunAbortAftermathAsync(hooks DrainHooks, request DrainAbortRequest, failure Exception?,
                                             token CancellationToken) Task[Exception?] {
        if object.ReferenceEquals(Volatile.Read(in userAbort), request) {
            await request.Cleanup.Task.WaitAsync(token).ConfigureAwait(false)
        }
        let aftermath = hooks.AbortAftermath
        if aftermath != nil {
            try { await aftermath(request, token).ConfigureAwait(false) }
            catch (error Exception) {
                token.ThrowIfCancellationRequested()
                return CombineFailures(failure, error)
            }
        }
        return failure
    }

    private async func DrainItemsAsync(hooks DrainHooks, token CancellationToken) Task[PopResult] {
        var salvage int64? = nil
        while isCurrent() && Volatile.Read(in stoppingSends) == 0 {
            token.ThrowIfCancellationRequested()
            let cleanup = hooks.AwaitAbortCleanup
            if cleanup != nil { await cleanup(token).ConfigureAwait(false) }
            let beforePop = GetStop(hooks)
            let paused = queue.IsPaused
            if beforePop.IsPending || paused { return PopResult(beforePop, salvage, PauseBlocked: paused) }
            if !await CheckPolicyAsync(hooks, token).ConfigureAwait(false) {
                return PopResult(DrainStop.None, salvage, PauseBlocked: true)
            }
            if !isCurrent() || turnActive() || hooks.RewindActive?.Invoke() == true ||
                hooks.CheckManualCompactionAndRequestResume?.Invoke() == true { break }
            let afterPolicy = GetStop(hooks)
            if afterPolicy.IsPending { return PopResult(afterPolicy, salvage, false) }
            // With no active run, a foreground abort targets the setup token.
            let abortPause = beginSetup?.Invoke() ?? CancellationToken.None
            var rejected = false
            var atReservation = DrainStop.None
            let start = await queue.TryStartFifoItemAsync(token, candidate -> {
                if candidate.Notification && hooks.NotificationStart == nil { return false }
                let eligible = (!candidate.BackgroundDeferred || !HasBackground) && hooks.CanPop?.Invoke(candidate) != false
                rejected = rejected || !eligible
                return eligible
            }, () -> {
                atReservation = GetStop(hooks)
                return !atReservation.IsPending && Volatile.Read(in stoppingSends) == 0
            }).ConfigureAwait(false)
            if start.PauseBlocked { return PopResult(DrainStop.None, salvage, PauseBlocked: true) }
            let work = start.Work
            if work == nil {
                if atReservation.IsPending { return PopResult(atReservation, salvage) }
                if rejected { lock gate { backgroundBlockedQueue = true } }
                break
            }
            var step DrainStep
            try { step = await ProcessReservedAsync(work, hooks, token, abortPause).ConfigureAwait(false) }
            catch (error Exception) {
                work.Waiter?.Finish(ActiveReservationResult())
                token.ThrowIfCancellationRequested()
                return PopResult(GetStop(hooks), salvage, true, Failure: error)
            }
            let completed = step as DrainStep.TurnCompleted
            if step is not DrainStep.NotProcessed {
                work.Waiter?.Finish(ActiveReservationResult(), completed?.WaitFailure)
            }
            if completed != nil { salvage = completed.SalvagedUserPromptOrder }
            let outcome = completed?.Outcome
            let rateLimited = outcome?.ErrorCode == RunOutcome.RateLimitedCode
            let (halted, boundary) = await ApplyStepAsync(step, outcome, hooks, abortPause, token).ConfigureAwait(false)
            let stop = GetStop(hooks)
            if halted || stop.IsPending {
                return PopResult(stop, salvage, halted, boundary, PartialClear: step is DrainStep.StopAndClearThrough,
                    RateLimited: rateLimited, Declined: step is DrainStep.NotProcessed)
            }
        }
        return PopResult(DrainStop.None, salvage, false)
    }

    private async func ProcessReservedAsync(work FifoWork, hooks DrainHooks, token CancellationToken,
                                            setup CancellationToken) Task[DrainStep] {
        MarkActivity(SessionProcessingState.RunActive)
        try {
            let processing = ProcessItemAsync(work, hooks, token, setup)
            return await processing.ConfigureAwait(false)
        } finally {
            let finishing = queue.FinishFifoItemAsync(work.Item.Order)
            let _ = await finishing.ConfigureAwait(false)
            finishSetup?.Invoke()
            lock gate { state = SessionProcessingState.Draining }
        }
    }

    private async func ProcessItemAsync(work FifoWork, hooks DrainHooks, token CancellationToken,
                                        setup CancellationToken) Task[DrainStep] {
        var run = true
        let notification = hooks.NotificationStart
        if notification != nil && (work.Notification || hooks.IsNotification?.Invoke(work) == true) {
            run = await notification(work, token).ConfigureAwait(false)
        }
        var step DrainStep = DrainStep.Continue()
        if run {
            try {
                let pending = Driver.Value.RunAsync(work with { SetupToken = setup }, token)
                lock gate { steeringRun = pending }
                step = await pending.ConfigureAwait(false)
            } finally {
                lock gate { steeringRun = nil }
            }
        }
        if step is DrainStep.NotProcessed { lock gate { retiring = true } }
        let afterItem = hooks.AfterItem
        if afterItem != nil { await afterItem(work, step, token).ConfigureAwait(false) }
        let foreground = hooks.ForegroundIdle
        if foreground != nil {
            await FlushAsync(flushDetached, token).ConfigureAwait(false)
            await foreground(token).ConfigureAwait(false)
        }
        // Salvage per run so late steering precedes older queued items in this drain.
        if run { let _ = await queue.SalvageSteeringAsync(token).ConfigureAwait(false) }
        if step is DrainStep.NotProcessed {
            let restored = await queue.RestoreFifoItemAsync(work).ConfigureAwait(false)
            if !restored { return DrainStep.Continue() }
        }
        return step
    }

    private async func ApplyStepAsync(step DrainStep, outcome RunOutcome?, hooks DrainHooks,
                                     abortPause CancellationToken, token CancellationToken) Task[(bool, int64?)] {
        if outcome != nil && outcome.ErrorCode == RunOutcome.RateLimitedCode {
            if !abortPause.IsCancellationRequested && !GetStop(hooks).IsPending {
                await PauseForRateLimitAsync(outcome.RetryAfterSeconds, abortPause, token).ConfigureAwait(false)
            }
            return (true, nil)
        } else if let clear = step as DrainStep.StopAndClearThrough {
            let boundary = await queue.ClearForStopAsync(clear.Order, token).ConfigureAwait(false)
            return (true, boundary)
        } else if step is DrainStep.StopAndClearAll {
            let boundary = await queue.ClearForStopAsync(int64.MaxValue, token).ConfigureAwait(false)
            return (true, boundary)
        } else {
            return (step is DrainStep.NotProcessed, nil)
        }
    }

    private async func PauseForRateLimitAsync(retryAfterSeconds float64?, abortPause CancellationToken,
                                             token CancellationToken) Task {
        guard let owner = await queue.PauseForRateLimitAsync(abortPause, token).ConfigureAwait(false) else { return }
        let seconds = retryAfterSeconds ?? 120.0
        let delay = if float64.IsFinite(seconds) && seconds >= 0 && seconds < TimeSpan.MaxValue.TotalSeconds {
            seconds
        } else { 120.0 }
        try {
            if let boundary = BeforeRateLimitNoticeForTest { await boundary().ConfigureAwait(false) }
            let notice = await queue.PublishRateLimitPauseAsync(owner, token).ConfigureAwait(false)
            if notice == nil { return }
            let _ = tasks.StartInline(lifetime -> ReleaseRateLimitPauseAsync(owner, delay, abortPause, lifetime))
        } catch (Exception) {
            if !token.IsCancellationRequested { await queue.ReleaseRateLimitPauseAsync(owner, token).ConfigureAwait(false) }
            rethrow
        }
    }

    private async func ReleaseRateLimitPauseAsync(owner object, delaySeconds float64, abortPause CancellationToken,
                                                 lifetime CancellationToken) Task {
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(abortPause, lifetime)
        let started = clock.GetTimestamp()
        var remaining = delaySeconds
        try {
            while remaining > 0 {
                // System timers can't schedule a single delay of 2^32 milliseconds.
                let slice = Math.Min(remaining, 49 * 86400)
                let wait = Task.Delay(TimeSpan.FromSeconds(slice), clock, linked.Token)
                await wait.ConfigureAwait(false)
                if slice == remaining { break }
                remaining = delaySeconds - clock.GetElapsedTime(started).TotalSeconds
            }
        } catch (OperationCanceledException) when (linked.IsCancellationRequested) {
        } finally {
            if !lifetime.IsCancellationRequested && isCurrent() {
                if let boundary = RateLimitReleaseForTest { await boundary(false).ConfigureAwait(false) }
                await queue.ReleaseRateLimitPauseAsync(owner, lifetime).ConfigureAwait(false)
                if let boundary = RateLimitReleaseForTest { await boundary(true).ConfigureAwait(false) }
            }
        }
    }

    private async func WaitForSetupAsync(hooks DrainHooks, token CancellationToken) Task[DrainStop] {
        let load = hooks.AwaitMcpLoad
        if load == nil { return DrainStop.None }
        let setup = beginSetup?.Invoke() ?? CancellationToken.None
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(setup, token)
        try { await load(linked.Token).ConfigureAwait(false) }
        catch (OperationCanceledException) {
            if !setup.IsCancellationRequested || token.IsCancellationRequested { rethrow }
        }
        if !setup.IsCancellationRequested { return DrainStop.None }
        let stop = GetStop(hooks)
        return if stop.IsPending { stop } else { DrainStop(DrainAbortRequest()) }
    }

    private func MarkActivity(next SessionProcessingState) {
        lock gate {
            if next == SessionProcessingState.RunActive { foregroundIdleAnnounced = false }
            if !idleOwed { let _ = epochs.BeginActivity() }
            idleOwed = true
            state = next
        }
    }

    private func GetStop(hooks DrainHooks) DrainStop {
        if let request = Volatile.Read(in userAbort) { return DrainStop(request) }
        return hooks.PendingStop?.Invoke() ?? DrainStop.None
    }

    private async func CheckPolicyAsync(hooks DrainHooks, token CancellationToken) Task[bool] {
        let sandbox = hooks.SandboxBlockReason
        if sandbox != nil {
            let reason = await sandbox(token).ConfigureAwait(false)
            if reason != nil {
                let _ = await queue.SetPauseAsync(QueuePause.Sandbox, true, token).ConfigureAwait(false)
                let _ = await events.EmitInfoAsync("queue_paused", "Queued work is paused by sandbox policy: $reason", nil, token).ConfigureAwait(false)
                return false
            }
        }
        if hooks.BudgetAllowsWork?.Invoke() == false {
            let _ = await queue.SetPauseAsync(QueuePause.Budget, true, token).ConfigureAwait(false)
            return false
        }
        return true
    }

    private async func CoordinateIdleAsync(hooks DrainHooks, stop DrainStop, progress IdleProgress,
                                          token CancellationToken) Task {
        let wasAborted bool? = if aborted { true } else { nil }
        if progress.NeedsDetachedFlush {
            await FlushAsync(flushDetached, token).ConfigureAwait(false)
            progress.NeedsDetachedFlush = false
        }
        if !isCurrent() { return }
        if !foregroundIdleAnnounced {
            let _ = await events.EmitAssistantIdleAsync(wasAborted, token).ConfigureAwait(false)
            foregroundIdleAnnounced = true
            let foreground = hooks.ForegroundIdle
            if foreground != nil { await foreground(token).ConfigureAwait(false) }
        }
        if stop.IsSuspended || !isCurrent() { return }
        if await queue.HasIdleBlockingWorkAsync(token).ConfigureAwait(false) { return }
        var epoch uint64
        lock gate {
            if !idleOwed { return }
            if HasBackgroundWork() {
                state = SessionProcessingState.IdleDeferred
                return
            }
            epoch = epochs.Epoch
        }
        await FlushAsync(flushWriter, token).ConfigureAwait(false)
        if !isCurrent() { return }
        if await queue.HasIdleBlockingWorkAsync(token).ConfigureAwait(false) { return }
        let decide = hooks.SessionIdle
        if decide != nil && !progress.PolicyAttempted {
            progress.PolicyAttempted = true
            if await decide(token).ConfigureAwait(false) { return }
        }
        if !isCurrent() { return }
        let _ = await events.TryEmitSessionIdleAsync(wasAborted, mode(),
            commit -> ClaimIdle(epoch, hooks, wasAborted == true, progress, commit), token).ConfigureAwait(false)
    }

    private func ClaimIdle(epoch uint64, hooks DrainHooks, wasAborted bool, progress IdleProgress,
                           commit Func[bool]) bool {
        lock gate {
            if !idleOwed || queue.HasIdleBlockingWork || turnActive() { return false }
            let pending = GetStop(hooks)
            if pending.IsSuspended { return false }
            if let request = pending.AbortRequest {
                if !wasAborted || !object.ReferenceEquals(attemptedAbort, request) {
                    progress.LateAbort = request
                    return false
                }
            }
            if HasBackgroundWork() {
                state = SessionProcessingState.IdleDeferred
                return false
            }
            if !epochs.TryFinalize(epoch) || !epochs.TryClaim(epoch) || !commit() { return false }
            if hooks.NotificationStart == nil { queue.SettleParkedNotificationWaits(reservedUntil?.Task) }
            idleOwed = false
            aborted = false
            state = SessionProcessingState.Idle
            return true
        }
    }

    private async func FlushAsync(flush Func[CancellationToken, Task], token CancellationToken) Task {
        try { await flush(token).ConfigureAwait(false) }
        catch (error Exception) {
            token.ThrowIfCancellationRequested()
            reportFault(error)
        }
    }

    private func FlushEventWriterAsync(token CancellationToken) Task -> events.DrainAsync().WaitAsync(token)
}
