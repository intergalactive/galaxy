package Galaxy.Base.Concurrency

import System
import System.Threading
import System.Threading.Tasks

// The lease holds bookkeeping only, never a session payload or a registry lock.
public class AdmissionLease : IDisposable, IAsyncDisposable {
    private let owner AdmissionGate
    private var released int32 = 0

    internal init(owner AdmissionGate) {
        this.owner = owner
    }

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            owner.Release()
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

    public func TryAdmit() AdmissionLease? {
        lock gate {
            if phase == Phase.Retiring {
                return nil
            }
            let lease = AdmissionLease(this)
            count += 1L
            return lease
        }
    }

    public func RetireAsync(cancellationToken CancellationToken) Task {
        Close()
        return WaitForDrainAsync(cancellationToken)
    }

    internal func Close() {
        lock gate {
            phase = Phase.Retiring
        }
    }

    internal func WaitForDrainAsync(cancellationToken CancellationToken) Task {
        var waitTask Task
        lock gate {
            if count == 0L {
                return Task.CompletedTask
            }
            if drained == nil {
                drained = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            }
            waitTask = drained!!.Task
        }
        // Cancellation belongs to this waiter, not to the shared drain.
        return waitTask.WaitAsync(cancellationToken)
    }

    internal func Release() {
        var toComplete TaskCompletionSource? = nil
        lock gate {
            count -= 1L
            if count == 0L {
                toComplete = drained
                drained = nil
            }
        }
        // Even asynchronous continuations can synchronously call a dispatcher's Post.
        let _ = toComplete?.TrySetResult()
    }
}
