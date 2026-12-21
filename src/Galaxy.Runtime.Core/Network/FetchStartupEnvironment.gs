package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Collections.Generic

internal sealed class FetchStartupEnvironment(environment EnvironmentSnapshot?) {
    internal let Warnings HashSet[string] = HashSet[string](StringComparer.Ordinal)

    internal func Read(key string) string? {
        if let snapshot = environment {
            return if snapshot.TryGet(key, out let value) { value } else { nil }
        }
        let registry = EnvironmentKnobRegistry.Process
        if key == EnvironmentKnobRegistry.NativeHttpTimeoutName { return registry.ReadNativeHttpTimeout() }
        if key == EnvironmentKnobRegistry.LlmResponseMaxBytesName { return registry.ReadLlmResponseMaxBytes() }
        return registry.ReadFetchEnvironment(key)
    }

    internal func Warn(key string) { let _ = Warnings.Add(key) }
}
