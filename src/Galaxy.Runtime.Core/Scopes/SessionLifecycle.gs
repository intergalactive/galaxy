package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

internal class SessionLifecycleLocks(clock TimeProvider) {
    internal let Lifecycle RecursiveReadWriteLock = RecursiveReadWriteLock("session-lifecycle", clock, Timeout.InfiniteTimeSpan)
    internal let Dispatch RecursiveReadWriteLock = RecursiveReadWriteLock("session-dispatch", clock, Timeout.InfiniteTimeSpan)
    internal let Close RecursiveReadWriteLock = RecursiveReadWriteLock("session-close", clock, Timeout.InfiniteTimeSpan)
    internal let Keys List[string] = List[string]()
    internal var Pins int32
}

internal class SessionLifecyclePin(table SessionLifecycleTable, locks SessionLifecycleLocks) : IDisposable {
    private var owner SessionLifecycleTable? = table
    internal let Locks SessionLifecycleLocks = locks

    public func Dispose() { Interlocked.Exchange(ref owner, nil)?.Release(Locks) }
}

internal class SessionLifecycleTable(clock TimeProvider) {
    private let gate object = Object()
    private let keys Dictionary[string, SessionLifecycleLocks] = Dictionary[string, SessionLifecycleLocks](StringComparer.Ordinal)

    internal func PinSession(id string) SessionLifecyclePin -> Pin("session:" + id)

    private func Pin(key string) SessionLifecyclePin {
        lock gate {
            if !keys.TryGetValue(key, out var locks) {
                locks = SessionLifecycleLocks(clock)
                keys.Add(key, locks)
                locks.Keys.Add(key)
            }
            locks.Pins++
            return SessionLifecyclePin(this, locks)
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

    internal func Release(locks SessionLifecycleLocks) {
        lock gate {
            locks.Pins--
            if locks.Pins == 0 {
                for key in locks.Keys { let _ = keys.Remove(key) }
            }
        }
    }

    internal func RunCreateAsync[T](requestKey string, action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] ->
        RunAsync("create:" + requestKey, false, false, action, token)

    internal func RunSessionAsync[T](id string, resume bool, close bool,
                                    action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] ->
        RunAsync("session:" + id, resume, close, action, token)

    private async func RunAsync[T](key string, resume bool, close bool,
                                   action Func[SessionLifecycleOperation, Task[T]], token CancellationToken) Task[T] {
        using let owner = LockOwnerScope.Enter()
        using let pin = Pin(key)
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

// Only an authorized holder of this operation may bypass the outer lifecycle acquisition.
internal class SessionLifecycleOperation(table SessionLifecycleTable, locks SessionLifecycleLocks, exclusive bool) {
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
