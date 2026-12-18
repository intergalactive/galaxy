package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading
import System.Threading.Tasks

// P8 single-flight execution with ready-result cache.
// - Concurrent callers for the same key share one invocation and observe its result or fault.
// - Faults are shared by concurrent callers of that flight and not cached, allowing later retries.
// - Once an invocation succeeds, later callers are served from the ready-result cache.
// - Caller cancellation is armed BEFORE starting synchronous factory execution so cancelling
//   the sole caller during factory startup cancels the shared invocation token immediately.
public class SingleFlightCache[TKey, TValue] {
    private struct CacheKey {
        internal let Value TKey

        internal init(value TKey) {
            ArgumentNullException.ThrowIfNull(value, "key")
            Value = value
        }
    }

    private class CacheKeyComparer(comparer IEqualityComparer[TKey]) : IEqualityComparer[CacheKey] {
        public func Equals(left CacheKey, right CacheKey) bool -> comparer.Equals(left.Value, right.Value)
        public func GetHashCode(key CacheKey) int32 -> comparer.GetHashCode(key.Value)
    }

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
    private var ready ImmutableDictionary[CacheKey, TValue]
    // Completion and cancellation remove a flight by identity, even if its key comparer throws.
    private let inFlight Dictionary[int32, List[Flight]] = Dictionary[int32, List[Flight]]()
    private var flightVersion int64 = 0L

    public init() {
        comparer = EqualityComparer[TKey].Default
        ready = ImmutableDictionary[CacheKey, TValue].Empty.WithComparers(CacheKeyComparer(comparer))
    }

    public init(comparer IEqualityComparer[TKey]?) {
        this.comparer = comparer ?? EqualityComparer[TKey].Default
        ready = ImmutableDictionary[CacheKey, TValue].Empty.WithComparers(CacheKeyComparer(this.comparer))
    }

    public prop CachedCount int32 -> Volatile.Read(in ready).Count

    public func TryGetCached(key TKey, out value TValue) bool ->
        Volatile.Read(in ready).TryGetValue(CacheKey(key), out value)

    public func Invalidate(key TKey) bool {
        let cacheKey = CacheKey(key)
        for {
            let snapshot = Volatile.Read(in ready)
            let updated = snapshot.Remove(cacheKey)
            if Object.ReferenceEquals(snapshot, updated) {
                return false
            }
            lock gate {
                if Object.ReferenceEquals(ready, snapshot) {
                    Volatile.Write(ref ready, updated)
                    return true
                }
            }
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

        let cacheKey = CacheKey(key)
        var entry Flight
        var isOwner = false

        var keyHash int32? = nil
        for {
            let snapshot = Volatile.Read(in ready)
            if snapshot.TryGetValue(cacheKey, out let cached) {
                return Task.FromResult(cached)
            }
            let hash = keyHash ?? comparer.GetHashCode(key)
            keyHash = hash
            var version int64
            var candidates []Flight
            lock gate {
                if !Object.ReferenceEquals(ready, snapshot) {
                    continue
                }
                version = flightVersion
                candidates = if inFlight.TryGetValue(hash, out let bucket) { bucket.ToArray() } else { Array.Empty[Flight]() }
            }
            let existing = FindFlight(key, candidates)
            lock gate {
                // Comparers are user code; commit the lookup only if neither
                // the ready index nor the flight set changed during comparison.
                if flightVersion != version || !Object.ReferenceEquals(ready, snapshot) {
                    continue
                }
                if existing != nil {
                    existing.WaiterCount += 1
                    entry = existing
                } else {
                    let created = Flight(key, hash)
                    if !inFlight.TryGetValue(hash, out var bucket) {
                        bucket = List[Flight]()
                        inFlight.Add(hash, bucket)
                    }
                    bucket.Add(created)
                    flightVersion += 1L
                    entry = created
                    isOwner = true
                }
                break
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

    private func FindFlight(key TKey, candidates []Flight) Flight? {
        for entry in candidates {
            if comparer.Equals(entry.Key, key) {
                return entry
            }
        }
        return nil
    }

    private func RemoveFlightLocked(entry Flight) bool {
        if inFlight.TryGetValue(entry.Hash, out let bucket) && bucket.Remove(entry) {
            flightVersion += 1L
            if bucket.Count == 0 {
                let _ = inFlight.Remove(entry.Hash)
            }
            return true
        }
        return false
    }

    private func FinishFlight(entry Flight, succeeded bool, result TValue) bool {
        for {
            let snapshot = Volatile.Read(in ready)
            var publish = false
            lock gate {
                publish = succeeded && !entry.CancelStarted
            }
            let updated = if publish { snapshot.SetItem(CacheKey(entry.Key), result) } else { snapshot }
            lock gate {
                if publish && !entry.CancelStarted && !Object.ReferenceEquals(snapshot, ready) {
                    continue
                }
                if RemoveFlightLocked(entry) && publish && !entry.CancelStarted {
                    Volatile.Write(ref ready, updated)
                }
                entry.FlightDone = true
                if entry.CancelDone && !entry.CtsDisposed {
                    entry.CtsDisposed = true
                    return true
                }
                return false
            }
        }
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
            disposeCts = FinishFlight(entry, succeeded, result)
        } catch (ex Exception) {
            succeeded = false
            fault = ex
            disposeCts = FinishFlight(entry, false, result)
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
