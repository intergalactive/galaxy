package Galaxy.Runtime

import Galaxy.Runtime.Core
import System

public shared class RuntimeHost {
    public func CreateDefaultClock() TimeProvider -> RuntimeCore.CreateDefaultClock()
}
