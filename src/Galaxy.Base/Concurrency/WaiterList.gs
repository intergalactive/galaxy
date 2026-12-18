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

internal class VersionedLockGate {
    private var version int64 = 0L

    internal prop Version int64 -> Volatile.Read(in version)

    internal func MarkChangedLocked() {
        let _ = Interlocked.Increment(ref version)
    }
}

// Logical lock-owner identity propagated via AsyncLocal for synchronous and async callers.
// Ownership follows an execution context, regardless of the threads it runs on.
internal class LockOwner {
    shared {
        private var nextId int64 = 0L
    }

    internal let Id int64
    internal let RankGate VersionedLockGate = VersionedLockGate()
    // Guarded by RankGate; a flow cannot start another acquisition while waiting.
    internal var Pending PendingLockClaim? = nil

    internal func ThrowIfAcquisitionPending(current PendingLockClaim?) {
        if Pending != nil && !Object.ReferenceEquals(Pending, current) {
            throw InvalidOperationException("Cannot acquire another lock while this logical flow has an unresolved acquisition. Await it first or use an independent lock owner.")
        }
    }
    // Both queued acquisitions and granted guards retain the identity; -1 is closed.
    private var acquisitions int32 = 0

    internal init() {
        Id = Interlocked.Increment(ref nextId)
    }

    internal prop IsClosed bool -> Volatile.Read(in acquisitions) < 0

    internal func Close() {
        if Interlocked.CompareExchange(ref acquisitions, -1, 0) > 0 {
            throw InvalidOperationException("Cannot dispose the outer LockOwnerScope while lock acquisitions or guards are outstanding.")
        }
    }

    internal func Retain() {
        for {
            let count = Volatile.Read(in acquisitions)
            if count < 0 {
                throw InvalidOperationException("The captured LockOwnerScope has been disposed.")
            }
            if Interlocked.CompareExchange(ref acquisitions, count + 1, count) == count {
                return
            }
        }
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

internal class PendingLockClaim(frame LockOwnerScope, mode LockMode) : IDisposable {
    internal prop Owner LockOwner -> frame.Owner
    internal let OwnerId int64 = frame.Owner.Id
    internal let Mode LockMode = mode
    internal var Registration IDisposable? = nil
    internal var Transferred bool = false

    internal func ReleaseUnlessTransferred() {
        if !Transferred {
            frame.ReleaseAttempt()
        }
    }

    public func Dispose() {
        try {
            ClearRegistration()
        } finally {
            frame.ReleaseAttempt()
        }
    }

    internal func ClearRegistration() {
        let registration = Registration
        Registration = nil
        registration?.Dispose()
    }
}

// Each primitive owns one table and accesses it only under its monitor.
internal class PendingLockClaims(gate VersionedLockGate) {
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

    // Called with both the primitive monitor and the owner's rank monitor held.
    internal func RecordAttemptLocked(claim PendingLockClaim?, granted bool) {
        if granted {
            gate.MarkChangedLocked()
        }
        if let attempt = claim {
            if granted {
                let _ = RemoveLocked(attempt)
            } else if !attempt.Transferred {
                claims.Add(attempt.OwnerId, attempt)
                attempt.Owner.Pending = attempt
                attempt.Transferred = true
                if attempt.Mode == LockMode.Write {
                    writers += 1
                }
                gate.MarkChangedLocked()
                attempt.Owner.RankGate.MarkChangedLocked()
            }
        }
    }

    // Called with both the primitive monitor and the owner's rank monitor held.
    internal func RemoveLocked(claim PendingLockClaim) bool {
        // A canceled acquisition's continuation may run after a new claim is registered.
        if claims.TryGetValue(claim.OwnerId, out let current) && Object.ReferenceEquals(current, claim) {
            let _ = claims.Remove(claim.OwnerId)
            claim.Owner.Pending = nil
            if claim.Mode == LockMode.Write {
                writers -= 1
            }
            gate.MarkChangedLocked()
            claim.Owner.RankGate.MarkChangedLocked()
            return true
        }
        return false
    }
}

/// Establishes a logical lock owner before acquiring locks or calling acquisition helpers.
/// A scope cannot close during an acquisition it authorizes; the outer scope also rejects live guards.
public class LockOwnerScope : IDisposable {
    shared {
        private let ambient AsyncLocal[LockOwnerScope?] = AsyncLocal[LockOwnerScope?]()

        internal prop CurrentOwner LockOwner? -> CurrentFrame?.Owner

        internal prop CurrentFrame LockOwnerScope? {
            get {
                let frame = ambient.Value
                if frame == nil {
                    return nil
                }
                if frame.owner.IsClosed {
                    throw InvalidOperationException("The captured LockOwnerScope has been disposed.")
                }
                var cursor LockOwnerScope? = frame
                while cursor != nil {
                    if Volatile.Read(in cursor.attempts) < 0 {
                        throw InvalidOperationException("The captured LockOwnerScope has been disposed.")
                    }
                    cursor = cursor.previous
                }
                return frame
            }
        }

        public func Enter() LockOwnerScope {
            let previous = ambient.Value
            let owner = CurrentOwner ?? LockOwner()
            let frame = LockOwnerScope(owner, previous)
            ambient.Value = frame
            return frame
        }

        internal func ResetForIndependentWork() IDisposable {
            let reset = ResetFrame(ambient.Value)
            ambient.Value = nil
            return reset
        }
    }

    private class ResetFrame(previous LockOwnerScope?) : IDisposable {
        public func Dispose() {
            ambient.Value = previous
        }
    }

    private let owner LockOwner
    private let previous LockOwnerScope?
    // Counts this frame's and descendant attempts, including queued claims; -1 is closed.
    private var attempts int32 = 0
    internal prop Owner LockOwner -> owner

    private init(owner LockOwner, previous LockOwnerScope?) {
        this.owner = owner
        this.previous = previous
    }

    internal func RetainAttempt() {
        // Keep the owner live until every frame reference is released.
        owner.Retain()
        var cursor LockOwnerScope? = this
        while cursor != nil {
            if !cursor.TryRetainFrame() {
                ReleaseFramesBefore(cursor)
                owner.Release()
                throw InvalidOperationException("The captured LockOwnerScope has been disposed.")
            }
            cursor = cursor.previous
        }
    }

    internal func ReleaseAttempt() {
        ReleaseFramesBefore(nil)
        owner.Release()
    }

    private func TryRetainFrame() bool {
        for {
            let count = Volatile.Read(in attempts)
            if count < 0 {
                return false
            }
            if Interlocked.CompareExchange(ref attempts, count + 1, count) == count {
                return true
            }
        }
    }

    private func ReleaseFramesBefore(stop LockOwnerScope?) {
        var cursor LockOwnerScope? = this
        while let current = cursor {
            if Object.ReferenceEquals(current, stop) {
                return
            }
            let _ = Interlocked.Decrement(ref current.attempts)
            cursor = current.previous
        }
    }

    public func Dispose() {
        if Object.ReferenceEquals(ambient.Value, this) {
            if previous == nil {
                owner.Close()
                let _ = Interlocked.Exchange(ref attempts, -1)
            } else if Interlocked.CompareExchange(ref attempts, -1, 0) > 0 {
                throw InvalidOperationException("Cannot dispose the nested LockOwnerScope while its acquisitions are in progress.")
            }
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
    internal prop Current LockOwner? -> LockOwnerScope.CurrentOwner

    internal func BeginAttempt(mode LockMode) PendingLockClaim {
        if let frame = LockOwnerScope.CurrentFrame {
            let claim = PendingLockClaim(frame, mode)
            frame.RetainAttempt()
            return claim
        }
        throw InvalidOperationException("Lock acquisition requires a caller-owned LockOwnerScope. Call LockOwnerScope.Enter() before acquiring or calling a helper that acquires.")
    }
}
