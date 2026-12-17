package Galaxy.Base.Concurrency

import Galaxy.Base.Protocol
import System
import System.Collections.Generic

public class EventDedupHistory {
    public const DefaultCapacity int32 = Limits.DeliveredEventDedupHistorySize

    private let gate object = Object()
    private let capacity int32
    private let seen HashSet[(RegistryKey, string)] = HashSet[(RegistryKey, string)]()
    private let order Queue[(RegistryKey, string)] = Queue[(RegistryKey, string)]()

    public init(capacity int32 = DefaultCapacity) {
        if capacity < 1 {
            throw ArgumentOutOfRangeException("capacity")
        }
        this.capacity = capacity
    }

    public func TryRecord(session RegistryKey, eventId string) bool {
        ArgumentNullException.ThrowIfNull(session, "session")
        ArgumentNullException.ThrowIfNull(eventId, "eventId")
        let key = (session, eventId)
        lock gate {
            if !seen.Add(key) {
                return false
            }
            if order.Count == capacity {
                let _ = seen.Remove(order.Dequeue())
            }
            order.Enqueue(key)
            return true
        }
    }
}
