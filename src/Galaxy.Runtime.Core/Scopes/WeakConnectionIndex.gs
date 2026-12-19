package Galaxy.Runtime.Core

import System
import System.Collections.Generic

// All calls are serialized by the owning engine's SessionGate.
internal class WeakConnectionIndex {
    private let entries Dictionary[uint32, WeakReference[ConnectionScope]] =
        Dictionary[uint32, WeakReference[ConnectionScope]]()
    private var collection int32 = GC.CollectionCount(0)

    internal func Add(connection ConnectionScope) {
        let now = GC.CollectionCount(0)
        if now != collection {
            collection = now
            for entry in entries {
                if !entry.Value.TryGetTarget(out _) { let _ = entries.Remove(entry.Key) }
            }
        }
        entries[connection.ConnectionId] = WeakReference[ConnectionScope](connection)
    }

    internal func Remove(connection ConnectionScope) {
        if entries.TryGetValue(connection.ConnectionId, out let weak) &&
           weak.TryGetTarget(out let current) && Object.ReferenceEquals(current, connection) {
            let _ = entries.Remove(connection.ConnectionId)
        }
    }

    internal func Snapshot() List[ConnectionScope] {
        let result = List[ConnectionScope]()
        for entry in entries {
            if entry.Value.TryGetTarget(out let connection) {
                result.Add(connection)
            } else {
                let _ = entries.Remove(entry.Key)
            }
        }
        return result
    }
}
