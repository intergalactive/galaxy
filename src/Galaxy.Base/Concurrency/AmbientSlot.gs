package Galaxy.Base.Concurrency

import System
import System.Threading

// The frame is immutable. Disposing in one ExecutionContext cannot mark an
// inherited frame disposed in another context, even when the guard is shared.
public class AmbientSlot[T] {
    private let current AsyncLocal[Frame?] = AsyncLocal[Frame?]()

    private class Frame : IDisposable {
        private let slot AsyncLocal[Frame?]
        private let previous Frame?
        internal let Value T

        internal init(slot AsyncLocal[Frame?], value T) {
            this.slot = slot
            previous = slot.Value
            Value = value
        }

        public func Dispose() {
            if Object.ReferenceEquals(slot.Value, this) {
                slot.Value = previous
                return
            }
            var frame = slot.Value
            while frame != nil {
                if Object.ReferenceEquals(frame, this) {
                    throw InvalidOperationException("Ambient scopes must be disposed in reverse order.")
                }
                frame = frame.previous
            }
        }
    }

    public prop Current T {
        get {
            if let frame = current.Value {
                return frame.Value
            }
            return default(T)
        }
    }

    public func Push(value T) IDisposable {
        let frame = Frame(current, value)
        current.Value = frame
        return frame
    }
}
