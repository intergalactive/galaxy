package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Ids
import System
import System.Collections.Generic

internal interface ILaunchConfiguration {
    prop DataDirectory string { get; }
}

internal class EnvironmentSnapshot {
    private let entries Dictionary[string, string]

    internal init(values IReadOnlyDictionary[string, string]) {
        let comparer = if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal }
        entries = Dictionary[string, string](values, comparer)
    }

    internal func TryGet(name string, out value string) bool -> entries.TryGetValue(name, out value)
}

internal class EngineScope : IDisposable {
    internal let Process ProcessScope
    internal let ServerId uint32
    internal let HostId uint32
    internal let LaunchConfiguration ILaunchConfiguration
    internal let Environment SetOnce[EnvironmentSnapshot] = SetOnce[EnvironmentSnapshot]()
    internal let State ScopeSlots = ScopeSlots()

    // Called under the process gate; neither id is observable until both are ready.
    internal init(process ProcessScope, launch ILaunchConfiguration, servers IdTable[EngineScope], hosts IdTable[EngineScope]) {
        Process = process
        LaunchConfiguration = launch
        HostId = hosts.Allocate(this)
        try {
            ServerId = servers.Allocate(this)
        } catch (Exception) {
            let _ = hosts.Release(HostId)
            rethrow
        }
    }

    internal func OpenConnection() ConnectionScope -> Process.OpenConnection(this)

    public func Dispose() -> Process.CloseEngine(this)
}
