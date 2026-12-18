package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

public enum OutboundCloseOutcome {
    Quiesced,
    Tombstone,
    Reentrant,
    TimedOut
}

public data class OutboundCloseResult(
    Outcome OutboundCloseOutcome,
    InFlightCount int32,
    Elapsed TimeSpan
) {
    public prop IsQuiesced bool ->
        Outcome == OutboundCloseOutcome.Quiesced || Outcome == OutboundCloseOutcome.Tombstone

    public prop IsTombstone bool -> Outcome == OutboundCloseOutcome.Tombstone
    public prop IsReentrant bool -> Outcome == OutboundCloseOutcome.Reentrant
    public prop IsTimedOut bool -> Outcome == OutboundCloseOutcome.TimedOut
}

public class OutboundDispatchLease : IDisposable, IAsyncDisposable {
    private let owner OutboundGate
    private let dispatchThreadId int32
    private var released int32 = 0

    internal init(owner OutboundGate, dispatchThreadId int32) {
        this.owner = owner
        this.dispatchThreadId = dispatchThreadId
    }

    public prop DispatchThreadId int32 -> dispatchThreadId

    public func Dispose() {
        if Interlocked.Exchange(ref released, 1) == 0 {
            owner.EndDispatch(dispatchThreadId)
        }
    }

    public func DisposeAsync() ValueTask {
        Dispose()
        return ValueTask.CompletedTask
    }
}

// P6 outbound gate for foreign callbacks:
// - Tracks active dispatching thread(s) and in-flight callback count.
// - Close / CloseAsync stops new dispatches synchronously under the gate, waits bounded
//   by an explicit finite TimeProvider budget for running callbacks, detects re-entrant close
//   on the dispatching thread without deadlocking, and leaves a tombstone for late closers.
// - Uses per-waiter unlinkable nodes so cancelled/timed-out closes retain zero waiter state,
//   and completes waiters strictly outside internal locks.
public class OutboundGate {
    private class CloseWaiter : WaiterNode {
        internal let StartTimestamp int64
        internal let Budget TimeSpan
        internal let Token CancellationToken

        internal init(startTimestamp int64, budget TimeSpan, token CancellationToken) {
            StartTimestamp = startTimestamp
            Budget = budget
            Token = token
        }

        internal func ResolveTimeout() {
            if Token.IsCancellationRequested {
                let _ = TryCancel()
            } else {
                let _ = TryTimeout()
            }
        }
    }

    shared {
        public prop DefaultCloseTimeout TimeSpan -> LockTimeouts.OutboundClose

        public func CreateTombstone(timeProvider TimeProvider? = nil) OutboundGate ->
            OutboundGate(timeProvider ?? TimeProvider.System, true)
    }

    private let timeProvider TimeProvider
    private let gate object = Object()
    private let closeWaiters WaiterList = WaiterList()
    private var closed bool = false
    private var tombstoned bool = false
    private var inFlightCount int32 = 0
    private var primaryThreadId int32 = 0
    private var primaryThreadDepth int32 = 0
    private var otherThreads Dictionary[int32, int32]? = nil

    public init() {
        timeProvider = TimeProvider.System
    }

    public init(timeProvider TimeProvider) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
    }

    private init(timeProvider TimeProvider, startTombstoned bool) {
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        this.timeProvider = timeProvider
        closed = startTombstoned
        tombstoned = startTombstoned
    }

    public prop IsClosed bool {
        get {
            lock gate {
                return closed
            }
        }
    }

    public prop IsTombstone bool {
        get {
            lock gate {
                return tombstoned
            }
        }
    }

    public prop InFlightCount int32 {
        get {
            lock gate {
                return inFlightCount
            }
        }
    }

    public prop PendingWaiterCount int32 {
        get {
            lock gate {
                return closeWaiters.CountLocked
            }
        }
    }

    public prop DispatchingThreadId int32? {
        get {
            lock gate {
                if primaryThreadDepth > 0 {
                    return primaryThreadId
                }
                return nil
            }
        }
    }

    public prop IsCurrentThreadDispatching bool {
        get {
            let tid = Environment.CurrentManagedThreadId
            lock gate {
                return IsThreadDispatchingLocked(tid)
            }
        }
    }

    public func TryBeginDispatch() OutboundDispatchLease? {
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            if closed {
                return nil
            }
            let lease = OutboundDispatchLease(this, tid)
            inFlightCount += 1
            if primaryThreadDepth == 0 || primaryThreadId == tid {
                primaryThreadId = tid
                primaryThreadDepth += 1
            } else {
                if otherThreads == nil {
                    otherThreads = Dictionary[int32, int32]()
                }
                let threads = otherThreads!!
                if threads.TryGetValue(tid, out let existing) {
                    threads[tid] = existing + 1
                } else {
                    threads[tid] = 1
                }
            }
            return lease
        }
    }

    public func TryDispatch(callback Action) bool {
        ArgumentNullException.ThrowIfNull(callback, "callback")
        let lease = TryBeginDispatch()
        if lease == nil {
            return false
        }
        try {
            callback()
            return true
        } finally {
            lease.Dispose()
        }
    }

    public func StopDispatches() {
        lock gate {
            closed = true
        }
    }

    public func Close() OutboundCloseResult {
        let tid = Environment.CurrentManagedThreadId
        lock gate {
            if tombstoned {
                return OutboundCloseResult(OutboundCloseOutcome.Tombstone, 0, TimeSpan.Zero)
            }
            closed = true
            if IsThreadDispatchingLocked(tid) {
                return OutboundCloseResult(OutboundCloseOutcome.Reentrant, inFlightCount, TimeSpan.Zero)
            }
            if inFlightCount == 0 {
                tombstoned = true
                return OutboundCloseResult(OutboundCloseOutcome.Quiesced, 0, TimeSpan.Zero)
            }
            return OutboundCloseResult(OutboundCloseOutcome.TimedOut, inFlightCount, TimeSpan.Zero)
        }
    }

    public func CloseAsync(budget TimeSpan) Task[OutboundCloseResult] ->
        CloseAsync(budget, CancellationToken.None)

    public func CloseAsync(budget TimeSpan, cancellationToken CancellationToken) Task[OutboundCloseResult] {
        if budget < TimeSpan.Zero || budget == Timeout.InfiniteTimeSpan {
            throw ArgumentOutOfRangeException("budget", "Close budget must be a finite, non-negative TimeSpan.")
        }

        let tid = Environment.CurrentManagedThreadId
        let startTimestamp = timeProvider.GetTimestamp()
        var waiter CloseWaiter

        lock gate {
            if tombstoned {
                return Task.FromResult(OutboundCloseResult(OutboundCloseOutcome.Tombstone, 0, TimeSpan.Zero))
            }
            closed = true
            if IsThreadDispatchingLocked(tid) {
                return Task.FromResult(OutboundCloseResult(OutboundCloseOutcome.Reentrant, inFlightCount, TimeSpan.Zero))
            }
            if inFlightCount == 0 {
                tombstoned = true
                return Task.FromResult(OutboundCloseResult(OutboundCloseOutcome.Quiesced, 0, TimeSpan.Zero))
            }
            if budget == TimeSpan.Zero {
                return Task.FromResult(OutboundCloseResult(OutboundCloseOutcome.TimedOut, inFlightCount, TimeSpan.Zero))
            }
            if cancellationToken.IsCancellationRequested {
                return Task.FromCanceled[OutboundCloseResult](cancellationToken)
            }
            waiter = CloseWaiter(startTimestamp, budget, cancellationToken)
            closeWaiters.EnqueueLocked(waiter)
        }

        return AwaitQuiescenceAsync(waiter, budget, startTimestamp, cancellationToken)
    }

    private async func AwaitQuiescenceAsync(
        waiter CloseWaiter,
        budget TimeSpan,
        startTimestamp int64,
        cancellationToken CancellationToken
    ) Task[OutboundCloseResult] {
        let deadline = BudgetDeadline(timeProvider, startTimestamp, budget, () -> TimeoutWaiter(waiter))
        var cancelReg = default(CancellationTokenRegistration)

        try {
            if cancellationToken.CanBeCanceled {
                cancelReg = cancellationToken.Register(() -> {
                    if TryUnlinkWaiter(waiter) {
                        let _ = waiter.TryCancel()
                    }
                })
            }

            if !cancellationToken.IsCancellationRequested {
                deadline.Arm()
            }
            let outcome = await waiter.Completion.Task.ConfigureAwait(false)
            if outcome == WaitOutcome.Canceled {
                throw OperationCanceledException(cancellationToken)
            }
            if outcome == WaitOutcome.TimedOut {
                let elapsed = timeProvider.GetElapsedTime(startTimestamp)
                var remainingInFlight int32 = 0
                lock gate {
                    remainingInFlight = inFlightCount
                }
                return OutboundCloseResult(OutboundCloseOutcome.TimedOut, remainingInFlight, elapsed)
            }
            return FinalizeQuiesced(startTimestamp)
        } finally {
            cancelReg.Dispose()
            deadline.Dispose()
            lock gate {
                closeWaiters.RemoveLocked(waiter)
            }
        }
    }

    private func TryUnlinkWaiter(waiter WaiterNode) bool {
        lock gate {
            return closeWaiters.RemoveLocked(waiter)
        }
    }

    private func TimeoutWaiter(waiter CloseWaiter) {
        if TryUnlinkWaiter(waiter) {
            waiter.ResolveTimeout()
        }
    }

    private func FinalizeQuiesced(startTimestamp int64) OutboundCloseResult {
        let elapsed = timeProvider.GetElapsedTime(startTimestamp)
        lock gate {
            if tombstoned {
                return OutboundCloseResult(OutboundCloseOutcome.Tombstone, 0, elapsed)
            }
            tombstoned = true
            return OutboundCloseResult(OutboundCloseOutcome.Quiesced, 0, elapsed)
        }
    }

    internal func EndDispatch(dispatchThreadId int32) {
        var detached WaiterNode? = nil
        var drainedTimestamp int64 = 0L
        lock gate {
            inFlightCount -= 1
            if primaryThreadId == dispatchThreadId && primaryThreadDepth > 0 {
                primaryThreadDepth -= 1
                if primaryThreadDepth == 0 {
                    primaryThreadId = 0
                    PromotePrimaryThreadLocked()
                }
            } else if let threads = otherThreads {
                if threads.TryGetValue(dispatchThreadId, out let depth) {
                    if depth <= 1 {
                        let _ = threads.Remove(dispatchThreadId)
                    } else {
                        threads[dispatchThreadId] = depth - 1
                    }
                }
            }

            if closed && inFlightCount == 0 {
                detached = closeWaiters.DetachAllLocked()
                if detached != nil {
                    drainedTimestamp = timeProvider.GetTimestamp()
                }
            }
        }
        // Detachment owns resolution; a delayed timer cannot beat a timely drain.
        var node = detached
        while node != nil {
            let next = node.Next
            node.Next = nil
            if node is CloseWaiter waiter {
                if timeProvider.GetElapsedTime(waiter.StartTimestamp, drainedTimestamp) >= waiter.Budget {
                    waiter.ResolveTimeout()
                } else {
                    let _ = waiter.TrySignal()
                }
            }
            node = next
        }
    }

    private func IsThreadDispatchingLocked(tid int32) bool {
        if primaryThreadDepth > 0 && primaryThreadId == tid {
            return true
        }
        if let threads = otherThreads {
            if threads.TryGetValue(tid, out let depth) && depth > 0 {
                return true
            }
        }
        return false
    }

    private func PromotePrimaryThreadLocked() {
        if let threads = otherThreads {
            if threads.Count > 0 {
                for kv in threads {
                    primaryThreadId = kv.Key
                    primaryThreadDepth = kv.Value
                    let _ = threads.Remove(kv.Key)
                    return
                }
            }
        }
    }
}
