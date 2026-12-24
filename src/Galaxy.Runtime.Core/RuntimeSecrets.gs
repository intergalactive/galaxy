package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import System
import System.Collections.Concurrent
import System.IO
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

internal sealed class RuntimeSecrets(store ISecretStore, redaction RedactionFilter) {
    private sealed class ItemState {
        internal let Gate object = Object()
        internal let Mutations SemaphoreSlim = SemaphoreSlim(1, 1)
        internal var Generation int64 = 0
        internal var ReadsStarted int64 = 0
        internal var LastReadApplied int64 = 0
        internal var Cached bool = false
        internal var Value string? = nil
    }

    private sealed class Observation(owner RuntimeSecrets, handler Action[SecretItem]) : IDisposable {
        internal func Invoke(item SecretItem) -> handler.Invoke(item)

        public func Dispose() { let _ = owner.observers.TryRemove(this, out let _) }
    }

    private let items ConcurrentDictionary[SecretItem, ItemState] = ConcurrentDictionary[SecretItem, ItemState]()
    private let observers ConcurrentDictionary[Observation, bool] = ConcurrentDictionary[Observation, bool]()
    private let rotationOwner object = Object()

    shared {
        internal func Open(launch LaunchConfiguration, redaction RedactionFilter,
                           openPersistent Func[SecretStoreKind, ISecretStore]? = nil) RuntimeSecrets {
            if launch.SecretStore == SecretStoreKind.Memory { return RuntimeSecrets(MemorySecretStore(), redaction) }
            if openPersistent != nil {
                try { return RuntimeSecrets(openPersistent(launch.SecretStore), redaction) }
                catch (Exception) { throw IOException("The secret store could not be opened.") }
            }
            let failure = LaunchArguments.UnavailableSecretStore(launch.SecretStore, launch.DataDirectory ?? "")!!
            throw InvalidOperationException(failure.Format(LaunchDiagnostic.Escape))
        }
    }

    internal func ObserveChanges(handler Action[SecretItem]) IDisposable {
        let observation = Observation(this, handler)
        observers[observation] = true
        return observation
    }

    internal func RegisterAcquiredKey(account string, value string) IDisposable {
        let lease = redaction.Register(value)
        try {
            RegisterStoredValue(SecretItem("provider-command", account), value)
            return lease
        } catch (Exception) {
            lease.Dispose()
            rethrow
        }
    }

    internal func RemoveAcquiredKeys(account string) ->
        redaction.RemoveStoredValues(rotationOwner, "provider-command", account)

    internal async func ReadAsync(item SecretItem, bypassCache bool = false,
                                  token CancellationToken = default(CancellationToken)) Task[string?] {
        token.ThrowIfCancellationRequested()
        let state = items.GetOrAdd(item, _ -> ItemState())
        var generation int64
        var readNumber int64
        lock state.Gate {
            generation = state.Generation
            if (generation & 1L) != 0L { return nil }
            if !bypassCache && state.Cached { return state.Value }
            state.ReadsStarted += 1L
            readNumber = state.ReadsStarted
        }
        let value = await ReadStoreAsync(item, token).ConfigureAwait(false)
        lock state.Gate {
            // A successful backend read can finish after the item's lifetime ended.
            if generation != state.Generation { return nil }
            if readNumber < state.LastReadApplied { return state.Value }
            if value != nil { RegisterStoredValue(item, value) }
            state.LastReadApplied = readNumber
            state.Value = value
            state.Cached = true
            return value
        }
    }

    private async func ReadStoreAsync(item SecretItem, token CancellationToken) Task[string?] {
        try { return await store.ReadAsync(item, token).ConfigureAwait(false) }
        catch (Exception) {
            token.ThrowIfCancellationRequested()
            throw IOException("The secret store could not read the item.")
        }
    }

    internal async func SaveAsync(item SecretItem, value string, token CancellationToken = default(CancellationToken)) Task {
        let state = items.GetOrAdd(item, _ -> ItemState())
        await state.Mutations.WaitAsync(token).ConfigureAwait(false)
        await SaveHeldAsync(state, item, value, token).ConfigureAwait(false)
        Notify(item)
    }

    private async func SaveHeldAsync(state ItemState, item SecretItem, value string, token CancellationToken) Task {
        var saved = false
        try {
            RegisterStoredValue(item, value)
            await SaveStoreAsync(item, value, token).ConfigureAwait(false)
            lock state.Gate {
                // Bypass reads could rotate this value out while the backend save was pending.
                RegisterStoredValue(item, value)
                state.Generation += 2L
                state.Value = value
                state.Cached = true
            }
            saved = true
        } finally {
            if !saved {
                // Failed attempts must not rotate the still-cached value out of the redactor.
                var cached string? = nil
                lock state.Gate {
                    if state.Cached { cached = state.Value }
                }
                if let current = cached { RegisterStoredValue(item, current) }
            }
            let _ = state.Mutations.Release()
        }
    }

    private func RegisterStoredValue(item SecretItem, value string) ->
        redaction.RegisterStoredValue(rotationOwner, item.Service, item.Account, value)

    private async func SaveStoreAsync(item SecretItem, value string, token CancellationToken) Task {
        try { await store.SaveAsync(item, value, token).ConfigureAwait(false) }
        catch (Exception) {
            token.ThrowIfCancellationRequested()
            throw IOException("The secret store could not save the item.")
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
            await RemoveStoreAsync(item, token).ConfigureAwait(false)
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

    private async func RemoveStoreAsync(item SecretItem, token CancellationToken) Task {
        try { await store.RemoveAsync(item, token).ConfigureAwait(false) }
        catch (Exception) {
            token.ThrowIfCancellationRequested()
            throw IOException("The secret store could not remove the item.")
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
