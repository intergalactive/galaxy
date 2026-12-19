package Galaxy.Runtime.Core

import Galaxy.Base.Time
import Galaxy.Runtime.Core.Hosting
import System

public shared class RuntimeCore {
    public func CreateDefaultClock() TimeProvider -> TimeProvider.System
    public func CreateStandaloneHostProtocolEngine() IHostProtocolEngine -> StandaloneSessionHost()
}
