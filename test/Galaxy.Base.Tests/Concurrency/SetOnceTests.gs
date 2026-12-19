package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class SetOnceTests {
    @Fact
    public func FirstWriterWinsAndSecondWriterIsRejectedWithoutMutatingState() {
        let cell = SetOnce[string]()
        Assert.False(cell.HasValue)
        Assert.False(cell.TryGet(out let before))
        let _ = Assert.Throws[InvalidOperationException](() -> cell.Value)

        Assert.True(cell.TrySet("first", out let firstExisting))
        Assert.Equal("first", firstExisting)
        Assert.True(cell.HasValue)
        Assert.Equal("first", cell.Value)

        Assert.False(cell.TrySet("second"))
        Assert.False(cell.TrySet("third", out let observedExisting))
        Assert.Equal("first", observedExisting)
        Assert.Equal("first", cell.GetOrSet("fourth"))

        let _ = Assert.Throws[InvalidOperationException](() -> cell.SetOrThrow("fifth"))
        let custom = Assert.Throws[InvalidOperationException](() -> cell.SetOrThrow("sixth", "already configured"))
        Assert.Equal("already configured", custom.Message)

        Assert.True(cell.TryGet(out let finalValue))
        Assert.Equal("first", finalValue)
    }

    @Fact
    public func SupportsValueTypesReferenceTypesAndNullOrDefaultFirstValues() {
        let nullableRef = SetOnce[string?]()
        Assert.True(nullableRef.TrySet(nil))
        Assert.True(nullableRef.HasValue)
        Assert.True(nullableRef.TryGet(out let refValue))
        Assert.Null(refValue)
        Assert.False(nullableRef.TrySet("non-null"))
        Assert.Null(nullableRef.Value)

        let zeroInt = SetOnce[int32]()
        Assert.True(zeroInt.TrySet(0))
        Assert.True(zeroInt.HasValue)
        Assert.False(zeroInt.TrySet(99))
        Assert.True(zeroInt.TryGet(out let intVal))
        Assert.Equal(0, intVal)

        let falseBool = SetOnce[bool]()
        falseBool.SetOrThrow(false)
        Assert.True(falseBool.HasValue)
        Assert.False(falseBool.TrySet(true))
        Assert.False(falseBool.Value)
    }

    @Fact
    public async func ConcurrentWritersHaveExactlyOneWinner() Task {
        using let tasks = OwnedTaskScope(ManualTimeProvider())
        for round in 0 ... 16 {
            let cell = SetOnce[int32]()
            let start = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            let workers = List[Task[(bool, int32)]]()
            try {
                for id in 1 ... 17 {
                    let candidate = id
                    let handle = tasks.Spawn[(bool, int32)](async (_) -> {
                        await start.Task
                        let won = cell.TrySet(candidate, out let winner)
                        return (won, winner)
                    })
                    workers.Add(handle.Completion)
                }
            } finally {
                start.SetResult()
            }
            let outcomes = await Task.WhenAll(workers).WaitAsync(TestLiveness.Watchdog)

            var winners = 0
            let expected = cell.Value
            Assert.True(expected >= 1 && expected <= 16)
            for outcome in outcomes {
                if outcome.Item1 {
                    winners += 1
                }
                Assert.Equal(expected, outcome.Item2)
            }
            Assert.Equal(1, winners)
        }
    }
}
