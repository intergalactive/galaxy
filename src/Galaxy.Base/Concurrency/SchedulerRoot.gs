package Galaxy.Base.Concurrency

import System
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

// Each hop has its own cancellation source. RequestShutdown uses CancelAsync:
// cancellation crosses a scheduling boundary instead of recursing down linked sources.
public class SchedulerRoot {
    private let owner OwnedTaskScope
    public prop Token CancellationToken -> owner.Token

    private init(owner OwnedTaskScope) {
        this.owner = owner
    }

    public func Spawn(work Func[CancellationToken, Task]) OwnedTaskHandle {
        // Supply a token even without an additional caller: each task needs a
        // distinct child lifetime, not the default shared owner token.
        return owner.Spawn(work, Token)
    }

    private class ShutdownWatchdog(
        owner OwnedTaskScope,
        budget TimeSpan,
        clock TimeProvider,
        reporter Action[BoundedTeardownReport]?
    ) {
        private let notification TaskCompletionSource[Task] =
            TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        private var started int32 = 0

        internal prop Notification Task -> notification.Task.Unwrap()

        internal func RequestShutdown() {
            if Interlocked.Exchange(ref started, 1) != 0 {
                return
            }
            let join = owner.RequestDisposal()
            notification.SetResult(ObserveAsync(join))
        }

        private async func ObserveAsync(join Task) Task {
            // A custom clock can block in GetTimestamp or CreateTimer. Neither
            // sampling nor arming may run on the caller's cancellation callback.
            await Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding)
            let report = await WatchAsync(join, budget, clock).ConfigureAwait(false)
            if report.TimedOut {
                reporter?.Invoke(report)
            }
        }
    }

    shared {
        public func RunAsync(caller CancellationToken, work Func[SchedulerRoot, Task]) Task ->
            RunAsync(caller, work, TimeSpan.FromSeconds(30), TimeProvider.System)

        public func RunAsync(
            caller CancellationToken,
            work Func[SchedulerRoot, Task],
            cleanupBudget TimeSpan,
            clock TimeProvider
        ) Task -> RunAsync(caller, work, cleanupBudget, clock, nil)

        public async func RunAsync(
            caller CancellationToken,
            work Func[SchedulerRoot, Task],
            cleanupBudget TimeSpan,
            clock TimeProvider,
            onOverBudget Action[BoundedTeardownReport]?
        ) Task {
            ArgumentNullException.ThrowIfNull(work, "work")
            ArgumentNullException.ThrowIfNull(clock, "clock")
            if cleanupBudget < TimeSpan.Zero {
                throw ArgumentOutOfRangeException("cleanupBudget")
            }
            caller.ThrowIfCancellationRequested()
            using let owner = OwnedTaskScope(clock)
            await RunOwnedAsync(owner, caller, work, cleanupBudget, clock, onOverBudget).ConfigureAwait(false)
        }

        private async func RunOwnedAsync(
            owner OwnedTaskScope,
            caller CancellationToken,
            work Func[SchedulerRoot, Task],
            cleanupBudget TimeSpan,
            clock TimeProvider,
            onOverBudget Action[BoundedTeardownReport]?
        ) Task {
            let watchdog = ShutdownWatchdog(owner, cleanupBudget, clock, onOverBudget)
            let fault = await DispatchAsync(owner, caller, work, watchdog).ConfigureAwait(false)

            // P10 is a watchdog, not permission to abandon a structured child.
            // Even a failing reporter cannot bypass the join or mask a child fault.
            watchdog.RequestShutdown()
            await owner.DisposeAsync().ConfigureAwait(false)
            let watchdogFault = await ObserveFaultAsync(watchdog.Notification).ConfigureAwait(false)
            for failure in owner.GetFaults() {
                // The delegate shares the scope, but a child cleanup fault takes precedence.
                if !Object.ReferenceEquals(failure, fault?.SourceException) {
                    ExceptionDispatchInfo.Capture(failure).Throw()
                }
            }
            fault?.Throw()
            watchdogFault?.Throw()
            caller.ThrowIfCancellationRequested()
        }

        private async func DispatchAsync(
            owner OwnedTaskScope,
            caller CancellationToken,
            work Func[SchedulerRoot, Task],
            watchdog ShutdownWatchdog
        ) Task[ExceptionDispatchInfo?] {
            let root = SchedulerRoot(owner)
            // Admit the delegate before installing cancellation, so shutdown cannot
            // reject the initial spawn. A pre-start cancellation skips the delegate.
            let dispatch = owner.Spawn((_ CancellationToken) -> {
                caller.ThrowIfCancellationRequested()
                return work(root)
            })
            using let registration = caller.Register(watchdog.RequestShutdown)
            // Never cancel the await: the delegate's finally must run to completion.
            return await ObserveFaultAsync(dispatch.Completion).ConfigureAwait(false)
        }

        private async func ObserveFaultAsync(task Task) Task[ExceptionDispatchInfo?] {
            try {
                await task.ConfigureAwait(false)
                return nil
            } catch (ex Exception) {
                return ExceptionDispatchInfo.Capture(ex)
            }
        }

        private async func WatchAsync(
            join Task,
            budget TimeSpan,
            clock TimeProvider
        ) Task[BoundedTeardownReport] {
            return await BoundedTeardown.DrainAsync(
                "scheduler root", budget, clock, join
            ).ConfigureAwait(false)
        }
    }
}
