package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Reflection
import System.Threading
import System.Threading.Tasks
import Xunit

public class RecursiveReadWriteLockTests {
    private class ReenteringContext : SynchronizationContext {
        private let onPost Action

        internal init(onPost Action) {
            this.onPost = onPost
        }

        public override func Post(callback SendOrPostCallback, state object?) {
            onPost()
            callback(state)
        }
    }

    @Fact
    public async func NestedReadInSameFlowProceedsWhileWriterIsQueuedAndNewReadersWait() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateRegistryMapLock(clock, LockOrderChecker(true))
        let outerHeld = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let writerQueuedEvent = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let nestedDepthObserved = SetOnce[int32]()
        let asyncDepthObserved = SetOnce[int32]()
        var readerFault Exception? = nil

        // Keep the outer and nested reads in one logical flow.
        let readerThread = DedicatedThreadFactory.Create("p9-nested-reader", () -> {
            try {
                using let ownerScope = LockOwnerScope.Enter()
                using let outerRead = rwLock.TryAcquireRead()!!
                Assert.Equal(1, rwLock.CurrentReadDepth)
                Assert.Equal(1, rwLock.TotalReadCount)
                outerHeld.SetResult()

                writerQueuedEvent.Task.GetAwaiter().GetResult()

                // Nested reads on the SAME thread proceed IMMEDIATELY even while a writer is queued.
                using let nestedTry = rwLock.TryAcquireRead()!!
                let _ = nestedDepthObserved.TrySet(rwLock.CurrentReadDepth)

                let nestedAsyncTask = rwLock.AcquireReadAsync()
                Assert.True(nestedAsyncTask.IsCompletedSuccessfully)
                using let nestedAsync = nestedAsyncTask.GetAwaiter().GetResult()
                let _ = asyncDepthObserved.TrySet(rwLock.CurrentReadDepth)

            } catch (ex Exception) {
                readerFault = ex
                let _ = outerHeld.TrySetResult()
            }
        })
        readerThread.Start()
        using let tasks = OwnedTaskScope(clock)
        let writerQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let writerEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseWriter = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        var writerHandle OwnedTaskHandle? = nil
        try {
            await outerHeld.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Null(readerFault)
            writerHandle = tasks.Spawn(async (ct) -> {
                using let ownerScope = LockOwnerScope.Enter()
                let task = rwLock.AcquireWriteAsync("replace-entry", ct)
                writerQueued.SetResult()
                using let writeGuard = await task
                writerEntered.SetResult()
                await releaseWriter.Task
            })

            await writerQueued.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(1, rwLock.WaitingWriterCount)
            Assert.False(writerEntered.Task.IsCompleted)
            Assert.Null(rwLock.TryAcquireRead())

            // The reader performs its nested reads before releasing the outer guard.
            writerQueuedEvent.SetResult()
            await writerEntered.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.True(rwLock.IsWriteLockHeld)
            Assert.Equal("replace-entry", rwLock.CurrentWriterOperation)
        } finally {
            let _ = writerQueuedEvent.TrySetResult()
            releaseWriter.SetResult()
            Assert.True(readerThread.Join(TestLiveness.Watchdog))
        }
        Assert.Null(readerFault)
        Assert.Equal(2, nestedDepthObserved.Value)
        Assert.Equal(3, asyncDepthObserved.Value)
        await writerHandle.Completion.WaitAsync(TestLiveness.Watchdog)
        Assert.False(rwLock.IsWriteLockHeld)
        Assert.Null(rwLock.CurrentWriterOperation)
    }

    @Fact
    public async func ReadWhileSameFlowHoldsWriteLockAndIllegalUpgradesAreRejectedImmediately() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(true))

        using let writeGuard = rwLock.TryAcquireWrite("mutate-session")!!
        Assert.True(rwLock.IsWriteLockHeldByCurrentFlow)

        let _ = Assert.Throws[LockRecursionException](() -> rwLock.TryAcquireRead())
        let _ = await Assert.ThrowsAsync[LockRecursionException](() -> rwLock.AcquireReadAsync())
        let _ = Assert.Throws[LockRecursionException](() -> rwLock.TryAcquireWrite("nested-write"))
        let _ = await Assert.ThrowsAsync[LockRecursionException](() -> rwLock.AcquireWriteAsync("nested-write"))
        writeGuard.Dispose()

        using let readGuard = rwLock.TryAcquireRead()!!
        let _ = Assert.Throws[LockRecursionException](() -> rwLock.TryAcquireWrite("upgrade"))
        let _ = await Assert.ThrowsAsync[LockRecursionException](() -> rwLock.AcquireWriteAsync("upgrade"))
        readGuard.Dispose()
    }

    @Fact
    public async func FaultInsideHeldReadOrWriteGuardDoesNotPoisonLock() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(true))

        let _ = Assert.Throws[InvalidOperationException](() -> {
            using let readGuard = rwLock.TryAcquireRead()!!
            throw InvalidOperationException("read callback threw")
        })
        Assert.Equal(0, rwLock.TotalReadCount)

        // Lock is immediately acquirable for write after fault in read guard.
        let _ = Assert.Throws[InvalidOperationException](() -> {
            using let writeGuard = rwLock.TryAcquireWrite("failing-write")!!
            throw InvalidOperationException("write callback threw")
        })
        Assert.False(rwLock.IsWriteLockHeld)
        Assert.Null(rwLock.CurrentWriterOperation)

        // Lock is immediately acquirable for both read and write after fault in write guard.
        using let postRead = await rwLock.AcquireReadAsync()
        Assert.Equal(1, rwLock.TotalReadCount)
        postRead.Dispose()

        using let postWrite = await rwLock.AcquireWriteAsync("healthy-write")
        Assert.Equal("healthy-write", rwLock.CurrentWriterOperation)
        postWrite.Dispose()
    }

    @Fact
    public async func UnlockNotificationSubscribedBeforeAttemptCatchesUnlockLandingBetweenSignupAndAttempt() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))

        let holder1Ready = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let swapToHolder2 = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let holder2Ready = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseHolder2 = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var holderFault Exception? = nil

        let holderThread = DedicatedThreadFactory.Create("p9-unlock-holder", () -> {
            try {
                using let holderScope = LockOwnerScope.Enter()
                {
                    using let holder1 = rwLock.TryAcquireWrite("holder-1")!!
                    holder1Ready.SetResult()
                    swapToHolder2.Task.GetAwaiter().GetResult()
                }

                using let holder2 = rwLock.TryAcquireWrite("holder-2")!!
                holder2Ready.SetResult()
                releaseHolder2.Task.GetAwaiter().GetResult()
            } catch (ex Exception) {
                holderFault = ex
                let _ = holder1Ready.TrySetResult()
                let _ = holder2Ready.TrySetResult()
            }
        })
        holderThread.Start()
        var nextNotification UnlockNotification? = nil
        try {
            await holder1Ready.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Null(holderFault)
            using let notification = rwLock.SubscribeUnlock()
            Assert.False(notification.IsNotified)
            swapToHolder2.SetResult()
            await holder2Ready.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Null(holderFault)

            // The probe sees holder-2, but the earlier subscription already saw holder-1 release.
            Assert.Null(rwLock.TryAcquireRead(notification))
            Assert.True(notification.IsNotified)
            await notification.WaitAsync(CancellationToken.None).WaitAsync(TestLiveness.Watchdog)
            nextNotification = rwLock.SubscribeUnlock()
            Assert.False(nextNotification.IsNotified)
        } finally {
            let _ = swapToHolder2.TrySetResult()
            releaseHolder2.SetResult()
            Assert.True(holderThread.Join(TestLiveness.Watchdog))
        }
        using let subscription = nextNotification
        Assert.Null(holderFault)
        Assert.True(subscription.IsNotified)
        await subscription.WaitAsync(CancellationToken.None).WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func UnlockNotificationsCompleteStrictlyOutsideInternalLock() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))
        let writer = rwLock.TryAcquireWrite("holder")!!

        let field = typeof(RecursiveReadWriteLock).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let monitor = field.GetValue(rwLock)!!
        var lockHeldInPost = false
        var lockWasFreeInPost = false

        let context = ReenteringContext(() -> {
            lockHeldInPost = Monitor.IsEntered(monitor)
            lockWasFreeInPost = !rwLock.IsWriteLockHeld
        })

        let previous = SynchronizationContext.Current
        var notifiedTask Task
        try {
            SynchronizationContext.SetSynchronizationContext(context)
            notifiedTask = AwaitUnlockNotificationAsync(rwLock.SubscribeUnlock())
        } finally {
            SynchronizationContext.SetSynchronizationContext(previous)
        }

        writer.Dispose()
        await notifiedTask.WaitAsync(TestLiveness.Watchdog)
        Assert.False(lockHeldInPost, "Unlock notification fired while holding the internal lock.")
        Assert.True(lockWasFreeInPost)
    }

    private async func AwaitUnlockNotificationAsync(notification UnlockNotification) Task {
        using let subscription = notification
        await notification.WaitAsync()
    }

    @Fact
    public async func SuccessfulNestedProbesAndAbandonedNotificationsLeaveNoWaiters() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock()
        using let held = rw.TryAcquireRead()!!
        for i in 0 ... 100 {
            using let subscription = rw.SubscribeUnlock()
            using let nested = rw.TryAcquireRead(subscription)!!
            Assert.Equal(0, rw.PendingWaiterCount)
        }
        Assert.Equal(1, rw.TotalReadCount)
        using let abandoned = rw.SubscribeUnlock()
        let pending = abandoned.WaitAsync()
        abandoned.Dispose()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() ->
            pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal(0, rw.PendingWaiterCount)
    }

    @Fact
    public async func SessionLockAcquisitionFailsAtExactly30SecondsOfVirtualTime() Task {
        let clock = ManualTimeProvider()
        Assert.Equal(TimeSpan.FromSeconds(30), LockTimeouts.SessionLock)

        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))
        Assert.Equal(TimeSpan.FromSeconds(30), sessionLock.DefaultTimeout)

        let holderReady = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseHolder = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var holderFault Exception? = nil

        // Hold the write lock on a dedicated OS thread so holder and waiters never share a thread.
        let holderThread = DedicatedThreadFactory.Create("p9-session-holder", () -> {
            try {
                using let holderScope = LockOwnerScope.Enter()
                using let writeGuard = sessionLock.TryAcquireWrite("long-turn")!!
                holderReady.SetResult()
                releaseHolder.Task.GetAwaiter().GetResult()
            } catch (ex Exception) {
                holderFault = ex
                let _ = holderReady.TrySetResult()
            }
        })
        holderThread.Start()
        try {
            await holderReady.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Null(holderFault)
            await TestLiveness.RunDedicated[Task](async () -> {
                let freshContext = ExecutionContext.Capture()!!
                using let ownerScope = LockOwnerScope.Enter()
                let readWaiter = sessionLock.AcquireReadAsync()
                let writeWaiter = StartInContext(freshContext, sessionLock, "second-op", CancellationToken.None)
                Assert.False(readWaiter.IsCompleted)
                Assert.False(writeWaiter.IsCompleted)

                clock.Advance(TimeSpan.FromMilliseconds(29_999))
                Assert.False(readWaiter.IsCompleted)
                Assert.False(writeWaiter.IsCompleted)

                clock.Advance(TimeSpan.FromMilliseconds(1))
                let readEx = await Assert.ThrowsAsync[TimeoutException](() -> readWaiter)
                let writeEx = await Assert.ThrowsAsync[TimeoutException](() -> writeWaiter)
                Assert.Contains("session-lock", readEx.Message, StringComparison.Ordinal)
                Assert.Contains("long-turn", readEx.Message, StringComparison.Ordinal)
                Assert.Contains("session-lock", writeEx.Message, StringComparison.Ordinal)
                Assert.Contains("long-turn", writeEx.Message, StringComparison.Ordinal)
            }).Unwrap().WaitAsync(TestLiveness.Watchdog)
        } finally {
            releaseHolder.SetResult()
            Assert.True(holderThread.Join(TestLiveness.Watchdog))
        }
        Assert.Null(holderFault)
        Assert.Equal(0, sessionLock.WaitingWriterCount)

        using let ownerScope = LockOwnerScope.Enter()
        using let recovered = await sessionLock.AcquireWriteAsync("after-timeout").WaitAsync(TestLiveness.Watchdog)
        Assert.Equal("after-timeout", sessionLock.CurrentWriterOperation)
    }

    @Fact
    public async func EventInterestMutexUnderSessionLockAndOtherRankInversionsAreReportedByOrderingChecker() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let observed = List[LockOrderViolation]()
        let checker = LockOrderChecker(true, true, (v LockOrderViolation) -> observed.Add(v))

        let managedSettings = OrderedMutex.CreateManagedSettingsCommitGate(clock, checker)
        let eventInterest = OrderedMutex.CreateEventInterestMutex(clock, checker)
        let registryMap = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let otherSessionLock = RecursiveReadWriteLock.CreateSessionLock(clock, checker, "session-lock-2")

        // 1. Taking event-interest mutex under session lock (read or write) is reported immediately.
        using let sessionRead = sessionLock.TryAcquireRead()!!
        let evReadEx = Assert.Throws[LockOrderViolationException](() -> eventInterest.TryAcquire())
        Assert.Equal(LockRank.SessionLock, evReadEx.Violation.HeldRank)
        Assert.Equal(LockRank.EventInterestMutex, evReadEx.Violation.RequestedRank)

        let evAsyncEx = await Assert.ThrowsAsync[LockOrderViolationException](() -> eventInterest.AcquireAsync())
        Assert.Equal(LockRank.SessionLock, evAsyncEx.Violation.HeldRank)
        Assert.Equal(LockRank.EventInterestMutex, evAsyncEx.Violation.RequestedRank)

        // Taking managed-settings commit gate or registry map under session lock is also reported.
        let msEx = Assert.Throws[LockOrderViolationException](() -> managedSettings.TryAcquire())
        Assert.Equal(LockRank.ManagedSettingsCommitGate, msEx.Violation.RequestedRank)

        let regEx = Assert.Throws[LockOrderViolationException](() -> registryMap.TryAcquireRead())
        Assert.Equal(LockRank.RegistryMap, regEx.Violation.RequestedRank)

        // Taking a second distinct session lock of the same rank is reported; recursive read on SAME session lock is allowed.
        let sameRankEx = Assert.Throws[LockOrderViolationException](() -> otherSessionLock.TryAcquireRead())
        Assert.Equal(LockRank.SessionLock, sameRankEx.Violation.RequestedRank)

        using let recursiveSessionRead = sessionLock.TryAcquireRead()!!
        Assert.Equal(2, sessionLock.CurrentReadDepth)
        recursiveSessionRead.Dispose()
        sessionRead.Dispose()

        // 2. Taking event-interest mutex under session write lock is also reported.
        using let sessionWrite = sessionLock.TryAcquireWrite("write-op")!!
        let evWriteEx = Assert.Throws[LockOrderViolationException](() -> eventInterest.TryAcquire())
        Assert.Equal(LockRank.SessionLock, evWriteEx.Violation.HeldRank)
        Assert.Equal(LockRank.EventInterestMutex, evWriteEx.Violation.RequestedRank)
        sessionWrite.Dispose()

        // 3. Releasing session lock first, then taking event-interest mutex, succeeds cleanly.
        using let evOk = eventInterest.TryAcquire()!!
        Assert.True(eventInterest.IsHeld)
        // Taking managed-settings commit gate while holding event-interest mutex is still forbidden.
        let _ = Assert.Throws[LockOrderViolationException](() -> managedSettings.TryAcquire())
        evOk.Dispose()

        // 4. Valid strictly increasing order: registry map -> session lock -> nested read succeeds cleanly.
        using let regOk = registryMap.TryAcquireRead()!!
        using let sesOk = sessionLock.TryAcquireRead()!!
        Assert.Equal(2, checker.GetHeldLocksForCurrentFlow().Count)
        sesOk.Dispose()
        regOk.Dispose()
        Assert.Empty(checker.GetHeldLocksForCurrentFlow())

        // 5. Managed-settings commit gate with no state locks held succeeds cleanly.
        using let msOk = managedSettings.TryAcquire()!!
        msOk.Dispose()

        Assert.True(observed.Count >= 6)

        // 6. Report-only mode records violations without throwing; disabled mode stays silent.
        let reported = List[LockOrderViolation]()
        let reportOnly = LockOrderChecker(true, false, (v LockOrderViolation) -> reported.Add(v))
        using let heldOuter = reportOnly.Enter(LockRank.SessionLock, Object(), "session-lock", false)
        using let heldInner = reportOnly.Enter(LockRank.EventInterestMutex, Object(), "event-interest", false)
        Assert.Equal(1, reported.Count)
        Assert.Equal(LockRank.EventInterestMutex, reported[0].RequestedRank)
        heldInner.Dispose()
        heldOuter.Dispose()

        let disabled = LockOrderChecker(false)
        using let d1 = disabled.Enter(LockRank.SessionLock, Object(), "session-lock", false)
        using let d2 = disabled.Enter(LockRank.EventInterestMutex, Object(), "event-interest", false)
        d2.Dispose()
        d1.Dispose()
    }

    @Fact
    public async func CancelledQueuedWriterWakesWaitingNewReadersInsteadOfStrandingThem() Task {
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))

        using let reader1Held = ManualResetEventSlim(false)
        using let releaseReader1 = ManualResetEventSlim(false)
        var reader1Fault Exception? = nil

        let reader1Thread = DedicatedThreadFactory.Create("p9-reader-1", () -> {
            try {
                using let holderScope = LockOwnerScope.Enter()
                using let reader1 = rwLock.TryAcquireRead()!!
                reader1Held.Set()
                releaseReader1.Wait()
            } catch (ex Exception) {
                reader1Fault = ex
                reader1Held.Set()
            }
        })
        reader1Thread.Start()
        let watchdog = TestLiveness.Watchdog
        try {
            Assert.True(reader1Held.Wait(watchdog))
            Assert.Null(reader1Fault)
            using let ownerScope = LockOwnerScope.Enter()
            using let writerCts = CancellationTokenSource()
            let writer = rwLock.AcquireWriteAsync("cancelled-writer", writerCts.Token)
            await using let tasks = OwnedTaskScope(clock)
            let reader2Queued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            try {
                Assert.Equal(1, rwLock.WaitingWriterCount)
                var reader2 OwnedTaskHandle
                {
                    using let flow = ExecutionContext.SuppressFlow()
                    reader2 = tasks.Spawn(async (ct) -> {
                        using let readerScope = LockOwnerScope.Enter()
                        let pending = rwLock.AcquireReadAsync(ct)
                        reader2Queued.SetResult()
                        using let acquired = await pending
                    })
                }

                await reader2Queued.Task.WaitAsync(watchdog)
                Assert.Equal(2, rwLock.PendingWaiterCount)
                writerCts.Cancel()
                let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer.WaitAsync(watchdog))
                Assert.Equal(0, rwLock.WaitingWriterCount)
                // Reader 2 must enter while reader 1 still holds the lock.
                await reader2.Completion.WaitAsync(watchdog)
            } finally {
                writerCts.Cancel()
                let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer.WaitAsync(watchdog))
            }
        } finally {
            releaseReader1.Set()
            Assert.True(reader1Thread.Join(watchdog))
        }
    }

    @Fact
    public func DefaultOrderCheckerIsEnabledAutomaticallyInTestBuildsAndSupportsThreadOverride() {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        let eventInterest = OrderedMutex.CreateEventInterestMutex(clock)

        // Module initializer activates LockOrderChecker.Default automatically in Debug and Release test builds.
        Assert.True(LockOrderChecker.Default.IsEnabled)

        using let sessionGuard = sessionLock.TryAcquireRead()!!
        let ex = Assert.Throws[LockOrderViolationException](() -> eventInterest.TryAcquire())
        Assert.Equal(LockRank.SessionLock, ex.Violation.HeldRank)
        Assert.Equal(LockRank.EventInterestMutex, ex.Violation.RequestedRank)

        // Thread override can temporarily suppress checking and cleanly restores the test-build default.
        using let disabledScope = LockOrderChecker.Default.BeginThreadOverride(false)
        Assert.False(LockOrderChecker.Default.IsEnabled)
        using let suppressed = eventInterest.TryAcquire()!!
        suppressed.Dispose()
        disabledScope.Dispose()

        sessionGuard.Dispose()
        Assert.True(LockOrderChecker.Default.IsEnabled)
    }

    @Fact
    public func RecursiveRegistryReadUnderSessionLockIsAllowedWhenRegistryAlreadyHeldForRead() {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let checker = LockOrderChecker(true)
        let registryMap = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        let otherRegistryMap = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker, "other-registry")
        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock, checker)

        // Legitimate synchronous listener re-entry: RegistryMap (read) -> SessionLock (read) -> recursive RegistryMap (read).
        using let outerRegistry = registryMap.TryAcquireRead()!!
        using let sessionRead = sessionLock.TryAcquireRead()!!
        using let nestedRegistry = registryMap.TryAcquireRead()!!
        Assert.Equal(2, registryMap.CurrentReadDepth)

        // A DIFFERENT RegistryMap instance is NOT a recursive read and MUST still be rejected under SessionLock.
        let otherEx = Assert.Throws[LockOrderViolationException](() -> otherRegistryMap.TryAcquireRead())
        Assert.Equal(LockRank.SessionLock, otherEx.Violation.HeldRank)
        Assert.Equal(LockRank.RegistryMap, otherEx.Violation.RequestedRank)

        nestedRegistry.Dispose()
        sessionRead.Dispose()
        outerRegistry.Dispose()

        // Taking RegistryMap under SessionLock WITHOUT already holding RegistryMap MUST still be rejected.
        using let sessionOnly = sessionLock.TryAcquireRead()!!
        let directEx = Assert.Throws[LockOrderViolationException](() -> registryMap.TryAcquireRead())
        Assert.Equal(LockRank.SessionLock, directEx.Violation.HeldRank)
        Assert.Equal(LockRank.RegistryMap, directEx.Violation.RequestedRank)
        sessionOnly.Dispose()
    }

    private class SingleThreadSyncContext : SynchronizationContext, IDisposable {
        private let postGate object = Object()
        private let queue BlockingCollection[(SendOrPostCallback, object?)] =
            BlockingCollection[(SendOrPostCallback, object?)]()
        private let thread Thread
        private var closed bool = false
        private var threadId int32 = 0

        public prop ThreadId int32 -> Volatile.Read(in threadId)

        internal init(name string) {
            thread = DedicatedThreadFactory.Create(name, () -> RunLoop())
            thread.Start()
        }

        private func RunLoop() {
            SynchronizationContext.SetSynchronizationContext(this)
            let _ = Interlocked.Exchange(ref threadId, Environment.CurrentManagedThreadId)
            for item in queue.GetConsumingEnumerable() {
                item.Item1(item.Item2)
            }
        }

        public override func Post(d SendOrPostCallback, state object?) {
            let _ = TryPost(d, state)
        }

        private func TryPost(d SendOrPostCallback, state object?) bool {
            // A captured await can post even after shutdown has drained and disposed the queue.
            lock postGate {
                if closed {
                    return false
                }
                return queue.TryAdd((d, state))
            }
        }

        public func RunAsync[T](work Func[Task[T]]) Task[T] {
            let tcs = TaskCompletionSource[T](TaskCreationOptions.RunContinuationsAsynchronously)
            if !TryPost((_) -> {
                let _ = ExecuteWorkAsync[T](work, tcs)
            }, nil) {
                let _ = tcs.TrySetException(ObjectDisposedException("SingleThreadSyncContext"))
            }
            return tcs.Task
        }

        private async func ExecuteWorkAsync[T](work Func[Task[T]], tcs TaskCompletionSource[T]) Task {
            try {
                let result = await work()
                let _ = tcs.TrySetResult(result)
            } catch (ex OperationCanceledException) {
                let _ = tcs.TrySetCanceled()
            } catch (ex Exception) {
                let _ = tcs.TrySetException(ex)
            }
        }

        public func Dispose() {
            lock postGate {
                if closed {
                    return
                }
                closed = true
                queue.CompleteAdding()
            }
            Assert.True(thread.Join(TestLiveness.Watchdog), "The test synchronization context did not drain.")
            queue.Dispose()
        }
    }

    @Fact
    public func SingleThreadContextDropsLateContinuationPosts() {
        using let context = SingleThreadSyncContext("p9-late-post")
        context.Dispose()
        context.Post((_) -> {
            throw InvalidOperationException("A closed context ran a late post.")
        }, nil)
    }

    private class PauseableSyncContext : SynchronizationContext {
        private let gate object = Object()
        private let pending Queue[(SendOrPostCallback, object?)] = Queue[(SendOrPostCallback, object?)]()
        private var paused bool = false
        private let firstPosted TaskCompletionSource =
            TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        public prop FirstPosted Task -> firstPosted.Task

        public func Pause() {
            lock gate {
                paused = true
            }
        }

        public func FlushAllOnCurrentThread() {
            let previous = SynchronizationContext.Current
            SynchronizationContext.SetSynchronizationContext(this)
            try {
                for {
                    var item (SendOrPostCallback, object?)
                    var hasItem = false
                    lock gate {
                        paused = false
                        if pending.Count > 0 {
                            item = pending.Dequeue()
                            hasItem = true
                        }
                    }
                    if !hasItem {
                        break
                    }
                    item.Item1(item.Item2)
                }
            } finally {
                SynchronizationContext.SetSynchronizationContext(previous)
            }
        }

        public override func Post(d SendOrPostCallback, state object?) {
            var runNow = false
            lock gate {
                if paused {
                    pending.Enqueue((d, state))
                } else {
                    runNow = true
                }
            }
            let _ = firstPosted.TrySetResult()
            if runNow {
                d(state)
            }
        }
    }

    @Fact
    public async func FourConcurrentWritersOnSingleWorkerContextAllSucceedSequentiallyWithoutFalseRecursion() Task {
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(true))
        using let singleWorker = SingleThreadSyncContext("p9-1worker-writers")

        using let holderReady = ManualResetEventSlim(false)
        using let releaseHolder = ManualResetEventSlim(false)
        var holderFault Exception? = nil

        let holderThread = DedicatedThreadFactory.Create("p9-1worker-holder", () -> {
            try {
                using let holderScope = LockOwnerScope.Enter()
                using let writeGuard = rwLock.TryAcquireWrite("initial-holder")!!
                holderReady.Set()
                releaseHolder.Wait()
            } catch (ex Exception) {
                holderFault = ex
                holderReady.Set()
            }
        })
        holderThread.Start()
        var concurrentWriters = 0
        var completedWriters = 0
        let allQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var queuedWriters = 0
        let writerTasks = List[Task[int32]]()
        try {
            Assert.True(holderReady.Wait(TestLiveness.Watchdog))
            for i in 0 ... 4 {
                let writerIndex = i
                writerTasks.Add(singleWorker.RunAsync[int32](async () -> {
                    using let ownerScope = LockOwnerScope.Enter()
                    let pending = rwLock.AcquireWriteAsync("writer-$writerIndex")
                    queuedWriters++
                    if queuedWriters == 4 {
                        allQueued.SetResult()
                    }
                    using let writeGuard = await pending
                    let active = Interlocked.Increment(ref concurrentWriters)
                    Assert.Equal(1, active)
                    Assert.Equal(singleWorker.ThreadId, Environment.CurrentManagedThreadId)
                    Assert.True(rwLock.IsWriteLockHeldByCurrentFlow)
                    await Task.Yield()
                    Assert.Equal(0, Interlocked.Decrement(ref concurrentWriters))
                    let _ = Interlocked.Increment(ref completedWriters)
                    return writerIndex
                }))
            }
            await allQueued.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(4, rwLock.WaitingWriterCount)
        } finally {
            releaseHolder.Set()
            Assert.True(holderThread.Join(TestLiveness.Watchdog))
        }
        Assert.Null(holderFault)

        let results = await Task.WhenAll(writerTasks).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(4, results.Length)
        Assert.Equal(4, Volatile.Read(in completedWriters))
        Assert.Equal(0, rwLock.WaitingWriterCount)
        Assert.False(rwLock.IsWriteLockHeld)
    }

    @Fact
    public async func CallerScopePreservesOwnershipAndRankForGuardReturnedByAsyncHelper() Task {
        let checker = LockOrderChecker(true)
        let clock = ManualTimeProvider()
        let rw = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let lower = OrderedMutex.CreateEventInterestMutex(clock, checker)
        using let single = SingleThreadSyncContext("p9-helper-owner")
        let result = single.RunAsync[bool](async () -> {
            using let outer = LockOwnerScope.Enter()
            using let readGuard = await ReadInHelper(rw)
            Assert.Equal(1, rw.CurrentReadDepth)
            let _ = Assert.Throws[LockRecursionException](() -> rw.AcquireWriteAsync("upgrade"))
            let order = Assert.Throws[LockOrderViolationException](() -> lower.AcquireAsync())
            Assert.Equal(LockRank.SessionLock, order.Violation.HeldRank)

            {
                using let inner = LockOwnerScope.Enter()
                using let nested = await ReadInHelper(rw)
                Assert.Equal(2, rw.CurrentReadDepth)
            }
            Assert.Equal(1, rw.CurrentReadDepth)
            return true
        })
        Assert.True(await result.WaitAsync(TestLiveness.Watchdog))
    }

    private async func ReadInHelper(rw RecursiveReadWriteLock) Task[ReadLockGuard] {
        await Task.Yield()
        return await rw.AcquireReadAsync(Timeout.InfiniteTimeSpan, CancellationToken.None)
    }

    @Fact
    public async func ParallelBranchesOfOneOwnerSerializeEqualRankGrants() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let checker = LockOrderChecker(true)
        let clock = ManualTimeProvider()
        let first = RecursiveReadWriteLock.CreateSessionLock(clock, checker, "first")
        let second = RecursiveReadWriteLock.CreateSessionLock(clock, checker, "second")
        let rankGate = ReadRankGate(ownerScope)
        let secondGate = typeof(RecursiveReadWriteLock).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!.GetValue(second)!!
        let watchdog = TestLiveness.Watchdog
        var winningGuard WriteLockGuard? = nil
        let context = ExecutionContext.Capture()!!
        let competing = TaskCompletionSource[LockOrderViolationException](TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = DedicatedThreadFactory.Create("p9-park-try", () -> {
            ExecutionContext.Run(context, (_) -> {
                try {
                    competing.SetResult(Assert.Throws[LockOrderViolationException](() -> {
                        using let unexpected = second.TryAcquireWrite()
                    }))
                } catch (ex Exception) {
                    competing.SetException(ex)
                }
            }, nil)
        })
        try {
            lock rankGate {
                worker.Start()
                WaitForRankBlock(worker, secondGate, watchdog)
                winningGuard = first.TryAcquireWrite()!!
            }
            let violation = (await competing.Task.WaitAsync(watchdog)).Violation
            Assert.Equal("first", violation.HeldLockName)
            Assert.Equal("second", violation.RequestedLockName)
            Assert.False(second.IsWriteLockHeld)
        } finally {
            winningGuard?.Dispose()
        }
    }

    private func ReadRankGate(ownerScope LockOwnerScope) object {
        let owner = typeof(LockOwnerScope).GetProperty("Owner", BindingFlags.Instance | BindingFlags.NonPublic)!!.GetValue(ownerScope)!!
        return owner.GetType().GetField("RankGate", BindingFlags.Instance | BindingFlags.NonPublic)!!.GetValue(owner)!!
    }

    private func WaitForRankBlock(worker Thread, primitiveGate object, watchdog TimeSpan) {
        Assert.True(SpinWait.SpinUntil(() ->
            (worker.ThreadState & ThreadState.WaitSleepJoin) != 0, watchdog))
        Assert.True(Monitor.TryEnter(primitiveGate), "A branch parked on the rank gate retained the primitive monitor.")
        Monitor.Exit(primitiveGate)
    }

    private async func AcquireForRankTest(
        rw RecursiveReadWriteLock, mutex OrderedMutex, mode string, timeout TimeSpan, token CancellationToken
    ) Task {
        if mode == "read" {
            using let acquired = await rw.AcquireReadAsync(timeout, token)
        } else if mode == "write" {
            using let acquired = await rw.AcquireWriteAsync(timeout, "rank test", token)
        } else {
            using let acquired = await mutex.AcquireAsync(timeout, token)
        }
    }

    @Theory
    @InlineData("read", true, false)
    @InlineData("write", false, false)
    @InlineData("mutex", true, false)
    @InlineData("read", false, true)
    @InlineData("write", true, true)
    @InlineData("mutex", false, true)
    public async func AcquisitionParkedOnRankGateRechecksCancellationAndDeadline(mode string, cancel bool, retry bool) Task {
        let clock = ManualTimeProvider()
        let timeout = TimeSpan.FromSeconds(1)
        let watchdog = TestLiveness.Watchdog
        let rw = RecursiveReadWriteLock.CreateSessionLock(clock)
        let mutex = OrderedMutex.CreateEventInterestMutex(clock)
        let target object = if mode == "mutex" { (mutex as object)!! } else { (rw as object)!! }
        let primitiveGate = target.GetType().GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!.GetValue(target)!!
        let fresh = ExecutionContext.Capture()!!
        using let ownerScope = LockOwnerScope.Enter()
        using let cts = CancellationTokenSource()
        var pending Task? = nil
        var worker Thread? = nil
        if retry {
            using let blocker IDisposable = if mode == "mutex" {
                (mutex.TryAcquire() as IDisposable)!!
            } else {
                (rw.TryAcquireWrite() as IDisposable)!!
            }
            let paused = PauseableSyncContext()
            paused.Pause()
            var pendingRankGate object? = nil
            ExecutionContext.Run(fresh, (_) -> {
                let previous = SynchronizationContext.Current
                SynchronizationContext.SetSynchronizationContext(paused)
                try {
                    pending = AcquireFromFreshOwnerForRankTest(rw, mutex, mode, timeout, cts.Token,
                        (rankGate) -> { pendingRankGate = rankGate })
                } finally {
                    SynchronizationContext.SetSynchronizationContext(previous)
                }
            }, nil)
            Assert.False(pending!!.IsCompleted)
            blocker.Dispose()
            await paused.FirstPosted.WaitAsync(watchdog)
            worker = DedicatedThreadFactory.Create("p9-park-retry", () -> paused.FlushAllOnCurrentThread())
            lock pendingRankGate!! {
                worker.Start()
                WaitForRankBlock(worker, primitiveGate, watchdog)
                InvalidateRankTestAttempt(clock, cts, timeout, cancel)
            }
        } else {
            let ownerContext = ExecutionContext.Capture()!!
            worker = DedicatedThreadFactory.Create("p9-park-initial", () -> {
                ExecutionContext.Run(ownerContext, (_) -> {
                    pending = AcquireForRankTest(rw, mutex, mode, timeout, cts.Token)
                }, nil)
            })
            lock ReadRankGate(ownerScope) {
                worker.Start()
                WaitForRankBlock(worker, primitiveGate, watchdog)
                InvalidateRankTestAttempt(clock, cts, timeout, cancel)
            }
        }
        Assert.True(worker.Join(watchdog))
        if cancel {
            let ex = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending!!.WaitAsync(watchdog))
            Assert.Equal(cts.Token, ex.CancellationToken)
        } else {
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> pending!!).WaitAsync(watchdog)
        }
        Assert.Equal(0, rw.PendingWaiterCount)
        Assert.Equal(0, rw.WaitingWriterCount)
        Assert.Equal(0, mutex.PendingWaiterCount)
    }

    private async func AcquireFromFreshOwnerForRankTest(
        rw RecursiveReadWriteLock, mutex OrderedMutex, mode string, timeout TimeSpan,
        token CancellationToken, setRankGate Action[object]
    ) Task {
        using let ownerScope = LockOwnerScope.Enter()
        setRankGate(ReadRankGate(ownerScope))
        await AcquireForRankTest(rw, mutex, mode, timeout, token)
    }

    private func InvalidateRankTestAttempt(
        clock ManualTimeProvider, cts CancellationTokenSource, timeout TimeSpan, cancel bool
    ) {
        if cancel {
            cts.Cancel()
        } else {
            clock.Advance(timeout)
        }
    }

    private class InlineAdvancingLockClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        private var samplesUntilAdvance int32 = 0
        private var onAdvance Action? = nil
        private var beforeSample bool = true

        internal func AdvanceOnSecondSample(advance Action, beforeSample bool = true) {
            onAdvance = advance
            this.beforeSample = beforeSample
            samplesUntilAdvance = 2
        }

        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency

        public override func GetTimestamp() int64 {
            let advance = Interlocked.Decrement(ref samplesUntilAdvance) == 0
            if advance && beforeSample {
                onAdvance!!()
            }
            let timestamp = Inner.GetTimestamp()
            if advance && !beforeSample {
                onAdvance!!()
            }
            return timestamp
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            Inner.CreateTimer(callback, state, dueTime, period)
    }

    @Theory
    @InlineData("read")
    @InlineData("write")
    @InlineData("mutex")
    public async func ReleaseAfterSampleDoesNotGrantAnExpiredAcquisition(mode string) Task {
        let clock = InlineAdvancingLockClock()
        let timeout = TimeSpan.FromSeconds(1)
        let watchdog = TestLiveness.Watchdog
        let rw = RecursiveReadWriteLock.CreateSessionLock(clock)
        let mutex = OrderedMutex.CreateEventInterestMutex(clock)
        let sampled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let resume = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let ownerScope = LockOwnerScope.Enter()
        using let holder IDisposable = if mode == "mutex" {
            (mutex.TryAcquire() as IDisposable)!!
        } else {
            (rw.TryAcquireWrite() as IDisposable)!!
        }
        clock.AdvanceOnSecondSample(() -> {
            sampled.SetResult()
            resume.Task.GetAwaiter().GetResult()
        }, false)
        using let workers = OwnedTaskScope(clock)
        let attempt = workers.Spawn((token CancellationToken) ->
            AcquireFromFreshOwnerForRankTest(rw, mutex, mode, timeout, token, (_) -> { }))
        try {
            await sampled.Task.WaitAsync(watchdog)
            clock.Inner.Advance(timeout + TimeSpan.FromTicks(1))
            Assert.True(if mode == "mutex" { mutex.IsHeld } else { rw.IsWriteLockHeld })
            holder.Dispose()
        } finally {
            resume.SetResult()
        }
        let ex = await Assert.ThrowsAsync[TimeoutException](() -> attempt.Completion).WaitAsync(watchdog)
        Assert.Contains("Timed out acquiring", ex.Message, StringComparison.Ordinal)
        Assert.Equal(0, rw.PendingWaiterCount)
        Assert.Equal(0, mutex.PendingWaiterCount)
    }

    @Fact
    public async func ClockSampleCanExpireAnotherLockInlineWithoutHoldingEitherMonitor() Task {
        let clock = InlineAdvancingLockClock()
        let checker = LockOrderChecker(true)
        let registry = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        let session = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let watchdog = TestLiveness.Watchdog
        let held = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let ownerScope = LockOwnerScope.Enter()
        using let cancel = CancellationTokenSource()
        using let workers = OwnedTaskScope(clock)
        let holder = workers.Spawn(async (_ CancellationToken) -> {
            using let independent = LockOwnerScope.Enter()
            using let writeGuard = session.TryAcquireWrite()!!
            held.SetResult()
            await release.Task
        })
        var sessionPending Task[ReadLockGuard]? = nil
        let registryGate = typeof(RecursiveReadWriteLock).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!.GetValue(registry)!!
        let rankGate = ReadRankGate(ownerScope)
        try {
            await held.Task.WaitAsync(watchdog)
            sessionPending = await TestLiveness.RunDedicated[Task[ReadLockGuard]](
                () -> session.AcquireReadAsync(TimeSpan.FromSeconds(1), cancel.Token)).WaitAsync(watchdog)
            Assert.Equal(1, session.PendingWaiterCount)
            clock.AdvanceOnSecondSample(() -> {
                Assert.False(Monitor.IsEntered(registryGate))
                Assert.False(Monitor.IsEntered(rankGate))
                clock.Inner.Advance(TimeSpan.FromSeconds(1))
                Assert.Equal(0, session.PendingWaiterCount)
            })
            using let registryGuard = await TestLiveness.RunDedicated[Task[WriteLockGuard]](
                () -> registry.AcquireWriteAsync(TimeSpan.FromSeconds(2), "inline expiry", CancellationToken.None))
                .Unwrap().WaitAsync(watchdog)
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> sessionPending!!).WaitAsync(watchdog)
            Assert.True(registry.IsWriteLockHeldByCurrentFlow)
        } finally {
            release.SetResult()
            try {
                await cancel.CancelAsync().WaitAsync(watchdog)
                if sessionPending != nil {
                    using let unexpected = await sessionPending.WaitAsync(watchdog)
                }
            } catch (OperationCanceledException) {
            } catch (TimeoutException) {
            }
        }
        await holder.Completion.WaitAsync(watchdog)
    }

    @Fact
    public async func RecursiveReadsBypassAQueuedWriterWhileAnotherAcquisitionIsPending() Task {
        let clock = ManualTimeProvider()
        let checker = LockOrderChecker(true)
        let registry = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        let session = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let watchdog = TestLiveness.Watchdog
        let sessionHeld = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseSession = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let writerQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let ownerScope = LockOwnerScope.Enter()
        using let workers = OwnedTaskScope(clock)
        let holder = workers.Spawn(async (_ CancellationToken) -> {
            using let independent = LockOwnerScope.Enter()
            using let sessionGuard = session.TryAcquireWrite()!!
            sessionHeld.SetResult()
            await releaseSession.Task
        })
        var sessionPending Task[WriteLockGuard]
        var writer OwnedTaskHandle
        try {
            await sessionHeld.Task.WaitAsync(watchdog)
            using let outer = registry.TryAcquireRead()!!
            sessionPending = session.AcquireWriteAsync()
            writer = workers.Spawn(async (token CancellationToken) -> {
                using let independent = LockOwnerScope.Enter()
                let pending = registry.AcquireWriteAsync("queued behind registry reader", token)
                writerQueued.SetResult()
                using let writeGuard = await pending
            })
            await writerQueued.Task.WaitAsync(watchdog)
            Assert.Equal(1, registry.WaitingWriterCount)
            Assert.False(sessionPending.IsCompleted)
            let _ = Assert.Throws[LockRecursionException](() -> session.TryAcquireRead())
            using let nestedProbe = registry.TryAcquireRead()!!
            using let nestedAsync = await registry.AcquireReadAsync().WaitAsync(watchdog)
            Assert.Equal(3, registry.CurrentReadDepth)
            Assert.False(writer.Completion.IsCompleted)
        } finally {
            releaseSession.SetResult()
        }
        using let sessionGuard = await sessionPending.WaitAsync(watchdog)
        await holder.Completion.WaitAsync(watchdog)
        await writer.Completion.WaitAsync(watchdog)
    }

    @Fact
    public async func FlowOwnershipRecursionAndRankSurviveAThreadHop() Task {
        let clock = ManualTimeProvider()
        let checker = LockOrderChecker(true)
        let session = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let lower = OrderedMutex.CreateEventInterestMutex(clock, checker)
        using let original = SingleThreadSyncContext("p9-thread-hop")
        let held = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let resume = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let watchdog = TestLiveness.Watchdog
        let result = original.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            using let outer = await session.AcquireReadAsync()
            held.SetResult()
            await resume.Task.ConfigureAwait(false)
            Assert.NotEqual(original.ThreadId, Environment.CurrentManagedThreadId)
            Assert.Equal(1, session.CurrentReadDepth)
            using let nested = session.TryAcquireRead()!!
            Assert.Equal(2, session.CurrentReadDepth)
            let _ = Assert.Throws[LockRecursionException](() -> session.AcquireWriteAsync())
            let _ = Assert.Throws[LockOrderViolationException](() -> lower.TryAcquire())
            return true
        })
        try {
            await held.Task.WaitAsync(watchdog)
            // Ensure the first flow has actually suspended before unblocking its await.
            let _ = await original.RunAsync[bool](() -> Task.FromResult(true)).WaitAsync(watchdog)
        } finally {
            let _ = resume.TrySetResult()
        }
        Assert.True(await result.WaitAsync(watchdog))
        Assert.Equal(0, session.TotalReadCount)
    }

    @Fact
    public async func IndependentWorkersDoNotInheritGuardsButCanReleaseThem() Task {
        using let ownerScope = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock()
        let watchdog = TestLiveness.Watchdog
        let marker = AsyncLocal[string]()
        marker.Value = "preserved"
        using let read = rw.TryAcquireRead()!!
        using let tasks = OwnedTaskScope(ManualTimeProvider())
        let worker = tasks.Spawn[bool](async (token) -> {
            using let independent = LockOwnerScope.Enter()
            Assert.Equal("preserved", marker.Value)
            Assert.Equal(0, rw.CurrentReadDepth)
            Assert.Null(rw.TryAcquireWrite())
            let write = rw.AcquireWriteAsync("independent worker", token)
            Assert.False(write.IsCompleted)
            read.Dispose()
            using let writeGuard = await write
            return rw.IsWriteLockHeldByCurrentFlow
        })
        Assert.True(await worker.Completion.WaitAsync(watchdog))
        Assert.Equal(0, rw.CurrentReadDepth)

        using let ownerWrite = rw.TryAcquireWrite()!!
        let dedicated = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let thread = DedicatedThreadFactory.Start("p9-independent", () -> {
            try {
                using let independent = LockOwnerScope.Enter()
                Assert.Equal("preserved", marker.Value)
                Assert.False(rw.IsWriteLockHeldByCurrentFlow)
                Assert.Null(rw.TryAcquireRead())
                ownerWrite.Dispose()
                dedicated.SetResult(true)
            } catch (ex Exception) {
                dedicated.SetException(ex)
            }
        })
        Assert.True(await dedicated.Task.WaitAsync(watchdog))
        Assert.True(thread.Join(watchdog))
        Assert.False(rw.IsWriteLockHeld)
    }

    @Fact
    public func AcquisitionsWithoutCallerScopeFailBeforeQueueing() {
        let rw = RecursiveReadWriteLock()
        let mutex = OrderedMutex.CreateEventInterestMutex()
        {
            using let scoped = LockOwnerScope.Enter()
        }
        let _ = Assert.Throws[InvalidOperationException](() -> rw.TryAcquireRead())
        let _ = Assert.Throws[InvalidOperationException](() -> rw.TryAcquireWrite())
        let _ = Assert.Throws[InvalidOperationException](() -> mutex.TryAcquire())
        let readError = Assert.Throws[InvalidOperationException](() -> rw.AcquireReadAsync())
        let writeError = Assert.Throws[InvalidOperationException](() -> rw.AcquireWriteAsync())
        let mutexError = Assert.Throws[InvalidOperationException](() -> mutex.AcquireAsync())
        Assert.Contains("LockOwnerScope.Enter()", readError.Message, StringComparison.Ordinal)
        Assert.Contains("LockOwnerScope.Enter()", writeError.Message, StringComparison.Ordinal)
        Assert.Contains("LockOwnerScope.Enter()", mutexError.Message, StringComparison.Ordinal)
        Assert.Equal(0, rw.PendingWaiterCount)
        Assert.Equal(0, mutex.PendingWaiterCount)
    }

    @Fact
    public func OuterScopeCannotBeDisposedWhileHoldingAGuard() {
        let rw = RecursiveReadWriteLock()
        using let outer = LockOwnerScope.Enter()
        using let readGuard = rw.TryAcquireRead()!!
        let _ = Assert.Throws[InvalidOperationException](() -> outer.Dispose())
        Assert.Equal(1, rw.CurrentReadDepth)
        let _ = Assert.Throws[LockRecursionException](() -> rw.AcquireWriteAsync())
        readGuard.Dispose()
        outer.Dispose()
        let _ = Assert.Throws[InvalidOperationException](() -> rw.AcquireReadAsync())
    }

    @Fact
    public async func OuterScopeCannotBeDisposedWhileAnAcquisitionIsPending() Task {
        using let holderScope = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock()
        using let held = rw.TryAcquireWrite()!!
        using let single = SingleThreadSyncContext("p9-outer-scope-pending")
        using let cancel = CancellationTokenSource()
        let checkedPending = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let result = single.RunAsync[bool](async () -> {
            using let outer = LockOwnerScope.Enter()
            let pending = rw.AcquireReadAsync(Timeout.InfiniteTimeSpan, cancel.Token)
            try {
                let _ = Assert.Throws[InvalidOperationException](() -> outer.Dispose())
                Assert.Equal(1, rw.PendingWaiterCount)
            } finally {
                checkedPending.SetResult()
                using let readGuard = await pending
                Assert.Equal(1, rw.CurrentReadDepth)
            }
            return true
        })
        try {
            await checkedPending.Task.WaitAsync(TestLiveness.Watchdog)
            held.Dispose()
            Assert.True(await result.WaitAsync(TestLiveness.Watchdog))
        } finally {
            cancel.Cancel()
        }
    }

    @Fact
    public async func NestedScopeCannotCloseWhileItsAcquisitionIsPending() Task {
        using let holderScope = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock()
        using let held = rw.TryAcquireWrite()!!
        using let single = SingleThreadSyncContext("p9-nested-scope-pending")
        using let cancel = CancellationTokenSource()
        let checkedPending = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let watchdog = TestLiveness.Watchdog
        let result = single.RunAsync[bool](async () -> {
            using let outer = LockOwnerScope.Enter()
            using let inner = LockOwnerScope.Enter()
            let pending = rw.AcquireReadAsync(Timeout.InfiniteTimeSpan, cancel.Token)
            try {
                Assert.Equal(1, rw.PendingWaiterCount)
                let _ = Assert.Throws[InvalidOperationException](() -> inner.Dispose())
            } finally {
                checkedPending.SetResult()
                using let acquired = await pending
                Assert.Equal(1, rw.CurrentReadDepth)
                inner.Dispose()
                Assert.Equal(1, rw.CurrentReadDepth)
                let _ = Assert.Throws[LockRecursionException](() -> rw.AcquireWriteAsync())
            }
            return true
        })
        try {
            let _ = await Task.WhenAny(checkedPending.Task, result).WaitAsync(watchdog)
            held.Dispose()
            Assert.True(await result.WaitAsync(watchdog))
        } finally {
            cancel.Cancel()
        }
    }

    @Fact
    public func DisposedFramesRejectCapturedContextsWithoutClosingALiveOuterScope() {
        let rw = RecursiveReadWriteLock()
        let mutex = OrderedMutex.CreateEventInterestMutex()
        using let outer = LockOwnerScope.Enter()
        let capturedOuter = ExecutionContext.Capture()!!
        using let readGuard = rw.TryAcquireRead()!!
        let inner = LockOwnerScope.Enter()
        let capturedInner = ExecutionContext.Capture()!!
        inner.Dispose()

        ExecutionContext.Run(capturedInner, (_) -> {
            let _ = Assert.Throws[InvalidOperationException](() -> mutex.AcquireAsync())
            let _ = Assert.Throws[InvalidOperationException](() -> rw.TryAcquireRead())
            let _ = Assert.Throws[InvalidOperationException](() -> LockOwnerScope.Enter())
        }, nil)
        Assert.Equal(1, rw.CurrentReadDepth)
        using let nestedRead = rw.TryAcquireRead()!!
        Assert.Equal(2, rw.CurrentReadDepth)
        nestedRead.Dispose()
        readGuard.Dispose()
        outer.Dispose()

        ExecutionContext.Run(capturedOuter, (_) -> {
            let _ = Assert.Throws[InvalidOperationException](() -> rw.AcquireWriteAsync())
            let _ = Assert.Throws[InvalidOperationException](() -> LockOwnerScope.Enter())
        }, nil)
        Assert.False(rw.IsWriteLockHeld)
        Assert.Equal(0, rw.PendingWaiterCount)
    }

    private class PauseBeforeLockMutationClock(release Task) : TimeProvider {
        private var sampled int32 = 0
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        public override func GetTimestamp() int64 {
            if Interlocked.Exchange(ref sampled, 1) == 0 {
                Entered.SetResult()
                release.GetAwaiter().GetResult()
            }
            return 0L
        }
    }

    @Theory
    @InlineData(false, "write")
    @InlineData(true, "read")
    @InlineData(true, "write")
    @InlineData(true, "mutex")
    public async func ScopeDisposalRejectsAnInProgressUncontendedAcquisition(nested bool, mode string) Task {
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let clock = PauseBeforeLockMutationClock(release.Task)
        let rw = RecursiveReadWriteLock("close-race", clock, Timeout.InfiniteTimeSpan)
        let mutex = OrderedMutex.CreateEventInterestMutex(clock)
        using let outer = LockOwnerScope.Enter()
        using let inner = if nested { LockOwnerScope.Enter() } else { nil }
        let target = inner ?? outer
        // Flow the same scope frame to the worker while it is parked in the clock.
        let started = TestLiveness.RunDedicated[Task[bool]](async () -> {
            if mode == "mutex" {
                using let acquired = await mutex.AcquireAsync()
            } else {
                using let acquired = await StartReadOrWrite(rw, mode == "read", CancellationToken.None)
            }
            return true
        }).Unwrap()
        try {
            // The first timestamp is sampled after the scope claim is retained.
            await clock.Entered.Task.WaitAsync(TestLiveness.Watchdog)
            let _ = Assert.Throws[InvalidOperationException](() -> target.Dispose())
        } finally {
            release.SetResult()
        }
        Assert.True(await started.WaitAsync(TestLiveness.Watchdog))
        target.Dispose()
        Assert.False(rw.IsWriteLockHeld)
        Assert.False(mutex.IsHeld)
        Assert.Equal(0, rw.PendingWaiterCount)
    }

    private class ReadRetryClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal let RetryThread TaskCompletionSource[int32] =
            TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        private var observe int32 = 0

        internal func ObserveNextSample() -> Volatile.Write(ref observe, 1)

        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency

        public override func GetTimestamp() int64 {
            if Interlocked.Exchange(ref observe, 0) != 0 {
                RetryThread.SetResult(Environment.CurrentManagedThreadId)
            }
            return Inner.GetTimestamp()
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            Inner.CreateTimer(callback, state, dueTime, period)
    }

    @Fact
    public async func ContendedAcquireOnCapturedSynchronizationContextPreservesOwnershipDepthRecursionAndOrdering() Task {
        let clock = ReadRetryClock()
        let checker = LockOrderChecker(true)
        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let eventInterest = OrderedMutex.CreateEventInterestMutex(clock.Inner, checker)
        let probeLock = RecursiveReadWriteLock()
        using let uiContext = SingleThreadSyncContext("p9-captured-ctx")

        using let holderReady = ManualResetEventSlim(false)
        using let releaseHolder = ManualResetEventSlim(false)
        var holderFault Exception? = nil

        let holderThread = DedicatedThreadFactory.Create("p9-captured-holder", () -> {
            try {
                using let holderScope = LockOwnerScope.Enter()
                using let writeGuard = sessionLock.TryAcquireWrite("bg-holder")!!
                using let probeGuard = probeLock.TryAcquireWrite()!!
                holderReady.Set()
                releaseHolder.Wait()
            } catch (ex Exception) {
                holderFault = ex
                holderReady.Set()
            }
        })
        holderThread.Start()
        await using let tasks = OwnedTaskScope(clock.Inner)
        let readSuspended = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let queuedWriterStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var queuedWriterTask Task[bool]? = nil
        let independentContext = ExecutionContext.Capture()!!

        var uiWork Task[bool]? = nil
        try {
            Assert.True(holderReady.Wait(TestLiveness.Watchdog))
            Assert.Null(holderFault)
            uiWork = uiContext.RunAsync[bool](async () -> {
                using let ownerScope = LockOwnerScope.Enter()
                let pendingRead = sessionLock.AcquireReadAsync()
                // A failed probe must not replace the ambient owner of the suspended acquisition.
                let _ = Assert.Throws[InvalidOperationException](() -> probeLock.TryAcquireRead())
                let _ = Assert.Throws[InvalidOperationException](() -> probeLock.TryAcquireWrite("probe"))
                // The FIFO worker can only process this callback after the await has suspended.
                uiContext.Post((_) -> readSuspended.SetResult(), nil)
                using let readGuard = await pendingRead
                // Verify caller ownership after the await as well as retry placement below.
                Assert.Equal(uiContext.ThreadId, Environment.CurrentManagedThreadId)
                Assert.Equal(1, sessionLock.CurrentReadDepth)

                // Same-owner read->write upgrade rejects immediately.
                let _ = Assert.Throws[LockRecursionException](() -> sessionLock.TryAcquireWrite("upgrade"))

                // Lock ordering sees SessionLock held on uiContext and rejects EventInterestMutex immediately.
                let orderEx = Assert.Throws[LockOrderViolationException](() -> eventInterest.TryAcquire())
                Assert.Equal(LockRank.SessionLock, orderEx.Violation.HeldRank)
                Assert.Equal(LockRank.EventInterestMutex, orderEx.Violation.RequestedRank)

                // Queue an independent writer and verify the nested read still proceeds immediately.
                let queued = tasks.Spawn[bool]((ct) ->
                    StartInContext(independentContext, sessionLock, "queued-writer", ct, queuedWriterStarted))
                queuedWriterTask = queued.Completion
                await queuedWriterStarted.Task.WaitAsync(TestLiveness.Watchdog)
                Assert.Equal(1, sessionLock.WaitingWriterCount)

                using let nestedRead = sessionLock.TryAcquireRead()!!
                Assert.Equal(2, sessionLock.CurrentReadDepth)
                nestedRead.Dispose()
                Assert.Equal(1, sessionLock.CurrentReadDepth)
                return true
            })
            let _ = await Task.WhenAny(readSuspended.Task, uiWork).WaitAsync(TestLiveness.Watchdog)
            Assert.True(readSuspended.Task.IsCompletedSuccessfully)
            Assert.Equal(1, sessionLock.PendingWaiterCount)
            // Only the read retry can sample this clock between arming and the next acquisition.
            clock.ObserveNextSample()
        } finally {
            releaseHolder.Set()
            Assert.True(holderThread.Join(TestLiveness.Watchdog))
        }

        Assert.Null(holderFault)
        Assert.Equal(uiContext.ThreadId, await clock.RetryThread.Task.WaitAsync(TestLiveness.Watchdog))
        Assert.True(await uiWork.WaitAsync(TestLiveness.Watchdog))
        Assert.True(await queuedWriterTask!!.WaitAsync(TestLiveness.Watchdog))
    }

    @Fact
    public async func TwoContendedLocksInOneFlowKeepOwnershipAndEnforceRank() Task {
        let clock = ManualTimeProvider()
        let checker = LockOrderChecker(true)
        let first = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        let second = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let lower = OrderedMutex.CreateEventInterestMutex(clock, checker)
        using let holderScope = LockOwnerScope.Enter()
        using let heldFirst = first.TryAcquireRead()!!
        using let single = SingleThreadSyncContext("p9-two-locks-same-flow")
        using let cancel = CancellationTokenSource()
        let watchdog = TestLiveness.Watchdog
        let queued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let checkedFirst = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let result = single.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            let firstPending = first.AcquireWriteAsync(Timeout.InfiniteTimeSpan, "first", cancel.Token)
            try {
                // SessionLock is free, but granting it would let this flow block the
                // RegistryMap holder while this flow is itself waiting for RegistryMap.
                let overlap = Assert.Throws[InvalidOperationException](() -> second.TryAcquireWrite("overlap"))
                Assert.Contains("unresolved acquisition", overlap.Message, StringComparison.Ordinal)
                let _ = Assert.Throws[InvalidOperationException](() -> second.AcquireWriteAsync("overlap"))
            } finally {
                queued.SetResult()
            }

            using let firstGuard = await firstPending
            Assert.True(first.IsWriteLockHeldByCurrentFlow)
            let _ = Assert.Throws[LockRecursionException](() -> first.AcquireWriteAsync("nested"))
            let order = Assert.Throws[LockOrderViolationException](() -> lower.TryAcquire())
            Assert.Equal(LockRank.RegistryMap, order.Violation.HeldRank)
            let secondPending = second.AcquireWriteAsync(Timeout.InfiniteTimeSpan, "second", cancel.Token)
            checkedFirst.SetResult()
            using let secondGuard = await secondPending
            Assert.True(first.IsWriteLockHeldByCurrentFlow)
            Assert.True(second.IsWriteLockHeldByCurrentFlow)
            return true
        })
        try {
            await queued.Task.WaitAsync(watchdog)
            Assert.Equal(1, first.WaitingWriterCount)
            Assert.Equal(0, second.WaitingWriterCount)
            using let heldSecond = second.TryAcquireWrite("RegistryMap holder")!!
            heldFirst.Dispose()
            let _ = await Task.WhenAny(checkedFirst.Task, result).WaitAsync(watchdog)
            Assert.Equal(1, second.WaitingWriterCount)
            heldSecond.Dispose()
            Assert.True(await result.WaitAsync(watchdog))
        } finally {
            heldFirst.Dispose()
            cancel.Cancel()
        }
    }

    @Fact
    public async func SecondContendedWriteFromSameFlowRejectsBeforeFirstIsGranted() Task {
        using let holderScope = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock()
        using let held = rw.TryAcquireRead()!!
        using let single = SingleThreadSyncContext("p9-two-writers-same-flow")
        let checkedWrite = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let result = single.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            let first = rw.AcquireWriteAsync("first")
            using let cts = CancellationTokenSource()
            try {
                let _ = Assert.Throws[LockRecursionException](() -> rw.AcquireWriteAsync("second", cts.Token))
                Assert.Equal(1, rw.WaitingWriterCount)
            } finally {
                cts.Cancel()
                checkedWrite.SetResult()
                using let firstGuard = await first
            }
            return true
        })
        try {
            await checkedWrite.Task.WaitAsync(TestLiveness.Watchdog)
        } finally {
            held.Dispose()
        }
        Assert.True(await result.WaitAsync(TestLiveness.Watchdog))
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    public async func PendingSameFlowReadWriteCombinationsReject(firstRead bool, secondRead bool) Task {
        using let holderScope = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock()
        using let held = rw.TryAcquireWrite("holder")!!
        using let single = SingleThreadSyncContext("p9-overlapping-rw")
        using let cancel = CancellationTokenSource()
        let checkedSecond = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let result = single.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            let first = StartReadOrWrite(rw, firstRead, cancel.Token)
            using let secondCancel = CancellationTokenSource()
            try {
                let _ = Assert.Throws[LockRecursionException](() -> StartReadOrWrite(rw, secondRead, secondCancel.Token))
                let _ = Assert.Throws[LockRecursionException](() -> rw.TryAcquireRead())
                let _ = Assert.Throws[LockRecursionException](() -> rw.TryAcquireWrite())
                Assert.Equal(1, rw.PendingWaiterCount)
            } finally {
                secondCancel.Cancel()
                checkedSecond.SetResult()
                using let acquired = await first
                if firstRead {
                    using let nested = rw.TryAcquireRead()!!
                    Assert.Equal(2, rw.CurrentReadDepth)
                }
            }
            return true
        })
        try {
            await checkedSecond.Task.WaitAsync(TestLiveness.Watchdog)
            held.Dispose()
            Assert.True(await result.WaitAsync(TestLiveness.Watchdog))
        } finally {
            cancel.Cancel()
        }
    }

    private func StartReadOrWrite(rw RecursiveReadWriteLock, read bool, token CancellationToken) Task[IDisposable] {
        // Start on the caller's flow before adapting the result to a common guard type.
        if read {
            return AwaitReadGuard(rw.AcquireReadAsync(Timeout.InfiniteTimeSpan, token))
        }
        return AwaitWriteGuard(rw.AcquireWriteAsync(Timeout.InfiniteTimeSpan, "overlap", token))
    }

    private async func AwaitReadGuard(task Task[ReadLockGuard]) Task[IDisposable] -> await task
    private async func AwaitWriteGuard(task Task[WriteLockGuard]) Task[IDisposable] -> await task

    @Fact
    public async func PendingMutexRejectsSameFlowAndAllowsRetryAfterCancellation() Task {
        using let holderScope = LockOwnerScope.Enter()
        let mutex = OrderedMutex.CreateEventInterestMutex()
        using let held = mutex.TryAcquire()!!
        using let single = SingleThreadSyncContext("p9-overlapping-mutex")
        using let cancel = CancellationTokenSource()
        let retryQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let result = single.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            using let firstCancel = CancellationTokenSource()
            let first = mutex.AcquireAsync(Timeout.InfiniteTimeSpan, firstCancel.Token)
            try {
                let _ = Assert.Throws[LockRecursionException](() -> mutex.AcquireAsync(Timeout.InfiniteTimeSpan, cancel.Token))
                let _ = Assert.Throws[LockRecursionException](() -> mutex.TryAcquire())
                Assert.Equal(1, mutex.PendingWaiterCount)
            } finally {
                firstCancel.Cancel()
            }
            let retry = mutex.AcquireAsync(Timeout.InfiniteTimeSpan, cancel.Token)
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> first)
            Assert.Equal(1, mutex.PendingWaiterCount)
            retryQueued.SetResult()
            using let acquired = await retry
            return true
        })
        try {
            let _ = await Task.WhenAny(retryQueued.Task, result).WaitAsync(TestLiveness.Watchdog)
            held.Dispose()
            Assert.True(await result.WaitAsync(TestLiveness.Watchdog))
        } finally {
            cancel.Cancel()
        }
    }

    @Fact
    public async func ContendedWritersInSeparateFlowsOnOneThreadBothAcquire() Task {
        let rw = RecursiveReadWriteLock("two-writers", ManualTimeProvider(), Timeout.InfiniteTimeSpan)
        let freshContext = ExecutionContext.Capture()!!
        using let holderScope = LockOwnerScope.Enter()
        using let held = rw.TryAcquireRead()!!
        using let single = SingleThreadSyncContext("p9-two-writers-separate-flows")
        let firstQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let secondQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let firstEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let secondEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let firstRelease = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let secondRelease = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let first = single.RunAsync[bool](() ->
            StartInContext(freshContext, rw, "first", CancellationToken.None, firstQueued, firstEntered, firstRelease.Task))
        let second = single.RunAsync[bool](() ->
            StartInContext(freshContext, rw, "second", CancellationToken.None, secondQueued, secondEntered, secondRelease.Task))
        try {
            await Task.WhenAll(firstQueued.Task, secondQueued.Task).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(2, rw.WaitingWriterCount)
            held.Dispose()
            let winner = await Task.WhenAny(firstEntered.Task, secondEntered.Task).WaitAsync(TestLiveness.Watchdog)
            if Object.ReferenceEquals(winner, firstEntered.Task) {
                Assert.False(secondEntered.Task.IsCompleted)
                firstRelease.SetResult()
            } else {
                Assert.False(firstEntered.Task.IsCompleted)
                secondRelease.SetResult()
            }
            await Task.WhenAll(firstEntered.Task, secondEntered.Task).WaitAsync(TestLiveness.Watchdog)
        } finally {
            held.Dispose()
            let _ = firstRelease.TrySetResult()
            let _ = secondRelease.TrySetResult()
        }
        let _ = await Task.WhenAll(first, second).WaitAsync(TestLiveness.Watchdog)
    }

    private func StartInContext(
        context ExecutionContext, rw RecursiveReadWriteLock, name string, token CancellationToken,
        queued TaskCompletionSource? = nil, entered TaskCompletionSource? = nil, release Task? = nil
    ) Task[bool] {
        var result Task[bool]? = nil
        ExecutionContext.Run(context, (_) -> {
            result = WriteInScopeAsync(rw, name, token, queued, entered, release)
        }, nil)
        return result!!
    }

    private async func WriteInScopeAsync(
        rw RecursiveReadWriteLock, name string, token CancellationToken,
        queued TaskCompletionSource?, entered TaskCompletionSource?, release Task?
    ) Task[bool] {
        using let ownerScope = LockOwnerScope.Enter()
        let pending = rw.AcquireWriteAsync(name, token)
        queued?.SetResult()
        using let acquired = await pending
        entered?.SetResult()
        if release != nil {
            await release
        }
        return true
    }

    @Fact
    public async func WriterWithdrawsWhenCanceledWhileItsViolationReporterIsBlocked() Task {
        let clock = ManualTimeProvider()
        let reporting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let reporterExited = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseReporter = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let checker = LockOrderChecker(true, false, (_ LockOrderViolation) -> {
            reporting.SetResult()
            releaseReporter.Task.GetAwaiter().GetResult()
            reporterExited.SetResult()
        })
        let target = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        let higher = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        using let holderScope = LockOwnerScope.Enter()
        using let held = target.TryAcquireRead()!!
        using let writerContext = SingleThreadSyncContext("p9-blocked-reporter")
        using let cts = CancellationTokenSource()
        let writer = writerContext.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            using let higherGuard = higher.TryAcquireRead()!!
            using let writerGuard = await target.AcquireWriteAsync("queued", cts.Token)
            return true
        })
        try {
            await reporting.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(1, target.WaitingWriterCount)
            await TestLiveness.RunDedicated(() -> cts.Cancel()).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(0, target.WaitingWriterCount)
            Assert.Equal(0, target.PendingWaiterCount)
            Assert.False(writer.IsCompleted)
        } finally {
            releaseReporter.SetResult()
        }
        await reporterExited.Task.WaitAsync(TestLiveness.Watchdog)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer.WaitAsync(TestLiveness.Watchdog))
    }

    @Theory
    @InlineData("read")
    @InlineData("write")
    @InlineData("mutex")
    public async func EarlyQuantizedTimerDoesNotWithdrawPendingAcquisition(mode string) Task {
        let clock = QuantizedTimerClock()
        let timeout = TimeSpan.FromMilliseconds(2.5)
        let watchdog = TestLiveness.Watchdog
        let rw = RecursiveReadWriteLock.CreateSessionLock(clock)
        let mutex = OrderedMutex.CreateEventInterestMutex(clock, LockOrderChecker(false))
        using let holderScope = LockOwnerScope.Enter()
        using let holder IDisposable = if mode == "mutex" {
            (mutex.TryAcquire() as IDisposable)!!
        } else {
            (rw.TryAcquireWrite() as IDisposable)!!
        }
        using let cancel = CancellationTokenSource()
        using let worker = SingleThreadSyncContext("p9-early-timer")
        let pending = worker.RunAsync[bool](async () -> {
            await AcquireFromFreshOwnerForRankTest(rw, mutex, mode, timeout, cancel.Token, (_) -> { })
            return true
        })
        try {
            let _ = await worker.RunAsync[bool](() -> Task.FromResult(true)).WaitAsync(watchdog)
            clock.Inner.Advance(TimeSpan.FromMilliseconds(2))
            Assert.Equal(1, clock.Deliveries)
            Assert.Equal(1, rw.PendingWaiterCount + mutex.PendingWaiterCount)
            clock.Inner.Advance(TimeSpan.FromMilliseconds(1))
            let ex = await Assert.ThrowsAsync[TimeoutException](() -> pending).WaitAsync(watchdog)
            Assert.Contains("Timed out acquiring", ex.Message, StringComparison.Ordinal)
            Assert.Equal(0, rw.PendingWaiterCount + mutex.PendingWaiterCount)
        } finally {
            cancel.Cancel()
        }
    }

    private class ExpiryWhileArmingClock : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        private var reads int32 = 0
        internal var TimersCreated int32 = 0

        public override prop TimestampFrequency int64 {
            get -> inner.TimestampFrequency
        }

        public override func GetTimestamp() int64 {
            // The first three reads are start, initial monitor check, and retry monitor check.
            if Interlocked.Increment(ref reads) == 4 {
                inner.Advance(TimeSpan.FromSeconds(1))
            }
            return inner.GetTimestamp()
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let _ = Interlocked.Increment(ref TimersCreated)
            return inner.CreateTimer(callback, state, dueTime, period)
        }

    }

    @Theory
    @InlineData("read")
    @InlineData("write")
    @InlineData("mutex")
    public async func ExpiryBeforeTimerArmingNeverCreatesATimer(mode string) Task {
        let clock = ExpiryWhileArmingClock()
        let timeout = TimeSpan.FromSeconds(1)
        let rw = RecursiveReadWriteLock("expiry", clock, timeout)
        let mutex = OrderedMutex.CreateEventInterestMutex(clock, LockOrderChecker(false))
        using let holderScope = LockOwnerScope.Enter()
        using let heldWrite = rw.TryAcquireWrite()!!
        using let heldMutex = mutex.TryAcquire()!!
        using let worker = SingleThreadSyncContext("p9-timer-arm")
        using let cancel = CancellationTokenSource()
        let pending = worker.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            if mode == "read" {
                using let acquired = await rw.AcquireReadAsync(timeout, cancel.Token)
            } else if mode == "write" {
                using let acquired = await rw.AcquireWriteAsync(timeout, nil, cancel.Token)
            } else {
                using let acquired = await mutex.AcquireAsync(timeout, cancel.Token)
            }
            return true
        })
        try {
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> pending).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(0, Volatile.Read(in clock.TimersCreated))
            Assert.Equal(0, rw.PendingWaiterCount)
            Assert.Equal(0, mutex.PendingWaiterCount)
        } finally {
            cancel.Cancel()
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func WriterWithdrawsBeforeItsPausedContinuationResumes(cancel bool) Task {
        let clock = ManualTimeProvider()
        let rw = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))
        using let holderScope = LockOwnerScope.Enter()
        using let held = rw.TryAcquireRead()!!
        using let worker = SingleThreadSyncContext("p9-paused-writer")
        using let cts = CancellationTokenSource()
        let paused = PauseableSyncContext()
        paused.Pause()

        let writer = worker.RunAsync[bool](async () -> {
            using let ownerScope = LockOwnerScope.Enter()
            let previous = SynchronizationContext.Current
            SynchronizationContext.SetSynchronizationContext(paused)
            var pending Task[WriteLockGuard]
            try {
                pending = rw.AcquireWriteAsync(TimeSpan.FromSeconds(1), "paused", cts.Token)
            } finally {
                SynchronizationContext.SetSynchronizationContext(previous)
            }
            using let acquired = await pending
            return true
        })
        try {
            let _ = await worker.RunAsync[bool](() -> Task.FromResult(true)).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(1, rw.WaitingWriterCount)
            if cancel {
                cts.Cancel()
            } else {
                clock.Advance(TimeSpan.FromSeconds(1))
            }
            await paused.FirstPosted.WaitAsync(TestLiveness.Watchdog)
            Assert.False(writer.IsCompleted)
            Assert.Equal(0, rw.WaitingWriterCount)
            Assert.True(await worker.RunAsync[bool](() -> {
                using let readerScope = LockOwnerScope.Enter()
                using let reader = rw.TryAcquireRead()
                return Task.FromResult(reader != nil)
            }).WaitAsync(TestLiveness.Watchdog))
        } finally {
            paused.FlushAllOnCurrentThread()
        }
        if cancel {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer.WaitAsync(TestLiveness.Watchdog))
        } else {
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> writer).WaitAsync(TestLiveness.Watchdog)
        }
        Assert.Equal(0, rw.WaitingWriterCount)
    }

    @Fact
    public async func RetryAfterWakeupNeverGrantsLockWhenExpiredOrCancelledBeforeMonitorReentry() Task {
        using let ownerScope = LockOwnerScope.Enter()
        // 1. Pre-cancelled token never acquires even an uncontended lock.
        let clock0 = ManualTimeProvider()
        let uncontended = RecursiveReadWriteLock.CreateSessionLock(clock0, LockOrderChecker(false))
        using let preCanceled = CancellationTokenSource()
        preCanceled.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> uncontended.AcquireReadAsync(preCanceled.Token))
        Assert.Equal(0, uncontended.TotalReadCount)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> uncontended.AcquireWriteAsync("op", preCanceled.Token))
        Assert.False(uncontended.IsWriteLockHeld)

        // 2. Wakeup arrives, then clock crosses 30 s BEFORE retry continuation re-enters monitor => MUST throw TimeoutException without acquiring.
        let clock1 = ManualTimeProvider()
        let rwExpired = RecursiveReadWriteLock.CreateSessionLock(clock1, LockOrderChecker(false))
        let expired = await RetryPausedReadAsync(rwExpired, CancellationToken.None,
            () -> clock1.Advance(TimeSpan.FromSeconds(30))).WaitAsync(TestLiveness.Watchdog)
        let _ = await Assert.ThrowsAsync[TimeoutException](async () -> {
            using let unexpected = await expired
        }).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, rwExpired.TotalReadCount)

        // 3. Wakeup arrives, then CancellationToken is cancelled BEFORE retry continuation re-enters monitor => MUST throw OperationCanceledException without acquiring.
        let clock2 = ManualTimeProvider()
        let rwCanceled = RecursiveReadWriteLock.CreateSessionLock(clock2, LockOrderChecker(false))
        using let cts = CancellationTokenSource()
        let canceled = await RetryPausedReadAsync(rwCanceled, cts.Token,
            () -> cts.Cancel()).WaitAsync(TestLiveness.Watchdog)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
            using let unexpected = await canceled
        }).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, rwCanceled.TotalReadCount)
    }

    private async func RetryPausedReadAsync(
        rw RecursiveReadWriteLock, token CancellationToken, beforeRetry Action
    ) Task[Task[ReadLockGuard]] {
        let ready = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let holder = TestLiveness.RunDedicated(() -> {
            using let independent = LockOwnerScope.ResetForIndependentWork()
            using let owner = LockOwnerScope.Enter()
            using let held = rw.TryAcquireWrite("holder")!!
            ready.SetResult()
            release.Task.GetAwaiter().GetResult()
        })
        let pause = PauseableSyncContext()
        pause.Pause()
        var waiter Task[ReadLockGuard]? = nil
        try {
            await ready.Task.WaitAsync(TestLiveness.Watchdog)
            let previous = SynchronizationContext.Current
            try {
                SynchronizationContext.SetSynchronizationContext(pause)
                waiter = rw.AcquireReadAsync(token)
            } finally {
                SynchronizationContext.SetSynchronizationContext(previous)
            }
            release.SetResult()
            await holder.WaitAsync(TestLiveness.Watchdog)
            await pause.FirstPosted.WaitAsync(TestLiveness.Watchdog)
            beforeRetry()
        } finally {
            let _ = release.TrySetResult()
            await TestLiveness.RunDedicated(() -> pause.FlushAllOnCurrentThread()).WaitAsync(TestLiveness.Watchdog)
        }
        return waiter
    }

    @ConcurrencyStressFact
    public async func ThousandCancelledLockAndMutexWaitsRetainZeroWaitersAndDoNotLeak() Task {
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))
        let mutex = OrderedMutex.CreateEventInterestMutex(clock, LockOrderChecker(false))

        let holderReady = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseHolder = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let holder = TestLiveness.RunDedicated(() -> {
            using let holderScope = LockOwnerScope.Enter()
            using let writeGuard = rwLock.TryAcquireWrite("leak-holder")!!
            using let mutexGuard = mutex.TryAcquire()!!
            holderReady.SetResult()
            releaseHolder.Task.GetAwaiter().GetResult()
        })
        try {
            await holderReady.Task.WaitAsync(TestLiveness.Watchdog)
            let refs = await RunCancelledLockWaitsAsync(rwLock, mutex, 1000).WaitAsync(TestLiveness.Watchdog)

            Assert.Equal(0, rwLock.PendingWaiterCount)
            Assert.Equal(0, rwLock.WaitingWriterCount)
            Assert.Equal(0, mutex.PendingWaiterCount)

            GC.Collect()
            await TestLiveness.RunDedicated(() -> GC.WaitForPendingFinalizers()).WaitAsync(TestLiveness.Watchdog)
            GC.Collect()

            var aliveCount = 0
            for wr in refs {
                if wr.IsAlive {
                    aliveCount += 1
                }
            }
            Assert.True(aliveCount < 30, "Expected cancelled lock wait tasks to be GC-collectible, but $aliveCount / 3000 remained alive.")
        } finally {
            releaseHolder.SetResult()
        }
        await holder.WaitAsync(TestLiveness.Watchdog)
    }

    private async func RunCancelledLockWaitsAsync(
        rwLock RecursiveReadWriteLock,
        mutex OrderedMutex,
        count int32
    ) Task[List[WeakReference]] {
        using let ownerScope = LockOwnerScope.Enter()
        let refs = List[WeakReference](count * 3)
        for i in 0 ... count {
            using let cts1 = CancellationTokenSource()
            let tRead = rwLock.AcquireReadAsync(TimeSpan.FromSeconds(30), cts1.Token)
            cts1.Cancel()
            refs.Add(WeakReference(tRead))
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> tRead)

            using let cts2 = CancellationTokenSource()
            let tWrite = rwLock.AcquireWriteAsync(TimeSpan.FromSeconds(30), "w", cts2.Token)
            cts2.Cancel()
            refs.Add(WeakReference(tWrite))
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> tWrite)

            using let cts3 = CancellationTokenSource()
            let tMutex = mutex.AcquireAsync(TimeSpan.FromSeconds(30), cts3.Token)
            cts3.Cancel()
            refs.Add(WeakReference(tMutex))
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> tMutex)
        }
        return refs
    }

    @Fact
    public func ThrowingViolationReporterReleasesAcquiredGuards() {
        using let ownerScope = LockOwnerScope.Enter()
        let clock = ManualTimeProvider()
        let checker = LockOrderChecker(true, false, (_ LockOrderViolation) -> {
            throw ApplicationException("reporter failed")
        })
        let session = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let registry = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        let mutex = OrderedMutex.CreateEventInterestMutex(clock, checker)
        using let held = session.TryAcquireRead()!!

        let _ = Assert.Throws[ApplicationException](() -> { let _ = registry.TryAcquireRead() })
        let _ = Assert.Throws[ApplicationException](() -> { let _ = registry.TryAcquireWrite() })
        let _ = Assert.Throws[ApplicationException](() -> { let _ = mutex.TryAcquire() })

        Assert.Equal(0, registry.TotalReadCount)
        Assert.False(registry.IsWriteLockHeld)
        Assert.False(mutex.IsHeld)
    }

    @Fact
    public func LockOrderViolationCallbacksNeverRunUnderInternalMonitorsAndAvoidAbBaDeadlock() {
        let clock = ManualTimeProvider()
        var rwGate object? = nil
        var mutexGate object? = nil
        var rwMonitorWasHeld = false
        var mutexMonitorWasHeld = false
        var lock1 RecursiveReadWriteLock? = nil
        var lock2 OrderedMutex? = nil

        let checker = LockOrderChecker(true, false, (_ LockOrderViolation) -> {
            if let g1 = rwGate {
                if Monitor.IsEntered(g1) {
                    rwMonitorWasHeld = true
                }
            }
            if let g2 = mutexGate {
                if Monitor.IsEntered(g2) {
                    mutexMonitorWasHeld = true
                }
            }
            // Cross-inspect the opposite primitive from inside the violation callback:
            // would AB-BA deadlock if violation callbacks ever ran while holding either internal monitor!
            let _ = lock1?.TotalReadCount
            let _ = lock2?.IsHeld
        })

        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock, checker)
        let eventInterest = OrderedMutex.CreateEventInterestMutex(clock, checker)
        let registryLock = RecursiveReadWriteLock.CreateRegistryMapLock(clock, checker)
        lock1 = registryLock
        lock2 = eventInterest

        let rwGateField = typeof(RecursiveReadWriteLock).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let mutexGateField = typeof(OrderedMutex).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        rwGate = rwGateField.GetValue(registryLock)
        mutexGate = mutexGateField.GetValue(eventInterest)

        let barrier = Barrier(2)
        let stop = CancellationTokenSource()
        var fault1 Exception? = nil
        var fault2 Exception? = nil

        let t1 = DedicatedThreadFactory.Create("p9-abba-1", () -> {
            try {
                using let ownerScope = LockOwnerScope.Enter()
                for iter in 0 ... 2 {
                    barrier.SignalAndWait(stop.Token)
                    using let outer = sessionLock.TryAcquireRead()!!
                    using let viol = registryLock.TryAcquireRead()!!
                    viol.Dispose()
                    outer.Dispose()
                }
            } catch (ex Exception) {
                fault1 = ex
            }
        })

        let t2 = DedicatedThreadFactory.Create("p9-abba-2", () -> {
            try {
                using let ownerScope = LockOwnerScope.Enter()
                for iter in 0 ... 2 {
                    barrier.SignalAndWait(stop.Token)
                    using let outer = sessionLock.TryAcquireRead()!!
                    if let viol = eventInterest.TryAcquire() {
                        viol.Dispose()
                    }
                    outer.Dispose()
                }
            } catch (ex Exception) {
                fault2 = ex
            }
        })

        try {
            t1.Start()
            t2.Start()
            Assert.True(t1.Join(TestLiveness.Watchdog), "Thread 1 deadlocked in LockOrderChecker violation callback.")
            Assert.True(t2.Join(TestLiveness.Watchdog), "Thread 2 deadlocked in LockOrderChecker violation callback.")
        } finally {
            stop.Cancel()
            if !t1.IsAlive && !t2.IsAlive {
                barrier.Dispose()
                stop.Dispose()
            }
        }
        Assert.Null(fault1)
        Assert.Null(fault2)
        Assert.False(rwMonitorWasHeld, "Violation callback ran while holding RecursiveReadWriteLock internal monitor.")
        Assert.False(mutexMonitorWasHeld, "Violation callback ran while holding OrderedMutex internal monitor.")
    }
}
