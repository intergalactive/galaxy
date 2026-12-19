package Galaxy.Base.Processes

import System.Collections.Generic

internal class ContainmentLaunch {
    internal func EnvironmentForSpawn() IReadOnlyDictionary[string, string?] -> Dictionary[string, string?]()
}

public shared class ContainmentEnvironmentProbe {
    public func ReadAmbientFlag() string? -> ContainmentLaunch().EnvironmentForSpawn()["TOOL_SEARCH"]
}
