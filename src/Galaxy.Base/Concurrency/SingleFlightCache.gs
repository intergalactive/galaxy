package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

// P8 single-flight execution with ready-result cache.
// - Concurrent callers for the same key share one invocation and observe its result or fault.
// - Faults are shared by concurrent callers of that flight and not cached, allowing later retries.
// - Once an invocation succeeds, later callers are served from the ready-result cache.
// - Cancelling one caller does not cancel the shared flight while other waiters remain.
public class SingleFlightCache[TKey, TValue] {
    private class Flight {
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
    }

    private let gate object = Object()
    private let ready Dictionary[TKey, TValue]
    private let inFlight Dictionary[TKey, Flight]

    public init() {
        ready = Dictionary[TKey, TValue]()
        inFlight = Dictionary[TKey, Flight]()
    }

    public init(comparer IEqualityComparer[TKey]?) {
        ready = Dictionary[TKey, TValue](comparer)
        inFlight = Dictionary[TKey, Flight](comparer)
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
            if inFlight.TryGetValue(key, out let existing) {
                existing.WaiterCount += 1
                entry = existing
            } else {
                let created = Flight()
                inFlight[key] = created
                entry = created
                isOwner = true
            }
        }

        if isOwner {
            let runner = RunFlightAsync(key, entry, factory)
            lock gate {
                if !entry.FlightDone {
                    entry.Runner = runner
                }
            }
        }

        return AwaitFlightAsync(key, entry, cancellationToken)
    }

    private async func RunFlightAsync(
        key TKey,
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
        lock gate {
            entry.FlightDone = true
            entry.Runner = nil
            if inFlight.TryGetValue(key, out let current) && Object.ReferenceEquals(current, entry) {
                let _ = inFlight.Remove(key)
                if succeeded && !entry.CancelStarted {
                    ready[key] = result
                }
            }
            if entry.CancelDone && !entry.CtsDisposed {
                entry.CtsDisposed = true
                disposeCts = true
            }
        }

        // Complete the shared TaskCompletionSource strictly outside the internal lock.
        if succeeded {
            let _ = entry.Completion.TrySetResult(result)
        } else if canceledBySharedToken {
            let _ = entry.Completion.TrySetCanceled(token)
        } else if let ex = fault {
            let _ = entry.Completion.TrySetException(ex)
            let _ = entry.Completion.Task.Exception
        }

        if disposeCts {
            entry.SharedCts.Dispose()
        }
    }

    private async func AwaitFlightAsync(
        key TKey,
        entry Flight,
        cancellationToken CancellationToken
    ) Task[TValue] {
        var completedNormally = false
        try {
            let value = await entry.Completion.Task.WaitAsync(cancellationToken).ConfigureAwait(false)
            completedNormally = true
            return value
        } finally {
            if !completedNormally {
                ReleaseWaiterOnCancel(key, entry)
            }
        }
    }

    private func ReleaseWaiterOnCancel(key TKey, entry Flight) {
        var shouldCancel = false
        lock gate {
            if entry.WaiterCount > 0 {
                entry.WaiterCount -= 1
            }
            if entry.WaiterCount == 0 && !entry.FlightDone && !entry.CancelStarted {
                entry.CancelStarted = true
                entry.CancelDone = false
                if inFlight.TryGetValue(key, out let current) && Object.ReferenceEquals(current, entry) {
                    let _ = inFlight.Remove(key)
                }
                shouldCancel = true
            }
        }

        if shouldCancel {
            let cancelRunner = CancelFlightAsync(entry)
            lock gate {
                if !entry.CancelDone {
                    entry.CancelTask = cancelRunner
                }
            }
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
                entry.CancelTask = nil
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
