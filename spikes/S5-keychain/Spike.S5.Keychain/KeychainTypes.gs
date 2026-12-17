package Galaxy.Spikes.S5.Keychain

import System
import System.Threading
import System.Threading.Tasks

public enum KeychainStatus {
    Success,
    NotFound,
    Unavailable,
    TimedOut,
    SecretTooLarge,
    Error
}

public data class KeychainResult(
    Status KeychainStatus,
    Secret string?,
    Message string,
    NativeErrorCode int32
) {
    public prop IsSuccess bool -> Status == KeychainStatus.Success
    public prop IsUnavailable bool -> Status == KeychainStatus.Unavailable || Status == KeychainStatus.TimedOut

    shared {
        public func Ok(message string) KeychainResult ->
            KeychainResult(KeychainStatus.Success, nil, message, 0)

        public func Found(secret string) KeychainResult ->
            KeychainResult(KeychainStatus.Success, secret, "Secret retrieved.", 0)

        public func NotFound(message string) KeychainResult ->
            KeychainResult(KeychainStatus.NotFound, nil, message, 0)

        public func Unavailable(message string, nativeErrorCode int32) KeychainResult ->
            KeychainResult(KeychainStatus.Unavailable, nil, message, nativeErrorCode)

        public func Unavailable(message string) KeychainResult ->
            KeychainResult(KeychainStatus.Unavailable, nil, message, 0)

        public func TimedOut(message string) KeychainResult ->
            KeychainResult(KeychainStatus.TimedOut, nil, message, 0)

        public func SecretTooLarge(message string, nativeErrorCode int32) KeychainResult ->
            KeychainResult(KeychainStatus.SecretTooLarge, nil, message, nativeErrorCode)

        public func Failed(status KeychainStatus, message string, nativeErrorCode int32) KeychainResult ->
            KeychainResult(status, nil, message, nativeErrorCode)

        public func Failed(status KeychainStatus, message string) KeychainResult ->
            KeychainResult(status, nil, message, 0)
    }
}

public interface IKeychainBackend {
    prop Name string { get; }
    func Probe() KeychainResult;
    func Put(service string, account string, secret string) KeychainResult;
    func Get(service string, account string) KeychainResult;
    func Delete(service string, account string) KeychainResult;
}

public shared class KeychainProcessLock {
    public let Shared SemaphoreSlim = SemaphoreSlim(1, 1)
}

public class KeychainClient {
    public const DefaultTimeoutSeconds int32 = 5

    private let backend IKeychainBackend
    private let timeProvider TimeProvider
    private let timeout TimeSpan
    private let processLock SemaphoreSlim

    public prop BackendName string -> backend.Name
    public prop Timeout TimeSpan -> timeout

    public init(backend IKeychainBackend) {
        ArgumentNullException.ThrowIfNull(backend)
        this.backend = backend
        this.timeProvider = TimeProvider.System
        this.timeout = TimeSpan.FromSeconds(DefaultTimeoutSeconds)
        this.processLock = KeychainProcessLock.Shared
    }

    public init(backend IKeychainBackend, timeProvider TimeProvider) {
        ArgumentNullException.ThrowIfNull(backend)
        ArgumentNullException.ThrowIfNull(timeProvider)
        this.backend = backend
        this.timeProvider = timeProvider
        this.timeout = TimeSpan.FromSeconds(DefaultTimeoutSeconds)
        this.processLock = KeychainProcessLock.Shared
    }

    public init(backend IKeychainBackend, timeProvider TimeProvider, timeout TimeSpan, processLock SemaphoreSlim?) {
        ArgumentNullException.ThrowIfNull(backend)
        ArgumentNullException.ThrowIfNull(timeProvider)
        if timeout <= TimeSpan.Zero {
            throw ArgumentOutOfRangeException("timeout", "Timeout must be positive.")
        }
        this.backend = backend
        this.timeProvider = timeProvider
        this.timeout = timeout
        this.processLock = processLock ?? KeychainProcessLock.Shared
    }

    public func ProbeAsync() Task[KeychainResult] {
        return ExecuteAsync("probe", () -> backend.Probe())
    }

    public func PutAsync(service string, account string, secret string) Task[KeychainResult] {
        if let validationError = ValidateServiceAccount(service, account) {
            return Task.FromResult(validationError)
        }
        if secret == nil {
            return Task.FromResult(KeychainResult.Failed(KeychainStatus.Error, "Secret must not be null."))
        }
        return ExecuteAsync("put", () -> backend.Put(service, account, secret))
    }

    public func GetAsync(service string, account string) Task[KeychainResult] {
        if let validationError = ValidateServiceAccount(service, account) {
            return Task.FromResult(validationError)
        }
        return ExecuteAsync("get", () -> backend.Get(service, account))
    }

    public func DeleteAsync(service string, account string) Task[KeychainResult] {
        if let validationError = ValidateServiceAccount(service, account) {
            return Task.FromResult(validationError)
        }
        return ExecuteAsync("delete", () -> backend.Delete(service, account))
    }

    public func Probe() KeychainResult -> ProbeAsync().GetAwaiter().GetResult()
    public func Put(service string, account string, secret string) KeychainResult -> PutAsync(service, account, secret).GetAwaiter().GetResult()
    public func Get(service string, account string) KeychainResult -> GetAsync(service, account).GetAwaiter().GetResult()
    public func Delete(service string, account string) KeychainResult -> DeleteAsync(service, account).GetAwaiter().GetResult()

    private func ValidateServiceAccount(service string, account string) KeychainResult? {
        if string.IsNullOrEmpty(service) {
            return KeychainResult.Failed(KeychainStatus.Error, "Service name must be non-empty.")
        }
        if string.IsNullOrEmpty(account) {
            return KeychainResult.Failed(KeychainStatus.Error, "Account name must be non-empty.")
        }
        if service.Contains('\0') || account.Contains('\0') {
            return KeychainResult.Failed(KeychainStatus.Error, "Service and account names must not contain NUL characters.")
        }
        return nil
    }

    private async func ExecuteAsync(operationName string, operation Func[KeychainResult]) Task[KeychainResult] {
        var timerFired = 0
        using let timeoutCts = CancellationTokenSource()
        using let timer = timeProvider.CreateTimer(
            (_) -> {
                if Interlocked.CompareExchange(ref timerFired, 1, 0) == 0 {
                    try {
                        timeoutCts.Cancel()
                    } catch (ObjectDisposedException) { }
                }
            },
            nil,
            timeout,
            System.Threading.Timeout.InfiniteTimeSpan
        )

        var acquired = false
        try {
            await processLock.WaitAsync(timeoutCts.Token).ConfigureAwait(false)
            acquired = true
        } catch (OperationCanceledException) {
            let _ = Interlocked.Exchange(ref timerFired, 1)
            timer.Dispose()
            return KeychainResult.TimedOut(
                "Keychain $operationName timed out after ${timeout.TotalSeconds:0.###}s while waiting for the process-wide lock."
            )
        }

        if timeoutCts.IsCancellationRequested {
            let _ = processLock.Release()
            let _ = Interlocked.Exchange(ref timerFired, 1)
            timer.Dispose()
            return KeychainResult.TimedOut(
                "Keychain $operationName timed out after ${timeout.TotalSeconds:0.###}s before entering native backend."
            )
        }

        let opTcs = TaskCompletionSource[KeychainResult](TaskCreationOptions.RunContinuationsAsynchronously)
        var threadStarted = false
        try {
            let worker = Thread(() -> {
                try {
                    let result = operation()
                    let _ = opTcs.TrySetResult(result)
                } catch (ex Exception) {
                    let _ = opTcs.TrySetResult(
                        KeychainResult.Failed(
                            KeychainStatus.Error,
                            "Unhandled exception in keychain $operationName: ${ex.GetType().Name}: ${ex.Message}"
                        )
                    )
                } finally {
                    // Held until the underlying native keychain call actually returns,
                    // even if the caller already gave up waiting at the 5 s boundary.
                    let _ = processLock.Release()
                }
            })
            worker.IsBackground = true
            worker.Name = "Galaxy.Keychain.$operationName"
            worker.Start()
            threadStarted = true
        } finally {
            if acquired && !threadStarted {
                let _ = processLock.Release()
            }
        }

        try {
            return await opTcs.Task.WaitAsync(timeoutCts.Token).ConfigureAwait(false)
        } catch (OperationCanceledException) {
            return KeychainResult.TimedOut(
                "Keychain $operationName timed out after ${timeout.TotalSeconds:0.###}s; native call remains serialized until it returns."
            )
        } finally {
            let _ = Interlocked.Exchange(ref timerFired, 1)
            timer.Dispose()
        }
    }
}
