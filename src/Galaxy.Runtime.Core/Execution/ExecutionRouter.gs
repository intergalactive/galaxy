package Galaxy.Runtime.Core

import Galaxy.Contracts
import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

internal sealed class ExecutionRouter(registry SeamRegistry, launchers ExecutionLaunchers) {
    private let gate object = Object()
    private let active HashSet[Task[ExecutionReservation]] = HashSet[Task[ExecutionReservation]]()
    private let stopping CancellationTokenSource = CancellationTokenSource()
    private var closing Task?

    internal func Bind(placement ExecutionPlacement, sessionTarget ExecutionTargetDescriptor? = nil) BoundExecutionTarget {
        let descriptor = switch placement {
            case ExecutionPlacement.Host: ExecutionTargetDescriptor.Local
            case ExecutionPlacement.Workspace: sessionTarget ?? ExecutionTargetDescriptor.Local
            default: throw ArgumentOutOfRangeException(nameof(placement))
        }
        let lookup = registry.LookupExecutionTarget(descriptor.Kind)
        if lookup.IsCompiledOut {
            throw StructuredRequestException(RequestErrorEnvelope(RequestErrorCode.InvalidParams, "Unknown execution target kind.", nil))
        }
        return BoundExecutionTarget(this, lookup.Provider, descriptor)
    }

    internal async func SpawnAsync(target IExecutionTarget, descriptor ExecutionTargetDescriptor, request ExecutionSpawn,
                                   token CancellationToken) Task[IExecutionProcess] {
        token.ThrowIfCancellationRequested()
        let reservation = TaskCompletionSource[ExecutionReservation](TaskCreationOptions.RunContinuationsAsynchronously)
        lock gate {
            if closing != nil { throw InvalidOperationException("The server no longer accepts execution processes.") }
            let _ = active.Add(reservation.Task)
        }
        try {
            using let launch = CancellationTokenSource.CreateLinkedTokenSource(token, stopping.Token)
            let process = await target.SpawnAsync(descriptor, request, launchers, launch.Token).ConfigureAwait(false)
            let owned = OwnedExecutionProcess(process, () -> Remove(reservation.Task))
            reservation.SetResult(ExecutionReservation(owned, nil))
            return owned
        } catch (failure ContainmentCleanupUnconfirmedException) {
            reservation.SetResult(ExecutionReservation(nil, failure))
            rethrow
        } catch (Exception) {
            reservation.SetResult(ExecutionReservation(nil, nil))
            Remove(reservation.Task)
            rethrow
        }
    }

    private func Remove(reservation Task[ExecutionReservation]) {
        lock gate { let _ = active.Remove(reservation) }
    }

    internal func CloseAsync() Task {
        let publication = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let result = publication.Task.Unwrap()
        var snapshot []Task[ExecutionReservation]
        lock gate {
            if let prior = closing { return prior }
            if active.Count == 0 {
                closing = Task.CompletedTask
                return Task.CompletedTask
            }
            closing = result
            snapshot = List[Task[ExecutionReservation]](active).ToArray()
        }
        publication.SetResult(DrainAsync(snapshot))
        return result
    }

    private func DrainAsync(snapshot []Task[ExecutionReservation]) Task {
        let closing = List[Task](snapshot.Length + 1){stopping.CancelAsync()}
        for reservation in snapshot { closing.Add(CloseOneAsync(reservation)) }
        return Task.WhenAll(closing)
    }

    private async func CloseOneAsync(reservation Task[ExecutionReservation]) Task {
        let outcome = await reservation.ConfigureAwait(false)
        if let cleanup = outcome.Cleanup {
            await cleanup.ConfirmAsync().ConfigureAwait(false)
        } else if let process = outcome.Process {
            await process.DisposeAsync().ConfigureAwait(false)
        }
    }
}

internal sealed class ExecutionReservation(process IExecutionProcess?, cleanup ContainmentCleanupUnconfirmedException?) {
    internal prop Process IExecutionProcess? -> process
    internal prop Cleanup ContainmentCleanupUnconfirmedException? -> cleanup
}

internal sealed class BoundExecutionTarget(router ExecutionRouter, target IExecutionTarget, descriptor ExecutionTargetDescriptor) {
    internal let Descriptor ExecutionTargetDescriptor = descriptor
    internal func Files() IWorkspaceFiles -> target.Files(Descriptor)
    internal func SpawnAsync(request ExecutionSpawn, token CancellationToken) Task[IExecutionProcess] ->
        router.SpawnAsync(target, Descriptor, request, token)
}

internal sealed class OwnedExecutionProcess(process IExecutionProcess, release Action) : IExecutionProcess {
    private let gate object = Object()
    private var closing Task?

    public prop ProcessId int32? -> process.ProcessId
    public prop StandardInput Stream -> process.StandardInput
    public prop StandardOutput Stream -> process.StandardOutput
    public prop StandardError Stream -> process.StandardError
    public func WaitForExitAsync(token CancellationToken) Task[int32] -> process.WaitForExitAsync(token)
    public func KillTreeAsync() Task -> process.KillTreeAsync()

    public func DisposeAsync() ValueTask {
        let publication = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let result = publication.Task.Unwrap()
        lock gate {
            // A second DisposeAsync may be a no-op, not confirmation of cleanup.
            if let prior = closing {
                if process is not ContainedExecutionProcess ||
                   prior.Exception?.InnerException is not ExecutionDrainUnconfirmedException { return ValueTask(prior) }
            }
            closing = result
        }
        publication.SetResult(FinishAsync())
        return ValueTask(result)
    }

    private async func FinishAsync() Task {
        await process.DisposeAsync().ConfigureAwait(false)
        // A failed cleanup stays visible to shutdown.
        release.Invoke()
    }
}
