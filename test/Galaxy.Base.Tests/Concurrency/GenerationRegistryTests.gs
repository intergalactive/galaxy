package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class GenerationRegistryTests {
    @Fact
    public func ReplacementRemovalAndReinsertionFenceStaleWork() {
        let registry = GenerationRegistry[string]()
        let original = registry.Register("s", "original")
        let other = GenerationRegistry[int32]().Register("s", 12)
        let replacement = registry.Register("s", "replacement")
        Assert.True(original.Generation < other.Generation && other.Generation < replacement.Generation)
        Assert.False(registry.TryCommit(original, (_) -> Assert.Fail("Stale work ran.")))
        Assert.False(registry.TryRemove(original))
        Assert.False(registry.TryUpdate(original, "stale"))
        Assert.True(registry.TryUpdate(replacement, "updated"))
        Assert.True(registry.TryCommit(replacement, (value) -> Assert.Equal("updated", value)))
        Assert.True(registry.TryRemove(replacement))
        Assert.Null(registry.Capture("s"))
        Assert.False(registry.TryCommit(replacement, (_) -> Assert.Fail("Removed work ran.")))

        let reinserted = registry.Register("s", "new")
        Assert.False(registry.TryCommit(replacement, (_) -> Assert.Fail("Old registration revived.")))
        Assert.False(registry.TryRemove(RegistryKey("different", reinserted.Generation)))
        Assert.Equal(reinserted, registry.Capture("s"))
    }

    @Fact
    public func CommitCannotReenterToReplaceItsOwnRegistration() {
        let registry = GenerationRegistry[int32]()
        let key = registry.Register("s", 1)
        let _ = Assert.Throws[InvalidOperationException](() -> {
            let _ = registry.TryCommit(key, (_) -> {
                let _ = registry.Register("s", 2)
            })
        })
        Assert.True(registry.TryRemove(key))
    }

    @Fact
    public async func ConcurrentReplacementCannotSplitGenerationCheckFromCommit() Task {
        using let taskScope = OwnedTaskScope(ManualTimeProvider())
        let registry = GenerationRegistry[string]()
        for i in 0 ... 96 {
            let key = registry.Register("s", "old")
            let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            var order = 0
            let commit = taskScope.Spawn[bool](async (_) -> {
                await start.Task
                return registry.TryCommit(key, (value) -> {
                    Assert.Equal("old", value)
                    Assert.Equal(key, registry.Capture("s"))
                    Assert.Equal(1, Interlocked.Increment(ref order))
                })
            })
            var replace OwnedTaskHandle[int32]
            try {
                replace = taskScope.Spawn[int32](async (_) -> {
                    await start.Task
                    let _ = registry.Register("s", "new")
                    return Interlocked.Increment(ref order)
                })
            } finally {
                start.SetResult()
            }
            let committed = await commit.Completion.WaitAsync(TestLiveness.Watchdog)
            let replaceOrder = await replace.Completion.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(committed, replaceOrder == 2)
            Assert.False(registry.TryRemove(key))
        }
    }

    @Fact
    public func TenThousandAndFirstUniqueEventEvictsTheOldestNotTheLeastRecentlySeen() {
        let history = EventDedupHistory()
        let key = RegistryKey("s", 3UL)
        for i in 0 ... 10_000 {
            Assert.True(history.TryRecord(key, i.ToString()))
        }
        Assert.False(history.TryRecord(key, "0"))
        Assert.False(history.TryRecord(key, "1"))
        Assert.True(history.TryRecord(key, "10000"))
        Assert.False(history.TryRecord(key, "1"))
        Assert.False(history.TryRecord(key, "10000"))
        Assert.True(history.TryRecord(key, "0"))
        Assert.True(history.TryRecord(key, "1"))
    }

    @Fact
    public func DedupUsesTheEntireTripleAndDuplicatesDoNotUseCapacity() {
        let history = EventDedupHistory(3)
        Assert.True(history.TryRecord(RegistryKey("s", 1UL), "e"))
        Assert.True(history.TryRecord(RegistryKey("s", 2UL), "e"))
        Assert.True(history.TryRecord(RegistryKey("S", 1UL), "e"))
        for i in 0 ... 5 {
            Assert.False(history.TryRecord(RegistryKey("s", 2UL), "e"))
        }
        Assert.False(history.TryRecord(RegistryKey("s", 1UL), "e"))
        Assert.True(history.TryRecord(RegistryKey("s", 1UL), "E"))
        Assert.True(history.TryRecord(RegistryKey("s", 1UL), "e"))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> EventDedupHistory(0))
    }
}
