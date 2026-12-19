package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Ids
import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal enum RequestShutdownPhase { Running, Preparing, Finalizing }

internal class EngineScope : IDisposable, IAsyncDisposable {
    internal let Process ProcessScope
    internal let ServerId uint32
    internal let HostId uint32
    internal let RuntimeInstanceId Guid
    internal let SessionStateRoot string?
    internal let CacheDirectory string?
    private let launchConfiguration SetOnce[LaunchConfiguration] = SetOnce[LaunchConfiguration]()
    internal prop LaunchConfiguration LaunchConfiguration -> launchConfiguration.Value
    internal let ProviderGates ProviderGates
    internal let Clock TimeProvider
    internal let HostEvents EngineHostEvents
    internal let Router NativeRouter
    internal let Requests RequestPipeline
    internal let Queries ServerQueries?
    private var requestShutdown int32 = 0
    internal prop ShutdownPhase RequestShutdownPhase -> RequestShutdownPhase(Volatile.Read(in requestShutdown))
    internal prop Features IReadOnlyList[string] -> Router.Features
    internal let Environment SetOnce[EnvironmentSnapshot] = SetOnce[EnvironmentSnapshot]()
    private let hostLogging StagedHostLogging?
    // Guarded by the process registry gate.
    internal var IsPublished bool = false
    private var loggingClose Task = Task.CompletedTask
    internal let State ScopeSlots = ScopeSlots()
    internal let SessionGate object = Object()
    private let ownedWork OwnedTaskDomain = OwnedTaskDomain()
    private let sessions HashSet[SessionScope] = HashSet[SessionScope]()
    private let publicSessions Dictionary[string, SessionScope] = Dictionary[string, SessionScope](StringComparer.Ordinal)
    internal let Connections WeakConnectionIndex = WeakConnectionIndex()
    // Keep active writers discoverable through the weak routing index during shutdown.
    private let activeWriters HashSet[ConnectionScope] = HashSet[ConnectionScope]()
    private let connectionDrains HashSet[Task] = HashSet[Task]()
    private let connectionClose TaskCompletionSource[[]Task] =
        TaskCompletionSource[[]Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private let rejectionClose TaskCompletionSource[Task] =
        TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
    private var closed bool = false
    internal prop IsClosingLocked bool -> closed
    private var direct ConnectionScope? = nil

    // Called under the process gate; neither id is observable until both are ready.
    internal init(process ProcessScope, launch LaunchConfiguration, providerGates ProviderGates, router NativeRouter,
                  servers IdTable[EngineScope], hosts IdTable[EngineScope], clock TimeProvider,
                  captureHostLogs bool, requestHooks RequestPipelineHooks?, queries ServerQueries?,
                  environment EnvironmentSnapshot?, runtimeInstanceId Guid, hostLogging StagedHostLogging?) {
        Process = process
        SetLaunchConfiguration(launch)
        RuntimeInstanceId = runtimeInstanceId
        if let data = launch.DataDirectory {
            SessionStateRoot = Path.Combine(data, "session-state")
            CacheDirectory = Path.Combine(data, "cache")
        } else {
            SessionStateRoot = nil
            CacheDirectory = nil
        }
        if environment != nil { Environment.SetOrThrow(environment) }
        this.hostLogging = hostLogging
        ProviderGates = providerGates
        Clock = clock
        Router = router
        Queries = queries
        Requests = RequestPipeline(this, requestHooks ?? RequestPipelineHooks())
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

    internal func BeginShutdownPreparation() {
        let _ = Interlocked.CompareExchange(ref requestShutdown, int32(RequestShutdownPhase.Preparing), int32(RequestShutdownPhase.Running))
    }

    internal func FinishShutdownPreparation() {
        let _ = Interlocked.Exchange(ref requestShutdown, int32(RequestShutdownPhase.Finalizing))
    }

    internal func OpenConnection(authenticated bool = false, extension bool = false,
        transport ConnectionTransport = ConnectionTransport.Tcp, supervisedHost bool = false,
        tokenRequired bool = false) ConnectionScope {
        if supervisedHost && (transport != ConnectionTransport.InProcess || extension) {
            throw ArgumentException("Only a non-extension in-process connection can belong to a supervised host.", "transport")
        }
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            let connection = Process.OpenConnection(this, authenticated, extension, transport, supervisedHost, tokenRequired)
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
            let connection = ConnectionScope(this, 0U, true, false, ConnectionTransport.InProcess)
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
                              publicId string? = nil, nativeId string? = nil) SessionScope {
        let flags = FeatureFlagResolver.ResolveSession(ProviderGates, isExperimentalMode, hostBase, settings, overrides)
        let id = publicId ?? nativeId ?? Guid.NewGuid().ToString("D")
        lock SessionGate {
            if closed {
                throw ObjectDisposedException("EngineScope")
            }
            if owner != nil && !object.ReferenceEquals(owner.Engine, this) {
                throw ArgumentException("Connection belongs to another engine.", "owner")
            }
            owner?.RequireRegistrationOpenLocked()
            let connection = if owner?.IsDirect == true { nil } else { owner }
            if FindSessionLocked(id) != nil {
                throw InvalidOperationException("The session id is already active.")
            }
            let session = SessionScope(this, flags, caller, mirroredState, localContext, id, nativeId ?? id)
            let _ = sessions.Add(session)
            if IsSessionLiveLocked(session) {
                publicSessions.Add(id, session)
                if connection != nil {
                    let _ = connection.AddAttachmentLocked(session, false)
                }
                try {
                    Process.SessionHost.SessionRouteRegistered(session)
                } catch (Exception) {
                    session.Dispose()
                    rethrow
                }
            }
            return session
        }
    }

    internal func FindSession(publicId string) SessionScope? {
        lock SessionGate { return FindSessionLocked(publicId) }
    }

    internal func TryOfferSessionLog(publicId string, mailbox HostLogMailbox, safeId string, payload []uint8) bool {
        if !Monitor.TryEnter(SessionGate) { return false }
        try {
            return !closed && publicSessions.TryGetValue(publicId, out let session) &&
                sessions.Contains(session) && !session.IsClosing && !session.CallerCancellation.IsCancellationRequested &&
                mailbox.TryOffer(safeId, payload)
        } finally {
            Monitor.Exit(SessionGate)
        }
    }

    private func FindSessionLocked(publicId string) SessionScope? {
        if publicSessions.TryGetValue(publicId, out let session) {
            if IsSessionLiveLocked(session) { return session }
            let _ = publicSessions.Remove(publicId)
        }
        return nil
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
        !closed && sessions.Contains(session) && !session.IsClosing && !session.Tasks.IsShuttingDown

    internal func RemoveSession(session SessionScope) {
        lock SessionGate {
            let _ = sessions.Remove(session)
            if publicSessions.TryGetValue(session.PublicId, out let current) && Object.ReferenceEquals(current, session) {
                let _ = publicSessions.Remove(session.PublicId)
            }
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
            FinishShutdownPreparation()
            directConnection = direct
            direct = nil
            closing.AddRange(sessions)
            if first { connections = Connections.Snapshot() }
        }
        if first {
            try {
                rejectionClose.SetResult(Requests.Stop())
                directConnection?.Dispose()
                Process.CloseEngine(this, connections!!)
                BeginLoggingClose()
                connectionClose.SetResult(SnapshotConnectionDrains())
            } catch (ex Exception) {
                connectionClose.SetException(ex)
                let _ = connectionClose.Task.Exception
                rethrow
            }
        }
        return closing
    }

    private func BeginLoggingClose() {
        if let registration = hostLogging { loggingClose = Process.Logging.StopHostLoggingAsync(registration) }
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
            loggingClose,
            rejectionClose.Task.Unwrap(),
            Task.WhenAll(connections),
            Task.WhenAll(closing.Select(session -> session.DisposeAsync(clock).AsTask())),
            HostEvents.WaitForShutdownAsync(clock)
        ).ConfigureAwait(false)
    }
}
