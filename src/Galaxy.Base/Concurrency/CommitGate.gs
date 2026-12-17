package Galaxy.Base.Concurrency

import System
import System.Threading
import System.Threading.Tasks

public class CommitGate {
    private let mutex SemaphoreSlim = SemaphoreSlim(1, 1)
    private var closed int32 = 0

    public func Close() {
        let _ = Interlocked.Exchange(ref closed, 1)
    }

    public async func TryCommitAsync(
        commit Func[CancellationToken, Task],
        cancellationToken CancellationToken
    ) Task[bool] {
        ArgumentNullException.ThrowIfNull(commit, "commit")
        if Volatile.Read(in closed) != 0 {
            return false
        }
        await mutex.WaitAsync(cancellationToken).ConfigureAwait(false)
        try {
            // Close may have won while this commit waited behind another.
            if Volatile.Read(in closed) != 0 {
                return false
            }
            await commit(cancellationToken).ConfigureAwait(false)
            return true
        } finally {
            let _ = mutex.Release()
        }
    }

    public async func WaitForCommitsAsync(cancellationToken CancellationToken) Task {
        await mutex.WaitAsync(cancellationToken).ConfigureAwait(false)
        let _ = mutex.Release()
    }
}

// Registrations may overlap, unlike commits. Keep the guard across the whole await.
public class RegistrationGate {
    private let admissions AdmissionGate = AdmissionGate()

    public func TryBeginRegistration() AdmissionLease? -> admissions.TryAdmit()

    public func Close() -> admissions.Close()

    public func WaitForRegistrationsAsync(cancellationToken CancellationToken) Task ->
        admissions.WaitForDrainAsync(cancellationToken)

    public func CloseAndWaitAsync(cancellationToken CancellationToken) Task ->
        admissions.RetireAsync(cancellationToken)
}
