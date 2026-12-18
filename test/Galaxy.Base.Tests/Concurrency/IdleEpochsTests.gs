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
        let first = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(first))
        let second = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(second))
        epochs.RaiseMinClaimEpoch(4UL)
        epochs.RaiseMinClaimEpoch(1UL)
        Assert.False(epochs.TryClaim(first))
        Assert.False(epochs.TryClaim(second))
        let third = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(third))
        Assert.False(epochs.TryClaim(third))
        let fourth = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(fourth))
        Assert.True(epochs.TryClaim(fourth))
    }

    @Fact
    public func ClaimsBeforeAtAndAfterWrapTreatZeroAsAnOrdinaryEpoch() {
        let epochs = IdleEpochs(uint64.MaxValue - 1UL)
        for expected in []uint64{uint64.MaxValue, 0UL, 1UL} {
            let previous = epochs.Epoch
            let current = epochs.BeginActivity()
            Assert.Equal(expected, current)
            Assert.False(epochs.TryClaim(current))
            Assert.True(epochs.TryFinalize(current))
            Assert.False(epochs.TryClaim(previous))
            Assert.True(epochs.TryClaim(current))
            Assert.False(epochs.TryClaim(current))
        }
    }

    @Fact
    public func FloorCanAdvanceThroughZeroButCannotMoveBackAcrossWrap() {
        let epochs = IdleEpochs(uint64.MaxValue)
        Assert.True(epochs.TryFinalize(uint64.MaxValue))
        epochs.RaiseMinClaimEpoch(1UL)
        epochs.RaiseMinClaimEpoch(uint64.MaxValue)
        Assert.False(epochs.TryClaim(uint64.MaxValue))
        let zero = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(zero))
        Assert.False(epochs.TryClaim(zero))
        let one = epochs.BeginActivity()
        Assert.True(epochs.TryFinalize(one))
        Assert.True(epochs.TryClaim(one))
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
        await Task.WhenAll(workers)
        Assert.Equal(1, claims)
    }
}
