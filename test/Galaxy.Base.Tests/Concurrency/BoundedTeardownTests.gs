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

        Assert.False(drainTask.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(250))
        Assert.False(drainTask.IsCompleted)

        finish.SetResult()
        let report = await drainTask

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
    public async func OverBudgetDrainStopsWaitingAtExactExpiryAndProducesStructuredReport() Task {
        let clock = ManualTimeProvider()
        let orphanRelease = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var tokenCanceled = false
        var reported BoundedTeardownReport? = nil

        let drainTask = BoundedTeardown.DrainAsync(
            "session-drain",
            TimeSpan.FromSeconds(5),
            clock,
            async (ct CancellationToken) -> {
                let _ = ct.Register(() -> { tokenCanceled = true })
                // Intentionally ignore cancellation to verify BoundedTeardown stops waiting at budget expiry.
                await orphanRelease.Task
                throw InvalidOperationException("late orphaned fault must be observed cleanly")
            },
            (r BoundedTeardownReport) -> { reported = r },
            CancellationToken.None
        )

        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(drainTask.IsCompleted)
        Assert.False(tokenCanceled)

        clock.Advance(TimeSpan.FromMilliseconds(1))
        let report = await drainTask

        Assert.True(report.TimedOut)
        Assert.False(report.Succeeded)
        Assert.Equal("session-drain", report.OperationName)
        Assert.Equal(TimeSpan.FromSeconds(5), report.Budget)
        Assert.Equal(TimeSpan.FromSeconds(5), report.Elapsed)
        Assert.Empty(report.CompletedSteps)
        Assert.Empty(report.FaultedSteps)
        Assert.Equal(1, report.IncompleteSteps.Count)
        Assert.Equal("session-drain", report.IncompleteSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.TimedOut, report.IncompleteSteps[0].Status)
        Assert.Equal(TimeSpan.FromSeconds(5), report.IncompleteSteps[0].Elapsed)
        Assert.Equal([]string{"session-drain"}, report.RemainingStepNames)
        Assert.Same(report, reported)
        Assert.Contains("session-drain", report.FormatSummary(), StringComparison.Ordinal)
        Assert.Contains("exceeded budget", report.FormatSummary(), StringComparison.Ordinal)

        // Release the orphaned work so it finishes and faults after teardown returned without unobserved errors.
        orphanRelease.SetResult()
        await Task.Yield()
        Assert.True(tokenCanceled)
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

        clock.Advance(TimeSpan.FromSeconds(2))
        step1Done.SetResult()
        await step2Started.Task

        // Remaining budget is 3 s (total 5 s).
        clock.Advance(TimeSpan.FromMilliseconds(2999))
        Assert.False(drainTask.IsCompleted)

        clock.Advance(TimeSpan.FromMilliseconds(1))
        let report = await drainTask

        Assert.True(report.TimedOut)
        Assert.False(report.Succeeded)
        Assert.False(step3Ran)
        Assert.Equal(TimeSpan.FromSeconds(5), report.Budget)
        Assert.Equal(TimeSpan.FromSeconds(5), report.Elapsed)

        Assert.Equal(1, report.CompletedSteps.Count)
        Assert.Equal("flush-events", report.CompletedSteps[0].StepName)
        Assert.Equal(TimeSpan.FromSeconds(2), report.CompletedSteps[0].Elapsed)

        Assert.Equal(2, report.IncompleteSteps.Count)
        Assert.Equal("stop-lsp", report.IncompleteSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.TimedOut, report.IncompleteSteps[0].Status)
        Assert.Equal(TimeSpan.FromSeconds(3), report.IncompleteSteps[0].Elapsed)
        Assert.Equal("close-db", report.IncompleteSteps[1].StepName)
        Assert.Equal(TeardownStepStatus.Skipped, report.IncompleteSteps[1].Status)
        Assert.Equal(TimeSpan.Zero, report.IncompleteSteps[1].Elapsed)
        Assert.Equal([]string{"stop-lsp", "close-db"}, report.RemainingStepNames)

        step2Never.SetResult()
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
        Assert.True(timedOutReport.TimedOut)
        Assert.False(timedOutReport.Succeeded)
        Assert.Equal([]string{"pending"}, timedOutReport.RemainingStepNames)
        pending.SetResult()
    }

    @Fact
    public async func BudgetExpiringBetweenStepsMarksRemainingStepsSkippedAndReportTimedOut() Task {
        let clock = ManualTimeProvider()
        var step2Ran = false
        let steps = []TeardownStep{
            TeardownStep("step-1", (_ CancellationToken) -> {
                clock.Advance(TimeSpan.FromSeconds(5))
                return Task.CompletedTask
            }),
            TeardownStep("step-2", (_ CancellationToken) -> {
                step2Ran = true
                return Task.CompletedTask
            })
        }

        let report = await BoundedTeardown.DrainStepsAsync("between-steps", TimeSpan.FromSeconds(5), clock, steps)
        Assert.False(step2Ran)
        Assert.True(report.TimedOut)
        Assert.False(report.Succeeded)
        Assert.Equal(1, report.CompletedSteps.Count)
        Assert.Equal("step-1", report.CompletedSteps[0].StepName)
        Assert.Equal(1, report.IncompleteSteps.Count)
        Assert.Equal("step-2", report.IncompleteSteps[0].StepName)
        Assert.Equal(TeardownStepStatus.Skipped, report.IncompleteSteps[0].Status)
    }
}
