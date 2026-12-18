package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

internal enum WaitOutcome {
    Signaled,
    TimedOut,
    Canceled
}

// Single-waiter completion node with an atomic single-winner transition and O(1) list links.
// Unlinking on timeout or cancellation guarantees cancelled waits retain zero references.
internal open class WaiterNode {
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

    internal func RemoveLocked(node WaiterNode) bool {
        if !node.Linked {
            return false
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
        return true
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
    // Both queued acquisitions and granted guards retain the identity during handoff.
    private var acquisitions int32 = 0

    internal init() {
        Id = Interlocked.Increment(ref nextId)
    }

    internal prop HasAcquisitions bool -> Volatile.Read(in acquisitions) > 0

    internal func Retain() {
        let _ = Interlocked.Increment(ref acquisitions)
    }

    internal func Release() {
        let _ = Interlocked.Decrement(ref acquisitions)
    }
}

internal enum LockMode {
    Read,
    Write,
    Mutex
}

internal class PendingLockClaim(owner LockOwner, mode LockMode) : IDisposable {
    internal let OwnerId int64 = owner.Id
    internal let Mode LockMode = mode
    internal var Registration IDisposable? = nil

    public func Dispose() {
        try {
            ClearRegistration()
        } finally {
            owner.Release()
        }
    }

    internal func ClearRegistration() {
        let registration = Registration
        Registration = nil
        registration?.Dispose()
    }
}

// Each primitive owns one table and accesses it only under its monitor.
internal class PendingLockClaims {
    private let claims Dictionary[int64, PendingLockClaim] = Dictionary[int64, PendingLockClaim]()
    private var writers int32 = 0

    internal prop WriterCount int32 -> writers

    internal func ThrowIfPendingLocked(ownerId int64, lockName string, requestedMode LockMode) {
        if claims.TryGetValue(ownerId, out let pending) {
            let pendingMode = pending.Mode
            throw LockRecursionException(
                "Cannot acquire $requestedMode on '$lockName' while the same logical flow has a pending $pendingMode acquisition."
            )
        }
    }

    internal func AddLocked(owner LockOwner, mode LockMode) PendingLockClaim {
        let claim = PendingLockClaim(owner, mode)
        claims.Add(owner.Id, claim)
        owner.Retain()
        if mode == LockMode.Write {
            writers += 1
        }
        return claim
    }

    internal func RemoveLocked(claim PendingLockClaim) bool {
        // A canceled acquisition's continuation may run after a new claim is registered.
        if claims.TryGetValue(claim.OwnerId, out let current) && Object.ReferenceEquals(current, claim) {
            let _ = claims.Remove(claim.OwnerId)
            if claim.Mode == LockMode.Write {
                writers -= 1
            }
            return true
        }
        return false
    }
}

/// Establishes a logical lock owner before calling async acquisition helpers.
/// Keep the scope active through use of the guards; nested scopes share the owner.
public class LockOwnerScope : IDisposable {
    shared {
        private let ambient AsyncLocal[LockOwnerScope?] = AsyncLocal[LockOwnerScope?]()

        internal prop CurrentOwner LockOwner? -> ambient.Value?.owner

        public func Enter() LockOwnerScope {
            let frame = LockOwnerScope(LockOwnerContext.ReuseOrCreateScopedOwner(), ambient.Value)
            ambient.Value = frame
            return frame
        }
    }

    private let owner LockOwner
    private let previous LockOwnerScope?

    private init(owner LockOwner, previous LockOwnerScope?) {
        this.owner = owner
        this.previous = previous
    }

    public func Dispose() {
        if Object.ReferenceEquals(ambient.Value, this) {
            ambient.Value = previous
            return
        }
        var cursor = ambient.Value
        while cursor != nil {
            if Object.ReferenceEquals(cursor, this) {
                throw InvalidOperationException("Dispose lock owner scopes in reverse order in the flow that entered them.")
            }
            cursor = cursor.previous
        }
    }
}

internal shared class LockOwnerContext {
    private let synchronousOwner AsyncLocal[LockOwner?] = AsyncLocal[LockOwner?]()

    internal prop Current LockOwner? -> LockOwnerScope.CurrentOwner ?? synchronousOwner.Value

    internal func RequireScope() LockOwner {
        if let owner = LockOwnerScope.CurrentOwner {
            return owner
        }
        throw InvalidOperationException("Async lock acquisition requires a caller-owned LockOwnerScope. Call LockOwnerScope.Enter() before acquiring or calling a helper that acquires.")
    }

    internal func ReuseOrCreateScopedOwner() LockOwner {
        if let scoped = LockOwnerScope.CurrentOwner {
            return scoped
        }
        if let existing = synchronousOwner.Value {
            if existing.HasAcquisitions {
                return existing
            }
        }
        return LockOwner()
    }

    internal func GetOrCreateForAcquire() LockOwner {
        if let scoped = LockOwnerScope.CurrentOwner {
            return scoped
        }
        if let existing = synchronousOwner.Value {
            if existing.HasAcquisitions {
                return existing
            }
        }
        let fresh = LockOwner()
        synchronousOwner.Value = fresh
        return fresh
    }
}
