package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading

// Canonical P9 lock hierarchy (01 §8.6 P9, 04 §8.1).
// Locks must be acquired in strictly increasing rank order on a thread
// (except recursive reads of the same lock instance).
// In particular:
// - ManagedSettingsCommitGate (10) cannot be acquired while holding any state lock.
// - EventInterestMutex (20) cannot be acquired while holding SessionLock (40) or RegistryMap (30).
// - RegistryMap (30) cannot be acquired while holding SessionLock (40).
public enum LockRank {
    ManagedSettingsCommitGate = 10,
    EventInterestMutex = 20,
    RegistryMap = 30,
    SessionLock = 40,
    WorkspaceLock = 50,
    PerPathFileLock = 60
}

public data class LockOrderViolation(
    HeldRank LockRank,
    HeldLockName string,
    RequestedRank LockRank,
    RequestedLockName string,
    ThreadId int32,
    Message string
)

public class LockOrderViolationException : InvalidOperationException {
    public prop Violation LockOrderViolation

    public init(violation LockOrderViolation) : base(violation.Message) {
        Violation = violation
    }
}

public class LockOrderChecker {
    private class HeldEntry {
        internal let Rank LockRank
        internal let LockInstance object
        internal let LockName string
        internal let IsRead bool

        internal init(rank LockRank, lockInstance object, lockName string, isRead bool) {
            Rank = rank
            LockInstance = lockInstance
            LockName = lockName
            IsRead = isRead
        }
    }

    private class ThreadLockStack {
        private let gate object = Object()
        private let entries List[HeldEntry] = List[HeldEntry]()

        internal func FindViolation(
            requestedRank LockRank,
            lockInstance object,
            lockName string,
            isRead bool,
            threadId int32
        ) LockOrderViolation? {
            lock gate {
                for held in entries {
                    if int32(requestedRank) > int32(held.Rank) {
                        continue
                    }
                    if isRead && held.IsRead && Object.ReferenceEquals(lockInstance, held.LockInstance) {
                        continue
                    }
                    let message = "Lock order violation on thread $threadId: attempted to acquire '$lockName' ($requestedRank, rank ${int32(requestedRank)}) while holding '${held.LockName}' (${held.Rank}, rank ${int32(held.Rank)})."
                    return LockOrderViolation(held.Rank, held.LockName, requestedRank, lockName, threadId, message)
                }
                return nil
            }
        }

        internal func Push(entry HeldEntry) {
            lock gate {
                entries.Add(entry)
            }
        }

        internal func Remove(entry HeldEntry) {
            lock gate {
                for var i = entries.Count - 1; i >= 0; i-- {
                    if Object.ReferenceEquals(entries[i], entry) {
                        entries.RemoveAt(i)
                        return
                    }
                }
            }
        }

        internal func SnapshotNames() []string {
            lock gate {
                let result = [entries.Count]string
                for i in 0 ... entries.Count {
                    result[i] = entries[i].LockName
                }
                return result
            }
        }
    }

    private class NoOpDisposable : IDisposable {
        shared {
            internal let Instance NoOpDisposable = NoOpDisposable()
        }

        public func Dispose() { }
    }

    private class LockOrderGuard : IDisposable {
        private let stack ThreadLockStack
        private let entry HeldEntry
        private var disposed int32 = 0

        internal init(stack ThreadLockStack, entry HeldEntry) {
            this.stack = stack
            this.entry = entry
        }

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 {
                stack.Remove(entry)
            }
        }
    }

    private class ThreadOverrideScope : IDisposable {
        private let owner LockOrderChecker
        private let previous bool?
        private var disposed int32 = 0

        internal init(owner LockOrderChecker, previous bool?) {
            this.owner = owner
            this.previous = previous
        }

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 {
                owner.RestoreThreadOverride(previous)
            }
        }
    }

    shared {
        public prop IsEnabledByDefault bool -> LockOrderDefaults.EnabledByDefault
        public let Default LockOrderChecker = LockOrderChecker(LockOrderDefaults.EnabledByDefault)
    }

    private let baseEnabled bool
    private let throwOnViolation bool
    private let onViolation Action[LockOrderViolation]?
    private let stacks ThreadLocal[ThreadLockStack] = ThreadLocal[ThreadLockStack](() -> ThreadLockStack())
    private let threadOverride ThreadLocal[bool?] = ThreadLocal[bool?](() -> nil)

    public init(enabled bool = true) {
        baseEnabled = enabled
        throwOnViolation = true
        onViolation = nil
    }

    public init(enabled bool, throwOnViolation bool, onViolation Action[LockOrderViolation]?) {
        baseEnabled = enabled
        this.throwOnViolation = throwOnViolation
        this.onViolation = onViolation
    }

    public prop IsEnabled bool {
        get {
            if let over = threadOverride.Value {
                return over
            }
            return baseEnabled
        }
    }

    public func BeginThreadOverride(enabled bool) IDisposable {
        let previous = threadOverride.Value
        threadOverride.Value = enabled
        return ThreadOverrideScope(this, previous)
    }

    internal func RestoreThreadOverride(previous bool?) {
        threadOverride.Value = previous
    }

    public func CheckCanAcquire(rank LockRank, lockInstance object, lockName string, isRead bool = false) {
        ArgumentNullException.ThrowIfNull(lockInstance, "lockInstance")
        ArgumentNullException.ThrowIfNull(lockName, "lockName")
        if !IsEnabled {
            return
        }
        let stack = stacks.Value
        let tid = Environment.CurrentManagedThreadId
        if let violation = stack.FindViolation(rank, lockInstance, lockName, isRead, tid) {
            onViolation?.Invoke(violation)
            if throwOnViolation {
                throw LockOrderViolationException(violation)
            }
        }
    }

    public func Enter(rank LockRank, lockInstance object, lockName string, isRead bool = false) IDisposable {
        ArgumentNullException.ThrowIfNull(lockInstance, "lockInstance")
        ArgumentNullException.ThrowIfNull(lockName, "lockName")
        if !IsEnabled {
            return NoOpDisposable.Instance
        }
        let stack = stacks.Value
        let tid = Environment.CurrentManagedThreadId
        if let violation = stack.FindViolation(rank, lockInstance, lockName, isRead, tid) {
            onViolation?.Invoke(violation)
            if throwOnViolation {
                throw LockOrderViolationException(violation)
            }
        }
        let entry = HeldEntry(rank, lockInstance, lockName, isRead)
        stack.Push(entry)
        return LockOrderGuard(stack, entry)
    }

    internal func TrackAcquired(rank LockRank, lockInstance object, lockName string, isRead bool) IDisposable {
        if !IsEnabled {
            return NoOpDisposable.Instance
        }
        let stack = stacks.Value
        let entry = HeldEntry(rank, lockInstance, lockName, isRead)
        stack.Push(entry)
        return LockOrderGuard(stack, entry)
    }

    public func GetHeldLocksForCurrentThread() IReadOnlyList[string] {
        let stack = stacks.Value
        return Array.AsReadOnly(stack.SnapshotNames())
    }
}
