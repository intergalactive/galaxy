package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class BudgetDeadlineTests {
    private class ScopedTimerClock : TimeProvider {
        internal let Request QuantizedTimerClock = QuantizedTimerClock(10L)
        private let defaultClock ManualTimeProvider = ManualTimeProvider()
        private let selected AsyncLocal[TimeProvider?] = AsyncLocal[TimeProvider?]()
        private var delivered int32 = 0

        public override prop TimestampFrequency int64 -> Request.TimestampFrequency
        public override func GetTimestamp() int64 -> (selected.Value ?? defaultClock).GetTimestamp()

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            Request.CreateTimer((value) -> {
                if Interlocked.Exchange(ref delivered, 1) == 0 {
                    defaultClock.Advance(TimeSpan.FromSeconds(1))
                }
                let prior = selected.Value
                selected.Value = Request
                try {
                    callback(value)
                } finally {
                    selected.Value = prior
                }
            }, state, dueTime, period)
    }

    @Fact
    public func RearmingDoesNotReplaceTheOriginalDeadline() {
        let clock = ManualTimeProvider()
        let budget = TimeSpan.FromSeconds(1)
        var expired int32 = 0
        using let deadline = BudgetDeadline(clock, clock.GetTimestamp(), budget, () -> { expired += 1 })
        deadline.Arm()
        let _ = Assert.Throws[InvalidOperationException](() -> deadline.Arm())
        clock.Advance(budget)
        Assert.Equal(1, expired)
        deadline.Dispose()
        let _ = Assert.Throws[ObjectDisposedException](() -> deadline.Arm())
    }

    @Fact
    public func ChangeThatConsumesTheBudgetExpiresOnceWithoutWaitingForTheLateTimer() {
        let clock = QuantizedTimerClock()
        let budget = TimeSpan.FromSeconds(1)
        var expired int32 = 0
        using let deadline = BudgetDeadline(clock, clock.GetTimestamp(), budget, () -> { expired += 1 })
        clock.BeforeChange = () -> {
            clock.BeforeChange = nil
            clock.Inner.Advance(budget)
        }

        deadline.Arm()
        Assert.Equal(1, expired)
        clock.Inner.Advance(budget)
        Assert.Equal(1, expired)
        Assert.Equal(0, clock.Deliveries)
    }

    @Fact
    public func RepeatedChangeDelaysDoNotExtendTheDeadline() {
        let clock = QuantizedTimerClock()
        let budget = TimeSpan.FromMilliseconds(100)
        let started = clock.GetTimestamp()
        var expired int32 = 0
        using let deadline = BudgetDeadline(clock, started, budget, () -> { expired += 1 })
        clock.BeforeChange = () -> clock.Inner.Advance(TimeSpan.FromMilliseconds(10))

        deadline.Arm()
        clock.Inner.Advance(budget - clock.GetElapsedTime(started) - TimeSpan.FromTicks(1))
        Assert.Equal(0, expired)
        clock.Inner.Advance(TimeSpan.FromTicks(1))
        Assert.Equal(1, expired)
    }

    @Fact
    public func DisposeDuringTimerCreationPreventsPublication() {
        var current BudgetDeadline? = nil
        let clock = DisposingClock(() -> current!!.Dispose())
        var expired bool = false
        let budget = TimeSpan.FromSeconds(1)
        using let deadline = BudgetDeadline(clock, clock.GetTimestamp(), budget, () -> { expired = true })
        current = deadline
        deadline.Arm()
        clock.Inner.Inner.Advance(budget)
        Assert.False(clock.Inner.PositiveArm.Task.IsCompleted)
        Assert.False(expired)
        let _ = Assert.Throws[ObjectDisposedException](() -> deadline.Arm())
    }

    private class DisposingClock(onCreate Action) : TimeProvider {
        internal let Inner QuantizedTimerClock = QuantizedTimerClock()
        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
        public override func GetTimestamp() int64 -> Inner.GetTimestamp()
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = Inner.CreateTimer(callback, state, dueTime, period)
            onCreate()
            return timer
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func LongBudgetRearmsAtTheTimerLimitWithoutExpiringEarly(maximumBudget bool) {
        let clock = QuantizedTimerClock()
        let budget = if maximumBudget { TimeSpan.MaxValue } else { TimeSpan.FromDays(100) }
        let maximumDue = TimeSpan.FromMilliseconds(4294967294L)
        var expired = false
        using let deadline = BudgetDeadline(clock, clock.GetTimestamp(), budget, () -> { expired = true }, true)
        deadline.Arm()
        Assert.Equal(maximumDue, clock.LastRequested)

        clock.Inner.Advance(maximumDue)
        Assert.Equal(1, clock.Deliveries)
        Assert.False(expired)
        Assert.Equal(maximumDue, clock.LastRequested)

        if !maximumBudget {
            clock.Inner.Advance(maximumDue)
            Assert.Equal(2, clock.Deliveries)
            Assert.Equal(budget - maximumDue - maximumDue + TimeSpan.FromTicks(1), clock.LastRequested)

            clock.Inner.Advance(budget - maximumDue - maximumDue)
            Assert.False(expired)
            clock.Inner.Advance(TimeSpan.FromMilliseconds(1))
            Assert.True(expired)
        }
    }

    @Fact
    public async func InlineDeliveryRearmsUsingTheCallbacksScopedClock() Task {
        let clock = ScopedTimerClock()
        let watchdog = TestLiveness.Watchdog
        let expired = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let started = clock.GetTimestamp()
        using let deadline = BudgetDeadline(clock, started, TimeSpan.FromMilliseconds(0.5), () -> expired.SetResult())
        deadline.Arm()

        let rearmed = clock.Request.PositiveArm.Task
        let first = await Task.WhenAny(rearmed, expired.Task).WaitAsync(watchdog)
        Assert.Same(rearmed, first)
        Assert.Equal(started, clock.Request.GetTimestamp())
        Assert.False(expired.Task.IsCompleted)

        clock.Request.Inner.Advance(TimeSpan.FromMilliseconds(10))
        await expired.Task.WaitAsync(watchdog)
    }
}
