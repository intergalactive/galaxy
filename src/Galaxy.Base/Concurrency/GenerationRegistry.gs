package Galaxy.Base.Concurrency

import System
import System.Collections.Generic
import System.Threading

public data class RegistryKey(Id string, Generation uint64) {
    shared {
        public func Issue(id string) RegistryKey -> RegistryKey(id, RegistryGenerations.Next())
    }
}

// Not a static field on GenerationRegistry[T]: every payload type shares one sequence.
internal shared class RegistryGenerations {
    private let gate object = Object()
    private var last uint64 = 0UL

    internal func Next() uint64 {
        lock gate {
            if last == uint64.MaxValue {
                throw OverflowException("Registry generation space exhausted.")
            }
            last += 1UL
            return last
        }
    }
}

public class GenerationRegistry[T] {
    private let gate object = Object()
    private let entries Dictionary[string, (RegistryKey, T)] = Dictionary[string, (RegistryKey, T)](StringComparer.Ordinal)

    // A new registration, even under a live id, always supersedes the old generation.
    public func Register(id string, value T) RegistryKey {
        ArgumentNullException.ThrowIfNull(id, "id")
        RejectReentrantWrite()
        lock gate {
            let key = RegistryKey.Issue(id)
            entries[id] = (key, value)
            return key
        }
    }

    public func Capture(id string) RegistryKey? {
        lock gate {
            if entries.TryGetValue(id, out let entry) {
                return entry.Item1
            }
            return nil
        }
    }

    // The short, synchronous publication step runs under the fence. Do not
    // read injected clocks or run external work from the commit action.
    public func TryCommit(expected RegistryKey, commit Action[T]) bool {
        ArgumentNullException.ThrowIfNull(commit, "commit")
        lock gate {
            if !TryMatch(expected, out let entry) {
                return false
            }
            commit(entry.Item2)
            return true
        }
    }

    public func TryUpdate(expected RegistryKey, value T) bool {
        RejectReentrantWrite()
        lock gate {
            if !TryMatch(expected, out let entry) {
                return false
            }
            entries[expected.Id] = (entry.Item1, value)
            return true
        }
    }

    public func TryRemove(expected RegistryKey) bool {
        RejectReentrantWrite()
        lock gate {
            return TryMatch(expected, out _) && entries.Remove(expected.Id)
        }
    }

    private func TryMatch(expected RegistryKey, out entry (RegistryKey, T)) bool {
        ArgumentNullException.ThrowIfNull(expected, "expected")
        return entries.TryGetValue(expected.Id, out entry) && entry.Item1.Generation == expected.Generation
    }

    private func RejectReentrantWrite() {
        if Monitor.IsEntered(gate) {
            throw InvalidOperationException("A registry commit cannot change its own registration.")
        }
    }
}
