package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks
import Xunit

public class SecretStoreTests {
    private let item SecretItem = SecretItem("example-service", "account")

    @Fact
    public async func RestartLosesMemorySecretsWithoutOpeningPersistentStores() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let opened = List[SecretStoreKind]()
        let backend = Backend()
        let openPersistent Func[SecretStoreKind, ISecretStore] = kind -> {
            opened.Add(kind)
            return backend
        }
        let launch = LaunchConfiguration()
        {
            await using let engine = process.OpenEngine(launch, openPersistentSecrets: openPersistent)
            await engine.Secrets.SaveAsync(item, "saved")
            Assert.Equal("saved", await engine.Secrets.ReadAsync(item, bypassCache: true))
            Assert.Null(await engine.Secrets.ReadAsync(SecretItem(item.Service, "other-account")))
        }
        await using let restarted = process.OpenEngine(launch, openPersistentSecrets: openPersistent)
        Assert.Null(await restarted.Secrets.ReadAsync(item))
        Assert.Empty(opened)
    }

    @Fact
    public async func CachedMissIsReplacedOnlyBySuccessfulBypass() Task {
        let backend = Backend()
        let secrets = RuntimeSecrets(backend)
        Assert.Null(await secrets.ReadAsync(item))
        backend.Value = "fresh"
        Assert.Null(await secrets.ReadAsync(item))
        Assert.Equal(1, backend.Reads)

        Assert.Equal("fresh", await secrets.ReadAsync(item, bypassCache: true))
        Assert.Equal("fresh", await secrets.ReadAsync(item))
        Assert.Equal(2, backend.Reads)
        Assert.Null(await secrets.ReadAsync(SecretItem("other-service", item.Account)))

        backend.ReadFailure = IOException("backend unavailable")
        let _ = await Assert.ThrowsAsync[IOException](() -> secrets.ReadAsync(item, bypassCache: true))
        Assert.Equal("fresh", await secrets.ReadAsync(item))
        backend.ReadFailure = nil
        backend.Value = nil
        Assert.Null(await secrets.ReadAsync(item, bypassCache: true))
        Assert.Null(await secrets.ReadAsync(item))
    }

    @Fact
    public async func ReadRacingRemovalDoesNotReturnRemovedValue() Task {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = deadline.Token
        let backend = Backend()
        let secrets = RuntimeSecrets(backend)
        let changed = List[SecretItem]()
        using let observation = secrets.ObserveChanges(changed.Add)
        await secrets.SaveAsync(item, "removed", token)

        let readStarted = Gate()
        let finishRead = Gate()
        backend.BeforeReadReturns = readToken -> {
            readStarted.SetResult()
            return finishRead.Task.WaitAsync(readToken)
        }
        let read = secrets.ReadAsync(item, bypassCache: true, token: token)
        await readStarted.Task.WaitAsync(token)

        let removeStarted = Gate()
        let finishRemove = Gate()
        backend.BeforeRemove = removeToken -> {
            removeStarted.SetResult()
            return finishRemove.Task.WaitAsync(removeToken)
        }
        let remove = secrets.RemoveAsync(item, token)
        await removeStarted.Task.WaitAsync(token)
        let duringRemoval = await secrets.ReadAsync(item, token: token)
        finishRemove.SetResult()
        await remove
        finishRead.SetResult()
        Assert.Null(duringRemoval)
        Assert.Null(await read)
        Assert.Null(await secrets.ReadAsync(item))
        Assert.Equal([]SecretItem{item, item}, changed.ToArray())
    }

    private func Gate() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    private sealed class Backend : ISecretStore {
        internal var Reads int32 = 0
        internal var Value string? = nil
        internal var ReadFailure Exception? = nil
        internal var BeforeReadReturns Func[CancellationToken, Task]? = nil
        internal var BeforeRemove Func[CancellationToken, Task]? = nil

        public async func ReadAsync(item SecretItem, token CancellationToken) Task[string?] {
            Reads += 1
            if let error = ReadFailure { throw error }
            let value = if item.Service == "example-service" && item.Account == "account" { Value } else { nil }
            if let pause = BeforeReadReturns { await pause(token) }
            return value
        }

        public func SaveAsync(item SecretItem, value string, token CancellationToken) Task {
            Value = value
            return Task.CompletedTask
        }

        public async func RemoveAsync(item SecretItem, token CancellationToken) Task {
            if let pause = BeforeRemove { await pause(token) }
            Value = nil
        }
    }
}
