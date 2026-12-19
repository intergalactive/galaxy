package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Reflection
import System.Threading
import System.Threading.Tasks
import Xunit

public class SingleFlightCacheTests {
    private class FaultingComparer : IEqualityComparer[string] {
        internal let Fault InvalidOperationException = InvalidOperationException("comparer failed")
        internal var FailureEnabled bool = false

        public func Equals(left string?, right string?) bool ->
            StringComparer.OrdinalIgnoreCase.Equals(left, right)

        public func GetHashCode(key string) int32 {
            if FailureEnabled && Equals(key, "key") {
                throw Fault
            }
            return StringComparer.OrdinalIgnoreCase.GetHashCode(key)
        }
    }

    @Fact
    public async func ComparerFaultWhilePublishingCompletesEveryWaiterAndEvictsTheFlight() Task {
        let comparer = FaultingComparer()
        let cache = SingleFlightCache[string, int32](comparer)
        let work = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let first = cache.GetOrRunAsync("key", () -> work.Task)
        let second = cache.GetOrRunAsync("KEY", () -> Task.FromResult(-1))

        comparer.FailureEnabled = true
        work.SetResult(1)
        let firstError = await Assert.ThrowsAsync[InvalidOperationException](() -> first).WaitAsync(TestLiveness.Watchdog)
        let secondError = await Assert.ThrowsAsync[InvalidOperationException](() -> second).WaitAsync(TestLiveness.Watchdog)
        Assert.Same(comparer.Fault, firstError)
        Assert.Same(firstError, secondError)
        Assert.Equal(0, cache.CachedCount)

        comparer.FailureEnabled = false
        Assert.Equal(2, await cache.GetOrRunAsync("key", () -> Task.FromResult(2)))
        Assert.Equal(2, await cache.GetOrRunAsync("KEY", () -> Task.FromResult(-1)))
    }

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
    public async func ConcurrentCallersShareOneInvocationAndLaterCallersUseReadyCache() Task {
        let cache = SingleFlightCache[string, string](StringComparer.Ordinal)
        let release = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        var invocations = 0

        let callers = List[Task[string]]()
        try {
            for i in 0 ... 12 {
                callers.Add(cache.GetOrRunAsync("managed-policy", async (_ CancellationToken) -> {
                    let _ = Interlocked.Increment(ref invocations)
                    return await release.Task
                }))
            }
            Assert.Equal(1, Volatile.Read(in invocations))
            Assert.False(cache.TryGetCached("managed-policy", out _))
        } finally {
            release.SetResult("policy-v1")
        }

        let results = await Task.WhenAll(callers).WaitAsync(TestLiveness.Watchdog)

        Assert.Equal(1, Volatile.Read(in invocations))
        for value in results {
            Assert.Equal("policy-v1", value)
        }
        Assert.Equal(1, cache.CachedCount)
        Assert.True(cache.TryGetCached("managed-policy", out let cached))
        Assert.Equal("policy-v1", cached)

        // Later caller is served directly from the ready-result cache without invoking the factory.
        let later = await cache.GetOrRunAsync("managed-policy", (_ CancellationToken) -> {
            let _ = Interlocked.Increment(ref invocations)
            return Task.FromException[string](InvalidOperationException("Cache hit must not invoke factory."))
        })
        Assert.Equal("policy-v1", later)
        Assert.Equal(1, Volatile.Read(in invocations))

        // Distinct key runs independently; Invalidate evicts the ready entry.
        let other = await cache.GetOrRunAsync("other-key", (_ CancellationToken) -> Task.FromResult("other-value"))
        Assert.Equal("other-value", other)
        Assert.Equal(2, cache.CachedCount)
        Assert.True(cache.Invalidate("managed-policy"))
        Assert.False(cache.TryGetCached("managed-policy", out _))
    }

    @Fact
    public async func ConcurrentCallersShareSingleFaultAndLaterCallerCanRetryAndCache() Task {
        let cache = SingleFlightCache[string, int32](StringComparer.Ordinal)
        let releaseFault = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var invocations = 0
        let sharedFault = InvalidOperationException("helper failed")

        let failingFactory Func[CancellationToken, Task[int32]] = async (_ CancellationToken) -> {
            let _ = Interlocked.Increment(ref invocations)
            await releaseFault.Task
            throw sharedFault
        }
        let callers = List[Task[int32]]()
        try {
            for i in 0 ... 10 {
                callers.Add(cache.GetOrRunAsync("policy", failingFactory))
            }
            Assert.Equal(1, Volatile.Read(in invocations))
        } finally {
            releaseFault.SetResult()
        }

        for caller in callers {
            let observed = await Assert.ThrowsAsync[InvalidOperationException](() -> caller).WaitAsync(TestLiveness.Watchdog)
            Assert.Same(sharedFault, observed)
        }

        Assert.Equal(1, Volatile.Read(in invocations))
        Assert.Equal(0, cache.CachedCount)
        Assert.False(cache.TryGetCached("policy", out _))

        // After the faulted flight ends, a subsequent caller retries and populates the ready cache.
        let recovered = await cache.GetOrRunAsync("policy", (_ CancellationToken) -> {
            let _ = Interlocked.Increment(ref invocations)
            return Task.FromResult(42)
        })
        Assert.Equal(42, recovered)
        Assert.Equal(2, Volatile.Read(in invocations))

        let fromCache = await cache.GetOrRunAsync("policy", (_ CancellationToken) -> {
            let _ = Interlocked.Increment(ref invocations)
            return Task.FromResult(99)
        })
        Assert.Equal(42, fromCache)
        Assert.Equal(2, Volatile.Read(in invocations))
    }

    @Fact
    public async func CancellingOneWaiterPreservesSharedFlightAndCancellingAllWaitersCancelsFlight() Task {
        let cache = SingleFlightCache[string, string](StringComparer.Ordinal)
        let gate1 = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        var sharedTokenWasCanceled = false

        using let cts1 = CancellationTokenSource()
        using let cts2 = CancellationTokenSource()

        let caller1 = cache.GetOrRunAsync("shared", async (sharedCt CancellationToken) -> {
            let value = await gate1.Task
            sharedTokenWasCanceled = sharedCt.IsCancellationRequested
            return value
        }, cts1.Token)
        var caller2 Task[string]
        try {
            caller2 = cache.GetOrRunAsync("shared", (_ CancellationToken) -> Task.FromResult("unused"), cts2.Token)
            cts1.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> caller1).WaitAsync(TestLiveness.Watchdog)
            Assert.False(caller2.IsCompleted)
        } finally {
            gate1.SetResult("ok")
        }
        Assert.Equal("ok", await caller2.WaitAsync(TestLiveness.Watchdog))
        Assert.False(sharedTokenWasCanceled)

        // When ALL concurrent waiters cancel, the shared invocation token is cancelled and a new caller starts cleanly.
        let sharedCanceled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let all1 = CancellationTokenSource()
        using let all2 = CancellationTokenSource()
        let waiterA = cache.GetOrRunAsync("cancel-all", async (sharedCt CancellationToken) -> {
            let _ = sharedCt.Register(() -> { let _ = sharedCanceled.TrySetResult() })
            await finish.Task.WaitAsync(sharedCt)
            return "never"
        }, all1.Token)
        try {
            let waiterB = cache.GetOrRunAsync("cancel-all", (_ CancellationToken) -> Task.FromResult("never"), all2.Token)
            all1.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> waiterA).WaitAsync(TestLiveness.Watchdog)
            Assert.False(sharedCanceled.Task.IsCompleted)

            all2.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> waiterB).WaitAsync(TestLiveness.Watchdog)
            await sharedCanceled.Task.WaitAsync(TestLiveness.Watchdog)
        } finally {
            finish.SetResult()
        }

        let fresh = await cache.GetOrRunAsync("cancel-all", (_ CancellationToken) -> Task.FromResult("fresh-value"))
        Assert.Equal("fresh-value", fresh)
    }

    @Fact
    public async func SoleCallerCancellingDuringSynchronousFactoryStartupCancelsSharedTokenImmediately() Task {
        let cache = SingleFlightCache[string, string](StringComparer.Ordinal)
        using let callerCts = CancellationTokenSource()
        var sharedWasCanceledSynchronously = false

        let task = cache.GetOrRunAsync("sync-startup-cancel", (sharedCt CancellationToken) -> {
            // Cancel the sole caller synchronously while the factory is still starting up.
            callerCts.Cancel()
            sharedWasCanceledSynchronously = sharedCt.IsCancellationRequested
            sharedCt.ThrowIfCancellationRequested()
            return Task.FromResult("should-never-return")
        }, callerCts.Token)

        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> task)
        Assert.True(sharedWasCanceledSynchronously, "Shared flight token must be cancelled immediately when sole caller cancels during factory startup.")
        Assert.False(cache.TryGetCached("sync-startup-cancel", out _))

        // A subsequent caller starts a fresh uncancelled flight and succeeds.
        let recovered = await cache.GetOrRunAsync("sync-startup-cancel", (_ CancellationToken) -> Task.FromResult("recovered"))
        Assert.Equal("recovered", recovered)
    }

    @Fact
    public async func CompletionSignalsWaitersStrictlyOutsideInternalLock() Task {
        let cache = SingleFlightCache[string, int32](StringComparer.Ordinal)
        let release = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)

        let field = typeof(SingleFlightCache[string, int32]).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let monitor = field.GetValue(cache)!!
        var lockHeldInPost = false
        var cachedVisibleInPost = false

        let context = ReenteringContext(() -> {
            lockHeldInPost = Monitor.IsEntered(monitor)
            cachedVisibleInPost = cache.TryGetCached("k", out _)
        })

        let previous = SynchronizationContext.Current
        var callerTask Task[int32]
        try {
            SynchronizationContext.SetSynchronizationContext(context)
            callerTask = AwaitOnCapturedContextAsync(cache, release.Task)
        } finally {
            SynchronizationContext.SetSynchronizationContext(previous)
        }

        release.SetResult(7)
        Assert.Equal(7, await callerTask)
        Assert.False(lockHeldInPost, "SingleFlightCache completed its waiter while holding its internal lock.")
        Assert.True(cachedVisibleInPost)
    }

    private async func AwaitOnCapturedContextAsync(
        cache SingleFlightCache[string, int32],
        source Task[int32]
    ) Task[int32] {
        return await cache.GetOrRunAsync("k", (_ CancellationToken) -> source)
    }
}
