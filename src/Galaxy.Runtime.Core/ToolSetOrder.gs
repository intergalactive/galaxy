package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Threading.Tasks

// Reserve at frame admission, not when the asynchronous handler happens to start.
internal sealed class ToolSetOrder {
    private let gate object = Object()
    private let queues Dictionary[string, Queue[Slot]] = Dictionary[string, Queue[Slot]](StringComparer.Ordinal)

    internal func Reserve(id string) Slot {
        lock gate {
            let slot = Slot(this, id)
            let queue = if queues.TryGetValue(id, out let existing) { existing } else {
                let created = Queue[Slot]()
                queues.Add(id, created)
                slot.Admitted.SetResult()
                created
            }
            queue.Enqueue(slot)
            return slot
        }
    }

    internal sealed class Slot(owner ToolSetOrder, id string) : IDisposable {
        internal let Admitted TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var finished bool

        internal async func InvokeAsync[T](invoke Func[Task[T]]) Task[T] {
            try {
                await Admitted.Task.ConfigureAwait(false)
                return await invoke().ConfigureAwait(false)
            } finally { Dispose() }
        }

        public func Dispose() {
            lock owner.gate {
                if finished { return }
                finished = true
                let queue = owner.queues[id]
                if queue.Peek() != this { return }
                while queue.TryPeek(out let head) && head.finished { let _ = queue.Dequeue() }
                if queue.TryPeek(out let next) { next.Admitted.SetResult() }
                else { let _ = owner.queues.Remove(id) }
            }
        }
    }
}
