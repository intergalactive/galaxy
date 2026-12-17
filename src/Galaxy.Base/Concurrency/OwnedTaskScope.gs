package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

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

        internal init(owner OwnedTaskScope, parent ScopeFrame?) {
            Owner = owner
            Parent = parent
        }
    }

    shared {
        private let activeScopes AsyncLocal[ScopeFrame?] = AsyncLocal[ScopeFrame?]()
    }

    private let timeProvider TimeProvider
    private let scopeCts CancellationTokenSource
    private let scopeToken CancellationToken
    private let maxRetainedFaults int32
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

    public init() {
        timeProvider = TimeProvider.System
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
    }

    public init(timeProvider TimeProvider) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
    }

    public init(parentToken CancellationToken) {
        timeProvider = TimeProvider.System
        scopeCts = CreateScopeCts(parentToken)
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
    }

    public init(timeProvider TimeProvider, parentToken CancellationToken) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
        scopeCts = CreateScopeCts(parentToken)
        scopeToken = scopeCts.Token
        maxRetainedFaults = DefaultMaxRetainedFaults
    }

    public init(timeProvider TimeProvider, parentToken CancellationToken, maxRetainedFaults int32) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        if maxRetainedFaults < 0 {
            throw ArgumentOutOfRangeException("maxRetainedFaults", "Maximum retained faults must be non-negative.")
        }
        this.timeProvider = timeProvider
        scopeCts = CreateScopeCts(parentToken)
        scopeToken = scopeCts.Token
        this.maxRetainedFaults = maxRetainedFaults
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

    public func Spawn(work Func[CancellationToken, Task], cancellationToken CancellationToken) OwnedTaskHandle {
        ArgumentNullException.ThrowIfNull(work, "work")
        let (effectiveToken, linkedCts) = ReserveSpawnSlot(cancellationToken)
        let completion = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        try {
            let runner = Task.Run(() -> ExecuteVoidAsync(work, effectiveToken, linkedCts, completion))
            return OwnedTaskHandle(completion.Task, runner)
        } catch (Exception) {
            ReleaseSpawnSlot(linkedCts)
            rethrow
        }
    }

    public func Spawn[T](work Func[CancellationToken, Task[T]]) OwnedTaskHandle[T] {
        return Spawn[T](work, CancellationToken.None)
    }

    public func Spawn[T](work Func[CancellationToken, Task[T]], cancellationToken CancellationToken) OwnedTaskHandle[T] {
        ArgumentNullException.ThrowIfNull(work, "work")
        let (effectiveToken, linkedCts) = ReserveSpawnSlot(cancellationToken)
        let completion = TaskCompletionSource[T](TaskCreationOptions.RunContinuationsAsynchronously)
        try {
            let runner = Task.Run(() -> ExecuteResultAsync[T](work, effectiveToken, linkedCts, completion))
            return OwnedTaskHandle[T](completion.Task, runner)
        } catch (Exception) {
            ReleaseSpawnSlot(linkedCts)
            rethrow
        }
    }

    public func RequestShutdown() {
        let (shouldCancel, _) = LatchShutdownAndCaptureCompletion(false)
        if shouldCancel {
            TriggerCancelAsync()
        }
    }

    public async func ShutdownAsync(timeout TimeSpan? = nil) Task {
        ThrowIfReentrantShutdown()
        if let budget = timeout {
            if budget < TimeSpan.Zero && budget != Timeout.InfiniteTimeSpan {
                throw ArgumentOutOfRangeException("timeout", "Shutdown timeout must be non-negative or Timeout.InfiniteTimeSpan.")
            }
        }

        let (shouldCancel, shutdownCompletion) = LatchShutdownAndCaptureCompletion(false)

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
        if shouldCancel {
            TriggerCancelAsync()
        }
        TryDisposeCtsIfIdle()
    }

    private func ThrowIfReentrantShutdown() {
        var frame = activeScopes.Value
        while frame != nil {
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
            if !cancelCompleted {
                cancelRunnerTask = runner
            }
        }
    }

    private async func RunCancelAsync() Task {
        try {
            await scopeCts.CancelAsync().ConfigureAwait(false)
        } catch (ex AggregateException) {
            for inner in ex.Flatten().InnerExceptions {
                RecordFault(inner)
            }
        } catch (ex Exception) {
            RecordFault(ex)
        } finally {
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
                scopeCts.Dispose()
            }
        }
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
            scopeCts.Dispose()
        }
    }

    private async func ExecuteVoidAsync(
        work Func[CancellationToken, Task],
        token CancellationToken,
        linkedCts CancellationTokenSource?,
        completion TaskCompletionSource
    ) Task {
        let previous = activeScopes.Value
        activeScopes.Value = ScopeFrame(this, previous)
        try {
            let task = work(token)
            if task == nil {
                throw InvalidOperationException("Spawned work delegate returned a null Task.")
            }
            await task.ConfigureAwait(false)
            let _ = completion.TrySetResult()
        } catch (ex OperationCanceledException) {
            if token.IsCancellationRequested {
                let _ = completion.TrySetCanceled(token)
            } else {
                RecordFault(ex)
                let _ = completion.TrySetException(ex)
                let _ = completion.Task.Exception
            }
        } catch (ex Exception) {
            RecordFault(ex)
            let _ = completion.TrySetException(ex)
            let _ = completion.Task.Exception
        } finally {
            activeScopes.Value = previous
            ReleaseSpawnSlot(linkedCts)
        }
    }

    private async func ExecuteResultAsync[T](
        work Func[CancellationToken, Task[T]],
        token CancellationToken,
        linkedCts CancellationTokenSource?,
        completion TaskCompletionSource[T]
    ) Task {
        let previous = activeScopes.Value
        activeScopes.Value = ScopeFrame(this, previous)
        try {
            let task = work(token)
            if task == nil {
                throw InvalidOperationException("Spawned work delegate returned a null Task.")
            }
            let value = await task.ConfigureAwait(false)
            let _ = completion.TrySetResult(value)
        } catch (ex OperationCanceledException) {
            if token.IsCancellationRequested {
                let _ = completion.TrySetCanceled(token)
            } else {
                RecordFault(ex)
                let _ = completion.TrySetException(ex)
                let _ = completion.Task.Exception
            }
        } catch (ex Exception) {
            RecordFault(ex)
            let _ = completion.TrySetException(ex)
            let _ = completion.Task.Exception
        } finally {
            activeScopes.Value = previous
            ReleaseSpawnSlot(linkedCts)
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
            scopeCts.Dispose()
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

        var timedOut int32 = 0
        let timeoutTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let timer = timeProvider.CreateTimer(
            (_) -> {
                if !shutdownCompletion.IsCompleted {
                    let _ = Interlocked.CompareExchange(ref timedOut, 1, 0)
                    let _ = timeoutTcs.TrySetResult()
                }
            },
            nil,
            budget,
            Timeout.InfiniteTimeSpan
        )

        if shouldCancel {
            TriggerCancelAsync()
        }

        let completed = await Task.WhenAny(shutdownCompletion, timeoutTcs.Task).ConfigureAwait(false)
        if Volatile.Read(in timedOut) != 0 || Object.ReferenceEquals(completed, timeoutTcs.Task) {
            throw TimeoutException("OwnedTaskScope shutdown timed out after $budget while $ActiveTaskCount task(s) remained active.")
        }
        await shutdownCompletion.ConfigureAwait(false)
    }

    private func CreateScopeCts(parentToken CancellationToken) CancellationTokenSource {
        if parentToken.CanBeCanceled {
            return CancellationTokenSource.CreateLinkedTokenSource(parentToken)
        }
        return CancellationTokenSource()
    }
}
