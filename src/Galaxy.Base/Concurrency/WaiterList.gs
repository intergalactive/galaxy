package Galaxy.Base.Concurrency

import System
import System.Threading
import System.Threading.Tasks

internal enum WaitOutcome {
    Signaled,
    TimedOut,
    Canceled
}

// Single-waiter completion node with an atomic single-winner transition and O(1) list links.
// Unlinking on timeout or cancellation guarantees cancelled waits retain zero references.
internal class WaiterNode {
    internal let Completion TaskCompletionSource[WaitOutcome] =
        TaskCompletionSource[WaitOutcome](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Linked bool = false
    internal var Prev WaiterNode? = nil
    internal var Next WaiterNode? = nil
    private var state int32 = 0 // 0 = pending, 1 = signaled, 2 = timedOut, 3 = canceled

    internal func TrySignal() bool {
        if Interlocked.CompareExchange(ref state, 1, 0) == 0 {
            return Completion.TrySetResult(WaitOutcome.Signaled)
        }
        return false
    }

    internal func TryTimeout() bool {
        if Interlocked.CompareExchange(ref state, 2, 0) == 0 {
            return Completion.TrySetResult(WaitOutcome.TimedOut)
        }
        return false
    }

    internal func TryCancel() bool {
        if Interlocked.CompareExchange(ref state, 3, 0) == 0 {
            return Completion.TrySetResult(WaitOutcome.Canceled)
        }
        return false
    }
}

// Intrusive doubly-linked waiter list guarded by the owning primitive's monitor.
internal class WaiterList {
    private var head WaiterNode? = nil
    private var tail WaiterNode? = nil
    private var count int32 = 0

    internal prop CountLocked int32 -> count

    internal func EnqueueLocked(node WaiterNode) {
        node.Prev = tail
        node.Next = nil
        node.Linked = true
        if let currentTail = tail {
            currentTail.Next = node
        } else {
            head = node
        }
        tail = node
        count += 1
    }

    internal func RemoveLocked(node WaiterNode) {
        if !node.Linked {
            return
        }
        node.Linked = false
        let prev = node.Prev
        let next = node.Next
        if let p = prev {
            p.Next = next
        } else {
            head = next
        }
        if let n = next {
            n.Prev = prev
        } else {
            tail = prev
        }
        node.Prev = nil
        node.Next = nil
        count -= 1
    }

    internal func DetachAllLocked() WaiterNode? {
        let detached = head
        head = nil
        tail = nil
        count = 0
        var cursor = detached
        while cursor != nil {
            cursor.Linked = false
            cursor.Prev = nil
            cursor = cursor.Next
        }
        return detached
    }

    shared {
        // Signals every detached node strictly outside the owning primitive's monitor.
        internal func SignalAll(head WaiterNode?) {
            var cursor = head
            while cursor != nil {
                let next = cursor.Next
                cursor.Next = nil
                let _ = cursor.TrySignal()
                cursor = next
            }
        }
    }
}

// Logical lock-owner identity propagated via AsyncLocal for synchronous and async callers.
// Pairing Owner.Id with ManagedThreadId isolates independent tasks sharing a single-worker
// scheduler while keeping recursive reads and lock-order checks accurate across captured contexts.
internal class LockOwner {
    shared {
        private var nextId int64 = 0L
    }

    internal let Id int64
    private var activeLocks int32 = 0

    internal init() {
        Id = Interlocked.Increment(ref nextId)
    }

    internal prop HasActiveLocks bool -> Volatile.Read(in activeLocks) > 0

    internal func IncrementActiveLocks() {
        let _ = Interlocked.Increment(ref activeLocks)
    }

    internal func DecrementActiveLocks() int32 ->
        Interlocked.Decrement(ref activeLocks)
}

internal shared class LockOwnerContext {
    private let current AsyncLocal[LockOwner?] = AsyncLocal[LockOwner?]()

    internal prop Current LockOwner? -> current.Value

    // Must be called from a non-async entry point so assigning a fresh LockOwner
    // persists in the caller's ExecutionContext after any subsequent await.
    internal func GetOrCreateForAcquire() LockOwner {
        if let existing = current.Value {
            if existing.HasActiveLocks {
                return existing
            }
        }
        let fresh = LockOwner()
        current.Value = fresh
        return fresh
    }

    internal func OnLockReleased(owner LockOwner) {
        if owner.DecrementActiveLocks() == 0 {
            if Object.ReferenceEquals(current.Value, owner) {
                current.Value = nil
            }
        }
    }
}
