package Galaxy.Runtime

import Galaxy.Runtime.Core
import System

public shared class RuntimeHost {
    public let Process ProcessScope = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())

    public func CreateDefaultClock() TimeProvider -> RuntimeCore.CreateDefaultClock()
}
