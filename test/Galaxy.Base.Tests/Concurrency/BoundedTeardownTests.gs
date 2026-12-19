package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class BoundedTeardownTests {
    @Fact
    public async func WithinBudgetDrainCompletesCleanlyAndDoesNotInvokeOverBudgetReporter() Task {
        let clock = ManualTimeProvider()
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var overBudgetCalled = false

        let drainTask = BoundedTeardown.DrainAsync(
            "rewind-drain",
            TimeSpan.FromSeconds(5),
            clock,
            (ct CancellationToken) -> finish.Task.WaitAsync(ct),
            (_ BoundedTeardownReport) -> { overBudgetCalled = true },
            CancellationToken.None
        )

        try {
            Assert.False(drainTask.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(250))
            Assert.False(drainTask.IsCompleted)
        } finally {
            finish.SetResult()
        }
        let report = await drainTask.WaitAsync(TestLiveness.Watchdog)

        Assert.True(report.Succeeded)
        Assert.False(report.TimedOut)
        Assert.False(overBudgetCalled)
        Assert.Equal("rewind-drain", report.OperationName)
        Assert.Equal(TimeSpan.FromSeconds(5), report.Budget)
        Assert.Equal(TimeSpan.FromMilliseconds(250), report.Elapsed)
        Assert.Equal(1, report.CompletedSteps.Count)
        Assert.Equal("rewind-drain", report.CompletedSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.Completed, report.CompletedSteps[0].Status)
        Assert.Empty(report.IncompleteSteps)
        Assert.Empty(report.FaultedSteps)
        Assert.Empty(report.RemainingStepNames)
    }

    @Fact
    public async func OverBudgetDrainStopsWaitingJustAfterDeadlineAndProducesStructuredReport() Task {
        let clock = ManualTimeProvider()
        let orphanRelease = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let stepStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let tokenCanceledTcs = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var reported BoundedTeardownReport? = nil

        let drainTask = BoundedTeardown.DrainAsync(
            "session-drain",
            TimeSpan.FromSeconds(5),
            clock,
            async (ct CancellationToken) -> {
                let _ = ct.Register(() -> { let _ = tokenCanceledTcs.TrySetResult() })
                let _ = stepStarted.TrySetResult()
                // Intentionally ignore cancellation to verify BoundedTeardown stops waiting at budget expiry.
                await orphanRelease.Task
                throw InvalidOperationException("late orphaned fault must be observed cleanly")
            },
            (r BoundedTeardownReport) -> { reported = r },
            CancellationToken.None
        )

        var report BoundedTeardownReport? = nil
        try {
            await stepStarted.Task.WaitAsync(TestLiveness.Watchdog)
            clock.Advance(TimeSpan.FromMilliseconds(4999))
            Assert.False(drainTask.IsCompleted)
            Assert.False(tokenCanceledTcs.Task.IsCompleted)

            clock.Advance(TimeSpan.FromMilliseconds(1))
            Assert.False(drainTask.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            report = await drainTask.WaitAsync(TestLiveness.Watchdog)
        } finally {
            orphanRelease.SetResult()
        }

        Assert.True(report.TimedOut)
        Assert.False(report.Succeeded)
        Assert.Equal("session-drain", report.OperationName)
        Assert.Equal(TimeSpan.FromSeconds(5), report.Budget)
        Assert.Equal(TimeSpan.FromSeconds(5) + TimeSpan.FromTicks(1), report.Elapsed)
        Assert.Empty(report.CompletedSteps)
        Assert.Empty(report.FaultedSteps)
        Assert.Equal(1, report.IncompleteSteps.Count)
        Assert.Equal("session-drain", report.IncompleteSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.TimedOut, report.IncompleteSteps[0].Status)
        Assert.Equal(TimeSpan.FromSeconds(5) + TimeSpan.FromTicks(1), report.IncompleteSteps[0].Elapsed)
        Assert.Equal([]string{"session-drain"}, report.RemainingStepNames)
        Assert.Same(report, reported)
        Assert.Contains("session-drain", report.FormatSummary(), StringComparison.Ordinal)
        Assert.Contains("exceeded budget", report.FormatSummary(), StringComparison.Ordinal)

        await tokenCanceledTcs.Task.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func MultiStepTeardownSharesSingleBudgetAndReportsCompletedTimedOutAndSkippedSteps() Task {
        let clock = ManualTimeProvider()
        let step1Done = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let step2Started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let step2Never = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var step3Ran = false

        let steps = []TeardownStep{
            TeardownStep("flush-events", (_ CancellationToken) -> step1Done.Task),
            TeardownStep("stop-lsp", async (_ CancellationToken) -> {
                let _ = step2Started.TrySetResult()
                await step2Never.Task
            }),
            TeardownStep("close-db", (_ CancellationToken) -> {
                step3Ran = true
                return Task.CompletedTask
            })
        }

        let drainTask = BoundedTeardown.DrainStepsAsync(
            "runtime-shutdown",
            TimeSpan.FromSeconds(5),
            clock,
            steps
        )

        var report BoundedTeardownReport? = nil
        try {
            clock.Advance(TimeSpan.FromSeconds(2))
            step1Done.SetResult()
            await step2Started.Task.WaitAsync(TestLiveness.Watchdog)

            // Remaining budget is 3 s (total 5 s).
            clock.Advance(TimeSpan.FromMilliseconds(2999))
            Assert.False(drainTask.IsCompleted)

            clock.Advance(TimeSpan.FromMilliseconds(1) + TimeSpan.FromTicks(1))
            report = await drainTask.WaitAsync(TestLiveness.Watchdog)
        } finally {
            let _ = step1Done.TrySetResult()
            step2Never.SetResult()
        }

        Assert.True(report.TimedOut)
        Assert.False(report.Succeeded)
        Assert.False(step3Ran)
        Assert.Equal(TimeSpan.FromSeconds(5), report.Budget)
        Assert.Equal(TimeSpan.FromSeconds(5) + TimeSpan.FromTicks(1), report.Elapsed)

        Assert.Equal(1, report.CompletedSteps.Count)
        Assert.Equal("flush-events", report.CompletedSteps[0].StepName)
        Assert.Equal(TimeSpan.FromSeconds(2), report.CompletedSteps[0].Elapsed)

        Assert.Equal(2, report.IncompleteSteps.Count)
        Assert.Equal("stop-lsp", report.IncompleteSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.TimedOut, report.IncompleteSteps[0].Status)
        Assert.Equal(TimeSpan.FromSeconds(3) + TimeSpan.FromTicks(1), report.IncompleteSteps[0].Elapsed)
        Assert.Equal("close-db", report.IncompleteSteps[1].StepName)
        Assert.Equal(TeardownStepStatus.Skipped, report.IncompleteSteps[1].Status)
        Assert.Equal(TimeSpan.Zero, report.IncompleteSteps[1].Elapsed)
        Assert.Equal([]string{"stop-lsp", "close-db"}, report.RemainingStepNames)

    }

    @Fact
    public async func FaultedStepIsRecordedAndLaterStepsStillExecuteWithinBudget() Task {
        let clock = ManualTimeProvider()
        var secondRan = false
        let steps = []TeardownStep{
            TeardownStep("failing-step", (_ CancellationToken) -> Task.FromException(InvalidOperationException("boom"))),
            TeardownStep("cleanup-step", (_ CancellationToken) -> {
                secondRan = true
                return Task.CompletedTask
            })
        }

        let report = await BoundedTeardown.DrainStepsAsync(
            "fault-tolerant-shutdown",
            TimeSpan.FromSeconds(5),
            clock,
            steps
        )

        Assert.True(secondRan)
        Assert.False(report.TimedOut)
        Assert.False(report.Succeeded)
        Assert.Equal(1, report.FaultedSteps.Count)
        Assert.Equal("failing-step", report.FaultedSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.Faulted, report.FaultedSteps[0].Status)
        Assert.IsType[InvalidOperationException](report.FaultedSteps[0].Fault)
        Assert.Equal(1, report.CompletedSteps.Count)
        Assert.Equal("cleanup-step", report.CompletedSteps[0].StepName)
    }

    @Fact
    public async func RejectsInvalidBudgetsAndHandlesZeroBudgetDeterministically() Task {
        let clock = ManualTimeProvider()
        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() ->
            BoundedTeardown.DrainAsync("neg", TimeSpan.FromMilliseconds(-1), clock, Task.CompletedTask))
        let _ = await Assert.ThrowsAsync[ArgumentOutOfRangeException](() ->
            BoundedTeardown.DrainAsync("inf", Timeout.InfiniteTimeSpan, clock, Task.CompletedTask))

        // Already-completed task succeeds even with zero budget.
        let okReport = await BoundedTeardown.DrainAsync("done", TimeSpan.Zero, clock, Task.CompletedTask)
        Assert.True(okReport.Succeeded)
        Assert.False(okReport.TimedOut)

        // Pending task times out immediately with zero budget.
        let pending = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let timedOutReport = await BoundedTeardown.DrainAsync("pending", TimeSpan.Zero, clock, pending.Task)
            .WaitAsync(TestLiveness.Watchdog)
        Assert.True(timedOutReport.TimedOut)
        Assert.False(timedOutReport.Succeeded)
        Assert.Equal([]string{"pending"}, timedOutReport.RemainingStepNames)
        pending.SetResult()
    }

    @Fact
    public async func BudgetExpiringSynchronouslyInsideStepDelegateReportsTimedOutAndSkipsRemainingSteps() Task {
        let clock = ManualTimeProvider()
        var step2Ran = false
        let steps = []TeardownStep{
            TeardownStep("step-1", (_ CancellationToken) -> {
                clock.Advance(TimeSpan.FromSeconds(5) + TimeSpan.FromTicks(1))
                return Task.CompletedTask
            }),
            TeardownStep("step-2", (_ CancellationToken) -> {
                step2Ran = true
                return Task.CompletedTask
            })
        }

        let report = await BoundedTeardown.DrainStepsAsync("overrun-delegate", TimeSpan.FromSeconds(5), clock, steps)
        Assert.False(step2Ran)
        Assert.True(report.TimedOut)
        Assert.False(report.Succeeded)
        Assert.Empty(report.CompletedSteps)
        Assert.Equal(2, report.IncompleteSteps.Count)
        Assert.Equal("step-1", report.IncompleteSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.TimedOut, report.IncompleteSteps[0].Status)
        Assert.Equal("step-2", report.IncompleteSteps[1].StepName)
        Assert.Equal(TeardownStepStatus.Skipped, report.IncompleteSteps[1].Status)
    }

    @Fact
    public async func SynchronouslyBlockingDelegateCannotStallTeardownPastBudget() Task {
        let clock = ManualTimeProvider()
        let delegateEntered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let delegateExited = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseBlocker = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let invocation = TestLiveness.RunDedicated[Task[BoundedTeardownReport]](() -> BoundedTeardown.DrainAsync(
            "blocking-delegate",
            TimeSpan.FromSeconds(5),
            clock,
            (_ CancellationToken) -> {
                delegateEntered.SetResult(Thread.CurrentThread.IsThreadPoolThread)
                try {
                    releaseBlocker.Task.GetAwaiter().GetResult()
                } finally {
                    delegateExited.SetResult()
                }
                return Task.CompletedTask
            }
        ))

        try {
            let drainTask = await invocation.WaitAsync(TestLiveness.Watchdog)
            let usedPool = await delegateEntered.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(usedPool)
            Assert.False(drainTask.IsCompleted)

            clock.Advance(TimeSpan.FromSeconds(5) + TimeSpan.FromTicks(1))
            let report = await drainTask.WaitAsync(TestLiveness.Watchdog)

            Assert.True(report.TimedOut)
            Assert.False(report.Succeeded)
            Assert.Equal([]string{"blocking-delegate"}, report.RemainingStepNames)
            Assert.Equal(TeardownStepStatus.TimedOut, report.IncompleteSteps[0].Status)
        } finally {
            releaseBlocker.SetResult()
        }
        await delegateExited.Task.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func StuckStartupsKeepTheirSlotsAcrossTimedOutDrains() Task {
        let clock = ManualTimeProvider()
        let executor = TeardownStartupExecutor(2)
        let budget = TimeSpan.FromSeconds(1)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let exited = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var starts int32 = 0
        var exits int32 = 0
        let stuck Func[CancellationToken, Task] = (_ CancellationToken) -> {
            if Interlocked.Increment(ref starts) == 2 {
                entered.SetResult()
            }
            release.Task.GetAwaiter().GetResult()
            if Interlocked.Increment(ref exits) == 2 {
                exited.SetResult()
            }
            return Task.CompletedTask
        }
        let beginFirst = TestLiveness.RunDedicated[Task[BoundedTeardownReport]](
            () -> BoundedTeardown.DrainAsync("first", budget, clock, stuck, nil, CancellationToken.None, executor))
        let beginSecond = TestLiveness.RunDedicated[Task[BoundedTeardownReport]](
            () -> BoundedTeardown.DrainAsync("second", budget, clock, stuck, nil, CancellationToken.None, executor))
        try {
            let first = await beginFirst.WaitAsync(TestLiveness.Watchdog)
            let second = await beginSecond.WaitAsync(TestLiveness.Watchdog)
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            clock.Advance(budget + TimeSpan.FromTicks(1))
            Assert.True((await first.WaitAsync(TestLiveness.Watchdog)).TimedOut)
            Assert.True((await second.WaitAsync(TestLiveness.Watchdog)).TimedOut)
            let steps = []TeardownStep{TeardownStep("at capacity", stuck), TeardownStep("later", stuck)}
            for attempt in 0 ... 3 {
                let report = await TestLiveness.RunDedicated[Task[BoundedTeardownReport]](
                    () -> BoundedTeardown.DrainStepsAsync("refused", budget, clock, steps,
                        nil, CancellationToken.None, executor)).Unwrap().WaitAsync(TestLiveness.Watchdog)
                Assert.False(report.Succeeded)
                Assert.False(report.TimedOut)
                Assert.Equal(2, report.IncompleteSteps.Count)
                Assert.Equal(TeardownStepStatus.StartupCapacityExhausted, report.IncompleteSteps[0].Status)
                Assert.Equal(TeardownStepStatus.Skipped, report.IncompleteSteps[1].Status)
            }
            Assert.Equal(2, Volatile.Read(in starts))
        } finally {
            release.SetResult()
        }
        await exited.Task.WaitAsync(TestLiveness.Watchdog)
    }

    private class CancellationBoundaryClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal var OnTimestamp Action? = nil

        public override prop TimestampFrequency int64 {
            get -> Inner.TimestampFrequency
        }

        public override func GetTimestamp() int64 {
            OnTimestamp?.Invoke()
            return Inner.GetTimestamp()
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            Inner.CreateTimer(callback, state, dueTime, period)
    }

    private class PausedStartupClock(release Task) : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal let WorkerEntered TaskCompletionSource =
            TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        public override prop TimestampFrequency int64 {
            get -> Inner.TimestampFrequency
        }

        public override func GetTimestamp() int64 {
            let timestamp = Inner.GetTimestamp()
            if Thread.CurrentThread.Name == "bounded-teardown" && WorkerEntered.TrySetResult() {
                release.GetAwaiter().GetResult()
            }
            return timestamp
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            Inner.CreateTimer(callback, state, dueTime, period)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func TerminalDecisionBeforeStartupClaimPreventsDelegateInvocation(expire bool) Task {
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let caller = CancellationTokenSource()
        let clock = PausedStartupClock(release.Task)
        let executor = TeardownStartupExecutor(1)
        let watchdog = TestLiveness.Watchdog
        let budget = TimeSpan.FromSeconds(5)
        var invoked int32 = 0
        let invocation = TestLiveness.RunDedicated[Task[BoundedTeardownReport]](() ->
            BoundedTeardown.DrainAsync("startup-race", budget, clock, (_ CancellationToken) -> {
                let _ = Interlocked.Increment(ref invoked)
                return Task.CompletedTask
            }, nil, caller.Token, executor))
        try {
            let drain = await invocation.WaitAsync(watchdog)
            await clock.WorkerEntered.Task.WaitAsync(watchdog)
            if expire {
                clock.Inner.Advance(budget + TimeSpan.FromTicks(1))
                let report = await drain.WaitAsync(watchdog)
                Assert.True(report.TimedOut)
            } else {
                await TestLiveness.RunDedicated(() -> caller.Cancel()).WaitAsync(watchdog)
                let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> drain.WaitAsync(watchdog))
            }
        } finally {
            release.SetResult()
            Assert.True(SpinWait.SpinUntil(() -> {
                using let slot = executor.TryReserve()
                return slot != nil
            }, watchdog), "The startup worker did not release its executor slot.")
        }
        Assert.Equal(0, Volatile.Read(in invoked))
    }

    @Fact
    public async func DeadlineClaimsTimeoutBeforeCancelingADelegateThatReturnsSuccessfully() Task {
        let clock = CancellationBoundaryClock()
        let entered = TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)
        let finished = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancellationAtDecision = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let budget = TimeSpan.FromSeconds(1)
        let drain = BoundedTeardown.DrainAsync("cooperative", budget, clock, async (token CancellationToken) -> {
            let canceled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            using let registration = token.Register(() -> canceled.SetResult())
            entered.SetResult(token)
            await canceled.Task.ConfigureAwait(false)
            finished.SetResult()
        })
        let stepToken = await entered.Task.WaitAsync(TestLiveness.Watchdog)
        clock.OnTimestamp = () -> { let _ = cancellationAtDecision.TrySetResult(stepToken.IsCancellationRequested) }
        clock.Inner.Advance(budget + TimeSpan.FromTicks(1))
        await finished.Task.WaitAsync(TestLiveness.Watchdog)

        Assert.False(await cancellationAtDecision.Task.WaitAsync(TestLiveness.Watchdog))
        let report = await drain.WaitAsync(TestLiveness.Watchdog)
        Assert.True(report.TimedOut)
        Assert.Empty(report.CompletedSteps)
        Assert.Equal(TeardownStepStatus.TimedOut, Assert.Single(report.IncompleteSteps).Status)
    }

    private class LaggedTimerClock : TimeProvider {
        internal let Timestamps ManualTimeProvider = ManualTimeProvider()
        internal var AdvanceOnNextRead TimeSpan = TimeSpan.Zero
        private let timers ManualTimeProvider = ManualTimeProvider()

        public override prop TimestampFrequency int64 {
            get -> Timestamps.TimestampFrequency
        }

        public override func GetTimestamp() int64 {
            let advance = AdvanceOnNextRead
            if advance > TimeSpan.Zero {
                AdvanceOnNextRead = TimeSpan.Zero
                Timestamps.Advance(advance)
            }
            return Timestamps.GetTimestamp()
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            timers.CreateTimer(callback, state, dueTime, period)
    }

    @Fact
    public async func ObservedDeadlineRequestsCancellationEvenWhenTheTimerNeverFires() Task {
        let clock = LaggedTimerClock()
        let cancellation = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var registration = default(CancellationTokenRegistration)
        let report = await BoundedTeardown.DrainAsync("late worker", TimeSpan.FromSeconds(1), clock,
            (token CancellationToken) -> {
                registration = token.Register(() -> cancellation.SetResult())
                let completed = Task.CompletedTask
                // The task is already complete when the worker's next timestamp crosses the deadline.
                clock.AdvanceOnNextRead = TimeSpan.FromSeconds(1) + TimeSpan.FromTicks(1)
                return completed
            }).WaitAsync(TestLiveness.Watchdog)
        try {
            Assert.True(report.TimedOut)
            await cancellation.Task.WaitAsync(TestLiveness.Watchdog)
        } finally {
            registration.Dispose()
        }
    }

    @Fact
    public async func CompletionObservedAtTheExactDeadlineIsOnTime() Task {
        let clock = ManualTimeProvider()
        let budget = TimeSpan.FromSeconds(1)
        let report = await BoundedTeardown.DrainAsync("at deadline", budget, clock, (token CancellationToken) -> {
            clock.Advance(budget)
            Assert.False(token.IsCancellationRequested)
            return Task.CompletedTask
        }).WaitAsync(TestLiveness.Watchdog)
        Assert.True(report.Succeeded)
        Assert.False(report.TimedOut)
        Assert.Equal(budget, Assert.Single(report.CompletedSteps).Elapsed)
    }

    @Fact
    public async func ConcurrentCompletionSamplesCanFirePeersDeadlineInline() Task {
        let first = CrossingDeadlineClock()
        let second = CrossingDeadlineClock()
        let budget = TimeSpan.FromSeconds(1)
        let watchdog = TestLiveness.Watchdog
        let firstWork = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let secondWork = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let firstDrain = BoundedTeardown.DrainAsync("first", budget, first, firstWork.Task)
        let secondDrain = BoundedTeardown.DrainAsync("second", budget, second, secondWork.Task)
        first.Clock.Advance(budget)
        second.Clock.Advance(budget)
        let samples = CrossedDeadlineSamples()
        first.CrossNextSample(second, samples, TimeSpan.FromTicks(1))
        second.CrossNextSample(first, samples, TimeSpan.FromTicks(1))
        firstWork.SetResult()
        secondWork.SetResult()
        try {
            await samples.BothEntered.Task.WaitAsync(watchdog)
        } finally {
            samples.Release()
        }

        let reports = await Task.WhenAll(firstDrain, secondDrain).WaitAsync(watchdog)
        await Task.WhenAll(first.Crossed.Task, second.Crossed.Task).WaitAsync(watchdog)
        for report in reports {
            Assert.True(report.Succeeded)
            Assert.False(report.TimedOut)
            Assert.Equal(budget, Assert.Single(report.CompletedSteps).Elapsed)
        }
    }

    @Fact
    public async func CallerCancellationStopsTheDrainAndDoesNotStartLaterSteps() Task {
        let clock = ManualTimeProvider()
        using let caller = CancellationTokenSource()
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cancellationObserved = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var laterStarts int32 = 0
        let steps = []TeardownStep{
            TeardownStep("active", async (token CancellationToken) -> {
                using let registration = token.Register(() -> { let _ = cancellationObserved.TrySetResult() })
                started.SetResult()
                await release.Task.ConfigureAwait(false)
            }),
            TeardownStep("later", (_ CancellationToken) -> {
                let _ = Interlocked.Increment(ref laterStarts)
                return Task.CompletedTask
            })
        }
        let drain = BoundedTeardown.DrainStepsAsync("cancel", TimeSpan.FromSeconds(5), clock, steps, nil, caller.Token)
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            caller.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> drain).WaitAsync(TestLiveness.Watchdog)
            await cancellationObserved.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(0, Volatile.Read(in laterStarts))
        } finally {
            release.TrySetResult()
        }
    }

    private class AdvanceOnNthTimestampTimeProvider : TimeProvider {
        private let inner ManualTimeProvider
        private let triggerCount int32
        private let delta TimeSpan
        private var reads int32 = 0
        internal var InitialDueTime TimeSpan? = nil
        internal var OnAdvance Action? = nil

        internal init(inner ManualTimeProvider, triggerCount int32, delta TimeSpan) {
            this.inner = inner
            this.triggerCount = triggerCount
            this.delta = delta
        }

        public override prop TimestampFrequency int64 {
            get -> inner.TimestampFrequency
        }

        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()

        public override func GetTimestamp() int64 {
            if Interlocked.Increment(ref reads) == triggerCount {
                inner.Advance(delta)
                OnAdvance?.Invoke()
            }
            return inner.GetTimestamp()
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            return TimerOnChange(inner.CreateTimer(callback, state, dueTime, period), (due TimeSpan) -> {
                InitialDueTime = due
                return true
            })
        }
    }

    private class TimerOnChange(inner ITimer, change Func[TimeSpan, bool]) : ITimer {
        public func Change(dueTime TimeSpan, period TimeSpan) bool ->
            if change(dueTime) { inner.Change(dueTime, period) } else { true }

        public func Dispose() { inner.Dispose() }

        public func DisposeAsync() ValueTask -> inner.DisposeAsync()
    }

    @Fact
    public async func PrestartedTaskCompletingAtDeadlineDuringArmingIsOnTime() Task {
        let budget = TimeSpan.FromSeconds(1)
        let task = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let clock = AdvanceOnNthTimestampTimeProvider(ManualTimeProvider(), 2, budget)
        clock.OnAdvance = () -> task.SetResult()
        let report = await BoundedTeardown.DrainAsync("prestarted", budget, clock, task.Task)
            .WaitAsync(TestLiveness.Watchdog)
        Assert.True(report.Succeeded)
        Assert.Equal(budget, Assert.Single(report.CompletedSteps).Elapsed)
    }

    private class InlineDeadlineClock(budget TimeSpan) : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal let Rearmed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var firedInline bool = false

        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
        public override func GetTimestamp() int64 -> Inner.GetTimestamp()

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = Inner.CreateTimer(callback, state, Timeout.InfiniteTimeSpan, period)
            let handle = TimerOnChange(timer, (due TimeSpan) -> {
                if firedInline {
                    let _ = timer.Change(due, Timeout.InfiniteTimeSpan)
                    Rearmed.SetResult()
                    return false
                }
                firedInline = true
                Inner.Advance(budget)
                callback(state)
                return false
            })
            if dueTime != Timeout.InfiniteTimeSpan {
                let _ = handle.Change(dueTime, period)
            }
            return handle
        }
    }

    @Fact
    public async func InlineTimerDeliveryAtTheDeadlineRearmsAndTimesOut() Task {
        let budget = TimeSpan.FromSeconds(1)
        let clock = InlineDeadlineClock(budget)
        let task = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let drain = BoundedTeardown.DrainAsync("inline dispatch", budget, clock, task.Task)
        try {
            await clock.Rearmed.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(drain.IsCompleted)
            clock.Inner.Advance(TimeSpan.FromMilliseconds(1))
            let report = await drain.WaitAsync(TestLiveness.Watchdog)
            Assert.True(report.TimedOut)
            Assert.Equal(TeardownStepStatus.TimedOut, Assert.Single(report.IncompleteSteps).Status)
        } finally {
            task.TrySetResult()
        }
    }

    @Theory
    @InlineData(2)
    @InlineData(5)
    public async func BudgetTimerUsesRemainingTimeAndSkipsArmingAtDeadline(elapsedSeconds int32) Task {
        let inner = ManualTimeProvider()
        let clock = AdvanceOnNthTimestampTimeProvider(inner, 2, TimeSpan.FromSeconds(elapsedSeconds))
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let blocked = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let budget = TimeSpan.FromSeconds(5)
        let drain = BoundedTeardown.DrainAsync("arming", budget, clock, (_ CancellationToken) -> {
            started.SetResult()
            return blocked.Task
        })
        try {
            if elapsedSeconds == 5 {
                Assert.Null(clock.InitialDueTime)
                Assert.False(started.Task.IsCompleted)
            } else {
                await started.Task.WaitAsync(TestLiveness.Watchdog)
                Assert.Equal(TimeSpan.FromSeconds(3) + TimeSpan.FromTicks(1), clock.InitialDueTime!!)
                inner.Advance(TimeSpan.FromSeconds(3) + TimeSpan.FromTicks(1))
            }
            let report = await drain.WaitAsync(TestLiveness.Watchdog)
            Assert.True(report.TimedOut)
            Assert.Equal(budget + TimeSpan.FromTicks(if elapsedSeconds == 5 { 0L } else { 1L }), report.Elapsed)
        } finally {
            let _ = blocked.TrySetResult()
        }
    }

    @Fact
    public async func CompletedOrFaultedStepBeforeBudgetExpiryIsNeverOverwrittenByDelayedContinuation() Task {
        // Reproduce delayed continuation scheduling: the budget timer fires AFTER the step
        // wins StepCompleted and BEFORE ExecuteStepsAsync disposes the timer and constructs the report.
        // Timestamp reads in ExecuteStepsAsync/RunStepObservedAsync:
        // The eighth timestamp read builds the report, after the worker's deadline
        // check and completion claim but while the budget timer is still armed.
        let baseClock = ManualTimeProvider()
        let racingClock = AdvanceOnNthTimestampTimeProvider(baseClock, 8, TimeSpan.FromSeconds(4))
        let expectedFault = InvalidOperationException("disk full")
        let finish = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        let drainFault = BoundedTeardown.DrainAsync(
            "fault-before-expiry",
            TimeSpan.FromSeconds(5),
            racingClock,
            async (_ CancellationToken) -> {
                let _ = started.TrySetResult()
                await finish.Task
                throw expectedFault
            }
        )

        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            baseClock.Advance(TimeSpan.FromSeconds(2))
        } finally {
            finish.SetResult()
        }

        let faultReport = await drainFault.WaitAsync(TestLiveness.Watchdog)
        Assert.False(faultReport.TimedOut)
        Assert.False(faultReport.Succeeded)
        Assert.Empty(faultReport.IncompleteSteps)
        Assert.Equal(1, faultReport.FaultedSteps.Count)
        Assert.Same(expectedFault, faultReport.FaultedSteps[0].Fault)
        Assert.Equal(TimeSpan.FromSeconds(2), faultReport.FaultedSteps[0].Elapsed)

    }
}
