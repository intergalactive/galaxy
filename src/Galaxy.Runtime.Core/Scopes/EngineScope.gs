package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Ids
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.Linq
import System.Text.Json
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
    internal let Clock TimeProvider
    internal let HostEvents EngineHostEvents
    internal let Router NativeRouter
    internal prop Features IReadOnlyList[string] -> Router.Features
    internal let Environment SetOnce[EnvironmentSnapshot] = SetOnce[EnvironmentSnapshot]()
    internal let State ScopeSlots = ScopeSlots()
    internal let SessionGate object = Object()
    private let ownedWork OwnedTaskDomain = OwnedTaskDomain()
    private let sessions Dictionary[string, SessionScope] = Dictionary[string, SessionScope](StringComparer.Ordinal)
    internal let Connections WeakConnectionIndex = WeakConnectionIndex()
    // Keep active writers discoverable through the weak routing index during shutdown.
    private let activeWriters HashSet[ConnectionScope] = HashSet[ConnectionScope]()
    private let connectionDrains HashSet[Task] = HashSet[Task]()
    private let connectionClose TaskCompletionSource[[]Task] =
        TaskCompletionSource[[]Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private var closed bool = false
    internal prop IsClosingLocked bool -> closed
    private var direct ConnectionScope? = nil

    // Called under the process gate; neither id is observable until both are ready.
    internal init(process ProcessScope, launch LaunchConfiguration, providerGates ProviderGates, router NativeRouter,
                  servers IdTable[EngineScope], hosts IdTable[EngineScope], clock TimeProvider, captureHostLogs bool) {
        Process = process
        SetLaunchConfiguration(launch)
        ProviderGates = providerGates
        Clock = clock
        Router = router
        HostId = hosts.Allocate(this)
        try {
            ServerId = servers.Allocate(this)
        } catch (Exception) {
            let _ = hosts.Release(HostId)
            rethrow
        }
        try {
            HostEvents = process.HostEvents.Attach(this, captureHostLogs)
        } catch (Exception) {
            let _ = servers.Release(ServerId)
            let _ = hosts.Release(HostId)
            rethrow
        }
    }

    internal func SetLaunchConfiguration(config LaunchConfiguration) {
        ArgumentNullException.ThrowIfNull(config)
        launchConfiguration.SetOrThrow(config)
    }

    internal func CreateOwnedTaskScope() OwnedTaskScope -> ownedWork.CreateScope()

    internal func OpenConnection(authenticated bool = false, extension bool = false) ConnectionScope {
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            let connection = Process.OpenConnection(this, authenticated, extension)
            Connections.Add(connection)
            return connection
        }
    }

    internal func OpenDirectConnection() ConnectionScope {
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            if let connection = direct {
                return connection
            }
            let connection = ConnectionScope(this, 0U, true, false)
            direct = connection
            return connection
        }
    }

    internal func SnapshotConnections() List[ConnectionScope] {
        lock SessionGate { return Connections.Snapshot() }
    }

    internal func TrackConnectionWriterLocked(connection ConnectionScope, writer OutboundFrameWriter) {
        let _ = activeWriters.Add(connection)
        writer.OnCompleted(() -> {
            lock SessionGate {
                let _ = activeWriters.Remove(connection)
            }
        })
    }

    internal func OpenSession(caller CancellationToken, isExperimentalMode bool = false,
                              hostBase IReadOnlyDictionary[string, bool]? = nil,
                              settings IReadOnlyDictionary[string, bool]? = nil,
                              overrides IReadOnlyDictionary[string, bool]? = nil, owner ConnectionScope? = nil,
                              mirroredState JsonElement = default(JsonElement), localContext LocalSessionContext? = nil,
                              publicId string? = nil) SessionScope {
        let flags = FeatureFlagResolver.ResolveSession(ProviderGates, isExperimentalMode, hostBase, settings, overrides)
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            if owner != nil && !object.ReferenceEquals(owner.Engine, this) {
                throw ArgumentException("Connection belongs to another engine.", "owner")
            }
            let connection = if owner?.IsDirect == true { nil } else { owner }
            connection?.RequireCanAttachLocked()
            let id = publicId ?? Guid.NewGuid().ToString()
            if sessions.ContainsKey(id) { throw InvalidOperationException("The session ID is already in use.") }
            let session = SessionScope(this, flags, caller, mirroredState, localContext, id)
            sessions.Add(id, session)
            if connection != nil && IsSessionLiveLocked(session) {
                let _ = connection.AddAttachmentLocked(session, false)
            }
            return session
        }
    }

    // Admission and attachment publication share one short critical section.
    internal func RequireSessionLocked(session SessionScope) {
        if !Object.ReferenceEquals(session.Engine, this) {
            throw ArgumentException("Session belongs to another engine.", "session")
        }
        if !IsSessionLiveLocked(session) {
            throw ObjectDisposedException("SessionScope")
        }
    }

    internal func IsSessionLiveLocked(session SessionScope) bool ->
        !closed && sessions.TryGetValue(session.PublicId, out let live) && Object.ReferenceEquals(live, session) &&
        !session.IsClosing && !session.Tasks.IsShuttingDown

    internal func RemoveSession(session SessionScope) {
        lock SessionGate {
            let _ = sessions.Remove(session.PublicId)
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
        var connections List[ConnectionScope]? = nil
        var directConnection ConnectionScope?
        lock SessionGate {
            first = !closed
            closed = true
            directConnection = direct
            direct = nil
            closing.AddRange(sessions.Values)
            if first { connections = Connections.Snapshot() }
        }
        if first {
            try {
                directConnection?.Dispose()
                Process.CloseEngine(this, connections!!)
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

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeProvider.System)

    internal async func DisposeAsync(clock TimeProvider) ValueTask {
        ArgumentNullException.ThrowIfNull(clock)
        ownedWork.ThrowIfReentrantShutdown()
        let closing = BeginClose()
        for session in closing {
            session.Dispose()
        }
        let connections = await connectionClose.Task.ConfigureAwait(false)
        await Task.WhenAll(
            Task.WhenAll(connections),
            Task.WhenAll(closing.Select(session -> session.DisposeAsync(clock).AsTask())),
            HostEvents.WaitForShutdownAsync(clock)
        ).ConfigureAwait(false)
    }
}
