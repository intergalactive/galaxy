package Galaxy.Runtime.Core

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

internal sealed class ExecutionRouter(registry SeamRegistry, launchers ExecutionLaunchers) {
    private let gate object = Object()
    private let active HashSet[Task[IExecutionProcess?]] = HashSet[Task[IExecutionProcess?]]()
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
        let reservation = TaskCompletionSource[IExecutionProcess?](TaskCreationOptions.RunContinuationsAsynchronously)
        lock gate {
            if closing != nil { throw InvalidOperationException("The server no longer accepts execution processes.") }
            let _ = active.Add(reservation.Task)
        }
        try {
            using let launch = CancellationTokenSource.CreateLinkedTokenSource(token, stopping.Token)
            let process = await target.SpawnAsync(descriptor, request, launchers, launch.Token).ConfigureAwait(false)
            let owned = OwnedExecutionProcess(process, () -> Remove(reservation.Task))
            reservation.SetResult(owned)
            return owned
        } catch (Exception) {
            reservation.SetResult(nil)
            Remove(reservation.Task)
            rethrow
        }
    }

    private func Remove(reservation Task[IExecutionProcess?]) {
        lock gate { let _ = active.Remove(reservation) }
    }

    internal func CloseAsync() Task {
        let publication = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let result = publication.Task.Unwrap()
        var snapshot []Task[IExecutionProcess?]
        lock gate {
            if let prior = closing { return prior }
            if active.Count == 0 {
                closing = Task.CompletedTask
                return Task.CompletedTask
            }
            closing = result
            snapshot = List[Task[IExecutionProcess?]](active).ToArray()
        }
        publication.SetResult(DrainAsync(snapshot))
        return result
    }

    private func DrainAsync(snapshot []Task[IExecutionProcess?]) Task {
        let closing = List[Task](snapshot.Length + 1){stopping.CancelAsync()}
        for reservation in snapshot { closing.Add(CloseOneAsync(reservation)) }
        return Task.WhenAll(closing)
    }

    private async func CloseOneAsync(reservation Task[IExecutionProcess?]) Task {
        if let process = await reservation.ConfigureAwait(false) {
            await process.DisposeAsync().ConfigureAwait(false)
        }
    }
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

    public prop StandardInput Stream -> process.StandardInput
    public prop StandardOutput Stream -> process.StandardOutput
    public prop StandardError Stream -> process.StandardError
    public func WaitForExitAsync(token CancellationToken) Task[int32] -> process.WaitForExitAsync(token)
    public func KillTreeAsync() Task -> process.KillTreeAsync()

    public func DisposeAsync() ValueTask {
        let publication = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let result = publication.Task.Unwrap()
        lock gate {
            if let prior = closing { return ValueTask(prior) }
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
