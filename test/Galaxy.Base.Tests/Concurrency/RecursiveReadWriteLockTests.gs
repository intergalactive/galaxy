package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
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
    public async func NestedReadOnSameThreadProceedsWhileWriterIsQueuedAndNewReadersWait() Task {
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateRegistryMapLock(clock, LockOrderChecker(true))
        using let outerHeld = ManualResetEventSlim(false)
        using let writerQueuedEvent = ManualResetEventSlim(false)
        using let allowRelease = ManualResetEventSlim(false)
        let nestedDepthObserved = SetOnce[int32]()
        let asyncDepthObserved = SetOnce[int32]()
        var readerFault Exception? = nil

        // Keep the outer and nested reads on one dedicated OS thread so thread-local read depth is tested directly.
        let readerThread = DedicatedThreadFactory.Create("p9-nested-reader", () -> {
            try {
                using let outerRead = rwLock.TryAcquireRead()!!
                Assert.Equal(1, rwLock.CurrentReadDepth)
                Assert.Equal(1, rwLock.TotalReadCount)
                outerHeld.Set()

                writerQueuedEvent.Wait()

                // Nested reads on the SAME thread proceed IMMEDIATELY even while a writer is queued.
                using let nestedTry = rwLock.TryAcquireRead()!!
                let _ = nestedDepthObserved.TrySet(rwLock.CurrentReadDepth)

                let nestedAsyncTask = rwLock.AcquireReadAsync()
                Assert.True(nestedAsyncTask.IsCompletedSuccessfully)
                using let nestedAsync = nestedAsyncTask.GetAwaiter().GetResult()
                let _ = asyncDepthObserved.TrySet(rwLock.CurrentReadDepth)

                allowRelease.Wait()
            } catch (ex Exception) {
                readerFault = ex
                outerHeld.Set()
            }
        })
        readerThread.Start()
        outerHeld.Wait()

        // Queue a writer on another task so waitingWriters == 1.
        await using let tasks = OwnedTaskScope(clock)
        let writerQueued = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let writerEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseWriter = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let writerHandle = tasks.Spawn(async (ct) -> {
            let task = rwLock.AcquireWriteAsync("replace-entry", ct)
            let _ = writerQueued.TrySetResult()
            using let writeGuard = await task
            let _ = writerEntered.TrySetResult()
            await releaseWriter.Task.WaitAsync(ct)
        })

        await writerQueued.Task
        Assert.Equal(1, rwLock.WaitingWriterCount)
        Assert.False(writerEntered.Task.IsCompleted)

        // A different thread requesting a NEW read must block behind the queued writer.
        Assert.Null(rwLock.TryAcquireRead())

        // Wake the reader thread to perform its nested reads while the writer is queued.
        writerQueuedEvent.Set()
        allowRelease.Set()
        readerThread.Join()

        Assert.Null(readerFault)
        Assert.Equal(2, nestedDepthObserved.Value)
        Assert.Equal(3, asyncDepthObserved.Value)

        // Releasing the outer read wakes the queued writer.
        await writerEntered.Task
        Assert.True(rwLock.IsWriteLockHeld)
        Assert.Equal("replace-entry", rwLock.CurrentWriterOperation)

        releaseWriter.SetResult()
        await writerHandle.Completion
        Assert.False(rwLock.IsWriteLockHeld)
        Assert.Null(rwLock.CurrentWriterOperation)
    }

    @Fact
    public async func ReadWhileSameThreadHoldsWriteLockAndIllegalUpgradesAreRejectedImmediately() Task {
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(true))

        using let writeGuard = rwLock.TryAcquireWrite("mutate-session")!!
        Assert.True(rwLock.IsWriteLockHeldByCurrentThread)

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
        let clock = ManualTimeProvider()
        let rwLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))

        using let holder1Ready = ManualResetEventSlim(false)
        using let swapToHolder2 = ManualResetEventSlim(false)
        using let holder2Ready = ManualResetEventSlim(false)
        using let releaseHolder2 = ManualResetEventSlim(false)
        var holderFault Exception? = nil

        let holderThread = DedicatedThreadFactory.Create("p9-unlock-holder", () -> {
            try {
                let holder1 = rwLock.TryAcquireWrite("holder-1")!!
                holder1Ready.Set()
                swapToHolder2.Wait()
                holder1.Dispose()

                using let holder2 = rwLock.TryAcquireWrite("holder-2")!!
                holder2Ready.Set()
                releaseHolder2.Wait()
            } catch (ex Exception) {
                holderFault = ex
                holder1Ready.Set()
                holder2Ready.Set()
            }
        })
        holderThread.Start()
        holder1Ready.Wait()

        // Waiter signs up for unlock notification BEFORE attempting to acquire.
        let notification = rwLock.SubscribeUnlock()
        Assert.False(notification.IsNotified)

        // Unlock lands in the window between sign-up and attempt, and another writer grabs the lock.
        swapToHolder2.Set()
        holder2Ready.Wait()

        // Waiter's attempt now sees holder-2 and returns nil, but its pre-subscribed notification MUST already be woken!
        Assert.Null(rwLock.TryAcquireRead())
        Assert.True(notification.IsNotified)
        await notification.WaitAsync(CancellationToken.None)

        // A new subscription waits cleanly until holder-2 releases.
        let nextNotification = rwLock.SubscribeUnlock()
        Assert.False(nextNotification.IsNotified)
        releaseHolder2.Set()
        holderThread.Join()
        Assert.Null(holderFault)
        Assert.True(nextNotification.IsNotified)
        await nextNotification.WaitAsync(CancellationToken.None)
    }

    @Fact
    public async func UnlockNotificationsCompleteStrictlyOutsideInternalLock() Task {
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
        await notifiedTask
        Assert.False(lockHeldInPost, "Unlock notification fired while holding the internal lock.")
        Assert.True(lockWasFreeInPost)
    }

    private async func AwaitUnlockNotificationAsync(notification UnlockNotification) Task {
        await notification.WaitAsync()
    }

    @Fact
    public async func SessionLockAcquisitionFailsAtExactly30SecondsOfVirtualTime() Task {
        let clock = ManualTimeProvider()
        Assert.Equal(TimeSpan.FromSeconds(30), LockTimeouts.SessionLock)

        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock, LockOrderChecker(false))
        Assert.Equal(TimeSpan.FromSeconds(30), sessionLock.DefaultTimeout)

        let holderReady = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseHolder = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        await using let tasks = OwnedTaskScope(clock)
        let holder = tasks.Spawn(async (ct) -> {
            using let writeGuard = await sessionLock.AcquireWriteAsync("long-turn", ct)
            let _ = holderReady.TrySetResult()
            await releaseHolder.Task.WaitAsync(ct)
        })

        await holderReady.Task

        let readWaiter = sessionLock.AcquireReadAsync()
        let writeWaiter = sessionLock.AcquireWriteAsync("second-op")
        Assert.False(readWaiter.IsCompleted)
        Assert.False(writeWaiter.IsCompleted)

        clock.Advance(TimeSpan.FromMilliseconds(29_999))
        Assert.False(readWaiter.IsCompleted)
        Assert.False(writeWaiter.IsCompleted)

        // Crossing exactly 30 s fails both bounded acquisitions with TimeoutException.
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let readEx = await Assert.ThrowsAsync[TimeoutException](() -> readWaiter)
        let writeEx = await Assert.ThrowsAsync[TimeoutException](() -> writeWaiter)

        Assert.Contains("session-lock", readEx.Message, StringComparison.Ordinal)
        Assert.Contains("long-turn", readEx.Message, StringComparison.Ordinal)
        Assert.Contains("session-lock", writeEx.Message, StringComparison.Ordinal)
        Assert.Contains("long-turn", writeEx.Message, StringComparison.Ordinal)

        releaseHolder.SetResult()
        await holder.Completion
        Assert.Equal(0, sessionLock.WaitingWriterCount)

        using let recovered = await sessionLock.AcquireWriteAsync("after-timeout")
        Assert.Equal("after-timeout", sessionLock.CurrentWriterOperation)
    }

    @Fact
    public async func EventInterestMutexUnderSessionLockAndOtherRankInversionsAreReportedByOrderingChecker() Task {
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
        Assert.Equal(2, checker.GetHeldLocksForCurrentThread().Count)
        sesOk.Dispose()
        regOk.Dispose()
        Assert.Empty(checker.GetHeldLocksForCurrentThread())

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
                using let reader1 = rwLock.TryAcquireRead()!!
                reader1Held.Set()
                releaseReader1.Wait()
            } catch (ex Exception) {
                reader1Fault = ex
                reader1Held.Set()
            }
        })
        reader1Thread.Start()
        reader1Held.Wait()

        using let writerCts = CancellationTokenSource()
        let writer = rwLock.AcquireWriteAsync("cancelled-writer", writerCts.Token)
        Assert.Equal(1, rwLock.WaitingWriterCount)

        await using let tasks = OwnedTaskScope(clock)
        let reader2Entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let reader2 = tasks.Spawn(async (ct) -> {
            using let r2 = await rwLock.AcquireReadAsync(ct)
            let _ = reader2Entered.TrySetResult()
        })

        // Cancel the queued writer while reader1 is still holding the lock.
        writerCts.Cancel()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> writer)
        Assert.Equal(0, rwLock.WaitingWriterCount)

        // Reader 2 MUST now wake up and enter concurrently with reader1 (no writer left waiting).
        await reader2Entered.Task
        await reader2.Completion
        releaseReader1.Set()
        reader1Thread.Join()
        Assert.Null(reader1Fault)
    }

    @Fact
    public func DefaultOrderCheckerSupportsScopedThreadActivationForTests() {
        let clock = ManualTimeProvider()
        let sessionLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        let eventInterest = OrderedMutex.CreateEventInterestMutex(clock)

        using let overrideScope = LockOrderChecker.Default.BeginThreadOverride(true)
        Assert.True(LockOrderChecker.Default.IsEnabled)
        using let sessionGuard = sessionLock.TryAcquireRead()!!
        let ex = Assert.Throws[LockOrderViolationException](() -> eventInterest.TryAcquire())
        Assert.Equal(LockRank.SessionLock, ex.Violation.HeldRank)
        Assert.Equal(LockRank.EventInterestMutex, ex.Violation.RequestedRank)
        sessionGuard.Dispose()
        overrideScope.Dispose()

        Assert.Equal(LockOrderChecker.IsEnabledByDefault, LockOrderChecker.Default.IsEnabled)
    }
}
