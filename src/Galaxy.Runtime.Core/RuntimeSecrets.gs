package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import System
import System.Collections.Concurrent
import System.Threading
import System.Threading.Tasks

internal data struct SecretItem(Service string, Account string)

internal interface ISecretStore {
    func ReadAsync(item SecretItem, token CancellationToken) Task[string?];
    func SaveAsync(item SecretItem, value string, token CancellationToken) Task;
    func RemoveAsync(item SecretItem, token CancellationToken) Task;
}

internal sealed class MemorySecretStore : ISecretStore {
    private let items ConcurrentDictionary[SecretItem, string] = ConcurrentDictionary[SecretItem, string]()

    public func ReadAsync(item SecretItem, token CancellationToken) Task[string?] {
        token.ThrowIfCancellationRequested()
        return Task.FromResult[string?](if items.TryGetValue(item, out let value) { value } else { nil })
    }

    public func SaveAsync(item SecretItem, value string, token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        items[item] = value
        return Task.CompletedTask
    }

    public func RemoveAsync(item SecretItem, token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        let _ = items.TryRemove(item, out let _)
        return Task.CompletedTask
    }
}

internal sealed class RuntimeSecrets(store ISecretStore) {
    private sealed class ItemState {
        internal let Gate object = Object()
        internal let Mutations SemaphoreSlim = SemaphoreSlim(1, 1)
        internal var Generation int64 = 0
        internal var Cached bool = false
        internal var Value string? = nil
    }

    private sealed class Observation(owner RuntimeSecrets, handler Action[SecretItem]) : IDisposable {
        internal func Invoke(item SecretItem) -> handler.Invoke(item)

        public func Dispose() { let _ = owner.observers.TryRemove(this, out let _) }
    }

    private let items ConcurrentDictionary[SecretItem, ItemState] = ConcurrentDictionary[SecretItem, ItemState]()
    private let observers ConcurrentDictionary[Observation, bool] = ConcurrentDictionary[Observation, bool]()

    shared {
        internal func Open(launch LaunchConfiguration, openPersistent Func[SecretStoreKind, ISecretStore]? = nil) RuntimeSecrets {
            if launch.SecretStore == SecretStoreKind.Memory { return RuntimeSecrets(MemorySecretStore()) }
            if openPersistent != nil { return RuntimeSecrets(openPersistent(launch.SecretStore)) }
            let failure = LaunchArguments.UnavailableSecretStore(launch.SecretStore, launch.DataDirectory ?? "")!!
            throw InvalidOperationException(failure.Format(LaunchDiagnostic.Escape))
        }
    }

    internal func ObserveChanges(handler Action[SecretItem]) IDisposable {
        let observation = Observation(this, handler)
        observers[observation] = true
        return observation
    }

    internal async func ReadAsync(item SecretItem, bypassCache bool = false,
                                  token CancellationToken = default(CancellationToken)) Task[string?] {
        token.ThrowIfCancellationRequested()
        let state = items.GetOrAdd(item, _ -> ItemState())
        var generation int64
        lock state.Gate {
            generation = state.Generation
            if (generation & 1L) != 0L { return nil }
            if !bypassCache && state.Cached { return state.Value }
        }
        let value = await store.ReadAsync(item, token).ConfigureAwait(false)
        lock state.Gate {
            // A successful backend read can finish after the item's lifetime ended.
            if generation != state.Generation { return nil }
            state.Value = value
            state.Cached = true
            return value
        }
    }

    internal async func SaveAsync(item SecretItem, value string, token CancellationToken = default(CancellationToken)) Task {
        let state = items.GetOrAdd(item, _ -> ItemState())
        await state.Mutations.WaitAsync(token).ConfigureAwait(false)
        await SaveHeldAsync(state, item, value, token).ConfigureAwait(false)
        Notify(item)
    }

    private async func SaveHeldAsync(state ItemState, item SecretItem, value string, token CancellationToken) Task {
        try {
            await store.SaveAsync(item, value, token).ConfigureAwait(false)
            lock state.Gate {
                state.Generation += 2L
                state.Value = value
                state.Cached = true
            }
        } finally {
            let _ = state.Mutations.Release()
        }
    }

    internal async func RemoveAsync(item SecretItem, token CancellationToken = default(CancellationToken)) Task {
        let state = items.GetOrAdd(item, _ -> ItemState())
        await state.Mutations.WaitAsync(token).ConfigureAwait(false)
        await RemoveHeldAsync(state, item, token).ConfigureAwait(false)
        Notify(item)
    }

    private async func RemoveHeldAsync(state ItemState, item SecretItem, token CancellationToken) Task {
        lock state.Gate { state.Generation += 1L }
        var removed = false
        try {
            await store.RemoveAsync(item, token).ConfigureAwait(false)
            removed = true
        } finally {
            lock state.Gate {
                if removed {
                    state.Value = nil
                    state.Cached = true
                }
                state.Generation += 1L
            }
            let _ = state.Mutations.Release()
        }
    }

    private func Notify(item SecretItem) {
        for observer in observers.Keys {
            try { observer.Invoke(item) }
            catch (Exception) {
                // Observers cannot turn a committed mutation into a write failure.
            }
        }
    }
}
