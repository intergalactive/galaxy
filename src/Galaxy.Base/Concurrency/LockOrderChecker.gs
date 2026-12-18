package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading

// Canonical P9 lock hierarchy (01 §8.6 P9, 04 §8.1).
// Locks must be acquired in strictly increasing rank order for a given logical owner on a thread,
// except wait-free recursive reads on a lock instance already held for read by that same owner/thread
// (e.g. RegistryMap read -> SessionLock read -> recursive RegistryMap read during listener re-entry).
// In particular:
// - ManagedSettingsCommitGate (10) cannot be acquired while holding any state lock.
// - EventInterestMutex (20) cannot be acquired while holding SessionLock (40) or RegistryMap (30).
// - RegistryMap (30) cannot be acquired while holding SessionLock (40) unless already held for read.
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
        internal let OwnerId int64
        internal let ThreadId int32
        internal let Rank LockRank
        internal let LockInstance object
        internal let LockName string
        internal let IsRead bool

        internal init(
            ownerId int64,
            threadId int32,
            rank LockRank,
            lockInstance object,
            lockName string,
            isRead bool
        ) {
            OwnerId = ownerId
            ThreadId = threadId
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
            ownerId int64,
            threadId int32,
            requestedRank LockRank,
            lockInstance object,
            lockName string,
            isRead bool
        ) LockOrderViolation? {
            lock gate {
                // Recognize an existing same-instance recursive read FIRST: re-entering a read
                // lock already held by this owner/thread is wait-free and can never deadlock,
                // even when higher-ranked locks (e.g. SessionLock) are held in between.
                if isRead {
                    for held in entries {
                        if held.OwnerId == ownerId &&
                           held.ThreadId == threadId &&
                           held.IsRead &&
                           Object.ReferenceEquals(lockInstance, held.LockInstance) {
                            return nil
                        }
                    }
                }

                var highestViolation HeldEntry? = nil
                for var i = entries.Count - 1; i >= 0; i-- {
                    let held = entries[i]
                    if held.OwnerId != ownerId || held.ThreadId != threadId {
                        continue
                    }
                    if int32(requestedRank) > int32(held.Rank) {
                        continue
                    }
                    if highestViolation == nil || int32(held.Rank) > int32(highestViolation.Rank) {
                        highestViolation = held
                    }
                }
                if let held = highestViolation {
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

        internal func SnapshotNames(ownerId int64, threadId int32) []string {
            lock gate {
                let result = List[string]()
                for entry in entries {
                    if entry.OwnerId == ownerId && entry.ThreadId == threadId {
                        result.Add(entry.LockName)
                    }
                }
                return result.ToArray()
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
        private let ownedContextOwner LockOwner?
        private var disposed int32 = 0

        internal init(stack ThreadLockStack, entry HeldEntry, ownedContextOwner LockOwner?) {
            this.stack = stack
            this.entry = entry
            this.ownedContextOwner = ownedContextOwner
        }

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 {
                stack.Remove(entry)
                if let owner = ownedContextOwner {
                    owner.Release()
                }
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

        // Enables LockOrderChecker.Default for test builds (invoked by test assembly
        // module initializers; never referenced by published runtime executables).
        public func EnableDefaultForTests() {
            Default.SetBaseEnabled(true)
        }
    }

    private var baseEnabled int32
    private let throwOnViolation bool
    private let onViolation Action[LockOrderViolation]?
    private let stacks ThreadLocal[ThreadLockStack] = ThreadLocal[ThreadLockStack](() -> ThreadLockStack())
    private let threadOverride ThreadLocal[bool?] = ThreadLocal[bool?](() -> nil)

    public init(enabled bool = true) {
        baseEnabled = if enabled { 1 } else { 0 }
        throwOnViolation = true
        onViolation = nil
    }

    public init(enabled bool, throwOnViolation bool, onViolation Action[LockOrderViolation]?) {
        baseEnabled = if enabled { 1 } else { 0 }
        this.throwOnViolation = throwOnViolation
        this.onViolation = onViolation
    }

    public prop IsEnabled bool {
        get {
            if let over = threadOverride.Value {
                return over
            }
            return Volatile.Read(in baseEnabled) != 0
        }
    }

    internal prop ThrowsOnViolation bool -> throwOnViolation

    private func SetBaseEnabled(enabled bool) {
        let _ = Interlocked.Exchange(ref baseEnabled, if enabled { 1 } else { 0 })
    }

    public func BeginThreadOverride(enabled bool) IDisposable {
        let previous = threadOverride.Value
        threadOverride.Value = enabled
        return ThreadOverrideScope(this, previous)
    }

    internal func RestoreThreadOverride(previous bool?) {
        threadOverride.Value = previous
    }

    // Pure violation detection: never invokes user callbacks or throws, so callers may
    // evaluate ordering safely and report violations strictly outside internal monitors.
    internal func DetectViolation(
        ownerId int64,
        threadId int32,
        rank LockRank,
        lockInstance object,
        lockName string,
        isRead bool
    ) LockOrderViolation? {
        if !IsEnabled {
            return nil
        }
        let stack = stacks.Value
        return stack.FindViolation(ownerId, threadId, rank, lockInstance, lockName, isRead)
    }

    // Must always be invoked strictly outside every primitive's internal bookkeeping monitor.
    internal func ReportViolation(violation LockOrderViolation?) {
        if let v = violation {
            onViolation?.Invoke(v)
            if throwOnViolation {
                throw LockOrderViolationException(v)
            }
        }
    }

    public func CheckCanAcquire(rank LockRank, lockInstance object, lockName string, isRead bool = false) {
        ArgumentNullException.ThrowIfNull(lockInstance, "lockInstance")
        ArgumentNullException.ThrowIfNull(lockName, "lockName")
        if !IsEnabled {
            return
        }
        let owner = LockOwnerContext.Current
        if owner == nil {
            return
        }
        let tid = Environment.CurrentManagedThreadId
        let violation = DetectViolation(owner.Id, tid, rank, lockInstance, lockName, isRead)
        ReportViolation(violation)
    }

    public func Enter(rank LockRank, lockInstance object, lockName string, isRead bool = false) IDisposable {
        ArgumentNullException.ThrowIfNull(lockInstance, "lockInstance")
        ArgumentNullException.ThrowIfNull(lockName, "lockName")
        if !IsEnabled {
            return NoOpDisposable.Instance
        }
        using let attempt = LockOwnerContext.RetainScopedAttempt(if isRead { LockMode.Read } else { LockMode.Write })
        let owner = LockOwnerContext.GetOrCreateForAcquire()
        let tid = Environment.CurrentManagedThreadId
        let violation = DetectViolation(owner.Id, tid, rank, lockInstance, lockName, isRead)
        ReportViolation(violation)
        owner.Retain()
        let stack = stacks.Value
        let entry = HeldEntry(owner.Id, tid, rank, lockInstance, lockName, isRead)
        stack.Push(entry)
        return LockOrderGuard(stack, entry, owner)
    }

    internal func TrackAcquired(
        ownerId int64,
        threadId int32,
        rank LockRank,
        lockInstance object,
        lockName string,
        isRead bool
    ) IDisposable {
        if !IsEnabled {
            return NoOpDisposable.Instance
        }
        let stack = stacks.Value
        let entry = HeldEntry(ownerId, threadId, rank, lockInstance, lockName, isRead)
        stack.Push(entry)
        return LockOrderGuard(stack, entry, nil)
    }

    public func GetHeldLocksForCurrentThread() IReadOnlyList[string] {
        let owner = LockOwnerContext.Current
        if owner == nil {
            return Array.AsReadOnly(Array.Empty[string]())
        }
        let stack = stacks.Value
        let tid = Environment.CurrentManagedThreadId
        return Array.AsReadOnly(stack.SnapshotNames(owner.Id, tid))
    }
}
