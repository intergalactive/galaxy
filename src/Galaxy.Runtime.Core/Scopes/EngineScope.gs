package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Ids
import System
import System.Collections.Generic
import System.Linq
import System.Threading
import System.Threading.Tasks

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

internal class EngineScope : IDisposable, IAsyncDisposable {
    internal let Process ProcessScope
    internal let ServerId uint32
    internal let HostId uint32
    internal let LaunchConfiguration ILaunchConfiguration
    internal let Environment SetOnce[EnvironmentSnapshot] = SetOnce[EnvironmentSnapshot]()
    internal let State ScopeSlots = ScopeSlots()
    internal let SessionGate object = Object()
    private let sessions HashSet[SessionScope] = HashSet[SessionScope]()
    private var closed bool = false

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

    internal func OpenConnection() ConnectionScope {
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            return Process.OpenConnection(this)
        }
    }

    internal func OpenSession(caller CancellationToken) SessionScope {
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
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
            let _ = sessions.Remove(session)
        }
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
        await Task.WhenAll(BeginClose().Select(session -> session.DisposeAsync().AsTask())).ConfigureAwait(false)
    }
}
