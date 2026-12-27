package Galaxy.Runtime

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Runtime.Core
import Galaxy.Runtime.Replay
import System

public shared class RuntimeHost {
    public let Process ProcessScope = ProcessScope(FeatureRegistrationCatalog.CreateRegistry(), ReplayComponent(OpenModelReplay))

    internal func OpenModelReplay(launch LaunchConfiguration, filter RedactionFilter) IModelReplay? ->
        ModelReplayRecording.Open(launch, filter)

    public func CreateDefaultClock() TimeProvider -> RuntimeCore.CreateDefaultClock()

    public func HostStartWithOptions(argvJson ReadOnlyMemory[uint8]?, envJson ReadOnlyMemory[uint8]?, options uint32) uint32 ->
        RuntimeCore.HostStartWithOptions(Process, argvJson, envJson, options, RuntimeModule.Path)
}
