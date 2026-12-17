package Galaxy.Runtime

import Galaxy.Runtime.Core
import System

public shared class RuntimeHost {
    public func CreateDefaultClock() TimeProvider -> RuntimeCore.CreateDefaultClock()

    public func CreateProtocolEngine() ProtocolEngine {
        let seams = FeatureRegistrationCatalog.CreateRegistry()
        let handlers = NativeHandlerRegistry()
        for registrar in seams.NativeHandlerRegistrars.Lookup() {
            registrar.RegisterNativeHandlers(handlers)
        }
        return ProtocolEngine(handlers)
    }
}
