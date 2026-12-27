package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading
import System.Threading.Tasks

// This stable handle is shared by session consumers; configure replaces its current service.
internal sealed class SessionFeatureFlags {
    private let gate object = Object()
    private let baseline ImmutableDictionary[string, bool]
    private var current Service
    private let reads HashSet[TaskCompletionSource[FeatureFlagSnapshot?]] = HashSet[TaskCompletionSource[FeatureFlagSnapshot?]]()
    private let notifications Queue[(Service, FeatureFlagSnapshot, []Observer)] =
        Queue[(Service, FeatureFlagSnapshot, []Observer)]()
    private var notifying bool = false
    private var closed bool = false

    private sealed class Service(initial FeatureFlagSnapshot) {
        internal var State FeatureFlagSnapshot = initial
        internal let Observers List[Observer] = List[Observer]()
    }

    private sealed class Observer(owner SessionFeatureFlags, service Service, callback Action[FeatureFlagSnapshot]) : IDisposable {
        internal var Active bool = true
        internal let Notify Action[FeatureFlagSnapshot] = callback

        public func Dispose() {
            lock owner.gate {
                if !Active { return }
                Active = false
                let _ = service.Observers.Remove(this)
            }
        }
    }

    internal init(baseline ImmutableDictionary[string, bool], overrides IReadOnlyDictionary[string, bool]?) {
        this.baseline = baseline
        current = Service(FeatureFlagSnapshot(baseline.SetItems(Normalize(overrides))))
    }

    internal func Snapshot() FeatureFlagSnapshot {
        lock gate { return current.State }
    }

    internal func IsEnabled(name string) bool -> Snapshot().IsEnabled(name)

    internal func Observe(callback Action[FeatureFlagSnapshot]) IDisposable {
        lock gate {
            RequireOpen()
            let observer = Observer(this, current, callback)
            current.Observers.Add(observer)
            return observer
        }
    }

    internal func Configure(overrides IReadOnlyDictionary[string, bool]?) FeatureFlagSnapshot {
        let values = baseline.SetItems(Normalize(overrides))
        lock gate {
            RequireOpen()
            let state = FeatureFlagSnapshot(values, current.State.Revision + 1)
            current.Observers.Clear()
            current = Service(state)
            CompleteReads(state)
            return state
        }
    }

    internal func ApplyOverrides(overrides IReadOnlyDictionary[string, bool]) FeatureFlagSnapshot {
        let patch = Normalize(overrides)
        lock gate {
            RequireOpen()
            let state = FeatureFlagSnapshot(current.State.Values.SetItems(patch), current.State.Revision + 1)
            current.State = state
            CompleteReads(state)
            if current.Observers.Count != 0 {
                notifications.Enqueue((current, state, current.Observers.ToArray()))
            }
            DeliverNotifications()
            return state
        }
    }

    private func DeliverNotifications() {
        if notifying { return }
        notifying = true
        try {
            while notifications.TryDequeue(out let notification) {
                let (service, state, observers) = notification
                for observer in observers {
                    // Check each observer: a prior callback can replace or close the service.
                    if closed || !object.ReferenceEquals(service, current) { break }
                    if observer.Active {
                        try { observer.Notify(state) }
                        catch (Exception) { /* An observer cannot undo a committed update. */ }
                    }
                }
            }
        } finally {
            notifying = false
        }
    }

    internal async func ReadAsync(revision int64?, token CancellationToken) Task[FeatureFlagSnapshot?] {
        let (state, pending, registration) = PrepareRead(revision, token)
        using let _ = NonblockingCancellationRegistration(registration)
        if pending == nil { return state }
        return await pending.ConfigureAwait(false)
    }

    internal var WaitRegisteredForTest TaskCompletionSource? = nil

    private func PrepareRead(revision int64?, token CancellationToken)
                            (FeatureFlagSnapshot?, Task[FeatureFlagSnapshot?]?, CancellationTokenRegistration) {
        lock gate {
            token.ThrowIfCancellationRequested()
            if closed { return (nil, nil, default(CancellationTokenRegistration)) }
            let state = current.State
            if revision != state.Revision { return (state, nil, default(CancellationTokenRegistration)) }
            let pending = TaskCompletionSource[FeatureFlagSnapshot?](TaskCreationOptions.RunContinuationsAsynchronously)
            let _ = reads.Add(pending)
            let registration = token.UnsafeRegister(_ -> CancelRead(pending, token), nil)
            let _ = WaitRegisteredForTest?.TrySetResult()
            return (nil, pending.Task, registration)
        }
    }

    private func CancelRead(pending TaskCompletionSource[FeatureFlagSnapshot?], token CancellationToken) {
        lock gate {
            if reads.Remove(pending) { pending.SetCanceled(token) }
        }
    }

    internal func Destroy() {
        lock gate {
            if closed { return }
            closed = true
            current.Observers.Clear()
            notifications.Clear()
            CompleteReads(nil)
        }
    }

    private func RequireOpen() {
        ObjectDisposedException.ThrowIf(closed, this)
    }

    // The gate chooses the outcome before any reader continuation can run.
    private func CompleteReads(state FeatureFlagSnapshot?) {
        for pending in reads { pending.SetResult(state) }
        reads.Clear()
    }

    shared {
        private func Normalize(overrides IReadOnlyDictionary[string, bool]?) ImmutableDictionary[string, bool] {
            let patch = ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal)
            FeatureFlagResolver.Apply(patch, overrides, false)
            return patch.ToImmutable()
        }
    }
}

internal sealed class SessionFeatureFlagRegistry {
    private let gate object = Object()
    private let services Dictionary[string, Registration] = Dictionary[string, Registration](StringComparer.Ordinal)

    internal func Register(id string, flags SessionFeatureFlags) IDisposable {
        lock gate { return Add(id, flags, ownsService: true) }
    }

    internal func Alias(id string, parentId string) IDisposable {
        lock gate { return Add(id, services[parentId].Flags, ownsService: false) }
    }

    internal func Find(id string) SessionFeatureFlags? {
        lock gate { return services.GetValueOrDefault(id)?.Flags }
    }

    private func Add(id string, flags SessionFeatureFlags, ownsService bool) IDisposable {
        let handle = Registration(this, id, flags, ownsService)
        services.Add(id, handle)
        return handle
    }

    private sealed class Registration(registry SessionFeatureFlagRegistry, id string, flags SessionFeatureFlags,
                                      ownsService bool) : IDisposable {
        private var disposed int32 = 0
        internal let Flags SessionFeatureFlags = flags

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) != 0 { return }
            if ownsService { Flags.Destroy() }
            lock registry.gate { let _ = registry.services.Remove(id) }
        }
    }
}
