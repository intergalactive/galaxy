package Galaxy.Runtime.Core

import System
import System.Collections.Generic

// All calls are serialized by the owning engine's SessionGate.
internal class WeakConnectionIndex {
    private class Entry {
        internal let Target WeakReference[ConnectionScope]
        internal var Reference SessionRouteReference?

        internal init(connection ConnectionScope, reference SessionRouteReference?) {
            Target = WeakReference[ConnectionScope](connection)
            Reference = reference
        }
    }

    private let entries Dictionary[uint32, Entry] = Dictionary[uint32, Entry]()
    private var collection int32 = GC.CollectionCount(0)

    internal func Add(connection ConnectionScope, reference SessionRouteReference? = nil) {
        let now = GC.CollectionCount(0)
        if now != collection {
            collection = now
            PruneCollected()
        }
        entries[connection.ConnectionId] = Entry(connection, reference)
    }

    internal func SetReference(connection ConnectionScope, reference SessionRouteReference?) {
        let entry = entries[connection.ConnectionId]
        entry.Reference?.Dispose()
        entry.Reference = reference
    }

    internal func ReleaseReference(connection ConnectionScope) bool {
        if !entries.TryGetValue(connection.ConnectionId, out let entry) || entry.Reference == nil { return false }
        entry.Reference!!.Dispose()
        entry.Reference = nil
        return true
    }

    internal func Remove(connection ConnectionScope) {
        if entries.TryGetValue(connection.ConnectionId, out let entry) &&
           entry.Target.TryGetTarget(out let current) && Object.ReferenceEquals(current, connection) {
            RemoveEntry(connection.ConnectionId, entry)
        }
    }

    private func RemoveEntry(id uint32, entry Entry) {
        let _ = entries.Remove(id)
        entry.Reference?.Dispose()
    }

    internal func PruneCollected() {
        for entry in entries {
            if !entry.Value.Target.TryGetTarget(out _) { RemoveEntry(entry.Key, entry.Value) }
        }
    }

    internal func Snapshot() List[ConnectionScope] {
        let result = List[ConnectionScope]()
        for entry in entries {
            if entry.Value.Target.TryGetTarget(out let connection) {
                result.Add(connection)
            } else {
                RemoveEntry(entry.Key, entry.Value)
            }
        }
        return result
    }
}
