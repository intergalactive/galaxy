package Galaxy.Runtime

import Galaxy.Runtime.Core
import System

public shared class RuntimeHost {
    public let Process ProcessScope = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())

    public func CreateDefaultClock() TimeProvider -> RuntimeCore.CreateDefaultClock()

    public func HostStartWithOptions(argvJson ReadOnlyMemory[uint8]?, envJson ReadOnlyMemory[uint8]?, options uint32) uint32 ->
        RuntimeCore.HostStartWithOptions(Process, argvJson, envJson, options, RuntimeModule.Path)
}
