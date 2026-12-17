package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

public enum TeardownStepStatus {
    Completed,
    TimedOut,
    Faulted,
    Skipped
}

public data class TeardownStep(
    Name string,
    Work Func[CancellationToken, Task]
)

public data class TeardownStepReport(
    StepName string,
    Status TeardownStepStatus,
    Elapsed TimeSpan,
    Fault Exception?
)

public data class BoundedTeardownReport(
    OperationName string,
    Budget TimeSpan,
    Elapsed TimeSpan,
    TimedOut bool,
    CompletedSteps IReadOnlyList[TeardownStepReport],
    IncompleteSteps IReadOnlyList[TeardownStepReport],
    FaultedSteps IReadOnlyList[TeardownStepReport]
) {
    public prop Succeeded bool ->
        !TimedOut && IncompleteSteps.Count == 0 && FaultedSteps.Count == 0

    public prop RemainingStepNames IReadOnlyList[string] {
        get {
            let names = [IncompleteSteps.Count]string
            for i in 0 ... IncompleteSteps.Count {
                names[i] = IncompleteSteps[i].StepName
            }
            return Array.AsReadOnly(names)
        }
    }

    public func FormatSummary() string {
        if TimedOut {
            let remaining = string.Join(", ", RemainingStepNames)
            return "Teardown '$OperationName' exceeded budget $Budget (elapsed $Elapsed); incomplete steps: [$remaining]."
        }
        if FaultedSteps.Count > 0 {
            return "Teardown '$OperationName' finished within budget $Budget (elapsed $Elapsed) with ${FaultedSteps.Count} faulted step(s)."
        }
        return "Teardown '$OperationName' completed within budget $Budget (elapsed $Elapsed)."
    }
}

// P10 bounded teardown primitive.
// Every drain takes an explicit finite TimeSpan budget and injected TimeProvider,
// stops waiting when the budget expires, safely observes any orphaned background work,
// and returns a structured report of completed, incomplete, and faulted steps.
public shared class BoundedTeardown {
    private class BudgetState {
        internal let Gate object = Object()
        internal let BudgetCts CancellationTokenSource
        internal let Token CancellationToken
        internal let ExpiredTcs TaskCompletionSource =
            TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal var TimedOutFlag int32 = 0
        internal var ActiveSteps int32 = 0
        internal var OrchestratorDone bool = false
        internal var CancelStarted bool = false
        internal var CancelDone bool = true
        internal var CtsDisposed bool = false
        internal var CancelTask Task? = nil

        internal init(callerToken CancellationToken) {
            if callerToken.CanBeCanceled {
                BudgetCts = CancellationTokenSource.CreateLinkedTokenSource(callerToken)
            } else {
                BudgetCts = CancellationTokenSource()
            }
            Token = BudgetCts.Token
        }

        internal func OnStepStarted() {
            lock Gate {
                ActiveSteps += 1
            }
        }

        internal func OnStepFinished() {
            var disposeCts = false
            lock Gate {
                ActiveSteps -= 1
                disposeCts = TryClaimCtsDisposalLocked()
            }
            if disposeCts {
                BudgetCts.Dispose()
            }
        }

        internal func OnOrchestratorFinished() {
            var disposeCts = false
            lock Gate {
                OrchestratorDone = true
                disposeCts = TryClaimCtsDisposalLocked()
            }
            if disposeCts {
                BudgetCts.Dispose()
            }
        }

        internal func TriggerBudgetExpiry() {
            let _ = Interlocked.Exchange(ref TimedOutFlag, 1)
            let _ = ExpiredTcs.TrySetResult()
            var shouldCancel = false
            lock Gate {
                if !CancelStarted && !CtsDisposed {
                    CancelStarted = true
                    CancelDone = false
                    shouldCancel = true
                }
            }
            if shouldCancel {
                let runner = RunCancelAsync()
                lock Gate {
                    if !CancelDone {
                        CancelTask = runner
                    }
                }
            }
        }

        private async func RunCancelAsync() Task {
            try {
                await BudgetCts.CancelAsync().ConfigureAwait(false)
            } catch (Exception) {
            } finally {
                var disposeCts = false
                lock Gate {
                    CancelDone = true
                    CancelTask = nil
                    disposeCts = TryClaimCtsDisposalLocked()
                }
                if disposeCts {
                    BudgetCts.Dispose()
                }
            }
        }

        private func TryClaimCtsDisposalLocked() bool {
            if OrchestratorDone && ActiveSteps == 0 && CancelDone && !CtsDisposed {
                CtsDisposed = true
                return true
            }
            return false
        }
    }

    private class StepExecution {
        internal let DoneTcs TaskCompletionSource =
            TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal var CompletedFlag int32 = 0
        internal var Fault Exception? = nil
        internal var Runner Task? = nil
    }

    public func DrainAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        drainWork Func[CancellationToken, Task]
    ) Task[BoundedTeardownReport] ->
        DrainAsync(operationName, budget, timeProvider, drainWork, nil, CancellationToken.None)

    public func DrainAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        drainWork Func[CancellationToken, Task],
        onOverBudget Action[BoundedTeardownReport]?,
        cancellationToken CancellationToken
    ) Task[BoundedTeardownReport] {
        ArgumentNullException.ThrowIfNull(drainWork, "drainWork")
        let steps = []TeardownStep{TeardownStep(operationName, drainWork)}
        return DrainStepsAsync(operationName, budget, timeProvider, steps, onOverBudget, cancellationToken)
    }

    public func DrainAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        drainTask Task
    ) Task[BoundedTeardownReport] ->
        DrainAsync(operationName, budget, timeProvider, drainTask, nil, CancellationToken.None)

    public func DrainAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        drainTask Task,
        onOverBudget Action[BoundedTeardownReport]?,
        cancellationToken CancellationToken
    ) Task[BoundedTeardownReport] {
        ArgumentNullException.ThrowIfNull(drainTask, "drainTask")
        let steps = []TeardownStep{TeardownStep(operationName, (_ CancellationToken) -> drainTask)}
        return DrainStepsAsync(operationName, budget, timeProvider, steps, onOverBudget, cancellationToken)
    }

    public func DrainStepsAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        steps IReadOnlyList[TeardownStep]
    ) Task[BoundedTeardownReport] ->
        DrainStepsAsync(operationName, budget, timeProvider, steps, nil, CancellationToken.None)

    public func DrainStepsAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        steps IReadOnlyList[TeardownStep],
        onOverBudget Action[BoundedTeardownReport]?,
        cancellationToken CancellationToken
    ) Task[BoundedTeardownReport] {
        if string.IsNullOrWhiteSpace(operationName) {
            throw ArgumentException("Teardown operation name must be non-empty.", "operationName")
        }
        if budget < TimeSpan.Zero || budget == Timeout.InfiniteTimeSpan {
            throw ArgumentOutOfRangeException("budget", "Teardown budget must be a finite, non-negative TimeSpan.")
        }
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
        ArgumentNullException.ThrowIfNull(steps, "steps")
        for i in 0 ... steps.Count {
            let step = steps[i]
            if step == nil || string.IsNullOrWhiteSpace(step.Name) {
                throw ArgumentException("Teardown step at index $i must have a non-empty name.", "steps")
            }
            if step.Work == nil {
                throw ArgumentException("Teardown step '${step.Name}' must provide a work delegate.", "steps")
            }
        }
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[BoundedTeardownReport](cancellationToken)
        }
        return ExecuteStepsAsync(operationName, budget, timeProvider, steps, onOverBudget, cancellationToken)
    }

    private async func ExecuteStepsAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        steps IReadOnlyList[TeardownStep],
        onOverBudget Action[BoundedTeardownReport]?,
        cancellationToken CancellationToken
    ) Task[BoundedTeardownReport] {
        let startTimestamp = timeProvider.GetTimestamp()
        let completed = List[TeardownStepReport]()
        let incomplete = List[TeardownStepReport]()
        let faulted = List[TeardownStepReport]()

        if steps.Count == 0 {
            return BoundedTeardownReport(
                operationName,
                budget,
                timeProvider.GetElapsedTime(startTimestamp),
                false,
                Array.AsReadOnly(completed.ToArray()),
                Array.AsReadOnly(incomplete.ToArray()),
                Array.AsReadOnly(faulted.ToArray())
            )
        }

        let state = BudgetState(cancellationToken)
        var timer ITimer? = nil
        if budget > TimeSpan.Zero {
            timer = timeProvider.CreateTimer(
                (_) -> state.TriggerBudgetExpiry(),
                nil,
                budget,
                Timeout.InfiniteTimeSpan
            )
        }

        try {
            var timedOut = false
            for i in 0 ... steps.Count {
                let step = steps[i]
                if timedOut || Volatile.Read(in state.TimedOutFlag) != 0 {
                    timedOut = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.Skipped, TimeSpan.Zero, nil))
                    continue
                }

                let stepStart = timeProvider.GetTimestamp()
                let execution = StepExecution()
                state.OnStepStarted()
                let runner = RunStepObservedAsync(step.Work, state.Token, state, execution)
                execution.Runner = runner

                if budget == TimeSpan.Zero {
                    if Volatile.Read(in execution.CompletedFlag) == 0 {
                        timedOut = true
                        state.TriggerBudgetExpiry()
                        incomplete.Add(
                            TeardownStepReport(
                                step.Name,
                                TeardownStepStatus.TimedOut,
                                timeProvider.GetElapsedTime(stepStart),
                                nil
                            )
                        )
                        continue
                    }
                } else if Volatile.Read(in execution.CompletedFlag) == 0 {
                    let winner = await Task.WhenAny(execution.DoneTcs.Task, state.ExpiredTcs.Task)
                        .WaitAsync(cancellationToken)
                        .ConfigureAwait(false)
                    if Volatile.Read(in state.TimedOutFlag) != 0 || Object.ReferenceEquals(winner, state.ExpiredTcs.Task) {
                        timedOut = true
                        incomplete.Add(
                            TeardownStepReport(
                                step.Name,
                                TeardownStepStatus.TimedOut,
                                timeProvider.GetElapsedTime(stepStart),
                                nil
                            )
                        )
                        continue
                    }
                }

                if cancellationToken.IsCancellationRequested && Volatile.Read(in state.TimedOutFlag) == 0 {
                    cancellationToken.ThrowIfCancellationRequested()
                }

                let stepElapsed = timeProvider.GetElapsedTime(stepStart)
                if let ex = execution.Fault {
                    faulted.Add(TeardownStepReport(step.Name, TeardownStepStatus.Faulted, stepElapsed, ex))
                } else {
                    completed.Add(TeardownStepReport(step.Name, TeardownStepStatus.Completed, stepElapsed, nil))
                }
            }

            let report = BoundedTeardownReport(
                operationName,
                budget,
                timeProvider.GetElapsedTime(startTimestamp),
                timedOut,
                Array.AsReadOnly(completed.ToArray()),
                Array.AsReadOnly(incomplete.ToArray()),
                Array.AsReadOnly(faulted.ToArray())
            )
            if report.TimedOut {
                onOverBudget?.Invoke(report)
            }
            return report
        } finally {
            timer?.Dispose()
            state.OnOrchestratorFinished()
        }
    }

    private async func RunStepObservedAsync(
        work Func[CancellationToken, Task],
        token CancellationToken,
        state BudgetState,
        execution StepExecution
    ) Task {
        try {
            let task = work(token)
            if task == nil {
                throw InvalidOperationException("Teardown step delegate returned a null Task.")
            }
            await task.ConfigureAwait(false)
        } catch (ex Exception) {
            execution.Fault = ex
        } finally {
            execution.Runner = nil
            let _ = Interlocked.Exchange(ref execution.CompletedFlag, 1)
            let _ = execution.DoneTcs.TrySetResult()
            state.OnStepFinished()
        }
    }
}
