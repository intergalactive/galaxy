package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal sealed class SdkSessionInitialization {
    private let gate object = Object()
    private let pending List[Entry] = List[Entry]()
    private let callback AsyncLocal[CallbackContext?] = AsyncLocal[CallbackContext?]()

    internal func CheckReentry(id string) {
        if let context = callback.Value {
            if context.Blocks(id) { throw SdkErrorMessages.InitializationReentry(id) }
        }
    }

    internal async func RunAsync[T](id string, token CancellationToken, initialize Func[Task[T]]) Task[T] {
        CheckReentry(id)
        token.ThrowIfCancellationRequested()
        var entry Entry
        lock gate {
            let predecessors = List[Task]()
            for prior in pending {
                if Overlaps(prior.Id, id) { predecessors.Add(prior.Completion.Task) }
            }
            entry = Entry(id, Task.WhenAll(predecessors))
            pending.Add(entry)
        }
        try {
            await entry.Predecessors.WaitAsync(Timeout.InfiniteTimeSpan, TimeProvider.System, token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            lock gate { entry.Running = true }
            return await initialize.Invoke().ConfigureAwait(false)
        } finally {
            // Cancellation returns to the caller immediately but leaves this link in the chain.
            SdkClientConnection.Observe(ReleaseAsync(entry))
        }
    }

    private async func ReleaseAsync(entry Entry) Task {
        await entry.Predecessors.ConfigureAwait(false)
        lock gate {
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
        let dependencies = List[Entry]()
        lock gate {
            for entry in pending {
                if entry.Running && Overlaps(entry.Id, id) { dependencies.Add(entry) }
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

    internal sealed class Entry(Id string, Predecessors Task) {
        internal let Completion TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Running bool
    }

    internal sealed class CallbackContext(local AsyncLocal[CallbackContext?], dependencies IReadOnlyList[Entry]) : IDisposable {
        private var ended int32

        internal func Enter() IDisposable {
            let previous = local.Value
            local.Value = this
            return RestoreContext(local, previous)
        }

        internal func Blocks(id string) bool {
            if Interlocked.CompareExchange(ref ended, 0, 0) != 0 { return false }
            for dependency in dependencies {
                if !dependency.Completion.Task.IsCompleted && Overlaps(dependency.Id, id) { return true }
            }
            return false
        }

        public func Dispose() { Volatile.Write(ref ended, 1) }

        private sealed class RestoreContext(local AsyncLocal[CallbackContext?], previous CallbackContext?) : IDisposable {
            public func Dispose() { local.Value = previous }
        }
    }
}
