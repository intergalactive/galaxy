package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class IdleEpochsTests {
    @Fact
    public func OnlyTheCurrentFinalizedEpochCanClaimAndOnlyOnce() {
        let epochs = IdleEpochs()
        let first = epochs.BeginActivity()
        Assert.False(epochs.TryClaim(first))
        Assert.True(epochs.TryFinalize(first))
        let next = epochs.BeginActivity()
        Assert.False(epochs.TryClaim(first))
        Assert.True(epochs.TryFinalize(next))
        Assert.False(epochs.TryFinalize(first))
        Assert.False(epochs.TryClaim(first))
        Assert.True(epochs.TryClaim(next))
        Assert.False(epochs.TryFinalize(next))
        Assert.False(epochs.TryClaim(next))
    }

    @Fact
    public func RaisingTheFloorInvalidatesAllOlderPlansAndCannotBeUndone() {
        let epochs = IdleEpochs()
        let current = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(current))
        epochs.RaiseMinClaimEpoch(current + 1UL)
        epochs.RaiseMinClaimEpoch(current)
        Assert.False(epochs.TryClaim(current))
        Assert.False(epochs.TryClaim(current + 1UL))
        let next = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(next))
        Assert.True(epochs.TryClaim(next))
    }

    @Fact
    public func FloorAboveTheNextEpochIsRejectedWithoutBlockingTheCurrentPlan() {
        let epochs = IdleEpochs()
        let current = epochs.Epoch
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> epochs.RaiseMinClaimEpoch(current + 2UL))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> epochs.RaiseMinClaimEpoch(uint64.MaxValue))
        Assert.True(epochs.TryFinalize(current))
        Assert.True(epochs.TryClaim(current))
    }

    @Fact
    public func ExhaustedEpochCannotAdvanceOrReuseAClaim() {
        let epochs = IdleEpochs(uint64.MaxValue - 1UL)
        epochs.RaiseMinClaimEpoch(uint64.MaxValue)
        Assert.Equal(uint64.MaxValue, epochs.BeginActivity())
        epochs.RaiseMinClaimEpoch(uint64.MaxValue)
        Assert.True(epochs.TryFinalize(uint64.MaxValue))
        Assert.True(epochs.TryClaim(uint64.MaxValue))
        let _ = Assert.Throws[OverflowException](() -> epochs.BeginActivity())
        Assert.Equal(uint64.MaxValue, epochs.Epoch)
        Assert.False(epochs.TryClaim(uint64.MaxValue))
    }

    @Fact
    public async func ConcurrentIdlePlansProduceOnlyOneClaim() Task {
        await using let taskScope = OwnedTaskScope(ManualTimeProvider())
        let epochs = IdleEpochs()
        let plan = epochs.BeginActivity()
        let workers = List[Task]()
        var claims = 0
        for i in 0 ... 100 {
            let worker = taskScope.Spawn((_) -> {
                if epochs.TryFinalize(plan) && epochs.TryClaim(plan) {
                    let _ = Interlocked.Increment(ref claims)
                }
                return Task.CompletedTask
            })
            workers.Add(worker.Completion)
        }
        await Task.WhenAll(workers).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(1, claims)
    }
}
