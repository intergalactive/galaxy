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

    internal async func RunAsync[T](id string, token CancellationToken, initialize Func[Task[T]]) Task[T] {
        token.ThrowIfCancellationRequested()
        var entry Entry
        lock gate {
            let predecessors = List[Entry]()
            for prior in pending {
                if Overlaps(prior.Id, id) { predecessors.Add(prior) }
            }
            if callback.Value?.Blocks(predecessors) == true {
                throw SdkErrorMessages.InitializationReentry(id)
            }
            entry = Entry(id, predecessors)
            pending.Add(entry)
        }
        try {
            await entry.Ready.WaitAsync(Timeout.InfiniteTimeSpan, TimeProvider.System, token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            lock gate {
                entry.Predecessors.Clear()
                entry.Running = true
            }
            return await initialize.Invoke().ConfigureAwait(false)
        } finally {
            // Cancellation returns to the caller immediately but leaves this link in the chain.
            SdkClientConnection.Observe(ReleaseAsync(entry))
        }
    }

    private async func ReleaseAsync(entry Entry) Task {
        await entry.Ready.ConfigureAwait(false)
        lock gate {
            entry.Predecessors.Clear()
            entry.Running = false
            let _ = pending.Remove(entry)
            let _ = entry.Completion.TrySetResult(true)
        }
    }

    internal func CaptureCallback(parameters JsonElement?) CallbackContext? {
        guard let payload = parameters, let rawId = SdkJsonMembers.FindLast(payload, "sessionId") else { return nil }
        if rawId.ValueKind != JsonValueKind.String { return nil }
        var id string?
        try { id = rawId.GetString() }
        catch (InvalidOperationException) { return nil }
        if id == nil { return nil }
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
        internal let Ready Task
        internal let Completion TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Running bool

        internal init(id string, predecessors List[Entry]) {
            Id = id
            Predecessors = predecessors
            Ready = Task.WhenAll(predecessors.Select(entry -> entry.Completion.Task))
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
