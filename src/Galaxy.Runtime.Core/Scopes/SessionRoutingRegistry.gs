package Galaxy.Runtime.Core

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Contracts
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
    private let routes Dictionary[string, LiveSession] = Dictionary[string, LiveSession](StringComparer.Ordinal)
    private let publicByNative Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    internal var OnDisposalWriterQueuedForTest Action? = nil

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

    internal func Reserve(session SessionScope, startedAt DateTimeOffset, metadata SessionRouteMetadata,
                          cwd string?, creatingClientName string?, largeOutput LargeOutputConfig,
                          options JsonElement = default(JsonElement), streaming bool = true) LiveSession {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("register session")!!
            CheckAvailable(session.PublicId, session.NativeId)
            let key = RegistryKey.Issue(session.PublicId)
            let pin = Lifecycle.PinSession(session.PublicId)
            try {
                let entry = LiveSession(key, session, pin, startedAt, metadata.Snapshot(), publisher, cwd,
                    creatingClientName, options, streaming, largeOutput)
                routes.Add(key.Id, entry)
                publicByNative.Add(session.NativeId, key.Id)
                return entry
            } catch (Exception) {
                pin.Dispose()
                rethrow
            }
        }
    }

    internal func Activate(expected RegistryKey, start SessionStartEventBuilder? = nil,
                           token CancellationToken = default(CancellationToken)) {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            let entry = FindGeneration(expected) ?? throw InvalidOperationException("Session generation does not match.")
            if entry.Scope.IsClosing { throw ObjectDisposedException(nameof(SessionScope)) }
            if start != nil {
                entry.Events.CommitStart(start, () -> entry.TransitionLocked(expected, LiveSessionTransition.Activate), token)
            } else {
                token.ThrowIfCancellationRequested()
                using let write = entry.StateLock.TryAcquireWrite("activate session") ??
                    throw InvalidOperationException("Session state is busy.")
                entry.TransitionLocked(expected, LiveSessionTransition.Activate)
            }
        }
    }

    internal func Find(id string) LiveSession? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            return if routes.TryGetValue(id, out let entry) && entry.Phase == LiveSessionPhase.LiveUnsaved &&
                !entry.Retiring && !entry.Scope.IsClosing { entry } else { nil }
        }
    }

    internal func FindByNative(id string) LiveSession? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            return if publicByNative.TryGetValue(id, out let publicId) { Find(publicId) } else { nil }
        }
    }

    internal func SnapshotScopes(includeConstructing bool = false) List[SessionScope] {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            let snapshot = List[SessionScope](routes.Count)
            for entry in routes.Values {
                if includeConstructing || entry.Phase == LiveSessionPhase.LiveUnsaved { snapshot.Add(entry.Scope) }
            }
            return snapshot
        }
    }

    internal func SnapshotActive() List[LiveSession] {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            let snapshot = List[LiveSession](routes.Count)
            for entry in routes.Values {
                if entry.Phase == LiveSessionPhase.LiveUnsaved && !entry.Retiring && !entry.Scope.IsClosing &&
                    !entry.Scope.Tasks.IsShuttingDown && !entry.Scope.AttachmentCloseClaimed &&
                    entry.Scope.CreateGenerationLocked == CreateGeneration.Committed {
                    snapshot.Add(entry)
                }
            }
            return snapshot
        }
    }

    internal func IsCurrent(expected RegistryKey) bool -> Find(expected.Id)?.Key.Generation == expected.Generation

    internal func FindForDelivery(expected RegistryKey) LiveSession? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let read = mapLock.TryAcquireRead()!!
            let entry = Match(expected)
            return if entry?.Phase == LiveSessionPhase.LiveUnsaved { entry } else { nil }
        }
    }

    internal func IsRegistered(expected RegistryKey) bool {
        return FindForDelivery(expected) != nil
    }

    internal func MatchesGeneration(expected RegistryKey) bool {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            return FindGeneration(expected) != nil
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
            return routes[expected.Id].TryReplaceMetadata(metadata)
        }
    }

    internal func TryReference(expected RegistryKey, retain bool = false, constructing bool = false) SessionRouteReference? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("reference session")!!
            let entry = Match(expected)
            if entry == nil || entry.Retiring || entry.Scope.IsClosing || entry.Scope.AttachmentCloseClaimed ||
                entry.Phase != (if constructing { LiveSessionPhase.Constructing } else { LiveSessionPhase.LiveUnsaved }) { return nil }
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
            if entry.ResourcesDisposed && entry.ActiveReferences == 0 { RemoveLocked(entry) }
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

    internal func HasRetentions(expected RegistryKey) bool {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            return (FindGeneration(expected)?.Retentions ?? 0) != 0
        }
    }

    internal func TryBeginRetirement(expected RegistryKey, out nextRelease Task?) SessionRetirement {
        lock transaction {
            PruneCollectedOwners(expected)
            using let owner = LockOwnerScope.Enter()
            using let write = mapLock.TryAcquireWrite("retire session")!!
            nextRelease = nil
            let entry = Match(expected)
            if entry == nil || entry.Phase != LiveSessionPhase.LiveUnsaved || entry.Retiring || entry.Scope.IsClosing {
                return SessionRetirement.Stale
            }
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

    internal async func CompleteDisposalAsync(expected RegistryKey) Task {
        let entry = FindDisposalCandidate(expected)
        if entry == nil { return }
        using let owner = LockOwnerScope.Enter()
        // State readers need not hold an admission. Never wait for them under the routing gate.
        let pending = entry.StateLock.AcquireWriteAsync(Timeout.InfiniteTimeSpan, "dispose session", CancellationToken.None)
        if !pending.IsCompleted { OnDisposalWriterQueuedForTest?.Invoke() }
        let state = await pending.ConfigureAwait(false)
        if TransitionToDisposed(entry, expected, state) { RemoveClosedEntry(entry, expected) }
    }

    private func FindDisposalCandidate(expected RegistryKey) LiveSession? {
        lock transaction {
            using let owner = LockOwnerScope.Enter()
            let entry = FindGeneration(expected)
            if entry == nil { return nil }
            if !entry.Retiring && !entry.Scope.IsClosing {
                throw InvalidOperationException("The session must be retiring before removing its route.")
            }
            if !entry.Lifetime.TryRetireIfIdle() {
                throw InvalidOperationException("Registration admissions must drain before removing a route.")
            }
            return entry
        }
    }

    private func TransitionToDisposed(entry LiveSession, expected RegistryKey, state WriteLockGuard) bool {
        using let held = state
        // Retirement prevents activation. Only the caller that changes the phase removes this generation.
        if entry.Phase == LiveSessionPhase.Disposed { return false }
        entry.TransitionLocked(expected, if entry.Phase == LiveSessionPhase.Constructing {
            LiveSessionTransition.Rollback
        } else { LiveSessionTransition.Dispose })
        return true
    }

    private func RemoveClosedEntry(entry LiveSession, expected RegistryKey) {
        lock transaction {
            if FindGeneration(expected) != entry { return }
            try { entry.Dispose() }
            finally {
                using let write = mapLock.TryAcquireWrite("unregister session")!!
                entry.ResourcesDisposed = true
                if entry.ActiveReferences == 0 { RemoveLocked(entry) }
            }
        }
    }

    private func RemoveLocked(entry LiveSession) {
        let _ = publicByNative.Remove(entry.NativeId)
        let _ = routes.Remove(entry.Key.Id)
    }

    private func FindGeneration(expected RegistryKey) LiveSession? {
        using let read = mapLock.TryAcquireRead()!!
        return Match(expected)
    }

    private func Match(expected RegistryKey) LiveSession? ->
        if routes.TryGetValue(expected.Id, out let entry) && entry.Key.Generation == expected.Generation { entry } else { nil }
}
