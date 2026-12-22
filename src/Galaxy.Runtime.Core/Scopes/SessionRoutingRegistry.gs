package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Runtime.Core.Events
import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class SessionRouteMetadata(
    Summary string? = nil,
    Descriptor JsonElement = default(JsonElement)) {
    internal func Snapshot() SessionRouteMetadata ->
        if Descriptor.ValueKind == JsonValueKind.Undefined { this }
        else { SessionRouteMetadata(Summary, Descriptor.Clone()) }
}

internal enum SessionRetirement { Stale, Referenced, AdmissionBusy, Started }

internal class SessionRoute : IDisposable {
    internal let Key RegistryKey
    internal let Scope SessionScope
    internal let StartedAt DateTimeOffset
    internal let Lifetime AdmissionGate = AdmissionGate()
    internal let Events SessionEventCore
    internal let TurnDriver TurnLoopDriver
    private let lifecycle SessionLifecyclePin
    internal prop NativeId string -> Scope.NativeId
    internal prop LocalContext LocalSessionContext? -> Scope.LocalContext
    internal prop LastActivity int64 -> Scope.LastActivity
    internal prop Locks SessionLifecycleLocks -> lifecycle.Locks
    internal prop Metadata SessionRouteMetadata { get; set; }
    // Guarded by the registry map write lock.
    internal var ActiveReferences int32
    internal var Retentions int32
    internal var Retiring bool

    internal init(key RegistryKey, session SessionScope, lifecycle SessionLifecyclePin,
                  startedAt DateTimeOffset, metadata SessionRouteMetadata,
                  publisher RecordedEventPublisher) {
        Key = key
        Scope = session
        this.lifecycle = lifecycle
        StartedAt = startedAt
        Metadata = metadata
        let engine = session.Engine
        let logging = engine.Process.Logging
        Events = SessionEventCore(key, session.StateLock, engine.Clock, () -> engine.Routes.IsCurrent(key),
            publisher,
            queueWarning: queued -> logging.Write(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.Events",
                "Recorded event subscriber backlog: $queued.", clock: engine.Clock),
            reportFault: error -> logging.ReportDeliveryError("Galaxy.Runtime.Core.Events", error, engine.Clock),
            admit: () -> engine.Routes.TryAdmit(key), isRegistered: () -> engine.Routes.IsRegistered(key),
            workerScope: engine.CreateOwnedTaskScope(), redaction: engine.Process.Redaction)
        TurnDriver = TurnLoopDriver(key.Id, Events, session.TurnCancellation)
    }

    public func Dispose() {
        try {
            Events.Dispose()
            lifecycle.Dispose()
        } finally {
            Scope.Providers.Dispose()
        }
    }
}

internal class SessionRouteReference(release Action) : IDisposable {
    private var onRelease Action? = release
    public func Dispose() { Interlocked.Exchange(ref onRelease, nil)?.Invoke() }
}

// The engine's short transaction gate keeps routing, connection attachments and host publication atomic.
// The map lock is never held while invoking a host, running a handler, or awaiting teardown.
internal class SessionRoutingRegistry(transaction object, clock TimeProvider, store IEventLogStore? = nil,
                                      observe Action[RecordedSessionEvent]? = nil) {
    internal let Lifecycle SessionLifecycleTable = SessionLifecycleTable(clock)
    private let publisher RecordedEventPublisher = RecordedEventPublisher(store, observe)
    private let mapLock RecursiveReadWriteLock = RecursiveReadWriteLock.CreateRegistryMapLock(clock)
    private let routes Dictionary[string, SessionRoute] = Dictionary[string, SessionRoute](StringComparer.Ordinal)
    private let publicByNative Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)

    internal func RequireAvailable(publicId string, nativeId string) {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            CheckAvailable(publicId, nativeId)
        }
    }

    private func CheckAvailable(publicId string, nativeId string) {
        if routes.TryGetValue(publicId, out let current) {
            throw InvalidOperationException(if current.Retiring || current.Scope.IsClosing {
                "The session id is cleaning up."
            } else { "The session id is already active." })
        }
        if publicByNative.ContainsKey(publicId) || publicByNative.ContainsKey(nativeId) || routes.ContainsKey(nativeId) {
            throw InvalidOperationException("The session id collides with an existing native or public id.")
        }
    }

    internal func Insert(session SessionScope, startedAt DateTimeOffset, metadata SessionRouteMetadata) SessionRoute {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("register session")!!
            CheckAvailable(session.PublicId, session.NativeId)
            let key = RegistryKey.Issue(session.PublicId)
            let entry = SessionRoute(key, session, Lifecycle.PinSession(session.PublicId), startedAt, metadata.Snapshot(), publisher)
            routes.Add(key.Id, entry)
            publicByNative.Add(session.NativeId, key.Id)
            return entry
        }
    }

    internal func Find(id string) SessionRoute? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            return if routes.TryGetValue(id, out let entry) && !entry.Retiring && !entry.Scope.IsClosing { entry } else { nil }
        }
    }

    internal func FindByNative(id string) SessionRoute? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            return if publicByNative.TryGetValue(id, out let publicId) { Find(publicId) } else { nil }
        }
    }

    internal func SnapshotScopes() List[SessionScope] {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            let snapshot = List[SessionScope](routes.Count)
            for entry in routes.Values { snapshot.Add(entry.Scope) }
            return snapshot
        }
    }

    internal func IsCurrent(expected RegistryKey) bool -> Find(expected.Id)?.Key.Generation == expected.Generation

    internal func IsRegistered(expected RegistryKey) bool {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            return Match(expected) != nil
        }
    }

    internal func DrainEventsAsync(key RegistryKey) Task {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            if let route = Match(key) { return route.Events.DrainAsync() }
            return Task.CompletedTask
        }
    }

    // A host handoff of an already recorded occurrence joins its original
    // ticket; the host never creates a second publication or bypasses its order.
    internal func ForwardRecordedAsync(record RecordedSessionEvent) Task ->
        if IsRegistered(record.Key) { record.Publication } else { Task.CompletedTask }

    internal func TryAdmit(expected RegistryKey) AdmissionLease? {
        lock transaction {
            let entry = Find(expected.Id)
            return if entry?.Key.Generation == expected.Generation { entry!!.Lifetime.TryAdmit() } else { nil }
        }
    }

    internal func TryReplace(expected RegistryKey, metadata SessionRouteMetadata) bool {
        lock transaction {
            using let admission = TryAdmit(expected)
            if admission == nil { return false }
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("replace session route")!!
            routes[expected.Id].Metadata = metadata.Snapshot()
            return true
        }
    }

    internal func TryReference(expected RegistryKey, retain bool = false) SessionRouteReference? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("reference session")!!
            let entry = Match(expected)
            if entry == nil || entry.Retiring || entry.Scope.IsClosing { return nil }
            if retain { entry.Retentions++ } else { entry.ActiveReferences++ }
            return SessionRouteReference(() -> ReleaseReference(expected, retain))
        }
    }

    private func ReleaseReference(expected RegistryKey, retain bool) {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("release session reference")!!
            let entry = Match(expected)
            if entry == nil { return }
            if retain { entry.Retentions-- } else { entry.ActiveReferences-- }
        }
    }

    internal func HasReferences(expected RegistryKey) bool {
        lock transaction {
            PruneCollectedOwners(expected)
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            let entry = Match(expected)
            return entry != nil && (entry.ActiveReferences != 0 || entry.Retentions != 0)
        }
    }

    internal func TryBeginRetirement(expected RegistryKey, out nextRelease Task?) SessionRetirement {
        lock transaction {
            PruneCollectedOwners(expected)
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("retire session")!!
            nextRelease = nil
            let entry = Match(expected)
            if entry == nil || entry.Retiring || entry.Scope.IsClosing { return SessionRetirement.Stale }
            if entry.ActiveReferences != 0 || entry.Retentions != 0 { return SessionRetirement.Referenced }
            if !entry.Lifetime.TryRetireIfIdle(out nextRelease) { return SessionRetirement.AdmissionBusy }
            entry.Retiring = true
            return SessionRetirement.Started
        }
    }

    private func PruneCollectedOwners(expected RegistryKey) {
        let entry = Find(expected.Id)
        if entry?.Key.Generation == expected.Generation { entry!!.Scope.Attachments.PruneCollected() }
    }

    // Scope disposal is explicit and may override retention, but never outstanding admissions.
    internal func CompleteDisposal(expected RegistryKey) {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("unregister session")!!
            let entry = Match(expected)
            if entry == nil { return }
            if !entry.Retiring && !entry.Scope.IsClosing {
                throw InvalidOperationException("The session must be retiring before removing its route.")
            }
            if !entry.Lifetime.TryRetireIfIdle() {
                throw InvalidOperationException("Registration admissions must drain before removing a route.")
            }
            entry.Dispose()
            let _ = publicByNative.Remove(entry.NativeId)
            let _ = routes.Remove(expected.Id)
        }
    }

    private func Match(expected RegistryKey) SessionRoute? ->
        if routes.TryGetValue(expected.Id, out let entry) && entry.Key.Generation == expected.Generation { entry } else { nil }
}
