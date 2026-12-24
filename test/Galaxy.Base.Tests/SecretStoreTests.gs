package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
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
    public async func SecretRotationIsIsolatedBetweenLiveEngines() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let launch = LaunchConfiguration()
        await using let first = process.OpenEngine(launch)
        await using let second = process.OpenEngine(launch)
        let canary = "first-engine-credential"
        await first.Secrets.SaveAsync(item, canary)
        for i in 0 ... 16 {
            await second.Secrets.SaveAsync(item, "second-engine-credential-${i:D2}")
        }

        Assert.Equal(canary, await first.Secrets.ReadAsync(item))
        Assert.Equal(RedactionFilter.Marker, process.Redaction.RedactRegistered(canary))
    }

    @Fact
    public async func SecretRotationDistinguishesItemPairsContainingNul() Task {
        let redaction = RedactionFilter(TimeProvider.System)
        let secrets = RuntimeSecrets(MemorySecretStore(), redaction)
        let first = SecretItem("svc\0part", "acct")
        let second = SecretItem("svc", "part\0acct")
        let canary = "first-item-credential"
        await secrets.SaveAsync(first, canary)
        for i in 0 ... 16 {
            await secrets.SaveAsync(second, "second-item-credential-${i:D2}")
        }

        Assert.Equal(canary, await secrets.ReadAsync(first))
        Assert.Equal(RedactionFilter.Marker, redaction.RedactRegistered(canary))
    }

    @Fact
    public async func CachedMissIsReplacedOnlyBySuccessfulBypass() Task {
        let backend = Backend()
        let secrets = RuntimeSecrets(backend, RedactionFilter(TimeProvider.System))
        Assert.Null(await secrets.ReadAsync(item))
        backend.Value = "fresh"
        Assert.Null(await secrets.ReadAsync(item))
        Assert.Equal(1, backend.Reads)

        Assert.Equal("fresh", await secrets.ReadAsync(item, bypassCache: true))
        Assert.Equal("fresh", await secrets.ReadAsync(item))
        Assert.Equal(2, backend.Reads)
        Assert.Null(await secrets.ReadAsync(SecretItem("other-service", item.Account)))

        backend.Failure = IOException("backend unavailable")
        let _ = await Assert.ThrowsAsync[IOException](() -> secrets.ReadAsync(item, bypassCache: true))
        Assert.Equal("fresh", await secrets.ReadAsync(item))
        backend.Failure = nil
        backend.Value = nil
        Assert.Null(await secrets.ReadAsync(item, bypassCache: true))
        Assert.Null(await secrets.ReadAsync(item))
    }

    @Fact
    public async func OlderReadCannotOverwriteRefreshedMiss() Task {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = deadline.Token
        let backend = Backend()
        let secrets = RuntimeSecrets(backend, RedactionFilter(TimeProvider.System))
        backend.Value = "stale"
        let captured = Gate()
        let release = Gate()
        backend.BeforeReadReturns = readToken -> {
            captured.SetResult()
            return release.Task.WaitAsync(readToken)
        }
        let older = secrets.ReadAsync(item, token: token)
        await captured.Task.WaitAsync(token)
        backend.BeforeReadReturns = nil
        backend.Value = nil
        let refreshed = await secrets.ReadAsync(item, bypassCache: true, token: token)
        release.SetResult()
        Assert.Null(refreshed)
        Assert.Null(await older)
        Assert.Null(await secrets.ReadAsync(item, token: token))
        Assert.Equal(2, backend.Reads)
    }

    @Fact
    public async func StoredSecretsAreRedactedAndBackendFailuresDoNotEscape() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let backend = Backend()
        let canary = "test-stored-credential-canary"
        backend.Value = canary
        await using let engine = process.OpenEngine(LaunchConfiguration(secretStore: SecretStoreKind.File),
            startupProxy: FetchProxyEnvironment(nil, nil, nil), openPersistentSecrets: _ -> backend)
        using let output = StringWriter()
        Assert.True(process.Logging.TryRegisterStderr(output))

        let value = await engine.Secrets.ReadAsync(item)
        Assert.Equal(canary, value)
        process.Logging.Write(RuntimeLogLevel.Info, "test", "value: $value")
        backend.Failure = IOException("backend exposed $canary")
        let read = await Assert.ThrowsAsync[IOException](() -> engine.Secrets.ReadAsync(item, bypassCache: true))
        let save = await Assert.ThrowsAsync[IOException](() -> engine.Secrets.SaveAsync(item, canary))
        let remove = await Assert.ThrowsAsync[IOException](() -> engine.Secrets.RemoveAsync(item))
        for error in []IOException{read, save, remove} {
            Assert.Null(error.InnerException)
            Assert.DoesNotContain(canary, error.ToString())
        }

        await process.Logging.StopStderrAsync().WaitAsync(TimeSpan.FromSeconds(15))
        Assert.Contains("value: ******", output.ToString())
        Assert.DoesNotContain(canary, output.ToString())
    }

    @Fact
    public async func FailedSavesKeepTheCachedValueRedacted() Task {
        let backend = Backend()
        let redaction = RedactionFilter(TimeProvider.System)
        let secrets = RuntimeSecrets(backend, redaction)
        await secrets.SaveAsync(item, "active-credential")
        backend.Failure = IOException("unavailable")
        for i in 0 ... 20 {
            let _ = await Assert.ThrowsAsync[IOException](() -> secrets.SaveAsync(item, "attempt-${i:D2}"))
        }
        Assert.Equal("active-credential", await secrets.ReadAsync(item))
        Assert.Equal("******", redaction.Redact("active-credential"))
    }

    @Fact
    public async func SaveRestoresRedactionAfterBypassReadsWhileBackendIsPending() Task {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = deadline.Token
        let backend = Backend()
        let redaction = RedactionFilter(TimeProvider.System)
        let secrets = RuntimeSecrets(backend, redaction)
        let saveStarted = Gate()
        let finishSave = Gate()
        backend.BeforeSave = saveToken -> {
            saveStarted.SetResult()
            return finishSave.Task.WaitAsync(saveToken)
        }
        let canary = "pending-save-credential"
        let save = secrets.SaveAsync(item, canary, token)
        try {
            await saveStarted.Task.WaitAsync(token)
            Assert.Equal(RedactionFilter.Marker, redaction.RedactRegistered(canary))
            for i in 0 ... 16 {
                let refreshed = "refreshed-credential-${i:D2}"
                backend.Value = refreshed
                Assert.Equal(refreshed, await secrets.ReadAsync(item, bypassCache: true, token: token))
            }
        } finally {
            finishSave.SetResult()
            await save
        }

        Assert.Equal(canary, await secrets.ReadAsync(item, token: token))
        Assert.Equal(RedactionFilter.Marker, redaction.RedactRegistered(canary))
    }

    @Fact
    public async func ReadRacingRemovalDoesNotReturnRemovedValue() Task {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(15))
        let token = deadline.Token
        let backend = Backend()
        let secrets = RuntimeSecrets(backend, RedactionFilter(TimeProvider.System))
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
        internal var Failure Exception? = nil
        internal var BeforeReadReturns Func[CancellationToken, Task]? = nil
        internal var BeforeSave Func[CancellationToken, Task]? = nil
        internal var BeforeRemove Func[CancellationToken, Task]? = nil

        public async func ReadAsync(item SecretItem, token CancellationToken) Task[string?] {
            Reads += 1
            if let error = Failure { throw error }
            let value = if item.Service == "example-service" && item.Account == "account" { Value } else { nil }
            if let pause = BeforeReadReturns { await pause(token) }
            return value
        }

        public async func SaveAsync(item SecretItem, value string, token CancellationToken) Task {
            if let error = Failure { throw error }
            if let pause = BeforeSave { await pause(token) }
            Value = value
        }

        public async func RemoveAsync(item SecretItem, token CancellationToken) Task {
            if let error = Failure { throw error }
            if let pause = BeforeRemove { await pause(token) }
            Value = nil
        }
    }
}
