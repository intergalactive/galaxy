package Galaxy.Base.Concurrency

import System
import System.Threading
import System.Threading.Tasks

public class IdentityToken[T] {
    public let Value T

    internal init(value T) {
        Value = value
    }
}

public class IdentitySlot[T] {
    private let gate object = Object()
    private var current IdentityToken[T]

    public init(value T) {
        current = IdentityToken[T](value)
    }

    public func Capture() IdentityToken[T] {
        lock gate {
            return current
        }
    }

    public func Replace(value T) IdentityToken[T] {
        if Monitor.IsEntered(gate) {
            throw InvalidOperationException("A commit cannot replace its own identity token.")
        }
        lock gate {
            current = IdentityToken[T](value)
            return current
        }
    }

    // The commit action is the atomic publication step, not a place to sample
    // injected clocks or run external work.
    public func TryCommit(expected IdentityToken[T], commit Action) bool {
        ArgumentNullException.ThrowIfNull(commit, "commit")
        lock gate {
            if !Object.ReferenceEquals(current, expected) {
                return false
            }
            commit()
            return true
        }
    }

    public func TryAcquireAsync[TResult](
        acquire Func[T, Task[TResult]],
        commit Action[TResult],
        discard Action[TResult]? = nil
    ) Task[bool] {
        ArgumentNullException.ThrowIfNull(acquire, "acquire")
        ArgumentNullException.ThrowIfNull(commit, "commit")
        if Monitor.IsEntered(gate) {
            throw InvalidOperationException("A commit cannot acquire from its own identity slot.")
        }
        return AcquireAsync(acquire, commit, discard)
    }

    private async func AcquireAsync[TResult](
        acquire Func[T, Task[TResult]],
        commit Action[TResult],
        discard Action[TResult]?
    ) Task[bool] {
        let token = Capture()
        let pending = acquire(token.Value)
        // A publication can settle this task inline; don't publish its outcome from under the lock.
        let settlement Task = pending
        await settlement.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing)
        if Monitor.IsEntered(gate) {
            await Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding)
            let _ = Capture()
        }
        let result = await pending.ConfigureAwait(false)
        if TryCommit(token, () -> commit(result)) {
            return true
        }
        discard?.Invoke(result)
        return false
    }
}
