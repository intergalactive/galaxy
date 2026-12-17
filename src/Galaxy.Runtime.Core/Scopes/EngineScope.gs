package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.FeatureFlags
import Galaxy.Base.Ids
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

internal class EnvironmentSnapshot {
    private let entries Dictionary[string, string]

    internal init(values IReadOnlyDictionary[string, string]) {
        let comparer = if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal }
        entries = Dictionary[string, string](values, comparer)
    }

    internal func TryGet(name string, out value string) bool -> entries.TryGetValue(name, out value)
}

internal class EngineScope : IDisposable, IAsyncDisposable {
    internal let Process ProcessScope
    internal let ServerId uint32
    internal let HostId uint32
    internal let LaunchConfigurationSlot SetOnce[LaunchConfiguration] = SetOnce[LaunchConfiguration]()
    internal let ProviderGates SetOnce[RuntimeProviderGates] = SetOnce[RuntimeProviderGates]()
    internal let Environment SetOnce[EnvironmentSnapshot] = SetOnce[EnvironmentSnapshot]()
    internal let State ScopeSlots = ScopeSlots()
    internal let SessionGate object = Object()
    private let sessions HashSet[SessionScope] = HashSet[SessionScope]()
    private var closed bool = false

    internal prop LaunchConfiguration LaunchConfiguration -> LaunchConfigurationSlot.Value

    // Called under the process gate; neither id is observable until both are ready.
    internal init(process ProcessScope, launch LaunchConfiguration, servers IdTable[EngineScope], hosts IdTable[EngineScope]) {
        ArgumentNullException.ThrowIfNull(launch, "launch")
        Process = process
        SetLaunchConfiguration(launch)
        HostId = hosts.Allocate(this)
        try {
            ServerId = servers.Allocate(this)
        } catch (Exception) {
            let _ = hosts.Release(HostId)
            rethrow
        }
    }

    internal func SetLaunchConfiguration(config LaunchConfiguration) {
        ArgumentNullException.ThrowIfNull(config, "config")
        LaunchConfigurationSlot.SetOrThrow(config, "Launch configuration is immutable once set for an engine.")
    }

    internal func ResolveProviderGates(settings FeatureFlagSettingsInput?) RuntimeProviderGates {
        let gates = FeatureFlagResolver.ResolveProviderGates(settings)
        ProviderGates.SetOrThrow(gates, "Runtime provider gates are immutable once resolved for an engine.")
        return gates
    }

    // Atomically latches the default gates if unset so every session on the engine
    // observes one runtime-wide value and later reconfiguration always fails cleanly.
    internal func EffectiveProviderGates() RuntimeProviderGates {
        return ProviderGates.GetOrSet(RuntimeProviderGates.Default)
    }

    internal func OpenConnection() ConnectionScope -> Process.OpenConnection(this)

    internal func OpenSession(caller CancellationToken) SessionScope {
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            let _ = ProviderGates.GetOrSet(RuntimeProviderGates.Default)
            let session = SessionScope(this, caller)
            let _ = sessions.Add(session)
            return session
        }
    }

    // Admission and attachment publication share one short critical section.
    internal func RequireSessionLocked(session SessionScope) {
        if !Object.ReferenceEquals(session.Engine, this) {
            throw ArgumentException("Session belongs to another engine.", "session")
        }
        if closed || !sessions.Contains(session) || session.Tasks.IsShuttingDown {
            throw ObjectDisposedException("SessionScope")
        }
    }

    internal func RemoveSession(session SessionScope) {
        lock SessionGate {
            if !sessions.Remove(session) || closed {
                return
            }
        }
        Process.DetachSession(session)
    }

    private func BeginClose() List[SessionScope] {
        let closing = List[SessionScope]()
        lock SessionGate {
            closed = true
            closing.AddRange(sessions)
        }
        Process.CloseEngine(this)
        return closing
    }

    public func Dispose() {
        for session in BeginClose() {
            session.Dispose()
        }
    }

    public async func DisposeAsync() ValueTask {
        let drains = List[Task]()
        for session in BeginClose() {
            drains.Add(session.DisposeAsync().AsTask())
        }
        await Task.WhenAll(drains).ConfigureAwait(false)
    }
}
