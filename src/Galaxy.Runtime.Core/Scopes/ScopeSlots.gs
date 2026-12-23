package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import System
import System.Collections.Generic

// A key carries its payload type, not its value. Reusing a key across owners
// selects independent cells, even for two keys of the same payload type.
internal class ScopeKey[T](name string = "Session service") {
    internal let Name string = name
}

internal class ScopeSlots {
    private let cells Dictionary[object, object] = Dictionary[object, object]()

    internal func Get[T](key ScopeKey[T]) SetOnce[T] {
        ArgumentNullException.ThrowIfNull(key)
        lock cells {
            if cells.TryGetValue(key, out let existing) && existing is SetOnce[T] cell {
                return cell
            }
            let created = SetOnce[T]()
            cells.Add(key, created)
            return created
        }
    }

    internal func Lookup[T](key ScopeKey[T]) SeamLookupResult[T] {
        ArgumentNullException.ThrowIfNull(key)
        lock cells {
            if cells.TryGetValue(key, out let existing) && existing is SetOnce[T] cell && cell.TryGet(out let value) {
                return SeamLookupResult[T](key.Name, Binding[T](value))
            }
            return SeamLookupResult[T](key.Name, nil)
        }
    }
}
