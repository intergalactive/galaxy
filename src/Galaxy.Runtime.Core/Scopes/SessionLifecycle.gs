package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SessionLifecycleLocks(clock TimeProvider) {
    internal let Lifecycle RecursiveReadWriteLock = RecursiveReadWriteLock("session-lifecycle", clock, Timeout.InfiniteTimeSpan)
    internal let Dispatch RecursiveReadWriteLock = RecursiveReadWriteLock("session-dispatch", clock, Timeout.InfiniteTimeSpan)
    internal let Close RecursiveReadWriteLock = RecursiveReadWriteLock("session-close", clock, Timeout.InfiniteTimeSpan)
    internal let Keys List[string] = List[string]()
    internal var Pins int32
    internal var RequestPins int32
}

internal class SessionLifecyclePin(table SessionLifecycleTable, locks SessionLifecycleLocks, requestKey string? = nil) : IDisposable {
    private var owner SessionLifecycleTable? = table
    internal let Locks SessionLifecycleLocks = locks

    public func Dispose() { Interlocked.Exchange(ref owner, nil)?.Release(Locks, requestKey) }
}

internal data class SessionConstructionAttempt(Value JsonElement, Canonical SessionLifecyclePin? = nil,
    Failure ExceptionDispatchInfo? = nil, Rollback Func[Task]? = nil)

internal class SessionLifecycleTable(clock TimeProvider) {
    private let gate object = Object()
    private let keys Dictionary[string, SessionLifecycleLocks] = Dictionary[string, SessionLifecycleLocks](StringComparer.Ordinal)

    internal func PinSession(id string) SessionLifecyclePin -> Pin("session:" + id)

    private func Pin(key string, request bool = false) SessionLifecyclePin {
        lock gate {
            if !keys.TryGetValue(key, out var locks) {
                locks = SessionLifecycleLocks(clock)
                keys.Add(key, locks)
                if !request { locks.Keys.Add(key) }
            }
            if request { locks.RequestPins++ }
            locks.Pins++
            return SessionLifecyclePin(this, locks, if request { key } else { nil })
        }
    }

    internal func Alias(locks SessionLifecycleLocks, id string) {
        if !SessionId.IsValid(id) { throw ArgumentException("Invalid session id.", "id") }
        let key = "session:" + id
        lock gate {
            if keys.TryGetValue(key, out let current) {
                if current != locks { throw InvalidOperationException("The session id already has a lifecycle operation.") }
                return
            }

            keys.Add(key, locks)
            locks.Keys.Add(key)
        }
    }

    private func AliasOrPin(locks SessionLifecycleLocks, id string) SessionLifecyclePin? {
        lock gate {
            if keys.TryGetValue("session:" + id, out let current) && current != locks {
                current.Pins++
                return SessionLifecyclePin(this, current)
            }
            Alias(locks, id)
            return nil
        }
    }

    internal async func RunConstructionAsync(id string, requestKey string?,
        construct Func[SessionConstructionOperation, JsonElement], token CancellationToken) Task[JsonElement] {
        let pending = if requestKey == nil { ConstructCanonicalAsync(id, construct, token) } else {
            RunCreateAsync[SessionConstructionAttempt](requestKey, operation -> {
                let result = AttemptConstruction(id, operation.Locks, true, construct)
                return Task.FromResult(result)
            }, token)
        }
        let first = await pending.ConfigureAwait(false)
        let completed = await ReuseCanonicalAsync(first, id, construct, token).ConfigureAwait(false)
        let rollback = completed.Rollback
        if rollback != nil {
            let cleanup = await RestoreAsync(rollback).ConfigureAwait(false)
            if cleanup != nil {
                throw AggregateException("Session construction and rollback failed.", completed.Failure!!.SourceException, cleanup)
            }
        }
        completed.Failure?.Throw()
        return completed.Value
    }

    private func ConstructCanonicalAsync(id string, construct Func[SessionConstructionOperation, JsonElement],
                                         token CancellationToken) Task[SessionConstructionAttempt] {
        return RunSessionAsync[SessionConstructionAttempt](id, false, false, operation -> {
            let result = AttemptConstruction(id, operation.Locks, false, construct)
            return Task.FromResult(result)
        }, token)
    }

    private async func ReuseCanonicalAsync(attempt SessionConstructionAttempt, id string,
        construct Func[SessionConstructionOperation, JsonElement], token CancellationToken) Task[SessionConstructionAttempt] {
        // The first pass pins an existing canonical writer before releasing the request writer.
        using let existing = attempt.Canonical
        if existing == nil { return attempt }
        let pending = ConstructCanonicalAsync(id, construct, token)
        return await pending.ConfigureAwait(false)
    }

    private func AttemptConstruction(id string, locks SessionLifecycleLocks, aliasRequest bool,
        construct Func[SessionConstructionOperation, JsonElement]) SessionConstructionAttempt {
        if aliasRequest {
            if let existing = AliasOrPin(locks, id) {
                return SessionConstructionAttempt(default(JsonElement), Canonical: existing)
            }
        }
        let operation = SessionConstructionOperation(locks)
        try {
            let value = construct(operation)
            operation.Commit()
            return SessionConstructionAttempt(value)
        } catch (error Exception) {
            return SessionConstructionAttempt(default(JsonElement), Failure: ExceptionDispatchInfo.Capture(error),
                Rollback: operation.ClaimRollback())
        } finally {
            operation.ReleasePreparation()
        }
    }

    private async func RestoreAsync(rollback Func[Task]) Task[Exception?] {
        try {
            let pending = rollback()
            await pending.ConfigureAwait(false)
            return nil
        } catch (error Exception) {
            return error
        }
    }

    internal func Release(locks SessionLifecycleLocks, requestKey string?) {
        lock gate {
            if requestKey != nil {
                locks.RequestPins--
                if locks.RequestPins == 0 { let _ = keys.Remove(requestKey) }
            }
            locks.Pins--
            if locks.Pins == 0 {
                for key in locks.Keys { let _ = keys.Remove(key) }
            }
        }
    }

    internal func RunCreateAsync[T](requestKey string, action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] ->
        RunAsync("create:" + requestKey, false, false, action, token, request: true)

    internal func RunSessionAsync[T](id string, resume bool, close bool,
                                    action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] ->
        RunAsync("session:" + id, resume, close, action, token)

    private async func RunAsync[T](key string, resume bool, close bool,
                                   action Func[SessionLifecycleOperation, Task[T]], token CancellationToken,
                                   request bool = false) Task[T] {
        using let owner = LockOwnerScope.Enter()
        using let pin = Pin(key, request)
        let pending = UnderLifecycleAsync(pin.Locks, resume, close, action, token)
        return await pending.ConfigureAwait(false)
    }

    private func UnderLifecycleAsync[T](locks SessionLifecycleLocks, resume bool, close bool,
                                        action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] ->
        WithWriteAsync(locks.Lifecycle, "lifecycle", token, () -> {
            if close {
                return WithWriteAsync(locks.Close, "close", token, () -> RunOperationAsync(locks, resume, false, action, token))
            }
            return RunOperationAsync(locks, resume, false, action, token)
        })

    internal func RunOperationAsync[T](locks SessionLifecycleLocks, resume bool, alreadyExclusive bool,
                                       action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] {
        token.ThrowIfCancellationRequested()
        if resume && !alreadyExclusive {
            return WithWriteAsync(locks.Dispatch, "resume", token, () -> RunCountedAsync(locks, true, action))
        }
        return RunCountedAsync(locks, alreadyExclusive, action)
    }

    private async func WithWriteAsync[T](rw RecursiveReadWriteLock, name string, token CancellationToken,
                                         invoke Func[Task[T]]) Task[T] {
        let held = await rw.AcquireWriteAsync(name, token).ConfigureAwait(false)
        try {
            let pending = invoke()
            return await pending.ConfigureAwait(false)
        } finally {
            held.Dispose()
        }
    }

    private async func RunCountedAsync[T](locks SessionLifecycleLocks, exclusive bool,
                                         action Func[SessionLifecycleOperation, Task[T]]) Task[T] {
        let operation = SessionLifecycleOperation(this, locks, exclusive)
        try {
            let pending = action(operation)
            return await pending.ConfigureAwait(false)
        } finally {
            await operation.FinishAsync().ConfigureAwait(false)
        }
    }
}

internal sealed class SessionConstructionOperation(locks SessionLifecycleLocks) {
    private var staged SessionScope?
    private var activate Action?
    private var preparation AdmissionLease?
    private var rollback Func[Task]?

    internal func Stage(session SessionScope, publish Action) {
        staged = session
        activate = publish
    }

    internal func HoldPreparation(lease AdmissionLease) { preparation = lease }
    internal func ReleasePreparation() { preparation?.Dispose() }
    internal func Commit() { activate?.Invoke() }
    internal func ClaimRollback() Func[Task]? {
        rollback ??= staged?.ClaimConstructionRollback()
        return rollback
    }

    internal func RequireWriter(expected SessionLifecycleLocks) {
        if expected != locks || !locks.Lifecycle.IsWriteLockHeldByCurrentFlow {
            throw InvalidOperationException("The construction operation does not own this session's lifecycle writer.")
        }
        if staged != nil { throw InvalidOperationException("The construction operation already owns a session.") }
    }
}

// Only an authorized holder of this operation may bypass the outer lifecycle acquisition.
internal class SessionLifecycleOperation(table SessionLifecycleTable, locks SessionLifecycleLocks, exclusive bool) {
    internal let Locks SessionLifecycleLocks = locks
    private let gate object = Object()
    private let drained TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var children int32
    private var finishing bool

    internal func Alias(id string) {
        lock gate {
            if finishing { throw ObjectDisposedException("SessionLifecycleOperation") }
            table.Alias(locks, id)
        }
    }

    internal async func ResumeNestedAsync[T](action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] {
        lock gate {
            if finishing { throw ObjectDisposedException("SessionLifecycleOperation") }
            children++
        }
        try {
            let pending = StartIndependentResumeAsync(action, token)
            return await pending.ConfigureAwait(false)
        } finally {
            lock gate {
                children--
                if finishing && children == 0 { drained.SetResult() }
            }
        }
    }

    private func StartIndependentResumeAsync[T](action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] {
        using let independent = LockOwnerScope.ResetForIndependentWork()
        return OwnNestedResumeAsync(action, token)
    }

    private async func OwnNestedResumeAsync[T](action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] {
        using let owner = LockOwnerScope.Enter()
        let pending = table.RunOperationAsync(locks, true, exclusive, action, token)
        return await pending.ConfigureAwait(false)
    }

    internal func FinishAsync() Task {
        lock gate {
            finishing = true
            if children == 0 { drained.SetResult() }
            return drained.Task
        }
    }
}
