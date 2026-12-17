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
// - Requires an explicit finite, non-negative TimeSpan budget and injected TimeProvider.
// - Arms the budget timer BEFORE launching work asynchronously on the ThreadPool so a
//   synchronously blocking delegate cannot stall teardown past its budget.
// - Uses an atomic single-winner latch per step (0=pending, 1=completed, 2=timedOut, 3=canceled)
//   so a step that completes or faults before budget expiry is never overwritten as timed-out
//   by delayed continuation scheduling, while a step that overruns budget is never reported
//   as succeeded.
public shared class BoundedTeardown {
    private const StepPending int32 = 0
    private const StepCompleted int32 = 1
    private const StepTimedOut int32 = 2
    private const StepCanceled int32 = 3

    private class StepExecution {
        internal let StartTimestamp int64
        internal let DecisionTcs TaskCompletionSource[int32] =
            TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Winner int32 = StepPending
        internal var Elapsed TimeSpan = TimeSpan.Zero
        internal var Fault Exception? = nil
        internal var Runner Task? = nil

        internal init(startTimestamp int64) {
            StartTimestamp = startTimestamp
        }

        internal func TryClaimCompletion(elapsed TimeSpan, fault Exception?) bool {
            if Interlocked.CompareExchange(ref Winner, StepCompleted, StepPending) == StepPending {
                Elapsed = elapsed
                Fault = fault
                let _ = DecisionTcs.TrySetResult(StepCompleted)
                return true
            }
            return false
        }

        internal func TryClaimTimeout(elapsed TimeSpan) bool {
            if Interlocked.CompareExchange(ref Winner, StepTimedOut, StepPending) == StepPending {
                Elapsed = elapsed
                let _ = DecisionTcs.TrySetResult(StepTimedOut)
                return true
            }
            return false
        }

        internal func TryClaimCanceled() bool {
            if Interlocked.CompareExchange(ref Winner, StepCanceled, StepPending) == StepPending {
                let _ = DecisionTcs.TrySetResult(StepCanceled)
                return true
            }
            return false
        }
    }

    private class BudgetState {
        internal let Gate object = Object()
        internal let BudgetCts CancellationTokenSource
        internal let Token CancellationToken
        internal let TimeProvider TimeProvider
        internal var TimedOutFlag int32 = 0
        internal var ActiveSteps int32 = 0
        internal var OrchestratorDone bool = false
        internal var CancelStarted bool = false
        internal var CancelDone bool = true
        internal var CtsDisposed bool = false
        internal var CurrentStep StepExecution? = nil
        internal var CancelTask Task? = nil

        internal init(callerToken CancellationToken, timeProvider TimeProvider) {
            if callerToken.CanBeCanceled {
                BudgetCts = CancellationTokenSource.CreateLinkedTokenSource(callerToken)
            } else {
                BudgetCts = CancellationTokenSource()
            }
            Token = BudgetCts.Token
            TimeProvider = timeProvider
        }

        internal func RegisterCurrentStep(execution StepExecution) bool {
            lock Gate {
                if Volatile.Read(in TimedOutFlag) != 0 {
                    return false
                }
                CurrentStep = execution
                ActiveSteps += 1
                return true
            }
        }

        internal func ClearCurrentStep(execution StepExecution) {
            lock Gate {
                if Object.ReferenceEquals(CurrentStep, execution) {
                    CurrentStep = nil
                }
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
                CurrentStep = nil
                disposeCts = TryClaimCtsDisposalLocked()
            }
            if disposeCts {
                BudgetCts.Dispose()
            }
        }

        internal func TriggerBudgetExpiry() {
            let _ = Interlocked.Exchange(ref TimedOutFlag, 1)
            var active StepExecution? = nil
            var shouldCancel = false
            lock Gate {
                active = CurrentStep
                if !CancelStarted && !CtsDisposed {
                    CancelStarted = true
                    CancelDone = false
                    shouldCancel = true
                }
            }
            if let stepExec = active {
                let _ = stepExec.TryClaimTimeout(TimeProvider.GetElapsedTime(stepExec.StartTimestamp))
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
        ValidateCommonArgs(operationName, budget, timeProvider)
        ArgumentNullException.ThrowIfNull(drainTask, "drainTask")
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[BoundedTeardownReport](cancellationToken)
        }
        // Fast path for an already-completed task (including budget == TimeSpan.Zero).
        if drainTask.IsCompleted {
            return Task.FromResult(BuildAlreadyCompletedTaskReport(operationName, budget, drainTask))
        }
        if budget == TimeSpan.Zero {
            let report = BuildZeroBudgetTimedOutReport(operationName, budget, []string{operationName})
            onOverBudget?.Invoke(report)
            return Task.FromResult(report)
        }
        let steps = []TeardownStep{TeardownStep(operationName, (_ CancellationToken) -> drainTask)}
        return ExecuteStepsAsync(operationName, budget, timeProvider, steps, onOverBudget, cancellationToken)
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
        ValidateCommonArgs(operationName, budget, timeProvider)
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
        if steps.Count == 0 {
            return Task.FromResult(BoundedTeardownReport(
                operationName,
                budget,
                TimeSpan.Zero,
                false,
                Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
                Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
                Array.AsReadOnly(Array.Empty[TeardownStepReport]())
            ))
        }
        if budget == TimeSpan.Zero {
            let names = [steps.Count]string
            for i in 0 ... steps.Count {
                names[i] = steps[i].Name
            }
            let report = BuildZeroBudgetTimedOutReport(operationName, budget, names)
            onOverBudget?.Invoke(report)
            return Task.FromResult(report)
        }
        return ExecuteStepsAsync(operationName, budget, timeProvider, steps, onOverBudget, cancellationToken)
    }

    private func ValidateCommonArgs(operationName string, budget TimeSpan, timeProvider TimeProvider) {
        if string.IsNullOrWhiteSpace(operationName) {
            throw ArgumentException("Teardown operation name must be non-empty.", "operationName")
        }
        if budget < TimeSpan.Zero || budget == Timeout.InfiniteTimeSpan {
            throw ArgumentOutOfRangeException("budget", "Teardown budget must be a finite, non-negative TimeSpan.")
        }
        ArgumentNullException.ThrowIfNull(timeProvider, "timeProvider")
    }

    private func BuildAlreadyCompletedTaskReport(
        operationName string,
        budget TimeSpan,
        drainTask Task
    ) BoundedTeardownReport {
        if drainTask.IsFaulted {
            let ex = drainTask.Exception?.InnerException ?? drainTask.Exception
            let faulted = []TeardownStepReport{TeardownStepReport(operationName, TeardownStepStatus.Faulted, TimeSpan.Zero, ex)}
            return BoundedTeardownReport(
                operationName,
                budget,
                TimeSpan.Zero,
                false,
                Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
                Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
                Array.AsReadOnly(faulted)
            )
        }
        if drainTask.IsCanceled {
            let faulted = []TeardownStepReport{TeardownStepReport(operationName, TeardownStepStatus.Faulted, TimeSpan.Zero, TaskCanceledException(drainTask))}
            return BoundedTeardownReport(
                operationName,
                budget,
                TimeSpan.Zero,
                false,
                Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
                Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
                Array.AsReadOnly(faulted)
            )
        }
        let completed = []TeardownStepReport{TeardownStepReport(operationName, TeardownStepStatus.Completed, TimeSpan.Zero, nil)}
        return BoundedTeardownReport(
            operationName,
            budget,
            TimeSpan.Zero,
            false,
            Array.AsReadOnly(completed),
            Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
            Array.AsReadOnly(Array.Empty[TeardownStepReport]())
        )
    }

    private func BuildZeroBudgetTimedOutReport(
        operationName string,
        budget TimeSpan,
        stepNames []string
    ) BoundedTeardownReport {
        let incomplete = [stepNames.Length]TeardownStepReport
        for i in 0 ... stepNames.Length {
            let status = if i == 0 { TeardownStepStatus.TimedOut } else { TeardownStepStatus.Skipped }
            incomplete[i] = TeardownStepReport(stepNames[i], status, TimeSpan.Zero, nil)
        }
        return BoundedTeardownReport(
            operationName,
            budget,
            TimeSpan.Zero,
            true,
            Array.AsReadOnly(Array.Empty[TeardownStepReport]()),
            Array.AsReadOnly(incomplete),
            Array.AsReadOnly(Array.Empty[TeardownStepReport]())
        )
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

        let state = BudgetState(cancellationToken, timeProvider)
        // Arm the budget deadline timer BEFORE starting any step delegate.
        let timer = timeProvider.CreateTimer(
            (_) -> state.TriggerBudgetExpiry(),
            nil,
            budget,
            Timeout.InfiniteTimeSpan
        )

        try {
            var timedOut = false
            for i in 0 ... steps.Count {
                let step = steps[i]
                if timedOut || Volatile.Read(in state.TimedOutFlag) != 0 || timeProvider.GetElapsedTime(startTimestamp) >= budget {
                    timedOut = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.Skipped, TimeSpan.Zero, nil))
                    continue
                }

                let stepStart = timeProvider.GetTimestamp()
                let execution = StepExecution(stepStart)
                if !state.RegisterCurrentStep(execution) {
                    timedOut = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.Skipped, TimeSpan.Zero, nil))
                    continue
                }

                var cancelReg = default(CancellationTokenRegistration)
                if cancellationToken.CanBeCanceled {
                    let capturedExecution = execution
                    cancelReg = cancellationToken.Register(() -> {
                        let _ = capturedExecution.TryClaimCanceled()
                    })
                }

                var decision = StepPending
                try {
                    // Launch delegate startup on the ThreadPool so synchronously blocking
                    // delegates cannot prevent returning promptly when the budget expires.
                    let runner = Task.Run(() -> RunStepObservedAsync(
                        step.Work,
                        state.Token,
                        state,
                        execution,
                        timeProvider,
                        startTimestamp,
                        budget
                    ))
                    execution.Runner = runner
                    decision = await execution.DecisionTcs.Task.ConfigureAwait(false)
                } finally {
                    cancelReg.Dispose()
                    state.ClearCurrentStep(execution)
                }

                if decision == StepCanceled {
                    throw OperationCanceledException(cancellationToken)
                }
                if decision == StepTimedOut {
                    timedOut = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.TimedOut, execution.Elapsed, nil))
                    continue
                }

                // Step atomically won StepCompleted before budget expiry: preserve its exact result or fault.
                if let ex = execution.Fault {
                    faulted.Add(TeardownStepReport(step.Name, TeardownStepStatus.Faulted, execution.Elapsed, ex))
                } else {
                    completed.Add(TeardownStepReport(step.Name, TeardownStepStatus.Completed, execution.Elapsed, nil))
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
            timer.Dispose()
            state.OnOrchestratorFinished()
        }
    }

    private async func RunStepObservedAsync(
        work Func[CancellationToken, Task],
        token CancellationToken,
        state BudgetState,
        execution StepExecution,
        timeProvider TimeProvider,
        operationStartTimestamp int64,
        budget TimeSpan
    ) Task {
        var stepFault Exception? = nil
        try {
            let task = work(token)
            if task == nil {
                throw InvalidOperationException("Teardown step delegate returned a null Task.")
            }
            await task.ConfigureAwait(false)
        } catch (ex Exception) {
            stepFault = ex
        } finally {
            execution.Runner = nil
            let stepElapsed = timeProvider.GetElapsedTime(execution.StartTimestamp)
            let totalElapsed = timeProvider.GetElapsedTime(operationStartTimestamp)
            if Volatile.Read(in state.TimedOutFlag) != 0 || totalElapsed >= budget {
                let _ = execution.TryClaimTimeout(stepElapsed)
            } else if !execution.TryClaimCompletion(stepElapsed, stepFault) {
                let _ = execution.TryClaimTimeout(stepElapsed)
            }
            state.OnStepFinished()
        }
    }
}
