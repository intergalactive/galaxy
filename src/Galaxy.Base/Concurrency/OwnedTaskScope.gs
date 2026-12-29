package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

public class OwnedTaskHandle {
    private let runner Task

    public prop Completion Task
    public prop IsCompleted bool -> Completion.IsCompleted
    public prop IsFaulted bool -> Completion.IsFaulted
    public prop IsCanceled bool -> Completion.IsCanceled

    public prop Fault Exception? {
        get {
            if let aggregate = Completion.Exception {
                return aggregate.InnerException ?? aggregate
            }
            return nil
        }
    }

    internal init(completion Task, runner Task) {
        Completion = completion
        this.runner = runner
    }
}

public class OwnedTaskHandle[T] {
    private let runner Task

    public prop Completion Task[T]
    public prop IsCompleted bool -> Completion.IsCompleted
    public prop IsFaulted bool -> Completion.IsFaulted
    public prop IsCanceled bool -> Completion.IsCanceled

    public prop Fault Exception? {
        get {
            if let aggregate = Completion.Exception {
                return aggregate.InnerException ?? aggregate
            }
            return nil
        }
    }

    internal init(completion Task[T], runner Task) {
        Completion = completion
        this.runner = runner
    }
}

// Groups scopes for a shutdown preflight without retaining their work or registries.
public class OwnedTaskDomain {
    public func CreateScope() OwnedTaskScope -> OwnedTaskScope(TimeProvider.System, this)

    public func ThrowIfReentrantShutdown() -> OwnedTaskScope.ThrowIfReentrantDomainShutdown(this)
}

// Structured background-task owner.
// Invariants:
// - Every Spawn registers task ownership before scheduling work and links the scope token
//   with any caller-supplied CancellationToken.
// - Once RequestShutdown, ShutdownAsync, DisposeAsync, or Dispose starts, all subsequent
//   Spawn calls throw ObjectDisposedException.
// - ShutdownAsync / DisposeAsync atomically latches shutdown and cancellation, establishes any
//   TimeProvider timeout budget before triggering asynchronous cancellation, and awaits both
//   cancellation completion and all owned tasks before returning (throwing TimeoutException if
//   the finite budget expires first).
// - Awaiting ShutdownAsync or DisposeAsync from inside one of the scope's own tasks is rejected
//   immediately with InvalidOperationException to prevent self-deadlock (use RequestShutdown).
// - Synchronous Dispose latches shutdown, signals cancellation without blocking on callbacks,
//   rejects new spawns, and defers CancellationTokenSource disposal until cancellation and all
//   active tasks finish.
// - Unhandled task faults are pre-observed (preventing TaskScheduler.UnobservedTaskException)
//   and retained in a bounded ring buffer (default DefaultMaxRetainedFaults) with overflow
//   counters and DrainFaults() support.
public class OwnedTaskScope : IAsyncDisposable, IDisposable {
    public const DefaultMaxRetainedFaults int32 = 64

    private class ScopeFrame {
        internal let Owner OwnedTaskScope
        internal let Parent ScopeFrame?
        private var active int32 = 1
        internal prop IsActive bool -> Volatile.Read(in active) != 0

        internal func Deactivate() -> Volatile.Write(ref active, 0)

        // Domains whose cancellation runner has restored this frame for a callback.
        // Guarded by cancellationDomains.
        internal var CallbackDomains List[OwnedTaskDomain]? = nil

        internal init(owner OwnedTaskScope, parent ScopeFrame?) {
            Owner = owner
            Parent = parent
        }
    }

    private class SpawnClaim {
        private var state int32 = 0

        internal func TryRun() bool -> Interlocked.CompareExchange(ref state, 1, 0) == 0
        internal func TryAbandon() bool -> Interlocked.CompareExchange(ref state, 2, 0) == 0
    }

    shared {
        private let activeScopes AsyncLocal[ScopeFrame?] = AsyncLocal[ScopeFrame?]((change) -> TrackCallbackFrame(change))
        private let cancellationDomains Dictionary[int32, OwnedTaskDomain] = Dictionary[int32, OwnedTaskDomain]()
        private var runningDomainCancellations int32 = 0
        private const DomainShutdownError string = "Cannot await shutdown from work owned by the same domain."

        internal func ThrowIfReentrantDomainShutdown(domain OwnedTaskDomain) {
            let runner = Task.CurrentId
            var frame = activeScopes.Value
            lock cancellationDomains {
                if runner != nil && cancellationDomains.TryGetValue(runner, out let owner) && Object.ReferenceEquals(owner, domain) {
                    throw InvalidOperationException(DomainShutdownError)
                }
                while frame != nil {
                    // A callback's frame stays owned until the callback returns, so
                    // sync-over-async helpers it starts cannot join its domain's shutdown.
                    if (frame.IsActive && Object.ReferenceEquals(frame.Owner.domain, domain)) ||
                       (frame.CallbackDomains?.Contains(domain) ?? false) {
                        throw InvalidOperationException(DomainShutdownError)
                    }
                    frame = frame.Parent
                }
            }
        }

        // A domain's cancellation runner starts without a frame and restores each
        // callback's captured frame around that callback. Runs inside execution-context
        // switches, so it must not throw.
        private func TrackCallbackFrame(change AsyncLocalValueChangedArgs[ScopeFrame?]) {
            if Volatile.Read(in runningDomainCancellations) == 0 { return }
            guard let runner = Task.CurrentId else { return }
            lock cancellationDomains {
                if !cancellationDomains.TryGetValue(runner, out let domain) { return }
                if let left = change.PreviousValue {
                    let _ = left.CallbackDomains?.Remove(domain)
                }
                if let entered = change.CurrentValue {
                    (entered.CallbackDomains ??= List[OwnedTaskDomain]()).Add(domain)
                }
            }
        }
    }

    private let timeProvider TimeProvider
    private let domain OwnedTaskDomain? = nil
    private let scopeCts CancellationTokenSource
    private let scopeToken CancellationToken
    private let parentRegistration CancellationTokenRegistration
    private let maxRetainedFaults int32
    private let spawnScheduler TaskScheduler? = nil
    private let beforeFrameInstall Action? = nil
    private let beforeCompletionPublication Action? = nil
    private let beforeTimeoutPublication Action? = nil
    private let onBudgetDecisionContended Action? = nil
    private let gate object = Object()
    private let faults Queue[Exception] = Queue[Exception]()
    private var totalFaultCount int64 = 0L
    private var droppedFaultCount int64 = 0L
    private var shutdownStarted bool = false
    private var disposed bool = false
    private var cancelTriggered bool = false
    private var cancelCompleted bool = false
    private var ctsDisposed bool = false
    private var activeCount int32 = 0
    private var allDrainedTcs TaskCompletionSource? = nil
    private var cancelCompletedTcs TaskCompletionSource? = nil
    private var cancelRunnerTask Task? = nil

    public convenience init() {
        init(TimeProvider.System, nil)
    }

    internal init(timeProvider TimeProvider, domain OwnedTaskDomain?) {
        this.domain = domain
        this.timeProvider = timeProvider
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
    }

    internal init(spawnScheduler TaskScheduler, beforeFrameInstall Action?, beforeCompletionPublication Action? = nil) {
        timeProvider = TimeProvider.System
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
        this.spawnScheduler = spawnScheduler
        this.beforeFrameInstall = beforeFrameInstall
        this.beforeCompletionPublication = beforeCompletionPublication
    }

    public init(timeProvider TimeProvider) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
    }

    internal init(timeProvider TimeProvider, beforeTimeoutPublication Action, onBudgetDecisionContended Action) {
        this.timeProvider = timeProvider
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
        this.beforeTimeoutPublication = beforeTimeoutPublication
        this.onBudgetDecisionContended = onBudgetDecisionContended
    }

    public init(parentToken CancellationToken) {
        timeProvider = TimeProvider.System
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
        parentRegistration = RegisterParent(parentToken)
    }

    public init(timeProvider TimeProvider, parentToken CancellationToken) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
        parentRegistration = RegisterParent(parentToken)
    }

    public init(timeProvider TimeProvider, parentToken CancellationToken, maxRetainedFaults int32) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        if maxRetainedFaults < 0 {
            throw ArgumentOutOfRangeException("maxRetainedFaults", "Maximum retained faults must be non-negative.")
        }
        this.timeProvider = timeProvider
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        this.maxRetainedFaults = maxRetainedFaults
        parentRegistration = RegisterParent(parentToken)
    }

    public prop Token CancellationToken -> scopeToken
    public prop MaxRetainedFaults int32 -> maxRetainedFaults

    public prop IsShuttingDown bool {
        get {
            lock gate {
                return shutdownStarted
            }
        }
    }

    public prop ActiveTaskCount int32 {
        get {
            lock gate {
                return activeCount
            }
        }
    }

    public prop TotalFaultCount int64 {
        get {
            lock gate {
                return totalFaultCount
            }
        }
    }

    public prop DroppedFaultCount int64 {
        get {
            lock gate {
                return droppedFaultCount
            }
        }
    }

    public func GetFaults() IReadOnlyList[Exception] {
        lock gate {
            return Array.AsReadOnly(faults.ToArray())
        }
    }

    public func DrainFaults() IReadOnlyList[Exception] {
        lock gate {
            let drained = faults.ToArray()
            faults.Clear()
            return Array.AsReadOnly(drained)
        }
    }

    public func Spawn(work Func[CancellationToken, Task]) OwnedTaskHandle {
        return Spawn(work, CancellationToken.None)
    }

    internal func StartInline(work Func[CancellationToken, Task]) OwnedTaskHandle {
        let completion = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let (token, linkedCts) = ReserveSpawnSlot(CancellationToken.None)
        let runner = ExecuteVoidAsync(SpawnClaim(), work, token, linkedCts, completion)
        return OwnedTaskHandle(completion.Task, runner)
    }

    public func Spawn(work Func[CancellationToken, Task], cancellationToken CancellationToken) OwnedTaskHandle {
        ArgumentNullException.ThrowIfNull(work, "work")
        let completion = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let claim = SpawnClaim()
        var effectiveToken = CancellationToken.None
        var linkedCts CancellationTokenSource? = nil
        let scheduled = Task[Task](() -> ExecuteVoidAsync(claim, work, effectiveToken, linkedCts, completion),
            CancellationToken.None, TaskCreationOptions.DenyChildAttach)
        // The nested task retains the worker; the completion source already supplies the public promise.
        let handle = OwnedTaskHandle(completion.Task, scheduled)
        let scheduler = spawnScheduler ?? TaskScheduler.Default

        // The worker may claim the reservation even if Start throws after publishing it.
        let (reservedToken, reservedCts) = ReserveSpawnSlot(cancellationToken)
        effectiveToken = reservedToken
        linkedCts = reservedCts
        try {
            scheduled.Start(scheduler)
        } catch (Exception) {
            if claim.TryAbandon() {
                ReleaseSpawnSlot(reservedCts)
                rethrow
            }
        }
        return handle
    }

    public func Spawn[T](work Func[CancellationToken, Task[T]]) OwnedTaskHandle[T] {
        return Spawn[T](work, CancellationToken.None)
    }

    public func Spawn[T](work Func[CancellationToken, Task[T]], cancellationToken CancellationToken) OwnedTaskHandle[T] {
        ArgumentNullException.ThrowIfNull(work, "work")
        let completion = TaskCompletionSource[T](TaskCreationOptions.RunContinuationsAsynchronously)
        let claim = SpawnClaim()
        var effectiveToken = CancellationToken.None
        var linkedCts CancellationTokenSource? = nil
        let scheduled = Task[Task](() -> ExecuteResultAsync[T](claim, work, effectiveToken, linkedCts, completion),
            CancellationToken.None, TaskCreationOptions.DenyChildAttach)
        let handle = OwnedTaskHandle[T](completion.Task, scheduled)
        let scheduler = spawnScheduler ?? TaskScheduler.Default

        let (reservedToken, reservedCts) = ReserveSpawnSlot(cancellationToken)
        effectiveToken = reservedToken
        linkedCts = reservedCts
        try {
            scheduled.Start(scheduler)
        } catch (Exception) {
            if claim.TryAbandon() {
                ReleaseSpawnSlot(reservedCts)
                rethrow
            }
        }
        return handle
    }

    public func RequestShutdown() {
        let (shouldCancel, _) = LatchShutdownAndCaptureCompletion(false)
        if shouldCancel {
            TriggerCancelAsync()
        }
    }

    public async func ShutdownAsync(timeout TimeSpan? = nil) Task {
        let (shouldCancel, shutdownCompletion) = BeginShutdownWait(timeout)

        if let budget = timeout {
            if budget != Timeout.InfiniteTimeSpan {
                if budget == TimeSpan.Zero {
                    if shouldCancel {
                        TriggerCancelAsync()
                    }
                    if !shutdownCompletion.IsCompleted {
                        throw TimeoutException("OwnedTaskScope shutdown timed out immediately while $ActiveTaskCount task(s) remained active.")
                    }
                    return
                }
                await AwaitShutdownWithBudgetAsync(shouldCancel, shutdownCompletion, budget).ConfigureAwait(false)
                return
            }
        }

        if shouldCancel {
            TriggerCancelAsync()
        }

        if !shutdownCompletion.IsCompleted {
            await shutdownCompletion.ConfigureAwait(false)
        }
    }

    public func ShutdownAsync(timeout TimeSpan, clock TimeProvider) Task {
        ArgumentNullException.ThrowIfNull(clock)
        let (shouldCancel, completion) = BeginShutdownWait(timeout)
        if timeout > TimeSpan.Zero {
            try {
                return completion.WaitAsync(timeout, clock)
            } catch (error Exception) {
                return Task.FromException(error)
            } finally {
                if shouldCancel { TriggerCancelAsync() }
            }
        }
        if shouldCancel { TriggerCancelAsync() }
        return completion.WaitAsync(timeout, clock)
    }

    private func BeginShutdownWait(timeout TimeSpan?) (bool, Task) {
        ThrowIfReentrantShutdown()
        if let budget = timeout {
            if budget < TimeSpan.Zero && budget != Timeout.InfiniteTimeSpan {
                throw ArgumentOutOfRangeException("timeout", "Shutdown timeout must be non-negative or Timeout.InfiniteTimeSpan.")
            }
        }
        return LatchShutdownAndCaptureCompletion(false)
    }

    public async func DisposeAsync() ValueTask {
        ThrowIfReentrantShutdown()
        let (shouldCancel, shutdownCompletion) = LatchShutdownAndCaptureCompletion(true)
        if shouldCancel {
            TriggerCancelAsync()
        }
        if !shutdownCompletion.IsCompleted {
            await shutdownCompletion.ConfigureAwait(false)
        }
        TryDisposeCtsIfIdle()
    }

    public func Dispose() {
        let (shouldCancel, _) = LatchShutdownAndCaptureCompletion(true)
        CompleteDisposalRequest(shouldCancel)
    }

    // Initiates disposal without waiting, even from owned work. The returned
    // signal does not fault; callers must check for reentrancy before awaiting.
    public func RequestDisposal() Task {
        let (shouldCancel, completion) = LatchShutdownAndCaptureCompletion(true)
        CompleteDisposalRequest(shouldCancel)
        return completion
    }

    private func CompleteDisposalRequest(shouldCancel bool) {
        if shouldCancel {
            TriggerCancelAsync()
        }
        TryDisposeCtsIfIdle()
    }

    public func ThrowIfReentrantShutdown() {
        var frame = activeScopes.Value
        while frame != nil {
            // Cancellation callbacks can restore a finished worker's frame
            // and are still part of the scope's own drain.
            if Object.ReferenceEquals(frame.Owner, this) {
                throw InvalidOperationException(
                    "Cannot await ShutdownAsync or DisposeAsync on an OwnedTaskScope from within one of its own tasks; call RequestShutdown() instead."
                )
            }
            frame = frame.Parent
        }
    }

    private func LatchShutdownAndCaptureCompletion(markDisposed bool) (bool, Task) {
        lock gate {
            if markDisposed {
                disposed = true
            }
            shutdownStarted = true

            var shouldCancel = false
            if !cancelTriggered {
                cancelTriggered = true
                if !ctsDisposed {
                    cancelCompletedTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                    shouldCancel = true
                } else {
                    cancelCompleted = true
                }
            }

            let cancelDoneTask = if cancelCompleted {
                Task.CompletedTask
            } else {
                cancelCompletedTcs!!.Task
            }

            var drainTask Task = Task.CompletedTask
            if activeCount > 0 {
                if allDrainedTcs == nil {
                    allDrainedTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                }
                drainTask = allDrainedTcs!!.Task
            }

            let combined = CombineCompletion(cancelDoneTask, drainTask)
            return (shouldCancel, combined)
        }
    }

    private func CombineCompletion(first Task, second Task) Task {
        if first.IsCompleted {
            return second
        }
        if second.IsCompleted {
            return first
        }
        return Task.WhenAll(first, second)
    }

    private func TriggerCancelAsync() {
        let runner = RunCancelAsync()
        lock gate {
            cancelRunnerTask = runner
            if cancelCompleted {
                cancelRunnerTask = nil
            }
        }
    }

    private async func RunCancelAsync() Task {
        var cancelling Task? = nil
        try {
            cancelling = StartCancellation()
            await cancelling.ConfigureAwait(false)
        } catch (ex AggregateException) {
            for inner in ex.Flatten().InnerExceptions {
                RecordFault(inner)
            }
        } catch (ex Exception) {
            RecordFault(ex)
        } finally {
            if domain != nil && cancelling != nil {
                lock cancellationDomains {
                    if cancellationDomains.Remove(cancelling.Id) {
                        let _ = Interlocked.Decrement(ref runningDomainCancellations)
                    }
                }
            }
            var disposeScopeCts = false
            var cancelDone TaskCompletionSource? = nil
            lock gate {
                cancelCompleted = true
                cancelRunnerTask = nil
                cancelDone = cancelCompletedTcs
                if disposed && activeCount == 0 && !ctsDisposed {
                    ctsDisposed = true
                    disposeScopeCts = true
                }
            }
            let _ = cancelDone?.TrySetResult()
            if disposeScopeCts {
                DisposeCancellation()
            }
        }
    }

    private func StartCancellation() Task {
        guard let owner = domain else { return scopeCts.CancelAsync() }
        lock cancellationDomains {
            // CancelAsync runs callbacks on its returned task, even when they
            // restore a different execution context. Publish before a guard can enter.
            let _ = Interlocked.Increment(ref runningDomainCancellations)
            try {
                let runner = CancelWithoutInheritedFrame()
                if runner.IsCompleted {
                    let _ = Interlocked.Decrement(ref runningDomainCancellations)
                } else {
                    cancellationDomains.Add(runner.Id, owner)
                }
                return runner
            } catch (Exception) {
                let _ = Interlocked.Decrement(ref runningDomainCancellations)
                rethrow
            }
        }
    }

    // The runner must not carry the caller's frame: frame changes on the runner
    // mark callback ownership.
    private func CancelWithoutInheritedFrame() Task {
        if ExecutionContext.IsFlowSuppressed() { return scopeCts.CancelAsync() }
        using let _ = ExecutionContext.SuppressFlow()
        return scopeCts.CancelAsync()
    }

    private func ReserveSpawnSlot(callerToken CancellationToken) (CancellationToken, CancellationTokenSource?) {
        lock gate {
            if shutdownStarted || disposed {
                throw ObjectDisposedException("OwnedTaskScope", "Cannot spawn tasks after OwnedTaskScope shutdown has started.")
            }
            var linkedCts CancellationTokenSource? = nil
            var effectiveToken = scopeToken
            if callerToken.CanBeCanceled {
                let child = if callerToken == scopeToken {
                    CancellationTokenSource.CreateLinkedTokenSource(scopeToken)
                } else {
                    CancellationTokenSource.CreateLinkedTokenSource(scopeToken, callerToken)
                }
                linkedCts = child
                effectiveToken = child.Token
            }
            activeCount += 1
            return (effectiveToken, linkedCts)
        }
    }

    private func ReleaseSpawnSlot(linkedCts CancellationTokenSource?) {
        linkedCts?.Dispose()
        var drained TaskCompletionSource? = nil
        var disposeScopeCts = false
        lock gate {
            activeCount -= 1
            if shutdownStarted && activeCount == 0 {
                drained = allDrainedTcs
            }
            if disposed && activeCount == 0 && cancelCompleted && !ctsDisposed {
                ctsDisposed = true
                disposeScopeCts = true
            }
        }
        let _ = drained?.TrySetResult()
        if disposeScopeCts {
            DisposeCancellation()
        }
    }

    private async func ExecuteVoidAsync(
        claim SpawnClaim,
        work Func[CancellationToken, Task],
        token CancellationToken,
        linkedCts CancellationTokenSource?,
        completion TaskCompletionSource
    ) Task {
        var claimed = false
        var previous ScopeFrame? = nil
        var frame ScopeFrame? = nil
        var initialized = false
        try {
            if !claim.TryRun() {
                return
            }
            claimed = true
            previous = activeScopes.Value
            beforeFrameInstall?.Invoke()
            frame = ScopeFrame(this, previous)
            activeScopes.Value = frame
            initialized = true
            using let reset = LockOwnerScope.ResetForIndependentWork()
            let task = work(token)
            if task == nil {
                throw InvalidOperationException("Spawned work delegate returned a null Task.")
            }
            await task.ConfigureAwait(false)
            beforeCompletionPublication?.Invoke()
            frame.Deactivate()
            let _ = completion.TrySetResult()
        } catch (ex Exception) {
            frame?.Deactivate()
            if initialized && ex is OperationCanceledException && token.IsCancellationRequested {
                let _ = completion.TrySetCanceled(token)
            } else {
                try {
                    RecordFault(ex)
                } finally {
                    let _ = completion.TrySetException(ex)
                    let _ = completion.Task.Exception
                }
            }
        } finally {
            if claimed {
                try {
                    if frame != nil {
                        activeScopes.Value = previous
                    }
                } finally {
                    ReleaseSpawnSlot(linkedCts)
                }
            }
        }
    }

    private async func ExecuteResultAsync[T](
        claim SpawnClaim,
        work Func[CancellationToken, Task[T]],
        token CancellationToken,
        linkedCts CancellationTokenSource?,
        completion TaskCompletionSource[T]
    ) Task {
        var claimed = false
        var previous ScopeFrame? = nil
        var frame ScopeFrame? = nil
        var initialized = false
        try {
            if !claim.TryRun() {
                return
            }
            claimed = true
            previous = activeScopes.Value
            beforeFrameInstall?.Invoke()
            frame = ScopeFrame(this, previous)
            activeScopes.Value = frame
            initialized = true
            using let reset = LockOwnerScope.ResetForIndependentWork()
            let task = work(token)
            if task == nil {
                throw InvalidOperationException("Spawned work delegate returned a null Task.")
            }
            let value = await task.ConfigureAwait(false)
            frame.Deactivate()
            let _ = completion.TrySetResult(value)
        } catch (ex Exception) {
            frame?.Deactivate()
            if initialized && ex is OperationCanceledException && token.IsCancellationRequested {
                let _ = completion.TrySetCanceled(token)
            } else {
                try {
                    RecordFault(ex)
                } finally {
                    let _ = completion.TrySetException(ex)
                    let _ = completion.Task.Exception
                }
            }
        } finally {
            if claimed {
                try {
                    if frame != nil {
                        activeScopes.Value = previous
                    }
                } finally {
                    ReleaseSpawnSlot(linkedCts)
                }
            }
        }
    }

    private func TryDisposeCtsIfIdle() {
        var disposeScopeCts = false
        lock gate {
            if disposed && activeCount == 0 && cancelCompleted && !ctsDisposed {
                ctsDisposed = true
                disposeScopeCts = true
            }
        }
        if disposeScopeCts {
            DisposeCancellation()
        }
    }

    private func RecordFault(exception Exception) {
        lock gate {
            totalFaultCount += 1L
            if maxRetainedFaults == 0 {
                droppedFaultCount += 1L
                return
            }
            if faults.Count >= maxRetainedFaults {
                let _ = faults.Dequeue()
                droppedFaultCount += 1L
            }
            faults.Enqueue(exception)
        }
    }

    private async func AwaitShutdownWithBudgetAsync(
        shouldCancel bool,
        shutdownCompletion Task,
        budget TimeSpan
    ) Task {
        if !shouldCancel && shutdownCompletion.IsCompleted {
            return
        }

        var decision int32 = 0 // 0: pending, 1: timeout claimed, 2: shutdown observed
        let timeoutTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let timer = ArmShutdownTimer(
            (_) -> {
                if !shutdownCompletion.IsCompleted && Interlocked.CompareExchange(ref decision, 1, 0) == 0 {
                    try {
                        beforeTimeoutPublication?.Invoke()
                    } finally {
                        let _ = timeoutTcs.TrySetResult()
                    }
                }
            },
            budget,
            shouldCancel
        )

        let timeoutTask = timeoutTcs.Task
        let completed = await Task.WhenAny(shutdownCompletion, timeoutTask).ConfigureAwait(false)
        await completed.ConfigureAwait(false)
        if Interlocked.CompareExchange(ref decision, 2, 0) == 1 {
            if !timeoutTask.IsCompleted {
                onBudgetDecisionContended?.Invoke()
                await timeoutTask.ConfigureAwait(false)
            }
            throw TimeoutException("OwnedTaskScope shutdown timed out after $budget while $ActiveTaskCount task(s) remained active.")
        }
    }

    private func ArmShutdownTimer(callback TimerCallback, budget TimeSpan, shouldCancel bool) ITimer {
        try {
            return timeProvider.CreateTimer(callback, nil, budget, Timeout.InfiniteTimeSpan)
        } finally {
            // Once latched, cancellation owns the drain even if the clock rejects the timer.
            if shouldCancel {
                TriggerCancelAsync()
            }
        }
    }

    private func RegisterParent(parentToken CancellationToken) CancellationTokenRegistration {
        return parentToken.UnsafeRegister((_) -> RequestShutdown(), nil)
    }

    private func DisposeCancellation() {
        let _ = parentRegistration.Unregister()
        scopeCts.Dispose()
    }
}
