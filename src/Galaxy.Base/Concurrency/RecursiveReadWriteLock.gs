package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

// Subscribe-before-attempt unlock notification (P9).
// A waiter that subscribes before attempting acquisition is guaranteed to be woken
// by any unlock that lands in the window between sign-up and attempt.
public class UnlockNotification {
    private let signal Task

    internal init(signal Task) {
        this.signal = signal
    }

    public prop IsNotified bool -> signal.IsCompleted

    public func WaitAsync() Task -> signal

    public func WaitAsync(cancellationToken CancellationToken) Task ->
        signal.WaitAsync(cancellationToken)
}

public class ReadLockGuard : IDisposable, IAsyncDisposable {
    private let owner RecursiveReadWriteLock
    private let ownerThreadId int32
    private let orderGuard IDisposable?
    private var released int32 = 0

    internal init(owner RecursiveReadWriteLock, ownerThreadId int32, orderGuard IDisposable?) {
        this.owner = owner
        this.ownerThreadId = ownerThreadId
        this.orderGuard = orderGuard
    }

    public prop OwnerThreadId int32 -> ownerThreadId

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            orderGuard?.Dispose()
            owner.ReleaseRead(ownerThreadId)
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

public class WriteLockGuard : IDisposable, IAsyncDisposable {
    private let owner RecursiveReadWriteLock
    private let ownerThreadId int32
    private let orderGuard IDisposable?
    private var released int32 = 0

    internal init(owner RecursiveReadWriteLock, ownerThreadId int32, orderGuard IDisposable?) {
        this.owner = owner
        this.ownerThreadId = ownerThreadId
        this.orderGuard = orderGuard
    }

    public prop OwnerThreadId int32 -> ownerThreadId

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            orderGuard?.Dispose()
            owner.ReleaseWrite()
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

// P9 non-poisoning recursive-read reader/writer lock:
// - Tracks per-thread read depth and writer owner thread (+ optional diagnostic operation name).
// - Nested reads on a thread already holding a read lock proceed immediately even while a writer
//   is queued (writer-preference fairness for new readers without deadlocking recursive reads).
// - A read requested while the same thread holds the write lock, or a write requested while the
//   same thread holds a read or write lock, is rejected immediately with LockRecursionException.
// - A fault inside a held guard disposes cleanly without poisoning the lock.
// - Bounded acquisition runs through injected TimeProvider (30 s default for session locks).
// - Integrates with LockOrderChecker and exposes missed-wakeup-free unlock notifications.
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
    private let readDepths Dictionary[int32, int32] = Dictionary[int32, int32]()
    private var totalReadDepth int32 = 0
    private var writerHeld bool = false
    private var writerThreadId int32 = 0
    private var writerOperation string? = nil
    private var waitingWriters int32 = 0
    private var unlockSignal TaskCompletionSource? = nil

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
            let tid = Environment.CurrentManagedThreadId
            lock gate {
                return GetThreadReadDepthLocked(tid)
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
            let tid = Environment.CurrentManagedThreadId
            lock gate {
                return writerHeld && writerThreadId == tid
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

    public prop CurrentWriterOperation string? {
        get {
            lock gate {
                return writerOperation
            }
        }
    }

    public func SubscribeUnlock() UnlockNotification {
        lock gate {
            return UnlockNotification(SubscribeUnlockLocked())
        }
    }

    public func TryAcquireRead() ReadLockGuard? {
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            ThrowIfWriteHeldByCurrentThreadLocked(tid, "read")
            CheckOrderForCurrentThread(true)
            return TryAcquireReadUnlockedForThreadLocked(tid)
        }
    }

    public func TryAcquireWrite(operationName string? = nil) WriteLockGuard? {
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            ThrowIfAnyHeldByCurrentThreadLocked(tid, "write")
            CheckOrderForCurrentThread(false)
            return TryAcquireWriteForThreadLocked(tid, operationName)
        }
    }

    public func AcquireReadAsync() Task[ReadLockGuard] ->
        AcquireReadAsync(defaultTimeout, CancellationToken.None)

    public func AcquireReadAsync(cancellationToken CancellationToken) Task[ReadLockGuard] ->
        AcquireReadAsync(defaultTimeout, cancellationToken)

    public func AcquireReadAsync(timeout TimeSpan, cancellationToken CancellationToken) Task[ReadLockGuard] {
        ValidateTimeout(timeout, "timeout")
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            ThrowIfWriteHeldByCurrentThreadLocked(tid, "read")
            CheckOrderForCurrentThread(true)
            if let lockGuard = TryAcquireReadUnlockedForThreadLocked(tid) {
                return Task.FromResult(lockGuard)
            }
            if timeout == TimeSpan.Zero {
                throw CreateTimeoutException("read", timeout)
            }
        }
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[ReadLockGuard](cancellationToken)
        }
        return WaitForReadAsync(timeout, cancellationToken)
    }

    public func AcquireWriteAsync(operationName string? = nil) Task[WriteLockGuard] ->
        AcquireWriteAsync(defaultTimeout, operationName, CancellationToken.None)

    public func AcquireWriteAsync(operationName string?, cancellationToken CancellationToken) Task[WriteLockGuard] ->
        AcquireWriteAsync(defaultTimeout, operationName, cancellationToken)

    public func AcquireWriteAsync(
        timeout TimeSpan,
        operationName string?,
        cancellationToken CancellationToken
    ) Task[WriteLockGuard] {
        ValidateTimeout(timeout, "timeout")
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            ThrowIfAnyHeldByCurrentThreadLocked(tid, "write")
            CheckOrderForCurrentThread(false)
            if let lockGuard = TryAcquireWriteForThreadLocked(tid, operationName) {
                return Task.FromResult(lockGuard)
            }
            if timeout == TimeSpan.Zero {
                throw CreateTimeoutException("write", timeout)
            }
        }
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[WriteLockGuard](cancellationToken)
        }
        return WaitForWriteAsync(timeout, operationName, cancellationToken)
    }

    private async func WaitForReadAsync(
        timeout TimeSpan,
        cancellationToken CancellationToken
    ) Task[ReadLockGuard] {
        var timedOut int32 = 0
        var timeoutTcs TaskCompletionSource? = nil
        var timer ITimer? = nil

        if timeout != Timeout.InfiniteTimeSpan {
            let localTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            timeoutTcs = localTcs
            timer = timeProvider.CreateTimer(
                (_) -> {
                    let _ = Interlocked.Exchange(ref timedOut, 1)
                    let _ = localTcs.TrySetResult()
                },
                nil,
                timeout,
                Timeout.InfiniteTimeSpan
            )
        }

        try {
            for {
                var waitSignal Task
                lock gate {
                    let tid = Environment.CurrentManagedThreadId
                    ThrowIfWriteHeldByCurrentThreadLocked(tid, "read")
                    CheckOrderForCurrentThread(true)
                    if let lockGuard = TryAcquireReadUnlockedForThreadLocked(tid) {
                        return lockGuard
                    }
                    if Volatile.Read(in timedOut) != 0 {
                        throw CreateTimeoutException("read", timeout)
                    }
                    waitSignal = SubscribeUnlockLocked()
                }

                if let tcs = timeoutTcs {
                    let completed = await Task.WhenAny(waitSignal, tcs.Task).WaitAsync(cancellationToken).ConfigureAwait(false)
                    if Volatile.Read(in timedOut) != 0 || Object.ReferenceEquals(completed, tcs.Task) {
                        lock gate {
                            throw CreateTimeoutException("read", timeout)
                        }
                    }
                } else {
                    await waitSignal.WaitAsync(cancellationToken).ConfigureAwait(false)
                }
            }
        } finally {
            timer?.Dispose()
        }
    }

    private async func WaitForWriteAsync(
        timeout TimeSpan,
        operationName string?,
        cancellationToken CancellationToken
    ) Task[WriteLockGuard] {
        var timedOut int32 = 0
        var timeoutTcs TaskCompletionSource? = nil
        var timer ITimer? = nil

        if timeout != Timeout.InfiniteTimeSpan {
            let localTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            timeoutTcs = localTcs
            timer = timeProvider.CreateTimer(
                (_) -> {
                    let _ = Interlocked.Exchange(ref timedOut, 1)
                    let _ = localTcs.TrySetResult()
                },
                nil,
                timeout,
                Timeout.InfiniteTimeSpan
            )
        }

        var registeredWriter = false
        lock gate {
            waitingWriters += 1
            registeredWriter = true
        }

        try {
            for {
                var waitSignal Task
                lock gate {
                    let tid = Environment.CurrentManagedThreadId
                    ThrowIfAnyHeldByCurrentThreadLocked(tid, "write")
                    CheckOrderForCurrentThread(false)
                    if let lockGuard = TryAcquireWriteForThreadLocked(tid, operationName) {
                        waitingWriters -= 1
                        registeredWriter = false
                        return lockGuard
                    }
                    if Volatile.Read(in timedOut) != 0 {
                        throw CreateTimeoutException("write", timeout)
                    }
                    waitSignal = SubscribeUnlockLocked()
                }

                if let tcs = timeoutTcs {
                    let completed = await Task.WhenAny(waitSignal, tcs.Task).WaitAsync(cancellationToken).ConfigureAwait(false)
                    if Volatile.Read(in timedOut) != 0 || Object.ReferenceEquals(completed, tcs.Task) {
                        lock gate {
                            throw CreateTimeoutException("write", timeout)
                        }
                    }
                } else {
                    await waitSignal.WaitAsync(cancellationToken).ConfigureAwait(false)
                }
            }
        } finally {
            timer?.Dispose()
            if registeredWriter {
                var toNotify TaskCompletionSource? = nil
                lock gate {
                    waitingWriters -= 1
                    if waitingWriters == 0 && !writerHeld {
                        toNotify = DetachUnlockSignalLocked()
                    }
                }
                let _ = toNotify?.TrySetResult()
            }
        }
    }

    internal func ReleaseRead(ownerThreadId int32) {
        var toNotify TaskCompletionSource? = nil
        lock gate {
            if readDepths.TryGetValue(ownerThreadId, out let depth) {
                if depth <= 1 {
                    let _ = readDepths.Remove(ownerThreadId)
                } else {
                    readDepths[ownerThreadId] = depth - 1
                }
            }
            if totalReadDepth > 0 {
                totalReadDepth -= 1
            }
            if totalReadDepth == 0 {
                toNotify = DetachUnlockSignalLocked()
            }
        }
        // Complete unlock notification waiters strictly outside the internal lock.
        let _ = toNotify?.TrySetResult()
    }

    internal func ReleaseWrite() {
        var toNotify TaskCompletionSource? = nil
        lock gate {
            writerHeld = false
            writerThreadId = 0
            writerOperation = nil
            toNotify = DetachUnlockSignalLocked()
        }
        // Complete unlock notification waiters strictly outside the internal lock.
        let _ = toNotify?.TrySetResult()
    }

    private func TryAcquireReadUnlockedForThreadLocked(tid int32) ReadLockGuard? {
        if writerHeld {
            return nil
        }
        let existingDepth = GetThreadReadDepthLocked(tid)
        // Recursive reads proceed immediately even when a writer is queued.
        if existingDepth == 0 && waitingWriters > 0 {
            return nil
        }
        readDepths[tid] = existingDepth + 1
        totalReadDepth += 1
        let orderGuard = TrackOrderForCurrentThread(true)
        return ReadLockGuard(this, tid, orderGuard)
    }

    private func TryAcquireWriteForThreadLocked(tid int32, operationName string?) WriteLockGuard? {
        if writerHeld || totalReadDepth > 0 {
            return nil
        }
        writerHeld = true
        writerThreadId = tid
        writerOperation = operationName
        let orderGuard = TrackOrderForCurrentThread(false)
        return WriteLockGuard(this, tid, orderGuard)
    }

    private func GetThreadReadDepthLocked(tid int32) int32 {
        if readDepths.TryGetValue(tid, out let depth) {
            return depth
        }
        return 0
    }

    private func ThrowIfWriteHeldByCurrentThreadLocked(tid int32, requestedMode string) {
        if writerHeld && writerThreadId == tid {
            throw LockRecursionException(
                "Cannot acquire $requestedMode lock on '$lockName' while the same thread holds the write lock."
            )
        }
    }

    private func ThrowIfAnyHeldByCurrentThreadLocked(tid int32, requestedMode string) {
        if writerHeld && writerThreadId == tid {
            throw LockRecursionException(
                "Cannot acquire $requestedMode lock on '$lockName' while the same thread holds the write lock."
            )
        }
        if GetThreadReadDepthLocked(tid) > 0 {
            throw LockRecursionException(
                "Cannot acquire $requestedMode lock on '$lockName' while the same thread holds a read lock."
            )
        }
    }

    private func CheckOrderForCurrentThread(isRead bool) {
        if let lockRank = rank {
            orderChecker.CheckCanAcquire(lockRank, this, lockName, isRead)
        }
    }

    private func TrackOrderForCurrentThread(isRead bool) IDisposable? {
        if let lockRank = rank {
            return orderChecker.TrackAcquired(lockRank, this, lockName, isRead)
        }
        return nil
    }

    private func SubscribeUnlockLocked() Task {
        if unlockSignal == nil {
            unlockSignal = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        }
        return unlockSignal!!.Task
    }

    private func DetachUnlockSignalLocked() TaskCompletionSource? {
        let signal = unlockSignal
        unlockSignal = nil
        return signal
    }

    private func CreateTimeoutException(mode string, timeout TimeSpan) TimeoutException {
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
    private let orderGuard IDisposable?
    private var released int32 = 0

    internal init(owner OrderedMutex, orderGuard IDisposable?) {
        this.owner = owner
        this.orderGuard = orderGuard
    }

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            orderGuard?.Dispose()
            owner.Release()
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

// Non-poisoning ordered mutex composing LockOrderChecker, TimeProvider deadlines,
// and missed-wakeup-free unlock notifications (e.g. event-interest mutex, managed-settings gate).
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
    private var held bool = false
    private var ownerThreadId int32 = 0
    private var unlockSignal TaskCompletionSource? = nil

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

    public func SubscribeUnlock() UnlockNotification {
        lock gate {
            return UnlockNotification(SubscribeUnlockLocked())
        }
    }

    public func TryAcquire() MutexLockGuard? {
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            if held && ownerThreadId == tid {
                throw LockRecursionException("Cannot re-enter mutex '$lockName' on the same thread.")
            }
            orderChecker.CheckCanAcquire(rank, this, lockName, false)
            if held {
                return nil
            }
            held = true
            ownerThreadId = tid
            let orderGuard = orderChecker.TrackAcquired(rank, this, lockName, false)
            return MutexLockGuard(this, orderGuard)
        }
    }

    public func AcquireAsync() Task[MutexLockGuard] ->
        AcquireAsync(defaultTimeout, CancellationToken.None)

    public func AcquireAsync(cancellationToken CancellationToken) Task[MutexLockGuard] ->
        AcquireAsync(defaultTimeout, cancellationToken)

    public func AcquireAsync(timeout TimeSpan, cancellationToken CancellationToken) Task[MutexLockGuard] {
        if timeout < TimeSpan.Zero && timeout != Timeout.InfiniteTimeSpan {
            throw ArgumentOutOfRangeException("timeout", "Mutex timeout must be non-negative or Timeout.InfiniteTimeSpan.")
        }
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            if held && ownerThreadId == tid {
                throw LockRecursionException("Cannot re-enter mutex '$lockName' on the same thread.")
            }
            orderChecker.CheckCanAcquire(rank, this, lockName, false)
            if !held {
                held = true
                ownerThreadId = tid
                let orderGuard = orderChecker.TrackAcquired(rank, this, lockName, false)
                return Task.FromResult(MutexLockGuard(this, orderGuard))
            }
            if timeout == TimeSpan.Zero {
                throw TimeoutException("Timed out acquiring mutex '$lockName' after $timeout.")
            }
        }
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[MutexLockGuard](cancellationToken)
        }
        return WaitForAcquireAsync(timeout, cancellationToken)
    }

    private async func WaitForAcquireAsync(
        timeout TimeSpan,
        cancellationToken CancellationToken
    ) Task[MutexLockGuard] {
        var timedOut int32 = 0
        var timeoutTcs TaskCompletionSource? = nil
        var timer ITimer? = nil

        if timeout != Timeout.InfiniteTimeSpan {
            let localTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            timeoutTcs = localTcs
            timer = timeProvider.CreateTimer(
                (_) -> {
                    let _ = Interlocked.Exchange(ref timedOut, 1)
                    let _ = localTcs.TrySetResult()
                },
                nil,
                timeout,
                Timeout.InfiniteTimeSpan
            )
        }

        try {
            for {
                var waitSignal Task
                lock gate {
                    let tid = Environment.CurrentManagedThreadId
                    if held && ownerThreadId == tid {
                        throw LockRecursionException("Cannot re-enter mutex '$lockName' on the same thread.")
                    }
                    orderChecker.CheckCanAcquire(rank, this, lockName, false)
                    if !held {
                        held = true
                        ownerThreadId = tid
                        let orderGuard = orderChecker.TrackAcquired(rank, this, lockName, false)
                        return MutexLockGuard(this, orderGuard)
                    }
                    if Volatile.Read(in timedOut) != 0 {
                        throw TimeoutException("Timed out acquiring mutex '$lockName' after $timeout.")
                    }
                    waitSignal = SubscribeUnlockLocked()
                }

                if let tcs = timeoutTcs {
                    let completed = await Task.WhenAny(waitSignal, tcs.Task).WaitAsync(cancellationToken).ConfigureAwait(false)
                    if Volatile.Read(in timedOut) != 0 || Object.ReferenceEquals(completed, tcs.Task) {
                        throw TimeoutException("Timed out acquiring mutex '$lockName' after $timeout.")
                    }
                } else {
                    await waitSignal.WaitAsync(cancellationToken).ConfigureAwait(false)
                }
            }
        } finally {
            timer?.Dispose()
        }
    }

    internal func Release() {
        var toNotify TaskCompletionSource? = nil
        lock gate {
            held = false
            ownerThreadId = 0
            toNotify = unlockSignal
            unlockSignal = nil
        }
        let _ = toNotify?.TrySetResult()
    }

    private func SubscribeUnlockLocked() Task {
        if unlockSignal == nil {
            unlockSignal = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        }
        return unlockSignal!!.Task
    }
}
