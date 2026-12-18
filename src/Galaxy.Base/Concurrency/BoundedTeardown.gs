package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

public enum TeardownStepStatus {
    Completed,
    TimedOut,
    Faulted,
    Skipped,
    StartupCapacityExhausted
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
        if IncompleteSteps.Count > 0 {
            let remaining = string.Join(", ", RemainingStepNames)
            return "Teardown '$OperationName' could not start all steps: [$remaining]."
        }
        if FaultedSteps.Count > 0 {
            return "Teardown '$OperationName' finished within budget $Budget (elapsed $Elapsed) with ${FaultedSteps.Count} faulted step(s)."
        }
        return "Teardown '$OperationName' completed within budget $Budget (elapsed $Elapsed)."
    }
}

// Share one executor across drains that need a common startup thread cap.
public class TeardownStartupExecutor {
    shared {
        internal let Default TeardownStartupExecutor = TeardownStartupExecutor(4)
    }

    internal class Slot : IDisposable {
        private let executor TeardownStartupExecutor

        internal init(executor TeardownStartupExecutor) {
            this.executor = executor
        }

        public func Dispose() {
            executor.Release()
        }
    }

    private let gate object = Object()
    private var active int32 = 0
    private let maxConcurrentStartups int32
    public prop MaxConcurrentStartups int32 -> maxConcurrentStartups

    public init(maxConcurrentStartups int32) {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxConcurrentStartups, "maxConcurrentStartups")
        this.maxConcurrentStartups = maxConcurrentStartups
    }

    internal func TryReserve() Slot? {
        lock gate {
            if active >= maxConcurrentStartups {
                return nil
            }
            let slot = Slot(this)
            active += 1
            return slot
        }
    }

    private func Release() {
        lock gate {
            active -= 1
        }
    }
}

// P10 bounded teardown primitive.
// - Requires an explicit finite, non-negative TimeSpan budget and injected TimeProvider.
// - Arms the budget timer before starting delegate startup on a dedicated thread, so
//   synchronous work cannot consume the pool workers that deliver the deadline.
// - Uses one atomic step state for startup and the terminal decision,
//   so a step that completes or faults before budget expiry is never overwritten as timed-out
//   by delayed continuation scheduling, while a step that overruns budget is never reported
//   as succeeded.
public shared class BoundedTeardown {
    private const StepPending int32 = 0
    private const StepCompleted int32 = 1
    private const StepTimedOut int32 = 2
    private const StepCanceled int32 = 3
    private const StepNotStarted int32 = 4
    private const StepStarted int32 = 5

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
            if TryClaimDecision(StepCompleted) {
                Elapsed = elapsed
                Fault = fault
                let _ = DecisionTcs.TrySetResult(StepCompleted)
                return true
            }
            return false
        }

        internal func TryClaimStartup() bool ->
            Interlocked.CompareExchange(ref Winner, StepStarted, StepPending) == StepPending

        internal func TryClaimStop(decision int32) bool -> TryClaimDecision(decision)

        private func TryClaimDecision(decision int32) bool {
            let previous = Interlocked.CompareExchange(ref Winner, decision, StepPending)
            return previous == StepPending ||
                (previous == StepStarted && Interlocked.CompareExchange(ref Winner, decision, StepStarted) == StepStarted)
        }

        internal func PublishStop(decision int32, elapsed TimeSpan) {
            Elapsed = elapsed
            let _ = DecisionTcs.TrySetResult(decision)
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

        internal init(timeProvider TimeProvider) {
            BudgetCts = CancellationTokenSource()
            Token = BudgetCts.Token
            TimeProvider = timeProvider
        }

        internal func RegisterCurrentStep(execution StepExecution) bool {
            lock Gate {
                if CancelStarted {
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

        internal func TriggerCancellation(budgetExpired bool) {
            var active StepExecution? = nil
            let decision = if budgetExpired { StepTimedOut } else { StepCanceled }
            lock Gate {
                if CancelStarted || CtsDisposed {
                    return
                }
                if budgetExpired {
                    Volatile.Write(ref TimedOutFlag, 1)
                }
                if let step = CurrentStep {
                    if step.TryClaimStop(decision) {
                        active = step
                    }
                }
                CancelStarted = true
                CancelDone = false
            }
            var elapsed = TimeSpan.Zero
            try {
                if budgetExpired {
                    if let step = active {
                        elapsed = TimeProvider.GetElapsedTime(step.StartTimestamp)
                    }
                }
            } finally {
                CancelTask = RunCancelAsync()
                active?.PublishStop(decision, elapsed)
            }
        }

        internal func ObserveCompletion(step StepExecution, operationStart int64, budget TimeSpan, fault Exception?) {
            lock Gate {
                let observed = TimeProvider.GetTimestamp()
                if TimeProvider.GetElapsedTime(operationStart, observed) <= budget {
                    let _ = step.TryClaimCompletion(TimeProvider.GetElapsedTime(step.StartTimestamp, observed), fault)
                    return
                }
            }
            TriggerCancellation(true)
        }

        private async func RunCancelAsync() Task {
            try {
                await BudgetCts.CancelAsync().ConfigureAwait(false)
            } catch (Exception) {
            } finally {
                var disposeCts = false
                lock Gate {
                    CancelDone = true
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

    private class BudgetDeadline(state BudgetState, operationStart int64, budget TimeSpan) : IDisposable {
        private let gate object = Object()
        private var timer ITimer? = nil

        internal func Arm(allowBoundary bool = false) {
            lock gate {
                let beforeCreation = budget - state.TimeProvider.GetElapsedTime(operationStart)
                if beforeCreation > TimeSpan.Zero || (allowBoundary && beforeCreation == TimeSpan.Zero) {
                    let active = state.TimeProvider.CreateTimer((_) -> OnTimer(), nil,
                        Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan)
                    timer = active
                    let remaining = budget - state.TimeProvider.GetElapsedTime(operationStart)
                    if remaining > TimeSpan.Zero || (allowBoundary && remaining == TimeSpan.Zero) {
                        let due = if remaining == TimeSpan.MaxValue { remaining } else { remaining + TimeSpan.FromTicks(1) }
                        let _ = active.Change(due, Timeout.InfiniteTimeSpan)
                        return
                    }
                }
            }
            state.TriggerCancellation(true)
        }

        private func OnTimer() {
            lock gate {
                if let active = timer {
                    let remaining = budget - state.TimeProvider.GetElapsedTime(operationStart)
                    if remaining >= TimeSpan.Zero {
                        // Timer resolution can round down to the inclusive boundary.
                        let due = if remaining < TimeSpan.FromMilliseconds(1) { TimeSpan.FromMilliseconds(1) } else { remaining }
                        let _ = active.Change(due, Timeout.InfiniteTimeSpan)
                        return
                    }
                } else {
                    return
                }
            }
            state.TriggerCancellation(true)
        }

        public func Dispose() {
            lock gate {
                timer?.Dispose()
                timer = nil
            }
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
        cancellationToken CancellationToken,
        startupExecutor TeardownStartupExecutor? = nil
    ) Task[BoundedTeardownReport] {
        ArgumentNullException.ThrowIfNull(drainWork, "drainWork")
        let steps = []TeardownStep{TeardownStep(operationName, drainWork)}
        return DrainStepsAsync(operationName, budget, timeProvider, steps, onOverBudget, cancellationToken, startupExecutor)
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
            ObserveFault(drainTask)
            return Task.FromCanceled[BoundedTeardownReport](cancellationToken)
        }
        // Fast path for an already-completed task (including budget == TimeSpan.Zero).
        if drainTask.IsCompleted {
            return Task.FromResult(BuildAlreadyCompletedTaskReport(operationName, budget, drainTask))
        }
        if budget == TimeSpan.Zero {
            ObserveFault(drainTask)
            let report = BuildZeroBudgetTimedOutReport(operationName, budget, []string{operationName})
            onOverBudget?.Invoke(report)
            return Task.FromResult(report)
        }
        return ObservePrestartedAsync(operationName, budget, timeProvider, drainTask, onOverBudget, cancellationToken)
    }

    private func ObserveFault(task Task) {
        task.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            let _ = task.Exception
        })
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
        cancellationToken CancellationToken,
        startupExecutor TeardownStartupExecutor? = nil
    ) Task[BoundedTeardownReport] {
        ValidateCommonArgs(operationName, budget, timeProvider)
        ArgumentNullException.ThrowIfNull(steps, "steps")
        let capturedSteps = [steps.Count]TeardownStep
        for i in 0 ... capturedSteps.Length {
            let step = steps[i]
            if step == nil || string.IsNullOrWhiteSpace(step.Name) {
                throw ArgumentException("Teardown step at index $i must have a non-empty name.", "steps")
            }
            if step.Work == nil {
                throw ArgumentException("Teardown step '${step.Name}' must provide a work delegate.", "steps")
            }
            capturedSteps[i] = step
        }
        if cancellationToken.IsCancellationRequested {
            return Task.FromCanceled[BoundedTeardownReport](cancellationToken)
        }
        if capturedSteps.Length == 0 {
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
            let names = [capturedSteps.Length]string
            for i in 0 ... capturedSteps.Length {
                names[i] = capturedSteps[i].Name
            }
            let report = BuildZeroBudgetTimedOutReport(operationName, budget, names)
            onOverBudget?.Invoke(report)
            return Task.FromResult(report)
        }
        return ExecuteStepsAsync(operationName, budget, timeProvider, capturedSteps, onOverBudget, cancellationToken,
            startupExecutor ?? TeardownStartupExecutor.Default)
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

    private async func ObservePrestartedAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        task Task,
        onOverBudget Action[BoundedTeardownReport]?,
        cancellationToken CancellationToken
    ) Task[BoundedTeardownReport] {
        let started = timeProvider.GetTimestamp()
        let state = BudgetState(timeProvider)
        let execution = StepExecution(started)
        let _ = state.RegisterCurrentStep(execution)
        let deadline = BudgetDeadline(state, started, budget)
        var registration = default(CancellationTokenRegistration)
        try {
            try {
                registration = cancellationToken.Register(() -> state.TriggerCancellation(false))
                deadline.Arm(true)
            } finally {
                StartObservingPrestartedTask(task, state, execution, started, budget)
            }
            let decision = await execution.DecisionTcs.Task.ConfigureAwait(false)
            if decision == StepCanceled {
                throw OperationCanceledException(cancellationToken)
            }
            let timedOut = decision == StepTimedOut
            let fault = execution.Fault
            let status = if timedOut { TeardownStepStatus.TimedOut } else if fault == nil {
                TeardownStepStatus.Completed
            } else { TeardownStepStatus.Faulted }
            let step = TeardownStepReport(operationName, status, execution.Elapsed, fault)
            let report = BoundedTeardownReport(operationName, budget, timeProvider.GetElapsedTime(started), timedOut,
                Array.AsReadOnly(if status == TeardownStepStatus.Completed { []TeardownStepReport{step} } else { Array.Empty[TeardownStepReport]() }),
                Array.AsReadOnly(if timedOut { []TeardownStepReport{step} } else { Array.Empty[TeardownStepReport]() }),
                Array.AsReadOnly(if status == TeardownStepStatus.Faulted { []TeardownStepReport{step} } else { Array.Empty[TeardownStepReport]() }))
            if timedOut {
                onOverBudget?.Invoke(report)
            }
            return report
        } finally {
            deadline.Dispose()
            registration.Dispose()
            state.OnOrchestratorFinished()
        }
    }

    private func StartObservingPrestartedTask(task Task, state BudgetState, step StepExecution, started int64, budget TimeSpan) {
        step.Runner = ObservePrestartedWorkerAsync(task, state, step, started, budget)
    }

    private async func ObservePrestartedWorkerAsync(task Task, state BudgetState, step StepExecution, started int64, budget TimeSpan) Task {
        var fault Exception? = nil
        try {
            await task.ConfigureAwait(false)
        } catch (ex Exception) {
            fault = ex
        } finally {
            FinishObservation(state, step, started, budget, fault)
        }
    }

    private func FinishObservation(state BudgetState, step StepExecution, started int64, budget TimeSpan, fault Exception?) {
        try {
            state.ObserveCompletion(step, started, budget, fault)
        } catch (ex Exception) {
            let _ = step.TryClaimCompletion(TimeSpan.Zero, ex)
        } finally {
            state.OnStepFinished()
        }
    }

    private async func ExecuteStepsAsync(
        operationName string,
        budget TimeSpan,
        timeProvider TimeProvider,
        steps IReadOnlyList[TeardownStep],
        onOverBudget Action[BoundedTeardownReport]?,
        cancellationToken CancellationToken,
        startupExecutor TeardownStartupExecutor
    ) Task[BoundedTeardownReport] {
        let startTimestamp = timeProvider.GetTimestamp()
        let completed = List[TeardownStepReport]()
        let incomplete = List[TeardownStepReport]()
        let faulted = List[TeardownStepReport]()

        let state = BudgetState(timeProvider)
        // Arm the budget deadline timer BEFORE starting any step delegate.
        let deadline = BudgetDeadline(state, startTimestamp, budget)
        var callerReg = default(CancellationTokenRegistration)
        var currentStep StepExecution? = nil
        try {
            if cancellationToken.CanBeCanceled {
                callerReg = cancellationToken.Register(() -> state.TriggerCancellation(false))
            }
            deadline.Arm()
            var timedOut = false
            var startupRejected = false
            for i in 0 ... steps.Count {
                let step = steps[i]
                cancellationToken.ThrowIfCancellationRequested()
                if startupRejected {
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.Skipped, TimeSpan.Zero, nil))
                    continue
                }
                if timedOut || Volatile.Read(in state.TimedOutFlag) != 0 || timeProvider.GetElapsedTime(startTimestamp) >= budget {
                    if !timedOut {
                        state.TriggerCancellation(true)
                    }
                    timedOut = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.Skipped, TimeSpan.Zero, nil))
                    continue
                }

                let stepStart = timeProvider.GetTimestamp()
                let execution = StepExecution(stepStart)
                if !state.RegisterCurrentStep(execution) {
                    cancellationToken.ThrowIfCancellationRequested()
                    timedOut = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.Skipped, TimeSpan.Zero, nil))
                    continue
                }

                currentStep = execution
                StartStep(step, state, execution, startTimestamp, budget, startupExecutor)
                let decision = await execution.DecisionTcs.Task.ConfigureAwait(false)
                state.ClearCurrentStep(execution)
                currentStep = nil

                if decision == StepCanceled {
                    throw OperationCanceledException(cancellationToken)
                }
                if decision == StepTimedOut {
                    timedOut = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.TimedOut, execution.Elapsed, nil))
                    continue
                }
                if decision == StepNotStarted {
                    startupRejected = true
                    incomplete.Add(TeardownStepReport(step.Name, TeardownStepStatus.StartupCapacityExhausted, TimeSpan.Zero, nil))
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
            if let active = currentStep {
                state.ClearCurrentStep(active)
            }
            deadline.Dispose()
            callerReg.Dispose()
            state.OnOrchestratorFinished()
        }
    }

    private func StartStep(
        step TeardownStep,
        state BudgetState,
        execution StepExecution,
        startTimestamp int64,
        budget TimeSpan,
        startupExecutor TeardownStartupExecutor
    ) {
        let slot = startupExecutor.TryReserve()
        if slot == nil {
            if execution.TryClaimStop(StepNotStarted) {
                execution.PublishStop(StepNotStarted, TimeSpan.Zero)
            }
            state.OnStepFinished()
            return
        }
        var started = false
        try {
            let _ = DedicatedThreadFactory.Start("bounded-teardown", () -> {
                execution.Runner = RunStepObservedAsync(step.Work, state, execution, startTimestamp, budget, slot)
            })
            started = true
        } finally {
            if !started {
                slot.Dispose()
                state.OnStepFinished()
            }
        }
    }

    private async func RunStepObservedAsync(
        work Func[CancellationToken, Task],
        state BudgetState,
        execution StepExecution,
        operationStartTimestamp int64,
        budget TimeSpan,
        slot TeardownStartupExecutor.Slot?
    ) Task {
        var stepFault Exception? = nil
        var observed = false
        try {
            let task = InvokeStartup(work, state, execution, operationStartTimestamp, budget, slot)
            if task == nil {
                return
            }
            observed = true
            await task.ConfigureAwait(false)
        } catch (ex Exception) {
            observed = true
            stepFault = ex
        } finally {
            if observed {
                FinishObservation(state, execution, operationStartTimestamp, budget, stepFault)
            } else {
                state.OnStepFinished()
            }
        }
    }

    private func InvokeStartup(
        work Func[CancellationToken, Task],
        state BudgetState,
        execution StepExecution,
        operationStartTimestamp int64,
        budget TimeSpan,
        slot TeardownStartupExecutor.Slot?
    ) Task? {
        try {
            if Volatile.Read(in execution.Winner) != StepPending {
                return nil
            }
            if state.TimeProvider.GetElapsedTime(operationStartTimestamp) >= budget {
                state.TriggerCancellation(true)
                return nil
            }
            if !execution.TryClaimStartup() {
                return nil
            }
            let task = work(state.Token)
            if task == nil {
                throw InvalidOperationException("Teardown step delegate returned a null Task.")
            }
            return task
        } finally {
            slot?.Dispose()
        }
    }
}
