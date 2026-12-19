package Galaxy.Base.Tests

import Galaxy.Base.Ids
import System
import System.Collections.Concurrent
import System.Threading.Tasks
import Xunit

public class IdTableTests {
    @Fact
    public func WrappingTableSkipsZeroAndEveryLiveRegistration() {
        let table = IdTable[string](uint32.MaxValue - 1U)
        Assert.False(table.TryRegister(0U, "reserved"))
        Assert.True(table.TryRegister(1U, "first"))
        Assert.True(table.TryRegister(2U, "second"))
        Assert.False(table.TryRegister(2U, "replacement"))
        Assert.Equal(uint32.MaxValue, table.Allocate("last"))
        Assert.Equal(3U, table.Allocate("wrapped"))
        Assert.True(table.TryGet(1U, out let first))
        Assert.Equal("first", first)
        Assert.True(table.TryGet(2U, out let second))
        Assert.Equal("second", second)
        Assert.True(table.Release(1U))
        Assert.False(table.Release(1U))
        Assert.False(table.TryGet(1U, out _))
        Assert.True(table.TryRegister(1U, "reused"))
    }

    @Fact
    public func ConnectionCounterNeverIssuesTheDirectCallOrFailureSentinel() {
        let counter = ConnectionIdCounter(uint32.MaxValue - 1U)
        Assert.Equal(uint32.MaxValue, counter.Next())
        Assert.Equal(1U, counter.Next())
        Assert.Equal(2U, counter.Next())
        let concurrent = ConnectionIdCounter(uint32.MaxValue - 100U)
        let ids = ConcurrentDictionary[uint32, bool]()
        let _ = Parallel.For(0, 500, (_ int32) -> {
            let id = concurrent.Next()
            Assert.NotEqual(ConnectionIdCounter.DirectCall, id)
            Assert.NotEqual(ConnectionIdCounter.Failure, id)
            Assert.True(ids.TryAdd(id, true))
        })
        Assert.Equal(500, ids.Count)
    }
}
