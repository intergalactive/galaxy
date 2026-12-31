package Galaxy.Base.Processes

import Galaxy.Base
import System
import System.Collections.Generic
import System.IO
import System.Runtime.ExceptionServices
import System.Threading
import System.Threading.Tasks

// One owner. Start both output pumps before writing driver input. Do not overlap
// lifecycle calls; cancellation of a root wait does not transfer cleanup ownership.
public class ProcessContainment : IAsyncDisposable {
    public prop RootPid int32 -> backend.RootPid
    public prop StandardInput Stream -> backend.StandardInput
    public prop StandardOutput Stream -> backend.StandardOutput
    public prop StandardError Stream -> backend.StandardError
    public prop Limitation string? -> backend.Limitation
    private let backend ContainmentBackend
    private var disposed bool
    private var drainConfirmed bool

    internal init(backend ContainmentBackend) {
        this.backend = backend
    }

    // An empty observation is not confirmation of cleanup; use TerminateAsync for that.
    public func GetLiveMembersAsync() Task[IReadOnlyList[int32]] ->
        GetLiveMembersAsync(CancellationToken.None)

    public async func GetLiveMembersAsync(cancellationToken CancellationToken) Task[IReadOnlyList[int32]] {
        return (await backend.SnapshotAsync(cancellationToken)).Members
    }

    public async func HasLiveOrUnresolvedMembersAsync(cancellationToken CancellationToken) Task[bool] {
        return (await backend.SnapshotAsync(cancellationToken)).HasLiveMembers
    }

    // Snapshot once; null means the root has not been observed exiting.
    public func TryGetExitCodeAsync() Task[int32?] -> TryGetExitCodeAsync(CancellationToken.None)

    public async func TryGetExitCodeAsync(token CancellationToken) Task[int32?] {
        return (await backend.SnapshotAsync(token)).ExitCode
    }

    public async func WaitForExitAsync(cancellationToken CancellationToken) Task[int32] {
        for {
            cancellationToken.ThrowIfCancellationRequested()
            let snapshot = await backend.SnapshotAsync(cancellationToken)
            if let exitCode = snapshot.ExitCode {
                return exitCode
            }
            await Task.Delay(20, cancellationToken)
        }
    }

    public func TerminateAsync(gracePeriod TimeSpan) Task -> TerminateAsync(gracePeriod, TimeProvider.System)

    internal async func TerminateAsync(gracePeriod TimeSpan, clock TimeProvider) Task {
        ValidateGracePeriod(gracePeriod)
        if drainConfirmed {
            return
        }
        if gracePeriod > TimeSpan.Zero && !OperatingSystem.IsWindows() {
            if await DrainPhaseAsync(false, gracePeriod, clock) == nil {
                drainConfirmed = true
                return
            }
        }
        if let unresolved = await DrainPhaseAsync(true, TimeSpan.FromSeconds(5), clock) {
            throw TimeoutException("Could not confirm process containment cleanup. $unresolved")
        }
        drainConfirmed = true
    }

    private func DrainPhaseAsync(hard bool, duration TimeSpan, clock TimeProvider) Task[string?] {
        let deadline = CancellationTokenSource(duration, clock)
        return EndDrainPhaseAsync(DrainTreeAsync(hard, deadline.Token, clock), deadline)
    }

    private async func EndDrainPhaseAsync(drain Task[string?], deadline CancellationTokenSource) Task[string?] {
        using let timer = deadline
        return await drain
    }

    private async func DrainTreeAsync(hard bool, token CancellationToken, clock TimeProvider) Task[string?] {
        var unresolved string? = "In-scope processes (root PID $RootPid) not observable."
        var signal = true
        for !token.IsCancellationRequested {
            if signal {
                await TrySignalAsync(backend.SignalAsync(hard, token))
            }
            unresolved = await UnconfirmedAsync(backend.SnapshotAsync(token))
            if unresolved == nil {
                return nil
            }
            signal = hard
            try { await Task.Delay(TimeSpan.FromMilliseconds(10), clock, token) }
            catch (OperationCanceledException) when token.IsCancellationRequested { break }
        }
        return unresolved
    }

    private async func TrySignalAsync(signal Task) Task {
        try {
            await signal
        } catch (IOException) { }
          catch (OperationCanceledException) { }
          catch (ObjectDisposedException) { }
    }

    private async func UnconfirmedAsync(read Task[ContainmentSnapshot]) Task[string?] {
        try {
            let snapshot = await read
            return if snapshot.HasLiveMembers { snapshot.DescribeSurvivors() } else { nil }
        } catch (ex IOException) {
            return "In-scope processes (root PID $RootPid) not observable: ${ex.Message}"
        } catch (OperationCanceledException) {
            return "In-scope processes (root PID $RootPid) not observable: supervisor did not respond."
        } catch (ObjectDisposedException) {
            return "In-scope processes (root PID $RootPid) not observable: supervisor connection closed."
        }
    }

    // The caller owns the pumps and their cancellation source. This method never
    // starts a competing read, nor waits for a pipe writer beyond the deadline.
    public func DrainOutputAsync(stdoutPump Task, stderrPump Task, timeout TimeSpan, clock TimeProvider? = nil) Task[bool] {
        ArgumentOutOfRangeException.ThrowIfLessThan(timeout, TimeSpan.Zero)
        let deadline = CancellationTokenSource(timeout, clock ?? TimeProvider.System)
        return DrainResultAsync(WaitForPumpsAsync(stdoutPump, stderrPump, deadline.Token), deadline)
    }

    private async func WaitForPumpsAsync(stdoutPump Task, stderrPump Task, token CancellationToken) Task {
        await stdoutPump.WaitAsync(token)
        await stderrPump.WaitAsync(token)
    }

    private async func DrainResultAsync(wait Task, timeout CancellationTokenSource) Task[bool] {
        using let deadline = timeout
        try {
            await wait
            return true
        } catch (ex OperationCanceledException) {
            if ex.CancellationToken == deadline.Token {
                return false
            }
            rethrow
        }
    }

    public func DisposeAsync() ValueTask -> DisposeAsync(TimeSpan.FromSeconds(5))

    public func DisposeAsync(gracePeriod TimeSpan) ValueTask {
        ValidateGracePeriod(gracePeriod)
        if disposed {
            return ValueTask.CompletedTask
        }
        let termination = TerminateAsync(gracePeriod)
        disposed = true
        return ValueTask(DisposeCoreAsync(termination))
    }

    private async func DisposeCoreAsync(termination Task) Task {
        var failure Exception? = nil
        try {
            await termination
        } catch (ex Exception) {
            failure = ex
        }
        await FinishReleaseAsync(backend.ReleaseAsync(), failure)
    }

    private async func FinishReleaseAsync(release Task, terminationFailure Exception?) Task {
        try {
            await release
        } catch (ex Exception) {
            if let original = terminationFailure {
                if !Object.ReferenceEquals(original, ex) {
                    throw AggregateException("Process containment termination and release both failed.", original, ex)
                }
            }
            rethrow
        }
        if let original = terminationFailure {
            ExceptionDispatchInfo.Throw(original)
        }
    }

    shared {
        private func ValidateGracePeriod(gracePeriod TimeSpan) {
            ArgumentOutOfRangeException.ThrowIfLessThan(gracePeriod, TimeSpan.Zero)
            ArgumentOutOfRangeException.ThrowIfGreaterThan(gracePeriod, TimeSpan.FromSeconds(5))
        }

        // The supervisor executable handles SupervisorArgument before normal startup.
        public func StartAsync(driver ContainmentLaunch, host ContainmentLaunch,
                               cancellationToken CancellationToken) Task[ProcessContainment] ->
            StartAsync(driver, host, cancellationToken, nil)

        public async func StartAsync(driver ContainmentLaunch, host ContainmentLaunch, cancellationToken CancellationToken,
                                     unixPipeDirectory string?) Task[ProcessContainment] {
            ArgumentNullException.ThrowIfNull(driver)
            ArgumentNullException.ThrowIfNull(host)
            cancellationToken.ThrowIfCancellationRequested()
            if OperatingSystem.IsWindows() || OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() {
                return ProcessContainment(await ContainmentSupervisor.StartAsync(driver, host, cancellationToken, unixPipeDirectory))
            }
            throw PlatformNotSupportedException()
        }

        public const SupervisorArgument string = "--galaxy-containment-supervisor"
        public const SupervisorVersionArgument string = "--version"

        @ProcessGlobalMutator
        public func RunSupervisorAsync(pipeName string) Task[int32] {
            if OperatingSystem.IsWindows() {
                return WindowsContainment.SuperviseAsync(pipeName)
            }
            if !OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS() {
                throw PlatformNotSupportedException()
            }
            return ContainmentSupervisor.SuperviseUnixAsync(pipeName)
        }
    }
}

internal interface ContainmentBackend {
    prop RootPid int32 { get; }
    prop StandardInput Stream { get; }
    prop StandardOutput Stream { get; }
    prop StandardError Stream { get; }
    prop Limitation string? { get; }
    func SnapshotAsync(token CancellationToken = default(CancellationToken)) Task[ContainmentSnapshot];
    func SignalAsync(hard bool, token CancellationToken = default(CancellationToken)) Task;
    func ReleaseAsync() Task;
}

internal class ContainmentSnapshot {
    internal let ExitCode int32?
    internal let Members IReadOnlyList[int32]
    internal let HasLiveMembers bool
    internal let Suspected IReadOnlyList[int32]
    private let possiblyMore bool

    internal init(exitCode int32?, members IReadOnlyList[int32], possiblyMore bool, suspected IReadOnlyList[int32]? = nil) {
        ExitCode = exitCode
        Members = members
        Suspected = suspected ?? Array.Empty[int32]()
        this.possiblyMore = possiblyMore
        HasLiveMembers = possiblyMore || members.Count != 0 || Suspected.Count != 0
    }

    internal func DescribeSurvivors() string {
        let members = String.Join(", ", Members)
        let suspected = String.Join(", ", Suspected)
        let visibility = if possiblyMore { " Other in-scope processes could not be ruled out." } else { "" }
        return "Observed survivors: [$members]; unresolved PIDs: [$suspected].$visibility"
    }
}
