package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class SdkSessionInitialization {
    private let gate object = Object()
    private let pending List[Entry] = List[Entry]()
    private let callback AsyncLocal[CallbackContext?] = AsyncLocal[CallbackContext?]()

    internal async func RunAsync[T](id string, token CancellationToken,
                                    initialize Func[Action[Task], Task[T]]) Task[T] {
        let entry = Enqueue(id, token)
        try {
            await AdmitAsync(entry, token).ConfigureAwait(false)
            return await initialize.Invoke(settlement -> { entry.WireSettlement = settlement }).ConfigureAwait(false)
        } finally { SdkClientConnection.Observe(ReleaseAsync(entry)) }
    }

    internal async func RunDetachAsync(id string, token CancellationToken,
                                       detach Func[Action[Task], Action, Task[bool]]) Task[bool] {
        let entry = Enqueue(id, token)
        try {
            await AdmitAsync(entry, token).ConfigureAwait(false)
            return await detach.Invoke(settlement -> { entry.WireSettlement = settlement },
                () -> RejectOverlapping(entry)).ConfigureAwait(false)
        } finally { SdkClientConnection.Observe(ReleaseAsync(entry)) }
    }

    private func Enqueue(id string, token CancellationToken) Entry {
        token.ThrowIfCancellationRequested()
        lock gate {
            let predecessors = List[Entry]()
            for prior in pending {
                if !Overlaps(prior.Id, id) { continue }
                if prior.Unsettled && prior.WireSettlement?.IsCompleted != true {
                    throw SdkErrorMessages.DetachReconnectRequired(id)
                }
                predecessors.Add(prior)
            }
            if callback.Value?.Blocks(predecessors) == true {
                throw SdkErrorMessages.InitializationReentry(id)
            }
            let entry = Entry(id, predecessors)
            pending.Add(entry)
            return entry
        }
    }

    private async func AdmitAsync(entry Entry, token CancellationToken) Task {
        await entry.Admission.WaitAsync(Timeout.InfiniteTimeSpan, TimeProvider.System, token).ConfigureAwait(false)
        token.ThrowIfCancellationRequested()
        lock gate {
            if entry.Rejected.Task.IsCompleted { throw SdkErrorMessages.DetachReconnectRequired(entry.Id) }
            entry.Predecessors.Clear()
            entry.Running = true
        }
    }

    private func RejectOverlapping(detach Entry) {
        lock gate {
            if detach.WireSettlement?.IsCompleted == true { return }
            // Keep the unresolved detach as a blocker, but wake waiters without admitting their requests.
            detach.Unsettled = true
            for entry in pending {
                if !entry.Running && Overlaps(entry.Id, detach.Id) { let _ = entry.Rejected.TrySetResult(true) }
            }
        }
    }

    private async func ReleaseAsync(entry Entry) Task {
        // Caller completion does not release a slot still waiting on its predecessor or the runtime.
        await entry.Admission.ConfigureAwait(false)
        if let settlement = entry.WireSettlement { await settlement.ConfigureAwait(false) }
        lock gate {
            entry.Predecessors.Clear()
            entry.Running = false
            let _ = pending.Remove(entry)
            let _ = entry.Completion.TrySetResult(true)
        }
    }

    internal func CaptureCallback(parameters JsonElement?) CallbackContext? {
        guard let id = SdkJsonMembers.ReadSessionId(parameters) else { return nil }
        let dependencies = HashSet[Entry]()
        lock gate {
            for entry in pending {
                if entry.Running && Overlaps(entry.Id, id) { let _ = dependencies.Add(entry) }
            }
        }
        return CallbackContext(callback, dependencies)
    }

    shared {
        private func Overlaps(left string, right string) bool ->
            left == right || (UuidLike(left) && UuidLike(right) &&
                (left.StartsWith(right, StringComparison.Ordinal) || right.StartsWith(left, StringComparison.Ordinal)))

        private func UuidLike(id string) bool {
            if id.Length == 36 { return Guid.TryParseExact(id, "D", out let _) }
            if id.Length < 7 || id.Length > 35 { return false }
            var digits = 0
            for c in id {
                if c == '-' { continue }
                if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') && !(c >= 'A' && c <= 'F') { return false }
                digits++
            }
            return digits >= 7
        }
    }

    internal sealed class Entry {
        internal let Id string
        internal let Predecessors List[Entry]
        internal let Admission Task
        internal let Completion TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Rejected TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Running bool
        internal var Unsettled bool
        internal var WireSettlement Task?

        internal init(id string, predecessors List[Entry]) {
            Id = id
            Predecessors = predecessors
            let ready Task = Task.WhenAll(predecessors.Select(entry -> entry.Completion.Task))
            Admission = Task.WhenAny(ready, Rejected.Task)
        }
    }

    internal sealed class CallbackContext(local AsyncLocal[CallbackContext?], dependencies HashSet[Entry]) : IDisposable {
        private var ended int32

        internal func Enter() IDisposable {
            let previous = local.Value
            local.Value = this
            return RestoreContext(local, previous)
        }

        internal func Blocks(predecessors IReadOnlyList[Entry]) bool {
            if predecessors.Count == 0 || dependencies.Count == 0 || Interlocked.CompareExchange(ref ended, 0, 0) != 0 { return false }
            // Prefix overlap is not transitive, but waiting on a predecessor is.
            let todo = Stack[Entry](predecessors)
            let visited = HashSet[Entry]()
            while todo.Count != 0 {
                let prior = todo.Pop()
                if !visited.Add(prior) { continue }
                if prior.Running && dependencies.Contains(prior) { return true }
                for dependency in prior.Predecessors { todo.Push(dependency) }
            }
            return false
        }

        public func Dispose() { Volatile.Write(ref ended, 1) }

        private sealed class RestoreContext(local AsyncLocal[CallbackContext?], previous CallbackContext?) : IDisposable {
            public func Dispose() { local.Value = previous }
        }
    }
}
