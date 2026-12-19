package Galaxy.Base.Ids

import System
import System.Collections.Generic

public class ConnectionIdCounter {
    public const DirectCall uint32 = 0U
    public const Failure uint32 = DirectCall

    private let gate object = Object()
    private var last uint32

    public init(lastIssued uint32 = 0U) {
        last = lastIssued
    }

    public func Next() uint32 {
        lock gate {
            last = if last == uint32.MaxValue { 1U } else { last + 1U }
            return last
        }
    }
}

// An identifier is still occupied after wrap until its owner explicitly releases it.
public class IdTable[T] {
    private let gate object = Object()
    private let entries Dictionary[uint32, T] = Dictionary[uint32, T]()
    private let counter ConnectionIdCounter

    public init(lastIssued uint32 = 0U) {
        counter = ConnectionIdCounter(lastIssued)
    }

    public func Allocate(value T) uint32 {
        lock gate {
            var id = counter.Next()
            while !entries.TryAdd(id, value) {
                id = counter.Next()
            }
            return id
        }
    }

    public func TryRegister(id uint32, value T) bool {
        lock gate {
            return id != 0U && entries.TryAdd(id, value)
        }
    }

    public func TryGet(id uint32, out value T) bool {
        lock gate {
            return entries.TryGetValue(id, out value)
        }
    }

    public func Release(id uint32) bool {
        lock gate {
            return entries.Remove(id)
        }
    }
}
