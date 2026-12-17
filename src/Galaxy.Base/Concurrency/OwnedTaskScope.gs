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
// - Once ShutdownAsync, DisposeAsync, or Dispose starts, all subsequent Spawn calls throw
//   ObjectDisposedException.
// - ShutdownAsync / DisposeAsync cancels the scope token and awaits all owned tasks before
//   returning (or throws TimeoutException if a finite timeout expires via the injected TimeProvider).
// - Synchronous Dispose latches shutdown, signals cancellation, rejects new spawns, and defers
//   CancellationTokenSource disposal until active tasks exit without blocking the caller.
// - Unhandled task faults are recorded in GetFaults() and pre-observed so unawaited handles
//   never trigger TaskScheduler.UnobservedTaskException.
public class OwnedTaskScope : IAsyncDisposable, IDisposable {
    private let timeProvider TimeProvider
    private let scopeCts CancellationTokenSource
    private let scopeToken CancellationToken
    private let gate object = Object()
    private let faults List[Exception] = List[Exception]()
    private var shutdownStarted bool = false
    private var disposed bool = false
    private var cancelInProgress bool = false
    private var ctsDisposed bool = false
    private var activeCount int32 = 0
    private var allDrainedTcs TaskCompletionSource? = nil
    private var cancelCompletedTcs TaskCompletionSource? = nil

    public init() {
        timeProvider = TimeProvider.System
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
    }

    public init(timeProvider TimeProvider) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
        scopeCts = CancellationTokenSource()
        scopeToken = scopeCts.Token
    }

    public init(parentToken CancellationToken) {
        timeProvider = TimeProvider.System
        scopeCts = CreateScopeCts(parentToken)
        scopeToken = scopeCts.Token
    }

    public init(timeProvider TimeProvider, parentToken CancellationToken) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
        scopeCts = CreateScopeCts(parentToken)
        scopeToken = scopeCts.Token
    }

    public prop Token CancellationToken -> scopeToken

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

    public func GetFaults() IReadOnlyList[Exception] {
        lock gate {
            return Array.AsReadOnly(faults.ToArray())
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

    public async func ShutdownAsync(timeout TimeSpan? = nil) Task {
        if let budget = timeout {
            if budget < TimeSpan.Zero && budget != Timeout.InfiniteTimeSpan {
                throw ArgumentOutOfRangeException("timeout", "Shutdown timeout must be non-negative or Timeout.InfiniteTimeSpan.")
            }
        }

        var drainTask Task = Task.CompletedTask
        var cancelWaitTask Task = Task.CompletedTask
        var shouldCancel = false
        lock gate {
            if !shutdownStarted {
                shutdownStarted = true
                if !ctsDisposed {
                    cancelInProgress = true
                    cancelCompletedTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                    shouldCancel = true
                }
            } else if cancelInProgress {
                if let pendingCancel = cancelCompletedTcs {
                    cancelWaitTask = pendingCancel.Task
                }
            }
            if activeCount > 0 {
                if allDrainedTcs == nil {
                    allDrainedTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                }
                drainTask = allDrainedTcs!!.Task
            }
        }

        if shouldCancel {
            CancelScopeAfterMarking()
        } else if !cancelWaitTask.IsCompleted {
            await cancelWaitTask.ConfigureAwait(false)
        }

        if drainTask.IsCompleted {
            return
        }

        if let budget = timeout {
            if budget != Timeout.InfiniteTimeSpan {
                if budget == TimeSpan.Zero {
                    throw TimeoutException("OwnedTaskScope shutdown timed out immediately while $ActiveTaskCount task(s) remained active.")
                }
                await AwaitDrainWithTimeoutAsync(drainTask, budget).ConfigureAwait(false)
                return
            }
        }

        await drainTask.ConfigureAwait(false)
    }

    public async func DisposeAsync() ValueTask {
        lock gate {
            disposed = true
        }
        await ShutdownAsync(nil).ConfigureAwait(false)
        TryDisposeCtsIfIdle()
    }

    public func Dispose() {
        var shouldCancel = false
        lock gate {
            disposed = true
            if !shutdownStarted {
                shutdownStarted = true
                if !ctsDisposed {
                    cancelInProgress = true
                    cancelCompletedTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                    shouldCancel = true
                }
            }
        }
        if shouldCancel {
            CancelScopeAfterMarking()
        }
        TryDisposeCtsIfIdle()
    }

    private func ReserveSpawnSlot(callerToken CancellationToken) (CancellationToken, CancellationTokenSource?) {
        lock gate {
            if shutdownStarted || disposed {
                throw ObjectDisposedException("OwnedTaskScope", "Cannot spawn tasks after OwnedTaskScope shutdown has started.")
            }
            var linkedCts CancellationTokenSource? = nil
            var effectiveToken = scopeToken
            if callerToken.CanBeCanceled {
                linkedCts = CancellationTokenSource.CreateLinkedTokenSource(scopeToken, callerToken)
                effectiveToken = linkedCts.Token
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
            if disposed && activeCount == 0 && !cancelInProgress && !ctsDisposed {
                ctsDisposed = true
                disposeScopeCts = true
            }
        }
        drained?.TrySetResult()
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
            ReleaseSpawnSlot(linkedCts)
        }
    }

    private async func ExecuteResultAsync[T](
        work Func[CancellationToken, Task[T]],
        token CancellationToken,
        linkedCts CancellationTokenSource?,
        completion TaskCompletionSource[T]
    ) Task {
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
            ReleaseSpawnSlot(linkedCts)
        }
    }

    private func CancelScopeAfterMarking() {
        try {
            scopeCts.Cancel()
        } catch (ex AggregateException) {
            for inner in ex.Flatten().InnerExceptions {
                RecordFault(inner)
            }
        } finally {
            var disposeScopeCts = false
            var cancelDone TaskCompletionSource? = nil
            lock gate {
                cancelInProgress = false
                cancelDone = cancelCompletedTcs
                cancelCompletedTcs = nil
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

    private func TryDisposeCtsIfIdle() {
        var disposeScopeCts = false
        lock gate {
            if disposed && activeCount == 0 && !cancelInProgress && !ctsDisposed {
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
            faults.Add(exception)
        }
    }

    private async func AwaitDrainWithTimeoutAsync(drainTask Task, budget TimeSpan) Task {
        let timeoutTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let timer = timeProvider.CreateTimer(
            (state) -> {
                if state is TaskCompletionSource tcs {
                    let _ = tcs.TrySetResult()
                }
            },
            timeoutTcs,
            budget,
            Timeout.InfiniteTimeSpan
        )
        let completed = await Task.WhenAny(drainTask, timeoutTcs.Task).ConfigureAwait(false)
        if !Object.ReferenceEquals(completed, drainTask) && !drainTask.IsCompleted {
            throw TimeoutException("OwnedTaskScope shutdown timed out after $budget while $ActiveTaskCount task(s) remained active.")
        }
        await drainTask.ConfigureAwait(false)
    }

    private func CreateScopeCts(parentToken CancellationToken) CancellationTokenSource {
        if parentToken.CanBeCanceled {
            return CancellationTokenSource.CreateLinkedTokenSource(parentToken)
        }
        return CancellationTokenSource()
    }
}
