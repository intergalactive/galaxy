package Galaxy.Base.Tests

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class ManualTimeProviderTests {
    @Fact
    public func Advance_FiresDueTimersInChronologicalOrder() {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let fired = List[string]()

        using let t30 = clock.CreateTimer((_) -> fired.Add("30@${(clock.GetUtcNow() - start).TotalSeconds}"), nil, TimeSpan.FromSeconds(30), Timeout.InfiniteTimeSpan)
        using let t10 = clock.CreateTimer((_) -> fired.Add("10@${(clock.GetUtcNow() - start).TotalSeconds}"), nil, TimeSpan.FromSeconds(10), Timeout.InfiniteTimeSpan)
        using let t20 = clock.CreateTimer((_) -> fired.Add("20@${(clock.GetUtcNow() - start).TotalSeconds}"), nil, TimeSpan.FromSeconds(20), Timeout.InfiniteTimeSpan)

        clock.Advance(TimeSpan.FromSeconds(60))

        Assert.Equal([]string{"10@10", "20@20", "30@30"}, fired.ToArray())
        Assert.Equal(start + TimeSpan.FromSeconds(60), clock.GetUtcNow())
    }

    @Fact
    public async func TaskDelay_WithManualTimeProvider_CompletesImmediatelyWhenClockAdvances() Task {
        let clock = ManualTimeProvider()
        let delayTask = Task.Delay(TimeSpan.FromSeconds(60), clock)

        Assert.False(delayTask.IsCompleted)

        clock.Advance(TimeSpan.FromSeconds(59))
        Assert.False(delayTask.IsCompleted)

        clock.Advance(TimeSpan.FromSeconds(1))
        await delayTask
        Assert.True(delayTask.IsCompletedSuccessfully)
    }

    @Fact
    public func PeriodicTimer_FiresRepeatedlyAndStopsOnDispose() {
        let clock = ManualTimeProvider()
        var count = 0
        let timer = clock.CreateTimer((_) -> count += 1, nil, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5))

        clock.Advance(TimeSpan.FromSeconds(17))
        Assert.Equal(3, count)

        timer.Dispose()
        clock.Advance(TimeSpan.FromSeconds(30))
        Assert.Equal(3, count)
    }

    @Fact
    public func Advance_ReentrantAdvanceInsideTimerCallback_DoesNotThrowOrRollBack() {
        let start = DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero)
        let clock = ManualTimeProvider(start)
        let events = List[string]()

        using let t20 = clock.CreateTimer(
            (_) -> events.Add("t20@${(clock.GetUtcNow() - start).TotalSeconds}"),
            nil,
            TimeSpan.FromSeconds(20),
            Timeout.InfiniteTimeSpan
        )
        using let t10 = clock.CreateTimer(
            (_) -> {
                events.Add("t10-start@${(clock.GetUtcNow() - start).TotalSeconds}")
                clock.Advance(TimeSpan.FromSeconds(30))
                events.Add("t10-end@${(clock.GetUtcNow() - start).TotalSeconds}")
            },
            nil,
            TimeSpan.FromSeconds(10),
            Timeout.InfiniteTimeSpan
        )

        // Outer target is +15s, while t10 re-entrantly advances the clock to +40s.
        clock.Advance(TimeSpan.FromSeconds(15))

        Assert.Equal([]string{"t10-start@10", "t20@20", "t10-end@40"}, events.ToArray())
        Assert.Equal(start + TimeSpan.FromSeconds(40), clock.GetUtcNow())
    }

    @Fact
    public func Advance_NegativeDelta_ThrowsArgumentOutOfRangeException() {
        let clock = ManualTimeProvider()
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> clock.Advance(TimeSpan.FromSeconds(-1)))
    }
}
