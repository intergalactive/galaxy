package Galaxy.Base.Concurrency

import System
import System.Threading

// P7 first-writer-wins / set-once atomic cell.
// Supports value types, reference types, and nullable types (including nil / default as a valid first value).
public class SetOnce[T] {
    private class Cell {
        internal let Value T

        internal init(value T) {
            Value = value
        }
    }

    private var slot Cell? = nil

    public prop HasValue bool -> Volatile.Read(in slot) != nil

    public prop Value T {
        get {
            if let current = Volatile.Read(in slot) {
                return current.Value
            }
            throw InvalidOperationException("SetOnce value has not been set.")
        }
    }

    public func TrySet(value T) bool {
        if Volatile.Read(in slot) != nil {
            return false
        }
        return Interlocked.CompareExchange[Cell?](ref slot, Cell(value), nil) == nil
    }

    public func TrySet(value T, out existing T) bool {
        if let current = Volatile.Read(in slot) {
            existing = current.Value
            return false
        }
        let candidate = Cell(value)
        let prior = Interlocked.CompareExchange[Cell?](ref slot, candidate, nil)
        if prior == nil {
            existing = value
            return true
        }
        existing = prior.Value
        return false
    }

    public func SetOrThrow(value T) {
        if !TrySet(value) {
            throw InvalidOperationException("SetOnce value has already been set.")
        }
    }

    public func SetOrThrow(value T, message string) {
        ArgumentNullException.ThrowIfNull(message, "message")
        if !TrySet(value) {
            throw InvalidOperationException(message)
        }
    }

    public func GetOrSet(value T) T {
        if let current = Volatile.Read(in slot) {
            return current.Value
        }
        let candidate = Cell(value)
        if let prior = Interlocked.CompareExchange[Cell?](ref slot, candidate, nil) {
            return prior.Value
        }
        return value
    }

    public func TryGet(out value T) bool {
        if let current = Volatile.Read(in slot) {
            value = current.Value
            return true
        }
        value = default(T)
        return false
    }
}
