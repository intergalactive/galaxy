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
            using let registration = caller.Register(() -> owner.RequestShutdown())
            let root = SchedulerRoot(owner)
            var fault ExceptionDispatchInfo? = nil
            try {
                // Never cancel the await: the delegate's finally must run to completion.
                await Task.Run(() -> {
                    caller.ThrowIfCancellationRequested()
                    return work(root)
                }).ConfigureAwait(false)
            } catch (ex Exception) {
                fault = ExceptionDispatchInfo.Capture(ex)
            }

            // P10 is a watchdog, not permission to abandon a structured child.
            // Even a failing reporter cannot bypass the join or mask a child fault.
            let join = owner.DisposeAsync().AsTask()
            var watchdogFault ExceptionDispatchInfo? = nil
            try {
                let _ = await BoundedTeardown.DrainAsync(
                    "scheduler root", cleanupBudget, clock, join, onOverBudget, CancellationToken.None
                ).ConfigureAwait(false)
            } catch (ex Exception) {
                watchdogFault = ExceptionDispatchInfo.Capture(ex)
            }
            await join.ConfigureAwait(false)
            let failures = owner.GetFaults()
            if failures.Count != 0 {
                ExceptionDispatchInfo.Capture(failures[0]).Throw()
            }
            fault?.Throw()
            watchdogFault?.Throw()
            caller.ThrowIfCancellationRequested()
        }
    }
}
