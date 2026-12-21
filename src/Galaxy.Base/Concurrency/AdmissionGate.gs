package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

// The lease holds bookkeeping only, never a session payload or a registry lock.
public class AdmissionLease : IDisposable, IAsyncDisposable {
    private let owner AdmissionGate
    private var released int32 = 0
    internal var SnapshotCompletion TaskCompletionSource? = nil // Guarded by the owner's gate.

    internal init(owner AdmissionGate) {
        this.owner = owner
    }

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            owner.Release(this)
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

public class AdmissionGate {
    private enum Phase { Admitting, Retiring }

    private let gate object = Object()
    private var phase Phase = Phase.Admitting
    private var count int64 = 0L
    private var drained TaskCompletionSource? = nil
    private var releaseSignal TaskCompletionSource? = nil
    private let registrations HashSet[AdmissionLease]?

    public init() {
        registrations = nil
    }

    internal init(trackRegistrations bool) {
        registrations = if trackRegistrations { HashSet[AdmissionLease]() } else { nil }
    }

    public func TryAdmit() AdmissionLease? {
        lock gate {
            if phase == Phase.Retiring {
                return nil
            }
            let lease = AdmissionLease(this)
            let _ = registrations?.Add(lease)
            count += 1L
            return lease
        }
    }

    public func RetireAsync(cancellationToken CancellationToken) Task {
        Close()
        return WaitForDrainAsync(cancellationToken)
    }

    // Session removal must leave admissions open if any lease is still held.
    public func TryRetireIfIdle() bool {
        lock gate {
            return TryRetireIfIdleCore()
        }
    }

    public func TryRetireIfIdle(out nextRelease Task?) bool {
        let signal = TryRetireOrSubscribe(CancellationToken.None)
        nextRelease = signal?.Task
        return signal == nil
    }

    public async func RetireWhenIdleAsync(cancellationToken CancellationToken) Task {
        while true {
            let nextRelease = TryRetireOrSubscribe(cancellationToken)
            if nextRelease == nil {
                return
            }
            await nextRelease.Task.WaitAsync(cancellationToken).ConfigureAwait(false)
        }
    }

    private func TryRetireOrSubscribe(cancellationToken CancellationToken) TaskCompletionSource? {
        lock gate {
            cancellationToken.ThrowIfCancellationRequested()
            if TryRetireIfIdleCore() {
                return nil
            }
            // Subscribe in the same critical section as the failed attempt.
            if releaseSignal == nil {
                releaseSignal = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            }
            return releaseSignal
        }
    }

    private func TryRetireIfIdleCore() bool {
        if count != 0L {
            return false
        }
        phase = Phase.Retiring
        return true
    }

    internal func Close() {
        lock gate {
            phase = Phase.Retiring
        }
    }

    internal func WaitForDrainAsync(cancellationToken CancellationToken) Task {
        var waitTask Task? = nil
        var snapshot = Array.Empty[Task]()
        lock gate {
            if count == 0L {
                return Task.CompletedTask
            }
            if phase == Phase.Admitting && registrations != nil {
                snapshot = CaptureRegistrations(registrations)
            } else {
                if drained == nil {
                    drained = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                }
                waitTask = drained!!.Task
            }
        }
        // Cancellation belongs to this waiter, not to the shared drain.
        if snapshot.Length != 0 {
            return WaitForSnapshotAsync(snapshot, cancellationToken)
        }
        return waitTask!!.WaitAsync(cancellationToken)
    }

    private func CaptureRegistrations(active HashSet[AdmissionLease]) []Task {
        let snapshot = [active.Count]Task
        var i = 0
        for lease in active {
            if lease.SnapshotCompletion == nil {
                lease.SnapshotCompletion = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            }
            snapshot[i] = lease.SnapshotCompletion!!.Task
            i += 1
        }
        return snapshot
    }

    private async func WaitForSnapshotAsync(snapshot []Task, cancellationToken CancellationToken) Task {
        for completion in snapshot {
            await completion.WaitAsync(cancellationToken).ConfigureAwait(false)
        }
    }

    internal func Release(lease AdmissionLease) {
        var toComplete TaskCompletionSource? = nil
        var registration TaskCompletionSource? = nil
        var nextRelease TaskCompletionSource? = nil
        lock gate {
            let _ = registrations?.Remove(lease)
            registration = lease.SnapshotCompletion
            lease.SnapshotCompletion = nil
            count -= 1L
            nextRelease = releaseSignal
            releaseSignal = nil
            if count == 0L {
                toComplete = drained
                drained = nil
            }
        }
        // Even asynchronous continuations can synchronously call a dispatcher's Post.
        let _ = registration?.TrySetResult()
        let _ = toComplete?.TrySetResult()
        let _ = nextRelease?.TrySetResult()
    }
}
