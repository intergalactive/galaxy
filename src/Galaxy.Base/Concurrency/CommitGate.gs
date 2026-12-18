package Galaxy.Base.Concurrency

import System
import System.Runtime.ExceptionServices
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
        let work = BeginCommit(commit, cancellationToken)
        return await CompleteCommitAsync(work).ConfigureAwait(false)
    }

    private func BeginCommit(commit Func[CancellationToken, Task], cancellationToken CancellationToken) Task? {
        try {
            // Close may have won while this commit waited behind another.
            if Volatile.Read(in closed) != 0 {
                return nil
            }
            let pending = commit(cancellationToken)
            if pending == nil {
                throw InvalidOperationException("Commit delegate returned a null Task.")
            }
            return pending
        } catch (ex Exception) {
            let _ = mutex.Release()
            ExceptionDispatchInfo.Throw(ex)
            return nil
        }
    }

    private async func CompleteCommitAsync(work Task?) Task[bool] {
        try {
            if work == nil {
                return false
            }
            await work.ConfigureAwait(false)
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
    private let admissions AdmissionGate = AdmissionGate(true)

    public func TryBeginRegistration() AdmissionLease? -> admissions.TryAdmit()

    public func Close() -> admissions.Close()

    public func WaitForRegistrationsAsync(cancellationToken CancellationToken) Task ->
        admissions.WaitForDrainAsync(cancellationToken)

    public func CloseAndWaitAsync(cancellationToken CancellationToken) Task ->
        admissions.RetireAsync(cancellationToken)
}
