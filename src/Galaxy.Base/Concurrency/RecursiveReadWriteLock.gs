package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

// Subscribe-before-attempt unlock notification (P9).
// A waiter that subscribes before attempting acquisition is guaranteed to be woken
// by any unlock that lands in the window between sign-up and attempt.
// Cancelling WaitAsync unlinks the node immediately so cancelled subscriptions never leak.
public class UnlockNotification {
    private let node WaiterNode
    private let unlink Action[WaiterNode]

    internal init(node WaiterNode, unlink Action[WaiterNode]) {
        this.node = node
        this.unlink = unlink
    }

    public prop IsNotified bool -> node.Completion.Task.IsCompleted

    public func WaitAsync() Task -> WaitAsync(CancellationToken.None)

    public async func WaitAsync(cancellationToken CancellationToken) Task {
        if !cancellationToken.CanBeCanceled {
            let outcome = await node.Completion.Task.ConfigureAwait(false)
            if outcome == WaitOutcome.Canceled {
                throw OperationCanceledException(cancellationToken)
            }
            return
        }
        if cancellationToken.IsCancellationRequested && !node.Completion.Task.IsCompleted {
            unlink(node)
            let _ = node.TryCancel()
            throw OperationCanceledException(cancellationToken)
        }
        using let reg = cancellationToken.Register(() -> {
            unlink(node)
            let _ = node.TryCancel()
        })
        let outcome = await node.Completion.Task.ConfigureAwait(false)
        if outcome == WaitOutcome.Canceled {
            throw OperationCanceledException(cancellationToken)
        }
    }
}

public class ReadLockGuard : IDisposable, IAsyncDisposable {
    private let owner RecursiveReadWriteLock
    private let lockOwner LockOwner
    private let ownerThreadId int32
    private let orderGuard IDisposable?
    private var released int32 = 0

    internal init(
        owner RecursiveReadWriteLock,
        lockOwner LockOwner,
        ownerThreadId int32,
        orderGuard IDisposable?
    ) {
        this.owner = owner
        this.lockOwner = lockOwner
        this.ownerThreadId = ownerThreadId
        this.orderGuard = orderGuard
    }

    public prop OwnerThreadId int32 -> ownerThreadId

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            orderGuard?.Dispose()
            LockOwnerContext.OnLockReleased(lockOwner)
            owner.ReleaseRead(lockOwner.Id, ownerThreadId)
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

public class WriteLockGuard : IDisposable, IAsyncDisposable {
    private let owner RecursiveReadWriteLock
    private let lockOwner LockOwner
    private let ownerThreadId int32
    private let orderGuard IDisposable?
    private var released int32 = 0

    internal init(
        owner RecursiveReadWriteLock,
        lockOwner LockOwner,
        ownerThreadId int32,
        orderGuard IDisposable?
    ) {
        this.owner = owner
        this.lockOwner = lockOwner
        this.ownerThreadId = ownerThreadId
        this.orderGuard = orderGuard
    }

    public prop OwnerThreadId int32 -> ownerThreadId

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            orderGuard?.Dispose()
            LockOwnerContext.OnLockReleased(lockOwner)
            owner.ReleaseWrite()
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

// P9 non-poisoning recursive-read reader/writer lock:
// - Tracks (LockOwner.Id, ManagedThreadId) read depth and writer ownership so independent async
//   callers on a single-worker pool never collide while same-owner nested reads proceed even
//   when a writer is queued and same-owner write->read / upgrade recursion rejects immediately.
// - Preserves caller SynchronizationContext/TaskScheduler across contended awaits so ownership
//   is established on the consuming caller's context.
// - Always checks CancellationToken and TimeProvider deadline under the monitor BEFORE mutating
//   ownership, uses zero-leak unlinkable per-waiter nodes, and invokes LockOrderChecker violation
//   callbacks strictly outside the internal monitor.
public class RecursiveReadWriteLock {
    shared {
        public func CreateSessionLock(
            timeProvider TimeProvider? = nil,
            orderChecker LockOrderChecker? = nil,
            name string = "session-lock"
        ) RecursiveReadWriteLock ->
            RecursiveReadWriteLock(
                name,
                timeProvider ?? TimeProvider.System,
                LockTimeouts.SessionLock,
                LockRank.SessionLock,
                orderChecker ?? LockOrderChecker.Default
            )

        public func CreateRegistryMapLock(
            timeProvider TimeProvider? = nil,
            orderChecker LockOrderChecker? = nil,
            name string = "registry-map-lock"
        ) RecursiveReadWriteLock ->
            RecursiveReadWriteLock(
                name,
                timeProvider ?? TimeProvider.System,
                Timeout.InfiniteTimeSpan,
                LockRank.RegistryMap,
                orderChecker ?? LockOrderChecker.Default
            )
    }

    private let lockName string
    private let timeProvider TimeProvider
    private let defaultTimeout TimeSpan
    private let rank LockRank?
    private let orderChecker LockOrderChecker
    private let gate object = Object()
    private let readDepths Dictionary[(int64, int32), int32] = Dictionary[(int64, int32), int32]()
    private let unlockWaiters WaiterList = WaiterList()
    private var totalReadDepth int32 = 0
    private var writerHeld bool = false
    private var writerOwnerId int64 = 0L
    private var writerThreadId int32 = 0
    private var writerOperation string? = nil
    private var waitingWriters int32 = 0

    public init() {
        lockName = "rw-lock"
        timeProvider = TimeProvider.System
        defaultTimeout = Timeout.InfiniteTimeSpan
        rank = nil
        orderChecker = LockOrderChecker.Default
    }

    public init(
        name string,
        timeProvider TimeProvider,
        defaultTimeout TimeSpan,
        rank LockRank? = nil,
        orderChecker LockOrderChecker? = nil
    ) {
        ArgumentNullException.ThrowIfNull(name, "name")
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        ValidateTimeout(defaultTimeout, "defaultTimeout")
        lockName = name
        this.timeProvider = timeProvider
        this.defaultTimeout = defaultTimeout
        this.rank = rank
        this.orderChecker = orderChecker ?? LockOrderChecker.Default
    }

    public prop Name string -> lockName
    public prop DefaultTimeout TimeSpan -> defaultTimeout
    public prop Rank LockRank? -> rank

    public prop CurrentReadDepth int32 {
        get {
            let owner = LockOwnerContext.Current
            if owner == nil {
                return 0
            }
            let tid = Environment.CurrentManagedThreadId
            lock gate {
                return GetReadDepthLocked(owner.Id, tid)
            }
        }
    }

    public prop TotalReadCount int32 {
        get {
            lock gate {
                return totalReadDepth
            }
        }
    }

    public prop IsWriteLockHeld bool {
        get {
            lock gate {
                return writerHeld
            }
        }
    }

    public prop IsWriteLockHeldByCurrentThread bool {
        get {
            let owner = LockOwnerContext.Current
            if owner == nil {
                return false
            }
            let tid = Environment.CurrentManagedThreadId
            lock gate {
                return writerHeld && writerOwnerId == owner.Id && writerThreadId == tid
            }
        }
    }

    public prop WaitingWriterCount int32 {
        get {
            lock gate {
                return waitingWriters
            }
        }
    }

    public prop PendingWaiterCount int32 {
        get {
            lock gate {
                return unlockWaiters.CountLocked
            }
        }
    }

    public prop CurrentWriterOperation string? {
        get {
            lock gate {
                return writerOperation
            }
        }
    }

    public func SubscribeUnlock() UnlockNotification {
        let node = WaiterNode()
        lock gate {
            unlockWaiters.EnqueueLocked(node)
        }
        return UnlockNotification(node, (n WaiterNode) -> RemoveWaiter(n))
    }

    public func TryAcquireRead() ReadLockGuard? {
        let owner = LockOwnerContext.GetOrCreateForAcquire()
        let tid = Environment.CurrentManagedThreadId
        var violation LockOrderViolation? = nil
        var acquired ReadLockGuard? = nil

        lock gate {
            ThrowIfWriteHeldByOwnerLocked(owner.Id, tid, "read")
            violation = DetectOrderViolation(owner.Id, tid, true)
            if violation == nil || !orderChecker.ThrowsOnViolation {
                acquired = TryAcquireReadForOwnerLocked(owner, tid)
            }
        }

        orderChecker.ReportViolation(violation)
        return acquired
    }

    public func TryAcquireWrite(operationName string? = nil) WriteLockGuard? {
        let owner = LockOwnerContext.GetOrCreateForAcquire()
        let tid = Environment.CurrentManagedThreadId
        var violation LockOrderViolation? = nil
        var acquired WriteLockGuard? = nil

        lock gate {
            ThrowIfAnyHeldByOwnerLocked(owner.Id, tid, "write")
            violation = DetectOrderViolation(owner.Id, tid, false)
            if violation == nil || !orderChecker.ThrowsOnViolation {
                acquired = TryAcquireWriteForOwnerLocked(owner, tid, operationName)
            }
        }

        orderChecker.ReportViolation(violation)
        return acquired
    }

    public func AcquireReadAsync() Task[ReadLockGuard] ->
        AcquireReadAsync(defaultTimeout, CancellationToken.None)

    public func AcquireReadAsync(cancellationToken CancellationToken) Task[ReadLockGuard] ->
        AcquireReadAsync(defaultTimeout, cancellationToken)

    // Non-async entry point so assigning the caller's LockOwner persists in the caller's ExecutionContext.
    public func AcquireReadAsync(timeout TimeSpan, cancellationToken CancellationToken) Task[ReadLockGuard] {
        ValidateTimeout(timeout, "timeout")
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[ReadLockGuard](cancellationToken)
        }

        let startTimestamp = timeProvider.GetTimestamp()
        let owner = LockOwnerContext.GetOrCreateForAcquire()
        let tid = Environment.CurrentManagedThreadId
        var violation LockOrderViolation? = nil
        var acquired ReadLockGuard? = nil
        var zeroTimedOut = false
        var timeoutError TimeoutException? = nil

        lock gate {
            ThrowIfWriteHeldByOwnerLocked(owner.Id, tid, "read")
            violation = DetectOrderViolation(owner.Id, tid, true)
            if violation == nil || !orderChecker.ThrowsOnViolation {
                acquired = TryAcquireReadForOwnerLocked(owner, tid)
                if acquired == nil && timeout == TimeSpan.Zero {
                    zeroTimedOut = true
                    timeoutError = CreateTimeoutExceptionLocked("read", timeout)
                }
            }
        }

        orderChecker.ReportViolation(violation)
        if let lockGuard = acquired {
            return Task.FromResult(lockGuard)
        }
        if zeroTimedOut {
            throw timeoutError!!
        }
        return WaitForReadAsync(owner, timeout, startTimestamp, cancellationToken)
    }

    public func AcquireWriteAsync(operationName string? = nil) Task[WriteLockGuard] ->
        AcquireWriteAsync(defaultTimeout, operationName, CancellationToken.None)

    public func AcquireWriteAsync(operationName string?, cancellationToken CancellationToken) Task[WriteLockGuard] ->
        AcquireWriteAsync(defaultTimeout, operationName, cancellationToken)

    // Non-async entry point so assigning the caller's LockOwner persists in the caller's ExecutionContext.
    public func AcquireWriteAsync(
        timeout TimeSpan,
        operationName string?,
        cancellationToken CancellationToken
    ) Task[WriteLockGuard] {
        ValidateTimeout(timeout, "timeout")
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[WriteLockGuard](cancellationToken)
        }

        let startTimestamp = timeProvider.GetTimestamp()
        let owner = LockOwnerContext.GetOrCreateForAcquire()
        let tid = Environment.CurrentManagedThreadId
        var violation LockOrderViolation? = nil
        var acquired WriteLockGuard? = nil
        var zeroTimedOut = false
        var timeoutError TimeoutException? = nil

        lock gate {
            ThrowIfAnyHeldByOwnerLocked(owner.Id, tid, "write")
            violation = DetectOrderViolation(owner.Id, tid, false)
            if violation == nil || !orderChecker.ThrowsOnViolation {
                acquired = TryAcquireWriteForOwnerLocked(owner, tid, operationName)
                if acquired == nil && timeout == TimeSpan.Zero {
                    zeroTimedOut = true
                    timeoutError = CreateTimeoutExceptionLocked("write", timeout)
                }
            }
        }

        orderChecker.ReportViolation(violation)
        if let lockGuard = acquired {
            return Task.FromResult(lockGuard)
        }
        if zeroTimedOut {
            throw timeoutError!!
        }
        return WaitForWriteAsync(owner, timeout, startTimestamp, operationName, cancellationToken)
    }

    // Intentionally does NOT use ConfigureAwait(false) so ownership is always acquired
    // on the caller's SynchronizationContext / TaskScheduler rather than an internal pool thread.
    private async func WaitForReadAsync(
        owner LockOwner,
        timeout TimeSpan,
        startTimestamp int64,
        cancellationToken CancellationToken
    ) Task[ReadLockGuard] {
        for {
            var violation LockOrderViolation? = nil
            var acquired ReadLockGuard? = nil
            var timeoutError TimeoutException? = nil
            var canceled = false
            var remaining = timeout
            var waiter WaiterNode? = nil

            lock gate {
                if cancellationToken.IsCancellationRequested {
                    canceled = true
                } else {
                    if timeout != Timeout.InfiniteTimeSpan {
                        let elapsed = timeProvider.GetElapsedTime(startTimestamp)
                        if elapsed >= timeout {
                            timeoutError = CreateTimeoutExceptionLocked("read", timeout)
                        } else {
                            remaining = timeout - elapsed
                        }
                    }

                    if timeoutError == nil {
                        let tid = Environment.CurrentManagedThreadId
                        ThrowIfWriteHeldByOwnerLocked(owner.Id, tid, "read")
                        violation = DetectOrderViolation(owner.Id, tid, true)
                        if violation == nil || !orderChecker.ThrowsOnViolation {
                            acquired = TryAcquireReadForOwnerLocked(owner, tid)
                            if acquired == nil {
                                let node = WaiterNode()
                                unlockWaiters.EnqueueLocked(node)
                                waiter = node
                            }
                        }
                    }
                }
            }

            if canceled {
                throw OperationCanceledException(cancellationToken)
            }
            if let ex = timeoutError {
                throw ex
            }
            orderChecker.ReportViolation(violation)
            if let lockGuard = acquired {
                return lockGuard
            }

            let outcome = await AwaitWaiterNodePreservingContextAsync(waiter!!, remaining, cancellationToken)
            if outcome == WaitOutcome.Canceled {
                throw OperationCanceledException(cancellationToken)
            }
            if outcome == WaitOutcome.TimedOut {
                lock gate {
                    throw CreateTimeoutExceptionLocked("read", timeout)
                }
            }
        }
    }

    // Intentionally does NOT use ConfigureAwait(false) so ownership is always acquired
    // on the caller's SynchronizationContext / TaskScheduler rather than an internal pool thread.
    private async func WaitForWriteAsync(
        owner LockOwner,
        timeout TimeSpan,
        startTimestamp int64,
        operationName string?,
        cancellationToken CancellationToken
    ) Task[WriteLockGuard] {
        var registeredWriter = false
        lock gate {
            waitingWriters += 1
            registeredWriter = true
        }

        try {
            for {
                var violation LockOrderViolation? = nil
                var acquired WriteLockGuard? = nil
                var timeoutError TimeoutException? = nil
                var canceled = false
                var remaining = timeout
                var waiter WaiterNode? = nil

                lock gate {
                    if cancellationToken.IsCancellationRequested {
                        canceled = true
                    } else {
                        if timeout != Timeout.InfiniteTimeSpan {
                            let elapsed = timeProvider.GetElapsedTime(startTimestamp)
                            if elapsed >= timeout {
                                timeoutError = CreateTimeoutExceptionLocked("write", timeout)
                            } else {
                                remaining = timeout - elapsed
                            }
                        }

                        if timeoutError == nil {
                            let tid = Environment.CurrentManagedThreadId
                            ThrowIfAnyHeldByOwnerLocked(owner.Id, tid, "write")
                            violation = DetectOrderViolation(owner.Id, tid, false)
                            if violation == nil || !orderChecker.ThrowsOnViolation {
                                acquired = TryAcquireWriteForOwnerLocked(owner, tid, operationName)
                                if acquired != nil {
                                    waitingWriters -= 1
                                    registeredWriter = false
                                } else {
                                    let node = WaiterNode()
                                    unlockWaiters.EnqueueLocked(node)
                                    waiter = node
                                }
                            }
                        }
                    }
                }

                if canceled {
                    throw OperationCanceledException(cancellationToken)
                }
                if let ex = timeoutError {
                    throw ex
                }
                orderChecker.ReportViolation(violation)
                if let lockGuard = acquired {
                    return lockGuard
                }

                let outcome = await AwaitWaiterNodePreservingContextAsync(waiter!!, remaining, cancellationToken)
                if outcome == WaitOutcome.Canceled {
                    throw OperationCanceledException(cancellationToken)
                }
                if outcome == WaitOutcome.TimedOut {
                    lock gate {
                        throw CreateTimeoutExceptionLocked("write", timeout)
                    }
                }
            }
        } finally {
            if registeredWriter {
                var detached WaiterNode? = nil
                lock gate {
                    waitingWriters -= 1
                    if waitingWriters == 0 && !writerHeld {
                        detached = unlockWaiters.DetachAllLocked()
                    }
                }
                WaiterList.SignalAll(detached)
            }
        }
    }

    private async func AwaitWaiterNodePreservingContextAsync(
        waiter WaiterNode,
        remaining TimeSpan,
        cancellationToken CancellationToken
    ) Task[WaitOutcome] {
        var timer ITimer? = nil
        var cancelReg = default(CancellationTokenRegistration)

        try {
            if remaining != Timeout.InfiniteTimeSpan {
                timer = timeProvider.CreateTimer(
                    (_) -> {
                        lock gate {
                            unlockWaiters.RemoveLocked(waiter)
                        }
                        let _ = waiter.TryTimeout()
                    },
                    nil,
                    remaining,
                    Timeout.InfiniteTimeSpan
                )
            }

            if cancellationToken.CanBeCanceled {
                cancelReg = cancellationToken.Register(() -> {
                    lock gate {
                        unlockWaiters.RemoveLocked(waiter)
                    }
                    let _ = waiter.TryCancel()
                })
            }

            // Preserve captured SynchronizationContext / TaskScheduler so the retry runs on the caller's context.
            return await waiter.Completion.Task
        } finally {
            cancelReg.Dispose()
            timer?.Dispose()
            lock gate {
                unlockWaiters.RemoveLocked(waiter)
            }
        }
    }

    private func RemoveWaiter(node WaiterNode) {
        lock gate {
            unlockWaiters.RemoveLocked(node)
        }
    }

    internal func ReleaseRead(ownerId int64, ownerThreadId int32) {
        var detached WaiterNode? = nil
        lock gate {
            let key = (ownerId, ownerThreadId)
            if readDepths.TryGetValue(key, out let depth) {
                if depth <= 1 {
                    let _ = readDepths.Remove(key)
                } else {
                    readDepths[key] = depth - 1
                }
            }
            if totalReadDepth > 0 {
                totalReadDepth -= 1
            }
            if totalReadDepth == 0 {
                detached = unlockWaiters.DetachAllLocked()
            }
        }
        // Complete unlock notification waiters strictly outside the internal lock.
        WaiterList.SignalAll(detached)
    }

    internal func ReleaseWrite() {
        var detached WaiterNode? = nil
        lock gate {
            writerHeld = false
            writerOwnerId = 0L
            writerThreadId = 0
            writerOperation = nil
            detached = unlockWaiters.DetachAllLocked()
        }
        // Complete unlock notification waiters strictly outside the internal lock.
        WaiterList.SignalAll(detached)
    }

    private func TryAcquireReadForOwnerLocked(owner LockOwner, tid int32) ReadLockGuard? {
        if writerHeld {
            return nil
        }
        let key = (owner.Id, tid)
        let existingDepth = GetReadDepthLocked(owner.Id, tid)
        // Recursive reads by the same owner/thread proceed immediately even when a writer is queued.
        if existingDepth == 0 && waitingWriters > 0 {
            return nil
        }
        readDepths[key] = existingDepth + 1
        totalReadDepth += 1
        owner.IncrementActiveLocks()
        let orderGuard = TrackOrder(owner.Id, tid, true)
        return ReadLockGuard(this, owner, tid, orderGuard)
    }

    private func TryAcquireWriteForOwnerLocked(owner LockOwner, tid int32, operationName string?) WriteLockGuard? {
        if writerHeld || totalReadDepth > 0 {
            return nil
        }
        writerHeld = true
        writerOwnerId = owner.Id
        writerThreadId = tid
        writerOperation = operationName
        owner.IncrementActiveLocks()
        let orderGuard = TrackOrder(owner.Id, tid, false)
        return WriteLockGuard(this, owner, tid, orderGuard)
    }

    private func GetReadDepthLocked(ownerId int64, tid int32) int32 {
        if readDepths.TryGetValue((ownerId, tid), out let depth) {
            return depth
        }
        return 0
    }

    private func ThrowIfWriteHeldByOwnerLocked(ownerId int64, tid int32, requestedMode string) {
        if writerHeld && writerOwnerId == ownerId && writerThreadId == tid {
            throw LockRecursionException(
                "Cannot acquire $requestedMode lock on '$lockName' while the same thread holds the write lock."
            )
        }
    }

    private func ThrowIfAnyHeldByOwnerLocked(ownerId int64, tid int32, requestedMode string) {
        if writerHeld && writerOwnerId == ownerId && writerThreadId == tid {
            throw LockRecursionException(
                "Cannot acquire $requestedMode lock on '$lockName' while the same thread holds the write lock."
            )
        }
        if GetReadDepthLocked(ownerId, tid) > 0 {
            throw LockRecursionException(
                "Cannot acquire $requestedMode lock on '$lockName' while the same thread holds a read lock."
            )
        }
    }

    private func DetectOrderViolation(ownerId int64, tid int32, isRead bool) LockOrderViolation? {
        if let lockRank = rank {
            return orderChecker.DetectViolation(ownerId, tid, lockRank, this, lockName, isRead)
        }
        return nil
    }

    private func TrackOrder(ownerId int64, tid int32, isRead bool) IDisposable? {
        if let lockRank = rank {
            return orderChecker.TrackAcquired(ownerId, tid, lockRank, this, lockName, isRead)
        }
        return nil
    }

    private func CreateTimeoutExceptionLocked(mode string, timeout TimeSpan) TimeoutException {
        let holder = if writerHeld {
            if let op = writerOperation {
                "write holder='$op'"
            } else {
                "write lock held"
            }
        } else {
            "active readers=$totalReadDepth, waiting writers=$waitingWriters"
        }
        return TimeoutException("Timed out acquiring $mode lock '$lockName' after $timeout ($holder).")
    }

    private func ValidateTimeout(value TimeSpan, paramName string) {
        if value < TimeSpan.Zero && value != Timeout.InfiniteTimeSpan {
            throw ArgumentOutOfRangeException(paramName, "Lock timeout must be non-negative or Timeout.InfiniteTimeSpan.")
        }
    }
}

public class MutexLockGuard : IDisposable, IAsyncDisposable {
    private let owner OrderedMutex
    private let lockOwner LockOwner
    private let orderGuard IDisposable?
    private var released int32 = 0

    internal init(owner OrderedMutex, lockOwner LockOwner, orderGuard IDisposable?) {
        this.owner = owner
        this.lockOwner = lockOwner
        this.orderGuard = orderGuard
    }

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            orderGuard?.Dispose()
            LockOwnerContext.OnLockReleased(lockOwner)
            owner.Release()
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

// Non-poisoning ordered mutex composing LockOrderChecker, TimeProvider deadlines,
// and missed-wakeup-free zero-leak unlock notifications (e.g. event-interest mutex, managed-settings gate).
public class OrderedMutex {
    shared {
        public func CreateEventInterestMutex(
            timeProvider TimeProvider? = nil,
            orderChecker LockOrderChecker? = nil,
            name string = "event-interest-mutex"
        ) OrderedMutex ->
            OrderedMutex(
                name,
                LockRank.EventInterestMutex,
                timeProvider ?? TimeProvider.System,
                Timeout.InfiniteTimeSpan,
                orderChecker ?? LockOrderChecker.Default
            )

        public func CreateManagedSettingsCommitGate(
            timeProvider TimeProvider? = nil,
            orderChecker LockOrderChecker? = nil,
            name string = "managed-settings-commit-gate"
        ) OrderedMutex ->
            OrderedMutex(
                name,
                LockRank.ManagedSettingsCommitGate,
                timeProvider ?? TimeProvider.System,
                Timeout.InfiniteTimeSpan,
                orderChecker ?? LockOrderChecker.Default
            )
    }

    private let lockName string
    private let rank LockRank
    private let timeProvider TimeProvider
    private let defaultTimeout TimeSpan
    private let orderChecker LockOrderChecker
    private let gate object = Object()
    private let unlockWaiters WaiterList = WaiterList()
    private var held bool = false
    private var ownerId int64 = 0L
    private var ownerThreadId int32 = 0

    public init(
        name string,
        rank LockRank,
        timeProvider TimeProvider,
        defaultTimeout TimeSpan,
        orderChecker LockOrderChecker? = nil
    ) {
        ArgumentNullException.ThrowIfNull(name, "name")
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        if defaultTimeout < TimeSpan.Zero && defaultTimeout != Timeout.InfiniteTimeSpan {
            throw ArgumentOutOfRangeException("defaultTimeout", "Mutex timeout must be non-negative or Timeout.InfiniteTimeSpan.")
        }
        lockName = name
        this.rank = rank
        this.timeProvider = timeProvider
        this.defaultTimeout = defaultTimeout
        this.orderChecker = orderChecker ?? LockOrderChecker.Default
    }

    public prop Name string -> lockName
    public prop Rank LockRank -> rank

    public prop IsHeld bool {
        get {
            lock gate {
                return held
            }
        }
    }

    public prop PendingWaiterCount int32 {
        get {
            lock gate {
                return unlockWaiters.CountLocked
            }
        }
    }

    public func SubscribeUnlock() UnlockNotification {
        let node = WaiterNode()
        lock gate {
            unlockWaiters.EnqueueLocked(node)
        }
        return UnlockNotification(node, (n WaiterNode) -> RemoveWaiter(n))
    }

    public func TryAcquire() MutexLockGuard? {
        let owner = LockOwnerContext.GetOrCreateForAcquire()
        let tid = Environment.CurrentManagedThreadId
        var violation LockOrderViolation? = nil
        var acquired MutexLockGuard? = nil

        lock gate {
            if held && ownerId == owner.Id && ownerThreadId == tid {
                throw LockRecursionException("Cannot re-enter mutex '$lockName' on the same thread.")
            }
            violation = orderChecker.DetectViolation(owner.Id, tid, rank, this, lockName, false)
            if (violation == nil || !orderChecker.ThrowsOnViolation) && !held {
                held = true
                ownerId = owner.Id
                ownerThreadId = tid
                owner.IncrementActiveLocks()
                let orderGuard = orderChecker.TrackAcquired(owner.Id, tid, rank, this, lockName, false)
                acquired = MutexLockGuard(this, owner, orderGuard)
            }
        }

        orderChecker.ReportViolation(violation)
        return acquired
    }

    public func AcquireAsync() Task[MutexLockGuard] ->
        AcquireAsync(defaultTimeout, CancellationToken.None)

    public func AcquireAsync(cancellationToken CancellationToken) Task[MutexLockGuard] ->
        AcquireAsync(defaultTimeout, cancellationToken)

    // Non-async entry point so assigning the caller's LockOwner persists in the caller's ExecutionContext.
    public func AcquireAsync(timeout TimeSpan, cancellationToken CancellationToken) Task[MutexLockGuard] {
        if timeout < TimeSpan.Zero && timeout != Timeout.InfiniteTimeSpan {
            throw ArgumentOutOfRangeException("timeout", "Mutex timeout must be non-negative or Timeout.InfiniteTimeSpan.")
        }
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[MutexLockGuard](cancellationToken)
        }

        let startTimestamp = timeProvider.GetTimestamp()
        let owner = LockOwnerContext.GetOrCreateForAcquire()
        let tid = Environment.CurrentManagedThreadId
        var violation LockOrderViolation? = nil
        var acquired MutexLockGuard? = nil
        var zeroTimedOut = false

        lock gate {
            if held && ownerId == owner.Id && ownerThreadId == tid {
                throw LockRecursionException("Cannot re-enter mutex '$lockName' on the same thread.")
            }
            violation = orderChecker.DetectViolation(owner.Id, tid, rank, this, lockName, false)
            if violation == nil || !orderChecker.ThrowsOnViolation {
                if !held {
                    held = true
                    ownerId = owner.Id
                    ownerThreadId = tid
                    owner.IncrementActiveLocks()
                    let orderGuard = orderChecker.TrackAcquired(owner.Id, tid, rank, this, lockName, false)
                    acquired = MutexLockGuard(this, owner, orderGuard)
                } else if timeout == TimeSpan.Zero {
                    zeroTimedOut = true
                }
            }
        }

        orderChecker.ReportViolation(violation)
        if let lockGuard = acquired {
            return Task.FromResult(lockGuard)
        }
        if zeroTimedOut {
            throw TimeoutException("Timed out acquiring mutex '$lockName' after $timeout.")
        }
        return WaitForAcquireAsync(owner, timeout, startTimestamp, cancellationToken)
    }

    // Intentionally preserves captured SynchronizationContext / TaskScheduler.
    private async func WaitForAcquireAsync(
        owner LockOwner,
        timeout TimeSpan,
        startTimestamp int64,
        cancellationToken CancellationToken
    ) Task[MutexLockGuard] {
        for {
            var violation LockOrderViolation? = nil
            var acquired MutexLockGuard? = nil
            var timedOut = false
            var canceled = false
            var remaining = timeout
            var waiter WaiterNode? = nil

            lock gate {
                if cancellationToken.IsCancellationRequested {
                    canceled = true
                } else {
                    if timeout != Timeout.InfiniteTimeSpan {
                        let elapsed = timeProvider.GetElapsedTime(startTimestamp)
                        if elapsed >= timeout {
                            timedOut = true
                        } else {
                            remaining = timeout - elapsed
                        }
                    }

                    if !timedOut {
                        let tid = Environment.CurrentManagedThreadId
                        if held && ownerId == owner.Id && ownerThreadId == tid {
                            throw LockRecursionException("Cannot re-enter mutex '$lockName' on the same thread.")
                        }
                        violation = orderChecker.DetectViolation(owner.Id, tid, rank, this, lockName, false)
                        if violation == nil || !orderChecker.ThrowsOnViolation {
                            if !held {
                                held = true
                                ownerId = owner.Id
                                ownerThreadId = tid
                                owner.IncrementActiveLocks()
                                let orderGuard = orderChecker.TrackAcquired(owner.Id, tid, rank, this, lockName, false)
                                acquired = MutexLockGuard(this, owner, orderGuard)
                            } else {
                                let node = WaiterNode()
                                unlockWaiters.EnqueueLocked(node)
                                waiter = node
                            }
                        }
                    }
                }
            }

            if canceled {
                throw OperationCanceledException(cancellationToken)
            }
            if timedOut {
                throw TimeoutException("Timed out acquiring mutex '$lockName' after $timeout.")
            }
            orderChecker.ReportViolation(violation)
            if let lockGuard = acquired {
                return lockGuard
            }

            let outcome = await AwaitWaiterNodePreservingContextAsync(waiter!!, remaining, cancellationToken)
            if outcome == WaitOutcome.Canceled {
                throw OperationCanceledException(cancellationToken)
            }
            if outcome == WaitOutcome.TimedOut {
                throw TimeoutException("Timed out acquiring mutex '$lockName' after $timeout.")
            }
        }
    }

    private async func AwaitWaiterNodePreservingContextAsync(
        waiter WaiterNode,
        remaining TimeSpan,
        cancellationToken CancellationToken
    ) Task[WaitOutcome] {
        var timer ITimer? = nil
        var cancelReg = default(CancellationTokenRegistration)

        try {
            if remaining != Timeout.InfiniteTimeSpan {
                timer = timeProvider.CreateTimer(
                    (_) -> {
                        lock gate {
                            unlockWaiters.RemoveLocked(waiter)
                        }
                        let _ = waiter.TryTimeout()
                    },
                    nil,
                    remaining,
                    Timeout.InfiniteTimeSpan
                )
            }

            if cancellationToken.CanBeCanceled {
                cancelReg = cancellationToken.Register(() -> {
                    lock gate {
                        unlockWaiters.RemoveLocked(waiter)
                    }
                    let _ = waiter.TryCancel()
                })
            }

            return await waiter.Completion.Task
        } finally {
            cancelReg.Dispose()
            timer?.Dispose()
            lock gate {
                unlockWaiters.RemoveLocked(waiter)
            }
        }
    }

    private func RemoveWaiter(node WaiterNode) {
        lock gate {
            unlockWaiters.RemoveLocked(node)
        }
    }

    internal func Release() {
        var detached WaiterNode? = nil
        lock gate {
            held = false
            ownerId = 0L
            ownerThreadId = 0
            detached = unlockWaiters.DetachAllLocked()
        }
        WaiterList.SignalAll(detached)
    }
}
