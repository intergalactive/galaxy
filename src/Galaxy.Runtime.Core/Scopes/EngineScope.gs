package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Ids
import System
import System.Collections.Generic
import System.Linq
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
    private let launchConfiguration SetOnce[LaunchConfiguration] = SetOnce[LaunchConfiguration]()
    internal prop LaunchConfiguration LaunchConfiguration -> launchConfiguration.Value
    internal let ProviderGates ProviderGates
    internal let Environment SetOnce[EnvironmentSnapshot] = SetOnce[EnvironmentSnapshot]()
    internal let State ScopeSlots = ScopeSlots()
    internal let SessionGate object = Object()
    private let ownedWork OwnedTaskDomain = OwnedTaskDomain()
    private let sessions HashSet[SessionScope] = HashSet[SessionScope]()
    private let connectionDrains HashSet[Task] = HashSet[Task]()
    private let connectionClose TaskCompletionSource[[]Task] =
        TaskCompletionSource[[]Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private var closed bool = false

    // Called under the process gate; neither id is observable until both are ready.
    internal init(process ProcessScope, launch LaunchConfiguration, providerGates ProviderGates,
                  servers IdTable[EngineScope], hosts IdTable[EngineScope]) {
        Process = process
        SetLaunchConfiguration(launch)
        ProviderGates = providerGates
        HostId = hosts.Allocate(this)
        try {
            ServerId = servers.Allocate(this)
        } catch (Exception) {
            let _ = hosts.Release(HostId)
            rethrow
        }
    }

    internal func SetLaunchConfiguration(config LaunchConfiguration) {
        ArgumentNullException.ThrowIfNull(config)
        launchConfiguration.SetOrThrow(config)
    }

    internal func CreateOwnedTaskScope() OwnedTaskScope -> ownedWork.CreateScope()

    internal func OpenConnection() ConnectionScope {
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            return Process.OpenConnection(this)
        }
    }

    internal func OpenSession(caller CancellationToken, isExperimentalMode bool = false,
                              hostBase IReadOnlyDictionary[string, bool]? = nil,
                              settings IReadOnlyDictionary[string, bool]? = nil,
                              overrides IReadOnlyDictionary[string, bool]? = nil) SessionScope {
        let flags = FeatureFlagResolver.ResolveSession(ProviderGates, isExperimentalMode, hostBase, settings, overrides)
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            let session = SessionScope(this, flags, caller)
            let _ = sessions.Add(session)
            return session
        }
    }

    // Admission and attachment publication share one short critical section.
    internal func RequireSessionLocked(session SessionScope) {
        if !Object.ReferenceEquals(session.Engine, this) {
            throw ArgumentException("Session belongs to another engine.", "session")
        }
        if closed || !sessions.Contains(session) || session.IsClosing || session.Tasks.IsShuttingDown {
            throw ObjectDisposedException("SessionScope")
        }
    }

    internal func RemoveSession(session SessionScope) {
        lock SessionGate {
            let _ = sessions.Remove(session)
        }
    }

    internal func TrackConnectionDrainLocked(drain Task) {
        let _ = connectionDrains.Add(drain)
    }

    internal func RemoveConnectionDrain(drain Task) {
        lock SessionGate {
            let _ = connectionDrains.Remove(drain)
        }
    }

    private func SnapshotConnectionDrains() []Task {
        lock SessionGate {
            return connectionDrains.ToArray()
        }
    }

    private func BeginClose() List[SessionScope] {
        let closing = List[SessionScope]()
        var first bool
        lock SessionGate {
            first = !closed
            closed = true
            closing.AddRange(sessions)
        }
        if first {
            try {
                Process.CloseEngine(this)
                connectionClose.SetResult(SnapshotConnectionDrains())
            } catch (ex Exception) {
                connectionClose.SetException(ex)
                let _ = connectionClose.Task.Exception
                rethrow
            }
        }
        return closing
    }

    public func Dispose() {
        for session in BeginClose() {
            session.Dispose()
        }
    }

    public async func DisposeAsync() ValueTask {
        ownedWork.ThrowIfReentrantShutdown()
        let closing = BeginClose()
        for session in closing {
            session.Dispose()
        }
        let connections = await connectionClose.Task.ConfigureAwait(false)
        await Task.WhenAll(
            Task.WhenAll(connections),
            Task.WhenAll(closing.Select(session -> session.DisposeAsync().AsTask()))
        ).ConfigureAwait(false)
    }
}
