package Galaxy.Base.Processes

import Galaxy.Base
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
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

    private init(backend ContainmentBackend) {
        this.backend = backend
    }

    public async func GetLiveMembersAsync() Task[IReadOnlyList[int32]] {
        return (await backend.SnapshotAsync()).Members
    }

    public async func WaitForExitAsync(cancellationToken CancellationToken) Task[int32] {
        for {
            cancellationToken.ThrowIfCancellationRequested()
            let snapshot = await backend.SnapshotAsync()
            if let exitCode = snapshot.ExitCode {
                return exitCode
            }
            await Task.Delay(20, cancellationToken)
        }
    }

    public async func TerminateAsync(gracePeriod TimeSpan) Task {
        ArgumentOutOfRangeException.ThrowIfLessThan(gracePeriod, TimeSpan.Zero)
        ArgumentOutOfRangeException.ThrowIfGreaterThan(gracePeriod, TimeSpan.FromSeconds(5))
        if !(await backend.SnapshotAsync()).HasLiveMembers {
            return
        }
        await backend.SignalAsync(false)
        let graceful = Stopwatch.StartNew()
        for graceful.Elapsed < gracePeriod {
            if !(await backend.SnapshotAsync()).HasLiveMembers {
                return
            }
            await Task.Delay(10)
        }

        let hard = Stopwatch.StartNew()
        for {
            await backend.SignalAsync(true)
            if !(await backend.SnapshotAsync()).HasLiveMembers {
                return
            }
            if hard.Elapsed >= TimeSpan.FromSeconds(5) {
                throw TimeoutException("Could not confirm process containment cleanup.")
            }
            await Task.Delay(10)
        }
    }

    // The caller owns the pumps and their cancellation source. This method never
    // starts a competing read, nor waits for a pipe writer beyond the deadline.
    public async func DrainOutputAsync(stdoutPump Task, stderrPump Task, timeout TimeSpan) Task[bool] {
        ArgumentOutOfRangeException.ThrowIfLessThan(timeout, TimeSpan.Zero)
        using let deadline = CancellationTokenSource(timeout)
        try {
            await stdoutPump.WaitAsync(deadline.Token)
            await stderrPump.WaitAsync(deadline.Token)
            return true
        } catch (ex OperationCanceledException) when ex.CancellationToken == deadline.Token {
            return false
        }
    }

    public async func DisposeAsync() ValueTask {
        if disposed {
            return
        }
        disposed = true
        try {
            await TerminateAsync(TimeSpan.FromSeconds(5))
        } finally {
            await backend.ReleaseAsync()
        }
    }

    shared {
        // On Unix, unixHost re-enters the owning executable, which must dispatch
        // UnixSupervisorArgument to RunUnixSupervisorAsync before normal startup.
        public async func StartAsync(driver ProcessStartInfo, unixHost ProcessStartInfo?,
                                      cancellationToken CancellationToken) Task[ProcessContainment] {
            ArgumentNullException.ThrowIfNull(driver)
            if !Path.IsPathFullyQualified(driver.FileName) {
                throw ArgumentException("Containment requires an absolute executable path.", nameof(driver))
            }
            if driver.UseShellExecute || driver.Arguments.Length != 0 {
                throw ArgumentException("Containment requires direct launch using ArgumentList.", nameof(driver))
            }
            if driver.FileName.Contains('\0') || driver.WorkingDirectory.Contains('\0') {
                throw ArgumentException("Process launch strings cannot contain NUL.", nameof(driver))
            }
            for argument in driver.ArgumentList {
                if argument.Contains('\0') {
                    throw ArgumentException("Process launch strings cannot contain NUL.", nameof(driver))
                }
            }
            for entry in driver.Environment {
                if entry.Key.Contains('\0') || (entry.Value?.Contains('\0') ?? false) {
                    throw ArgumentException("Process launch strings cannot contain NUL.", nameof(driver))
                }
            }
            cancellationToken.ThrowIfCancellationRequested()
            if OperatingSystem.IsWindows() {
                return ProcessContainment(await WindowsContainment.StartAsync(driver, cancellationToken))
            }
            if OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() {
                if unixHost == nil {
                    throw ArgumentNullException(nameof(unixHost))
                }
                return ProcessContainment(await UnixContainment.StartAsync(driver, unixHost, cancellationToken))
            }
            throw PlatformNotSupportedException()
        }

        public const UnixSupervisorArgument string = "--galaxy-containment-supervisor"

        @ProcessGlobalMutator
        public async func RunUnixSupervisorAsync(pipeName string) Task[int32] {
            if !OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS() {
                throw PlatformNotSupportedException()
            }
            return await UnixContainment.SuperviseAsync(pipeName)
        }
    }
}

internal interface ContainmentBackend {
    prop RootPid int32 { get; }
    prop StandardInput Stream { get; }
    prop StandardOutput Stream { get; }
    prop StandardError Stream { get; }
    prop Limitation string? { get; }
    func SnapshotAsync() Task[ContainmentSnapshot];
    func SignalAsync(hard bool) Task;
    func ReleaseAsync() Task;
}

internal class ContainmentSnapshot {
    internal let ExitCode int32?
    internal let Members IReadOnlyList[int32]
    internal let HasLiveMembers bool

    internal init(exitCode int32?, members IReadOnlyList[int32], possiblyMore bool) {
        ExitCode = exitCode
        Members = members
        HasLiveMembers = possiblyMore || members.Count != 0
    }
}
