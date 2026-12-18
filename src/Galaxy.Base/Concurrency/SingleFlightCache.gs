package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

// P8 single-flight execution with ready-result cache.
// - Concurrent callers for the same key share one invocation and observe its result or fault.
// - Faults are shared by concurrent callers of that flight and not cached, allowing later retries.
// - Once an invocation succeeds, later callers are served from the ready-result cache.
// - Caller cancellation is armed BEFORE starting synchronous factory execution so cancelling
//   the sole caller during factory startup cancels the shared invocation token immediately.
public class SingleFlightCache[TKey, TValue] {
    private class Flight {
        internal let Key TKey
        internal let Hash int32
        internal let Completion TaskCompletionSource[TValue] =
            TaskCompletionSource[TValue](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let SharedCts CancellationTokenSource = CancellationTokenSource()
        internal var WaiterCount int32 = 1
        internal var FlightDone bool = false
        internal var CancelStarted bool = false
        internal var CancelDone bool = true
        internal var CtsDisposed bool = false
        internal var Runner Task? = nil
        internal var CancelTask Task? = nil

        internal init(key TKey, hash int32) {
            Key = key
            Hash = hash
        }
    }

    private class WaiterState {
        internal var Released int32 = 0
    }

    private let gate object = Object()
    private let comparer IEqualityComparer[TKey]
    private let ready Dictionary[TKey, TValue]
    // Completion and cancellation remove a flight by identity, even if its key comparer throws.
    private let inFlight Dictionary[int32, List[Flight]] = Dictionary[int32, List[Flight]]()

    public init() {
        comparer = EqualityComparer[TKey].Default
        ready = Dictionary[TKey, TValue](comparer)
    }

    public init(comparer IEqualityComparer[TKey]?) {
        this.comparer = comparer ?? EqualityComparer[TKey].Default
        ready = Dictionary[TKey, TValue](this.comparer)
    }

    public prop CachedCount int32 {
        get {
            lock gate {
                return ready.Count
            }
        }
    }

    public func TryGetCached(key TKey, out value TValue) bool {
        lock gate {
            return ready.TryGetValue(key, out value)
        }
    }

    public func Invalidate(key TKey) bool {
        lock gate {
            return ready.Remove(key)
        }
    }

    public func GetOrRunAsync(key TKey, factory Func[Task[TValue]]) Task[TValue] ->
        GetOrRunAsync(key, factory, CancellationToken.None)

    public func GetOrRunAsync(
        key TKey,
        factory Func[Task[TValue]],
        cancellationToken CancellationToken
    ) Task[TValue] {
        ArgumentNullException.ThrowIfNull(factory, "factory")
        return GetOrRunAsync(key, (_ CancellationToken) -> factory(), cancellationToken)
    }

    public func GetOrRunAsync(key TKey, factory Func[CancellationToken, Task[TValue]]) Task[TValue] ->
        GetOrRunAsync(key, factory, CancellationToken.None)

    public func GetOrRunAsync(
        key TKey,
        factory Func[CancellationToken, Task[TValue]],
        cancellationToken CancellationToken
    ) Task[TValue] {
        ArgumentNullException.ThrowIfNull(factory, "factory")
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[TValue](cancellationToken)
        }

        var entry Flight
        var isOwner = false

        lock gate {
            if ready.TryGetValue(key, out let cached) {
                return Task.FromResult(cached)
            }
            let hash = comparer.GetHashCode(key)
            if let existing = FindFlightLocked(key, hash) {
                existing.WaiterCount += 1
                entry = existing
            } else {
                let created = Flight(key, hash)
                if !inFlight.TryGetValue(hash, out var bucket) {
                    bucket = List[Flight]()
                    inFlight.Add(hash, bucket)
                }
                bucket.Add(created)
                entry = created
                isOwner = true
            }
        }

        // Register caller cancellation BEFORE invoking the factory so cancelling the sole
        // caller during synchronous factory startup cancels the shared token immediately.
        let waiterState = WaiterState()
        var cancelReg = default(CancellationTokenRegistration)
        if cancellationToken.CanBeCanceled {
            let capturedEntry = entry
            cancelReg = cancellationToken.Register(() -> {
                if Interlocked.Exchange(ref waiterState.Released, 1) == 0 {
                    ReleaseWaiterOnCancel(capturedEntry)
                }
            })
        }

        if isOwner {
            entry.Runner = RunFlightAsync(entry, factory)
            ObserveRunner(entry)
        }

        return AwaitFlightAsync(entry, waiterState, cancelReg, cancellationToken)
    }

    private func FindFlightLocked(key TKey, hash int32) Flight? {
        if inFlight.TryGetValue(hash, out let bucket) {
            for entry in bucket {
                if comparer.Equals(entry.Key, key) {
                    return entry
                }
            }
        }
        return nil
    }

    private func RemoveFlightLocked(entry Flight) bool {
        if inFlight.TryGetValue(entry.Hash, out let bucket) && bucket.Remove(entry) {
            if bucket.Count == 0 {
                let _ = inFlight.Remove(entry.Hash)
            }
            return true
        }
        return false
    }

    private func ObserveRunner(entry Flight) {
        let runner = entry.Runner!!
        runner.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            if let fault = runner.Exception {
                let _ = entry.Completion.TrySetException(fault)
                let _ = entry.Completion.Task.Exception
            }
        })
    }

    private async func RunFlightAsync(
        entry Flight,
        factory Func[CancellationToken, Task[TValue]]
    ) Task {
        let token = entry.SharedCts.Token
        var succeeded = false
        var result TValue = default(TValue)
        var fault Exception? = nil
        var canceledBySharedToken = false

        try {
            let workTask = factory(token)
            if workTask == nil {
                throw InvalidOperationException("Single-flight factory returned a null Task.")
            }
            result = await workTask.ConfigureAwait(false)
            succeeded = true
        } catch (ex OperationCanceledException) {
            if token.IsCancellationRequested {
                canceledBySharedToken = true
            } else {
                fault = ex
            }
        } catch (ex Exception) {
            fault = ex
        }

        var disposeCts = false
        try {
            lock gate {
                try {
                    if RemoveFlightLocked(entry) && succeeded && !entry.CancelStarted {
                        ready[entry.Key] = result
                    }
                } finally {
                    entry.FlightDone = true
                    if entry.CancelDone && !entry.CtsDisposed {
                        entry.CtsDisposed = true
                        disposeCts = true
                    }
                }
            }
        } catch (ex Exception) {
            succeeded = false
            fault = ex
        }

        // Complete the shared TaskCompletionSource strictly outside the internal lock.
        try {
            if succeeded {
                let _ = entry.Completion.TrySetResult(result)
            } else if canceledBySharedToken {
                let _ = entry.Completion.TrySetCanceled(token)
            } else if let ex = fault {
                let _ = entry.Completion.TrySetException(ex)
                let _ = entry.Completion.Task.Exception
            }
        } finally {
            if disposeCts {
                entry.SharedCts.Dispose()
            }
        }
    }

    private async func AwaitFlightAsync(
        entry Flight,
        waiterState WaiterState,
        cancelReg CancellationTokenRegistration,
        cancellationToken CancellationToken
    ) Task[TValue] {
        var completedNormally = false
        try {
            if Volatile.Read(in waiterState.Released) != 0 {
                throw OperationCanceledException(cancellationToken)
            }
            let value = await entry.Completion.Task.WaitAsync(cancellationToken).ConfigureAwait(false)
            completedNormally = true
            return value
        } finally {
            cancelReg.Dispose()
            if !completedNormally && Interlocked.Exchange(ref waiterState.Released, 1) == 0 {
                ReleaseWaiterOnCancel(entry)
            }
        }
    }

    private func ReleaseWaiterOnCancel(entry Flight) {
        var shouldCancel = false
        lock gate {
            if entry.WaiterCount > 0 {
                entry.WaiterCount -= 1
            }
            if entry.WaiterCount == 0 && !entry.FlightDone && !entry.CancelStarted {
                entry.CancelStarted = true
                entry.CancelDone = false
                let _ = RemoveFlightLocked(entry)
                shouldCancel = true
            }
        }

        if shouldCancel {
            entry.CancelTask = CancelFlightAsync(entry)
        }
    }

    private async func CancelFlightAsync(entry Flight) Task {
        try {
            await entry.SharedCts.CancelAsync().ConfigureAwait(false)
        } catch (Exception) {
        } finally {
            var disposeCts = false
            lock gate {
                entry.CancelDone = true
                if entry.FlightDone && !entry.CtsDisposed {
                    entry.CtsDisposed = true
                    disposeCts = true
                }
            }
            if disposeCts {
                entry.SharedCts.Dispose()
            }
        }
    }
}
