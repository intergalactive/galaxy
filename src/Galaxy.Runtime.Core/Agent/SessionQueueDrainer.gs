package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal enum SessionProcessingState { Idle, Draining, RunActive, IdleDeferred }
internal enum DrainStop { None, Abort, Suspend }
internal enum BackgroundWorkSource { Shell, Agent, Host }

internal abstract class DrainStep {
    internal sealed class Continue : DrainStep {}
    internal sealed class TurnCompleted(salvagedUserPromptOrder int64? = nil) : DrainStep {
        internal let SalvagedUserPromptOrder int64? = salvagedUserPromptOrder
    }
    internal sealed class RateLimited : DrainStep {}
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
    AbortAftermath Func[CancellationToken, Task]? = nil,
    SessionIdle Func[CancellationToken, Task[bool]]? = nil)

internal sealed class SessionQueueDrainer {
    private data class Scheduled(Completion TaskCompletionSource[bool]?, IdleOnly bool, ClearGeneration int64,
                                 Reservation TaskCompletionSource[Exception?])
    private data class PopResult(Stop DrainStop, SalvageOrder int64?, Halted bool = false,
                                 ClearedThrough int64? = nil, Failure Exception? = nil, PartialClear bool = false,
                                 RateLimited bool = false)
    private data class CycleResult(Recheck bool = false, Restart bool = false,
                                   ClearedThrough int64? = nil, Failure Exception? = nil)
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
    private let gate object = Object()
    private let scheduled Channel[Scheduled] = Channel.CreateUnbounded[Scheduled](UnboundedChannelOptions{
        SingleReader: true, AllowSynchronousContinuations: false
    })
    private let epochs IdleEpochs = IdleEpochs()
    private let background Dictionary[BackgroundWorkSource, int32] = Dictionary[BackgroundWorkSource, int32]()
    private var state SessionProcessingState
    private var workerStarted bool
    private var reservedUntil TaskCompletionSource[Exception?]?
    private var steeringRun Task[DrainStep]?
    private var admittedOrder int64
    private var ignoreAdmissionsThrough int64
    private var resumePending bool
    private var idleCheckPending bool
    private var backgroundReleased bool
    private var backgroundBlockedQueue bool
    private var backgroundAdmissionOrder int64
    private var idleOwed bool
    private var aborted bool

    internal let Driver SetOnce[IRunDriver] = SetOnce[IRunDriver]()
    internal let Hooks SetOnce[DrainHooks] = SetOnce[DrainHooks]()

    internal init(queue SessionQueue, events SessionEventCore, tasks OwnedTaskScope,
                  isCurrent Func[bool], turnActive Func[bool], mode Func[string?],
                  flushDetached Func[CancellationToken, Task], reportFault Action[Exception],
                  flushWriter Func[CancellationToken, Task]? = nil, beginSetup Func[CancellationToken]? = nil) {
        this.queue = queue
        this.events = events
        this.tasks = tasks
        this.isCurrent = isCurrent
        this.turnActive = turnActive
        this.mode = mode
        this.flushDetached = flushDetached
        this.reportFault = reportFault
        this.beginSetup = beginSetup
        this.flushWriter = flushWriter ?? FlushEventWriterAsync
        queue.WakeDrainer.SetOrThrow(Wake)
        queue.ConsumingDrain.SetOrThrow(ActiveReservationResult)
    }

    internal prop State SessionProcessingState {
        get { lock gate { return state } }
    }
    internal prop IsProcessing bool -> State != SessionProcessingState.Idle
    internal prop SteeringConsumer Task? {
        get { lock gate { return if steeringRun?.IsCompleted == false { steeringRun } else { nil } } }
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

    internal async func WaitForSendAsync(waiter SendDrainWait, token CancellationToken) Task {
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, tasks.Token)
        let waiting = waiter.WaitUntilConsumedAsync(linked.Token)
        let consumed = await waiting.ConfigureAwait(false)
        if consumed.Failure != nil { throw consumed.Failure }
        if let reservation = consumed.Reservation {
            let released = reservation.WaitAsync(linked.Token)
            let failure = await released.ConfigureAwait(false)
            if failure != nil { throw failure }
        }
        let dispatched = events.DrainAsync().WaitAsync(linked.Token)
        await dispatched.ConfigureAwait(false)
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

    private func RememberWake(kind QueueWake, order int64) {
        if kind == QueueWake.Admission { admittedOrder = Math.Max(admittedOrder, order) }
        else if kind == QueueWake.Resume { resumePending = true }
        else { idleCheckPending = true }
    }

    private func CanStart(idleOnly bool) bool {
        if !isCurrent() || tasks.Token.IsCancellationRequested || !Driver.HasValue || turnActive() { return false }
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
                if completion == nil { RememberWake(kind, order) }
                return false
            }
            if idleOnly && !idleOwed { return false }
            if tasks.Token.IsCancellationRequested || (!idleOnly && queue.IsPaused) { return false }
            if !inline && !workerStarted {
                try { let _ = tasks.Spawn(PumpAsync) }
                catch (ObjectDisposedException) { return false }
                workerStarted = true
            }
            let reservation = TaskCompletionSource[Exception?](TaskCreationOptions.RunContinuationsAsynchronously)
            work = Scheduled(completion, idleOnly, queue.LastFullClear.Generation, reservation)
            if !inline && !scheduled.Writer.TryWrite(work) { return false }
            reservedUntil = reservation
            if state == SessionProcessingState.Idle { state = SessionProcessingState.Draining }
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
        try {
            if CanStart(work.IdleOnly) {
                using let admission = events.AdmitRun()
                if admission != nil {
                    let hooks = if Hooks.TryGet(out let installed) { installed } else { DrainHooks() }
                    ran = true
                    result = await RunCycleAsync(hooks, work.IdleOnly, token).ConfigureAwait(false)
                    failure = result.Failure
                }
            }
        } catch (error Exception) {
            if error is OperationCanceledException && token.IsCancellationRequested { ran = false }
            else { failure = error }
        } finally {
            var resume bool
            var idleCheck bool
            var order int64
            lock gate {
                reservedUntil = nil
                if !idleOwed { state = SessionProcessingState.Idle }
                // A direct clear in abort cleanup has the same ordering boundary as a stop result.
                let fullClear = queue.LastFullClear
                var clearedThrough = result.ClearedThrough
                if fullClear.Generation != work.ClearGeneration {
                    clearedThrough = Math.Max(clearedThrough ?? 0L, fullClear.ThroughOrder)
                }
                if let boundary = clearedThrough { ignoreAdmissionsThrough = Math.Max(ignoreAdmissionsThrough, boundary) }
                resume = result.Restart || resumePending || (backgroundReleased && backgroundBlockedQueue)
                order = if admittedOrder > ignoreAdmissionsThrough && (result.Recheck || clearedThrough != nil) {
                    admittedOrder
                } else { 0L }
                idleCheck = idleOwed && (idleCheckPending ||
                    (state == SessionProcessingState.IdleDeferred && !HasBackgroundWork()))
                admittedOrder = 0L
                resumePending = false
                idleCheckPending = false
                backgroundReleased = false
            }
            // Release observers only need completion; send receipts also read the outcome.
            let _ = work.Reservation.TrySetResult(failure)
            if failure != nil { reportFault(failure) }
            if failure == nil { let _ = work.Completion?.TrySetResult(ran) }
            else { let _ = work.Completion?.TrySetException(failure) }
            if resume { Wake(QueueWake.Resume, 0L) }
            else if order != 0L { Wake(QueueWake.Admission, order) }
            if idleCheck { Wake(QueueWake.IdleCheck, 0L) }
        }
    }

    private async func RunCycleAsync(hooks DrainHooks, idleOnly bool, token CancellationToken) Task[CycleResult] {
        lock gate {
            state = SessionProcessingState.Draining
            if !idleOnly { backgroundBlockedQueue = false }
        }
        if idleOnly {
            let stop = GetStop(hooks)
            if stop != DrainStop.Abort && await queue.HasIdleBlockingWorkAsync(token).ConfigureAwait(false) {
                return CycleResult(Recheck: true)
            }
            return await RetireEpochAsync(hooks, PopResult(stop, nil), idleOnly, token).ConfigureAwait(false)
        }
        return await DrainAsync(hooks, token).ConfigureAwait(false)
    }

    private async func DrainAsync(hooks DrainHooks, token CancellationToken) Task[CycleResult] {
        if hooks.RewindActive?.Invoke() == true || !await CheckPolicyAsync(hooks, token).ConfigureAwait(false) { return CycleResult() }

        var stop = GetStop(hooks)
        if stop == DrainStop.None { stop = await WaitForSetupAsync(hooks, token).ConfigureAwait(false) }
        var result = PopResult(stop, nil)
        if stop == DrainStop.None {
            result = await DrainItemsAsync(hooks, token).ConfigureAwait(false)
        }

        return await RetireEpochAsync(hooks, result, false, token).ConfigureAwait(false)
    }

    private async func RetireEpochAsync(hooks DrainHooks, result PopResult, idleOnly bool, token CancellationToken) Task[CycleResult] {
        let terminal = CycleResult(ClearedThrough: result.ClearedThrough, Failure: result.Failure)
        if !isCurrent() { return terminal }
        let retire = hooks.Retire
        var failure = result.Failure
        var reenter = false
        if retire != nil && (!idleOnly || result.Stop == DrainStop.Abort) {
            try { reenter = await retire(result.SalvageOrder, token).ConfigureAwait(false) }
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
            return CycleResult(ClearedThrough: result.ClearedThrough, Failure: CombineFailures(failure, error))
        }
    }

    private func CombineFailures(earlier Exception?, error Exception) Exception ->
        if earlier != nil { AggregateException(earlier, error) } else { error }

    private async func FinishEpochAsync(hooks DrainHooks, result PopResult, idleOnly bool, reenter bool,
                                       failure Exception?, token CancellationToken) Task[CycleResult] {
        let terminal = CycleResult(ClearedThrough: result.ClearedThrough, Failure: failure)
        if !isCurrent() { return terminal }
        let stop = if result.Stop == DrainStop.None { GetStop(hooks) } else { result.Stop }
        if stop == DrainStop.Abort {
            MarkActivity(SessionProcessingState.Draining)
            lock gate { aborted = true }
            let aftermath = hooks.AbortAftermath
            if aftermath != nil { await aftermath(token).ConfigureAwait(false) }
        }
        if !isCurrent() { return terminal }
        let canReenter = !idleOnly && stop == DrainStop.None && !queue.IsPaused
        if canReenter && reenter && !result.Halted {
            return CycleResult(Restart: true, Failure: failure)
        }
        await CoordinateIdleAsync(hooks, stop, token).ConfigureAwait(false)
        var restart = false
        if canReenter && (result.PartialClear || result.Failure != nil) && !queue.IsPaused {
            restart = await queue.HasQueuedFifoAsync(token).ConfigureAwait(false)
        }
        let recheck = stop == DrainStop.None &&
            (!result.Halted || result.Failure != nil || (result.RateLimited && !queue.IsPaused))
        return CycleResult(recheck, restart, result.ClearedThrough, failure)
    }

    private async func DrainItemsAsync(hooks DrainHooks, token CancellationToken) Task[PopResult] {
        var salvage int64? = nil
        while isCurrent() {
            token.ThrowIfCancellationRequested()
            let cleanup = hooks.AwaitAbortCleanup
            if cleanup != nil { await cleanup(token).ConfigureAwait(false) }
            let beforePop = GetStop(hooks)
            if beforePop != DrainStop.None || queue.IsPaused { return PopResult(beforePop, salvage, false) }
            if !await CheckPolicyAsync(hooks, token).ConfigureAwait(false) { break }
            if !isCurrent() || turnActive() || hooks.RewindActive?.Invoke() == true ||
                hooks.CheckManualCompactionAndRequestResume?.Invoke() == true { break }
            let afterPolicy = GetStop(hooks)
            if afterPolicy != DrainStop.None { return PopResult(afterPolicy, salvage, false) }
            var rejected = false
            var atReservation = DrainStop.None
            let work = await queue.TryStartFifoItemAsync(token, candidate -> {
                let eligible = (!candidate.BackgroundDeferred || !HasBackground) && hooks.CanPop?.Invoke(candidate) != false
                rejected = rejected || !eligible
                return eligible
            }, () -> {
                atReservation = GetStop(hooks)
                return atReservation == DrainStop.None
            }).ConfigureAwait(false)
            if work == nil {
                if atReservation != DrainStop.None { return PopResult(atReservation, salvage) }
                if rejected { lock gate { backgroundBlockedQueue = true } }
                break
            }
            var step DrainStep
            try { step = await ProcessReservedAsync(work, hooks, token).ConfigureAwait(false) }
            catch (error Exception) {
                work.Waiter?.Finish(ActiveReservationResult())
                token.ThrowIfCancellationRequested()
                return PopResult(GetStop(hooks), salvage, true, Failure: error)
            }
            if step is not DrainStep.NotProcessed { work.Waiter?.Finish(ActiveReservationResult()) }
            if let completed = step as DrainStep.TurnCompleted { salvage = completed.SalvagedUserPromptOrder }
            let (halted, boundary) = await ApplyStepAsync(step, token).ConfigureAwait(false)
            let stop = GetStop(hooks)
            if halted || stop != DrainStop.None {
                return PopResult(stop, salvage, halted, boundary, PartialClear: step is DrainStep.StopAndClearThrough,
                    RateLimited: step is DrainStep.RateLimited)
            }
        }
        return PopResult(DrainStop.None, salvage, false)
    }

    private async func ProcessReservedAsync(work FifoWork, hooks DrainHooks, token CancellationToken) Task[DrainStep] {
        MarkActivity(SessionProcessingState.RunActive)
        try {
            let processing = ProcessItemAsync(work, hooks, token)
            return await processing.ConfigureAwait(false)
        } finally {
            let finishing = queue.FinishFifoItemAsync(work.Item.Order)
            let _ = await finishing.ConfigureAwait(false)
            lock gate { state = SessionProcessingState.Draining }
        }
    }

    private async func ProcessItemAsync(work FifoWork, hooks DrainHooks, token CancellationToken) Task[DrainStep] {
        var run = true
        let notification = hooks.NotificationStart
        if notification != nil && hooks.IsNotification?.Invoke(work) == true {
            run = await notification(work, token).ConfigureAwait(false)
        }
        var step DrainStep = DrainStep.Continue()
        if run {
            try {
                let pending = Driver.Value.RunAsync(work, token)
                lock gate { steeringRun = pending }
                step = await pending.ConfigureAwait(false)
            } finally {
                lock gate { steeringRun = nil }
            }
        }
        let afterItem = hooks.AfterItem
        if afterItem != nil { await afterItem(work, step, token).ConfigureAwait(false) }
        let foreground = hooks.ForegroundIdle
        if foreground != nil {
            await FlushAsync(flushDetached, token).ConfigureAwait(false)
            await foreground(token).ConfigureAwait(false)
        }
        if step is DrainStep.NotProcessed {
            let restored = await queue.RestoreFifoItemAsync(work).ConfigureAwait(false)
            if !restored { return DrainStep.Continue() }
        }
        return step
    }

    private async func ApplyStepAsync(step DrainStep, token CancellationToken) Task[(bool, int64?)] {
        if step is DrainStep.RateLimited {
            let _ = await queue.PauseForRateLimitAsync(token).ConfigureAwait(false)
        } else if let clear = step as DrainStep.StopAndClearThrough {
            let boundary = await queue.ClearForStopAsync(clear.Order, token).ConfigureAwait(false)
            return (true, boundary)
        } else if step is DrainStep.StopAndClearAll {
            let boundary = await queue.ClearForStopAsync(int64.MaxValue, token).ConfigureAwait(false)
            return (true, boundary)
        } else {
            return (step is DrainStep.NotProcessed, nil)
        }
        return (true, nil)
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
        return if stop == DrainStop.Suspend { stop } else { DrainStop.Abort }
    }

    private func MarkActivity(next SessionProcessingState) {
        lock gate {
            if !idleOwed { let _ = epochs.BeginActivity() }
            idleOwed = true
            state = next
        }
    }

    private func GetStop(hooks DrainHooks) DrainStop -> hooks.PendingStop?.Invoke() ?? DrainStop.None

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

    private async func CoordinateIdleAsync(hooks DrainHooks, stop DrainStop, token CancellationToken) Task {
        await FlushAsync(flushDetached, token).ConfigureAwait(false)
        if !isCurrent() { return }
        let wasAborted bool? = if aborted { true } else { nil }
        let _ = await events.EmitAssistantIdleAsync(wasAborted, token).ConfigureAwait(false)
        let foreground = hooks.ForegroundIdle
        if foreground != nil { await foreground(token).ConfigureAwait(false) }
        if stop == DrainStop.Suspend { return }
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
        if decide != nil && await decide(token).ConfigureAwait(false) { return }
        if !isCurrent() { return }
        let _ = await events.TryEmitSessionIdleAsync(wasAborted, mode(), commit -> ClaimIdle(epoch, commit), token).ConfigureAwait(false)
    }

    private func ClaimIdle(epoch uint64, commit Func[bool]) bool {
        lock gate {
            if !idleOwed || queue.HasIdleBlockingWork || turnActive() { return false }
            if HasBackgroundWork() {
                state = SessionProcessingState.IdleDeferred
                return false
            }
            if !epochs.TryFinalize(epoch) || !epochs.TryClaim(epoch) || !commit() { return false }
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
