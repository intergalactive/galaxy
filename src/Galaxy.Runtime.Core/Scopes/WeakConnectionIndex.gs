package Galaxy.Runtime.Core

import System
import System.Collections.Generic

// All calls are serialized by the owning engine's SessionGate.
internal class WeakConnectionIndex {
    private class Entry {
        internal let Target WeakReference[ConnectionScope]
        internal var Reference SessionRouteReference? = nil

        internal init(connection ConnectionScope) {
            Target = WeakReference[ConnectionScope](connection)
        }
    }

    private let entries Dictionary[uint32, Entry] = Dictionary[uint32, Entry]()
    private var collection int32 = GC.CollectionCount(0)
    private var owners int32
    internal prop HasOwners bool -> owners != 0
    internal func IsLastOwner(target SessionAttachment, out hasProvisionalOwners bool) bool {
        PruneCollected()
        hasProvisionalOwners = false
        let id = target.Connection.ConnectionId
        if !entries.TryGetValue(id, out let owner) || owner.Reference == nil { return false }
        if owners == 1 { return true }
        for entry in entries {
            if entry.Key == id || entry.Value.Reference == nil ||
               !entry.Value.Target.TryGetTarget(out let peer) { continue }
            if !peer.IsProvisionalOwnerLocked(target.Session) {
                hasProvisionalOwners = false
                return false
            }
            hasProvisionalOwners = true
        }
        return !hasProvisionalOwners
    }
    // Keep the cause of ownerlessness even when a registry query prunes before connection cleanup.
    internal prop LastOwnerWasCollected bool { get; private set; }

    internal func Add(connection ConnectionScope, reference SessionRouteReference? = nil) {
        let now = GC.CollectionCount(0)
        if now != collection {
            collection = now
            PruneCollected()
        }
        let entry = Entry(connection)
        entries[connection.ConnectionId] = entry
        AddReference(entry, reference)
    }

    internal func SetReference(connection ConnectionScope, reference SessionRouteReference?) {
        let entry = entries[connection.ConnectionId]
        let _ = ReleaseEntryReference(entry)
        AddReference(entry, reference)
    }

    internal func ReleaseReference(connection ConnectionScope) bool {
        if !entries.TryGetValue(connection.ConnectionId, out let entry) || entry.Reference == nil { return false }
        // Account for dead peers before the intentional release can become the last owner.
        PruneCollected()
        GC.KeepAlive(connection)
        return ReleaseEntryReference(entry)
    }

    internal func Remove(connection ConnectionScope) {
        if entries.TryGetValue(connection.ConnectionId, out let entry) &&
           entry.Target.TryGetTarget(out let current) && Object.ReferenceEquals(current, connection) {
            RemoveEntry(connection.ConnectionId, entry)
        }
    }

    private func AddReference(entry Entry, reference SessionRouteReference?) {
        if reference == nil { return }
        entry.Reference = reference
        owners++
        LastOwnerWasCollected = false
    }

    private func ReleaseEntryReference(entry Entry) bool {
        if let reference = entry.Reference {
            entry.Reference = nil
            owners--
            reference.Dispose()
            return true
        }
        return false
    }

    private func RemoveEntry(id uint32, entry Entry, collected bool = false) {
        let _ = entries.Remove(id)
        if ReleaseEntryReference(entry) && collected && !HasOwners { LastOwnerWasCollected = true }
    }

    internal func PruneCollected() {
        for entry in entries {
            if !entry.Value.Target.TryGetTarget(out _) { RemoveEntry(entry.Key, entry.Value, collected: true) }
        }
    }

    internal func Snapshot() List[ConnectionScope] {
        let result = List[ConnectionScope]()
        for entry in entries {
            if entry.Value.Target.TryGetTarget(out let connection) {
                result.Add(connection)
            } else {
                RemoveEntry(entry.Key, entry.Value, collected: true)
            }
        }
        return result
    }
}
