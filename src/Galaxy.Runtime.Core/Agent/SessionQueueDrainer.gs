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
    private data class Scheduled(Completion TaskCompletionSource[bool]?)
    private data class PopResult(Stop DrainStop, SalvageOrder int64?, Halted bool)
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
    private var reserved bool
    private var wakePending bool
    private var resumePending bool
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
    }

    internal prop State SessionProcessingState {
        get { lock gate { return state } }
    }
    internal prop IsProcessing bool -> State != SessionProcessingState.Idle

    internal func BeginBackgroundWork(source BackgroundWorkSource) IDisposable {
        lock gate { background[source] = background.GetValueOrDefault(source) + 1 }
        return BackgroundLease(this, source)
    }

    private func FinishBackgroundWork(source BackgroundWorkSource) {
        var wake bool
        lock gate {
            let count = background[source]
            if count == 1 { let _ = background.Remove(source) }
            else { background[source] = count - 1 }
            wake = !HasBackgroundWork() && state == SessionProcessingState.IdleDeferred
        }
        if wake { Wake(true) }
    }

    private func HasBackgroundWork() bool -> background.Count != 0

    internal func TryDrainAsync() Task[bool] {
        let completion = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        return if TrySchedule(completion) { completion.Task } else { Task.FromResult(false) }
    }

    private func Wake(resume bool) {
        lock gate {
            if reserved {
                wakePending = true
                resumePending = resumePending || resume
                return
            }
        }
        try { let _ = TrySchedule(nil, resume) }
        catch (error Exception) { reportFault(error) }
    }

    private func CanStart() bool {
        if !isCurrent() || tasks.Token.IsCancellationRequested || !Driver.HasValue || turnActive() { return false }
        if Hooks.TryGet(out let hooks) && hooks.CheckManualCompactionAndRequestResume?.Invoke() == true { return false }
        return !queue.IsPaused
    }

    private func TrySchedule(completion TaskCompletionSource[bool]?, resume bool = false) bool {
        if !CanStart() { return false }
        lock gate {
            if reserved {
                if completion == nil {
                    wakePending = true
                    resumePending = resumePending || resume
                }
                return false
            }
            if tasks.Token.IsCancellationRequested || queue.IsPaused { return false }
            if !workerStarted {
                try { let _ = tasks.Spawn(PumpAsync) }
                catch (ObjectDisposedException) { return false }
                workerStarted = true
            }
            if !scheduled.Writer.TryWrite(Scheduled(completion)) { return false }
            reserved = true
            if state == SessionProcessingState.Idle { state = SessionProcessingState.Draining }
            return true
        }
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
            while scheduled.Reader.TryRead(out let leftover) { let _ = leftover.Completion?.TrySetCanceled(token) }
        }
    }

    private async func ExecuteAsync(work Scheduled, token CancellationToken) Task {
        var ran = false
        var recheck = false
        var failure Exception? = nil
        try {
            if CanStart() {
                using let admission = events.AdmitRun()
                if admission != nil {
                    let hooks = if Hooks.TryGet(out let installed) { installed } else { DrainHooks() }
                    ran = true
                    lock gate { state = SessionProcessingState.Draining }
                    recheck = await DrainAsync(hooks, token).ConfigureAwait(false)
                }
            }
        } catch (error Exception) {
            if error is OperationCanceledException && token.IsCancellationRequested { ran = false }
            else { failure = error }
        } finally {
            var wake bool
            lock gate {
                reserved = false
                if !idleOwed { state = SessionProcessingState.Idle }
                wake = resumePending || (recheck && wakePending) ||
                    (state == SessionProcessingState.IdleDeferred && !HasBackgroundWork())
                wakePending = false
                resumePending = false
            }
            if failure == nil { let _ = work.Completion?.TrySetResult(ran) }
            else if work.Completion != nil { let _ = work.Completion.TrySetException(failure) }
            else { reportFault(failure) }
            if wake { Wake(false) }
        }
    }

    private async func DrainAsync(hooks DrainHooks, token CancellationToken) Task[bool] {
        if hooks.RewindActive?.Invoke() == true || !await CheckPolicyAsync(hooks, token).ConfigureAwait(false) { return false }

        var stop = GetStop(hooks)
        if stop == DrainStop.None { stop = await WaitForSetupAsync(hooks, token).ConfigureAwait(false) }
        var result = PopResult(stop, nil, false)
        if stop == DrainStop.None {
            result = await DrainItemsAsync(hooks, token).ConfigureAwait(false)
            stop = result.Stop
        }

        if !isCurrent() { return false }
        let retire = hooks.Retire
        let reenter = retire != nil && await retire(result.SalvageOrder, token).ConfigureAwait(false)
        if !isCurrent() { return false }
        if stop == DrainStop.None { stop = GetStop(hooks) }
        if stop == DrainStop.Abort {
            MarkActivity(SessionProcessingState.Draining)
            lock gate { aborted = true }
            let aftermath = hooks.AbortAftermath
            if aftermath != nil { await aftermath(token).ConfigureAwait(false) }
        }
        if !isCurrent() { return false }
        if reenter && !result.Halted && stop == DrainStop.None && !queue.IsPaused {
            lock gate { wakePending = true }
            return true
        }
        await CoordinateIdleAsync(hooks, stop, token).ConfigureAwait(false)
        return !result.Halted && stop == DrainStop.None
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
            let work = await queue.TryStartFifoItemAsync(token, hooks.CanPop).ConfigureAwait(false)
            if work == nil { break }
            let step = await ProcessReservedAsync(work, hooks, token).ConfigureAwait(false)
            if let completed = step as DrainStep.TurnCompleted { salvage = completed.SalvagedUserPromptOrder }
            let halted = await ApplyStepAsync(step, token).ConfigureAwait(false)
            let stop = GetStop(hooks)
            if halted || stop != DrainStop.None { return PopResult(stop, salvage, halted) }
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
        let step = if run { await Driver.Value.RunAsync(work, token).ConfigureAwait(false) } else { DrainStep.Continue() }
        let afterItem = hooks.AfterItem
        if afterItem != nil { await afterItem(work, step, token).ConfigureAwait(false) }
        let foreground = hooks.ForegroundIdle
        if foreground != nil { await foreground(token).ConfigureAwait(false) }
        if step is DrainStep.NotProcessed { let _ = await queue.RestoreFifoItemAsync(work).ConfigureAwait(false) }
        return step
    }

    private async func ApplyStepAsync(step DrainStep, token CancellationToken) Task[bool] {
        if step is DrainStep.RateLimited {
            let _ = await queue.PauseForRateLimitAsync(token).ConfigureAwait(false)
        } else if let clear = step as DrainStep.StopAndClearThrough {
            let _ = await queue.ClearThroughAsync(clear.Order, token).ConfigureAwait(false)
        } else if step is DrainStep.StopAndClearAll {
            let _ = await queue.ClearAllAsync(token).ConfigureAwait(false)
        } else {
            return step is DrainStep.NotProcessed
        }
        return true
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
        let _ = await events.TryEmitSessionIdleAsync(wasAborted, mode(), () -> ClaimIdle(epoch), token).ConfigureAwait(false)
    }

    private func ClaimIdle(epoch uint64) bool {
        lock gate {
            if !idleOwed || queue.HasIdleBlockingWork || turnActive() { return false }
            if HasBackgroundWork() {
                state = SessionProcessingState.IdleDeferred
                return false
            }
            if !epochs.TryFinalize(epoch) || !epochs.TryClaim(epoch) { return false }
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
