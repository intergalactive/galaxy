package Galaxy.Runtime.Tools

import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

// This belongs to the filesystem driver: use the same canonical targets as the write,
// including patch move destinations and paths in non-primary workspace members.
public interface IToolMutationPaths {
    func CanonicalWritePaths(request ToolDispatchRequest) IReadOnlyList[string];
}

internal class ToolPhaseLocks(comparer StringComparer) {
    private let gate object = Object()
    private let held HashSet[string] = HashSet[string](comparer)
    private let waiting List[Lease] = List[Lease]()

    internal class Lease(owner ToolPhaseLocks, Keys SortedSet[string]) : IDisposable {
        internal let Ready TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Acquired bool = false
        public func Dispose() { owner.Release(this) }
    }

    internal func TryAcquire(key string) Lease? {
        lock gate {
            if !held.Add(key) { return nil }
            return Lease(this, SortedSet[string]([]string{key}, comparer)) { Acquired = true }
        }
    }

    internal async func AcquireAsync(keys IReadOnlyList[string], token CancellationToken) Task[Lease] {
        token.ThrowIfCancellationRequested()
        let lease = Lease(this, SortedSet[string](keys, comparer))
        lock gate {
            waiting.Add(lease)
            Grant()
        }
        try {
            let _ = await lease.Ready.Task.WaitAsync(token).ConfigureAwait(false)
            token.ThrowIfCancellationRequested()
            return lease
        } catch {
            lease.Dispose()
            rethrow
        }
    }

    private func Release(lease Lease) {
        lock gate {
            if lease.Acquired {
                lease.Acquired = false
                held.ExceptWith(lease.Keys)
            } else { let _ = waiting.Remove(lease) }
            Grant()
        }
    }

    private func Grant() {
        let blocked = HashSet[string](comparer)
        var index = 0
        while index < waiting.Count {
            let lease = waiting[index]
            if held.Overlaps(lease.Keys) || blocked.Overlaps(lease.Keys) {
                // Reserve queue position on every key, even while another key is held.
                blocked.UnionWith(lease.Keys)
                index++
            } else {
                waiting.RemoveAt(index)
                held.UnionWith(lease.Keys)
                lease.Acquired = true
                lease.Ready.SetResult(true)
            }
        }
    }
}
