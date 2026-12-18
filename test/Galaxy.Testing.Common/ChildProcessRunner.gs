package Galaxy.Testing.Common

import Galaxy.Base.Time
import Microsoft.Win32.SafeHandles
import System
import System.Collections
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.Runtime.ExceptionServices
import System.Runtime.InteropServices
import System.Text
import System.Threading
import System.Threading.Tasks

public class ChildProcessOptions {
    public prop FileName string
    public prop Arguments List[string]
    public prop WorkingDirectory string?
    public prop EnvironmentVariables Dictionary[string, string?]
    public prop StdinBytes ([]uint8)?
    public prop Timeout TimeSpan?
    public prop TimeProvider TimeProvider?
    public prop EnableClockHook bool
    public prop OnStdoutLine Action[string]?
    public prop OnStderrLine Action[string]?

    public init(fileName string) {
        ArgumentException.ThrowIfNullOrWhiteSpace(fileName, "fileName")
        FileName = fileName
        Arguments = List[string]()
        WorkingDirectory = nil
        EnvironmentVariables = Dictionary[string, string?](StringComparer.Ordinal)
        StdinBytes = nil
        Timeout = nil
        TimeProvider = nil
        EnableClockHook = false
        OnStdoutLine = nil
        OnStderrLine = nil
    }
}

public class ChildProcessResult {
    public prop ExitCode int32
    public prop TimedOut bool
    public prop StdoutBytes []uint8
    public prop StderrBytes []uint8
    public prop StdoutUtf8 string -> Encoding.UTF8.GetString(StdoutBytes)
    public prop StderrUtf8 string -> Encoding.UTF8.GetString(StderrBytes)

    public init(exitCode int32, timedOut bool, stdoutBytes []uint8, stderrBytes []uint8) {
        ExitCode = exitCode
        TimedOut = timedOut
        StdoutBytes = stdoutBytes
        StderrBytes = stderrBytes
    }
}

internal class SafeUnixChildHandle : SafeHandleZeroOrMinusOneIsInvalid {
    public init() : base(true) { }

    public init(pid int32) : base(true) {
        SetHandle(nint(pid))
    }

    protected override func ReleaseHandle() bool {
        let pid = int32(handle)
        if pid > 1 {
            try {
                let _ = UnixPosixNative.Kill(-pid, UnixPosixNative.SigKill)
            } catch (Exception) { }
            try {
                let _ = UnixPosixNative.Kill(pid, UnixPosixNative.SigKill)
            } catch (Exception) { }
            let _ = ChildProcessRunner.WaitPidLoop(pid)
        }
        return true
    }
}

internal class UnixChildReservation : IDisposable {
    private let pid int32
    private let handle SafeUnixChildHandle
    private var exitTask Task[int32]? = nil
    private var reaped int32 = 0

    public init(pid int32) {
        this.pid = pid
        handle = SafeUnixChildHandle(pid)
    }

    public func AttachExitTask(task Task[int32]) {
        exitTask = task
    }

    public func KillProcessGroup() {
        if handle.IsClosed || handle.IsInvalid {
            return
        }
        var addedRef = false
        try {
            handle.DangerousAddRef(ref addedRef)
            // SafeHandle refcount guarantees waitpid() cannot reap pid while SIGKILL is in flight,
            // so pid/pgid cannot have been recycled by the OS kernel. Signal both -pid and +pid
            // in case the child escaped its process group via setpgid().
            let _ = UnixPosixNative.Kill(-pid, UnixPosixNative.SigKill)
            let _ = UnixPosixNative.Kill(pid, UnixPosixNative.SigKill)
        } catch (ObjectDisposedException) {
        } catch (Exception) {
        } finally {
            if addedRef {
                handle.DangerousRelease()
            }
        }
    }

    public func TerminateAndReap() {
        if Interlocked.Exchange(ref reaped, 1) != 0 {
            return
        }
        KillProcessGroup()
        if let task = exitTask {
            try {
                let _ = task.Wait(1000)
            } catch (Exception) { }
        }
        handle.Dispose()
    }

    public func Dispose() {
        TerminateAndReap()
    }
}

public class RunningChildProcess : IDisposable, IAsyncDisposable {
    private const StateRunning int32 = 0
    private const StateCompleted int32 = 1
    private const StateTimedOut int32 = 2
    private const OutputDrainGraceMilliseconds int32 = 500

    private let process Process?
    private let processId int32
    private let unixReservation UnixChildReservation?
    private let unixExitTask Task[int32]?
    private let stdoutStream Stream
    private let stderrStream Stream
    private let stdinWriter StreamWriter?
    private let stdinStream Stream?
    private let stdinCts CancellationTokenSource
    private let outputDrainCts CancellationTokenSource
    private let disposeCts CancellationTokenSource
    private let stdoutTask Task[[]uint8]
    private let stderrTask Task[[]uint8]
    private let stdinTask Task
    private let clockServer ClockHookServer?
    private let windowsJob WindowsJobObject?
    private let runId string
    private var timeoutTimer ITimer? = nil
    private let completionTask Task[ChildProcessResult]
    private var state int32 = StateRunning
    private var disposed int32 = 0

    public prop ProcessId int32 -> processId
    public prop ClockServer ClockHookServer? -> clockServer
    public prop IsCompleted bool -> completionTask.IsCompleted
    public prop HasRootExited bool {
        get {
            if let reaper = unixExitTask {
                return reaper.IsCompleted
            }
            if let proc = process {
                try {
                    return proc.HasExited
                } catch (Exception) {
                    return true
                }
            }
            return true
        }
    }

    internal init(
        process Process?,
        processId int32,
        unixReservation UnixChildReservation?,
        unixExitTask Task[int32]?,
        stdoutStream Stream,
        stderrStream Stream,
        stdinWriter StreamWriter?,
        stdinStream Stream?,
        stdinCts CancellationTokenSource,
        outputDrainCts CancellationTokenSource,
        disposeCts CancellationTokenSource,
        stdoutTask Task[[]uint8],
        stderrTask Task[[]uint8],
        stdinBytes ([]uint8)?,
        clockServer ClockHookServer?,
        windowsJob WindowsJobObject?,
        runId string,
        timeout TimeSpan?,
        timeProvider TimeProvider?
    ) {
        this.process = process
        this.processId = processId
        this.unixReservation = unixReservation
        this.unixExitTask = unixExitTask
        this.stdoutStream = stdoutStream
        this.stderrStream = stderrStream
        this.stdinWriter = stdinWriter
        this.stdinStream = stdinStream
        this.stdinCts = stdinCts
        this.outputDrainCts = outputDrainCts
        this.disposeCts = disposeCts
        this.stdoutTask = stdoutTask
        this.stderrTask = stderrTask
        this.clockServer = clockServer
        this.windowsJob = windowsJob
        this.runId = runId

        try {
            if timeout != nil && timeout.Value != Timeout.InfiniteTimeSpan {
                let tp = timeProvider ?? TimeProvider.System
                timeoutTimer = tp.CreateTimer((_) -> OnTimeout(), nil, timeout.Value, Timeout.InfiniteTimeSpan)
            }

            if let bytes = stdinBytes, let stream = stdinStream {
                let stdinToken = stdinCts.Token
                let capturedWriter = stdinWriter
                stdinTask = Task.Run(() -> PumpStdinAsync(capturedWriter, stream, bytes, stdinToken))
            } else {
                stdinTask = Task.CompletedTask
            }

            let exitToken = disposeCts.Token
            completionTask = MonitorCompletionAsync(exitToken)
        } catch (Exception) {
            try {
                timeoutTimer?.Dispose()
            } catch (Exception) { }
            rethrow
        }
    }

    private async func PumpStdinAsync(
        writer StreamWriter?,
        stream Stream,
        bytes []uint8,
        cancellationToken CancellationToken
    ) Task {
        try {
            await stream.WriteAsync(bytes, 0, bytes.Length, cancellationToken)
            await stream.FlushAsync(cancellationToken)
        } catch (OperationCanceledException) {
        } catch (IOException) {
        } catch (ObjectDisposedException) {
        } catch (InvalidOperationException) {
        } finally {
            try {
                if let w = writer {
                    w.Close()
                } else {
                    stream.Dispose()
                }
            } catch (Exception) { }
        }
    }

    private async func WaitForProcessExitSafeAsync(exitToken CancellationToken) Task {
        try {
            if let proc = process {
                await proc.WaitForExitAsync(exitToken)
            } else if let reaper = unixExitTask {
                let _ = await reaper.WaitAsync(exitToken)
            }
        } catch (OperationCanceledException) {
        } catch (ObjectDisposedException) {
        } catch (InvalidOperationException) {
        } catch (Exception) { }
    }

    private async func MonitorCompletionAsync(exitToken CancellationToken) Task[ChildProcessResult] {
        let exitTask = WaitForProcessExitSafeAsync(exitToken)
        var exitPending = true
        var stdoutPending = true
        var stderrPending = true
        var stdinPending = !stdinTask.IsCompleted
        var drainFault Exception? = nil

        // Observe drain callback faults both BEFORE and AFTER root process exit so a failing
        // OnStdoutLine/OnStderrLine callback never hangs while the other stream, stdin, or an orphan stays open.
        while exitPending || stdoutPending || stderrPending || stdinPending {
            let pending = List[Task]()
            if exitPending {
                pending.Add(exitTask)
            }
            if stdoutPending {
                pending.Add(stdoutTask)
            }
            if stderrPending {
                pending.Add(stderrTask)
            }
            if stdinPending {
                pending.Add(stdinTask)
            }

            let winner = await Task.WhenAny(pending)
            if Object.ReferenceEquals(winner, exitTask) {
                exitPending = false
            } else if Object.ReferenceEquals(winner, stdoutTask) {
                stdoutPending = false
                if stdoutTask.IsFaulted {
                    drainFault = stdoutTask.Exception?.GetBaseException()
                    break
                }
            } else if Object.ReferenceEquals(winner, stderrTask) {
                stderrPending = false
                if stderrTask.IsFaulted {
                    drainFault = stderrTask.Exception?.GetBaseException()
                    break
                }
            } else if Object.ReferenceEquals(winner, stdinTask) {
                stdinPending = false
            }
        }

        if let fault = drainFault {
            await CleanupAfterDrainFaultAsync(exitTask)
            ExceptionDispatchInfo.Capture(fault).Throw()
        }

        let stdoutBytes = await stdoutTask
        let stderrBytes = await stderrTask

        let previous = Interlocked.CompareExchange(ref state, StateCompleted, StateRunning)
        timeoutTimer?.Dispose()

        let wasTimedOut = previous == StateTimedOut || Volatile.Read(in state) == StateTimedOut
        var exitCode = -1
        try {
            if let proc = process {
                exitCode = proc.ExitCode
            } else if let reaper = unixExitTask {
                if reaper.IsCompletedSuccessfully {
                    exitCode = reaper.Result
                }
            }
        } catch (Exception) { }

        return ChildProcessResult(exitCode, wasTimedOut, stdoutBytes, stderrBytes)
    }

    private async func CleanupAfterDrainFaultAsync(exitTask Task) Task {
        let _ = Interlocked.CompareExchange(ref state, StateTimedOut, StateRunning)
        timeoutTimer?.Dispose()
        await RunBlockingCleanup(() -> {
            CancelAndCloseStdin()
            KillProcessTree()
            CancelAndCloseOutputStreams()
        })
        try {
            let _ = await Task.WhenAny(exitTask, Task.Delay(5000))
        } catch (Exception) { }
        try {
            await stdinTask
        } catch (Exception) { }
        try {
            let _ = await stdoutTask
        } catch (Exception) { }
        try {
            let _ = await stderrTask
        } catch (Exception) { }
    }

    private func OnTimeout() {
        if Interlocked.CompareExchange(ref state, StateTimedOut, StateRunning) != StateRunning {
            return
        }
        CancelAndCloseStdin()
        KillProcessTree()
        let _ = Task.Run(() -> EnforceOutputDrainGraceAsync())
    }

    private async func EnforceOutputDrainGraceAsync() Task {
        let bothOutputs = Task.WhenAll(stdoutTask, stderrTask)
        let completed = await Task.WhenAny(bothOutputs, Task.Delay(OutputDrainGraceMilliseconds))
        if !Object.ReferenceEquals(completed, bothOutputs) {
            CancelAndCloseOutputStreams()
        }
        // Always observe bothOutputs so any faulted drain task never raises UnobservedTaskException.
        try {
            let _ = await bothOutputs
        } catch (Exception) { }
    }

    private func CancelAndCloseStdin() {
        try {
            stdinCts.Cancel()
        } catch (ObjectDisposedException) { }
        try {
            stdinStream?.Dispose()
        } catch (Exception) { }
        try {
            stdinWriter?.Close()
        } catch (Exception) { }
    }

    private func CancelAndCloseOutputStreams() {
        try {
            outputDrainCts.Cancel()
        } catch (ObjectDisposedException) { }
        try {
            stdoutStream.Dispose()
        } catch (Exception) { }
        try {
            stderrStream.Dispose()
        } catch (Exception) { }
    }

    public func KillProcessTree() {
        windowsJob?.TerminateAndClose()
        unixReservation?.KillProcessGroup()
        if let proc = process {
            try {
                if !proc.HasExited {
                    proc.Kill(true)
                }
            } catch (InvalidOperationException) {
            } catch (Exception) { }
        }
        ChildProcessRunner.KillTaggedDescendants(runId)
    }

    public func WaitForExitAsync() Task[ChildProcessResult] -> completionTask

    public func DisposeAsync() ValueTask {
        // Cleanup may wait for Unix reaping, a descendant scan, or a clock-hook socket.
        return ValueTask(RunBlockingCleanup(() -> Dispose()))
    }

    private func RunBlockingCleanup(cleanup Action) Task {
        return Task.Factory.StartNew(cleanup, CancellationToken.None,
            TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        timeoutTimer?.Dispose()
        // Terminate any live process/descendant tree BEFORE cancelling disposeCts so
        // cancellation cannot race with MonitorCompletionAsync before cleanup runs.
        KillProcessTree()
        try {
            disposeCts.Cancel()
        } catch (ObjectDisposedException) { }
        CancelAndCloseStdin()
        CancelAndCloseOutputStreams()
        // Reap the reserved Unix leader zombie only after terminating the process group.
        unixReservation?.TerminateAndReap()
        windowsJob?.Dispose()
        clockServer?.Dispose()
        try {
            process?.Dispose()
        } catch (Exception) { }
        try {
            stdinCts.Dispose()
        } catch (Exception) { }
        try {
            outputDrainCts.Dispose()
        } catch (Exception) { }
        try {
            disposeCts.Dispose()
        } catch (Exception) { }
    }
}

public shared class ChildProcessRunner {
    private const RunIdEnvironmentVariable string = "GALAXY_TEST_CHILD_RUN_ID"
    private let unixSpawnLock object = Object()

    public func Start(options ChildProcessOptions) RunningChildProcess {
        ArgumentNullException.ThrowIfNull(options)

        if options.Timeout != nil {
            let timeoutValue = options.Timeout.Value
            if timeoutValue != Timeout.InfiniteTimeSpan && timeoutValue < TimeSpan.Zero {
                throw ArgumentOutOfRangeException("options", "Timeout must be non-negative or Timeout.InfiniteTimeSpan.")
            }
        }

        if options.EnableClockHook {
            if !(options.TimeProvider is ManualTimeProvider) {
                throw InvalidOperationException("EnableClockHook requires options.TimeProvider to be a ManualTimeProvider.")
            }
        }

        var clockServer ClockHookServer? = nil
        if options.EnableClockHook {
            if options.TimeProvider is ManualTimeProvider manualClock {
                clockServer = ClockHookServer(manualClock)
            }
        }

        let runId = Guid.NewGuid().ToString("N")
        if OperatingSystem.IsWindows() {
            return StartWindowsInJob(options, clockServer, runId)
        }
        return StartUnixInProcessGroup(options, clockServer, runId)
    }

    private func StartUnixInProcessGroup(
        options ChildProcessOptions,
        clockServer ClockHookServer?,
        runId string
    ) RunningChildProcess {
        let env = Dictionary[string, string](StringComparer.Ordinal)
        let currentEnv = Environment.GetEnvironmentVariables()
        for entryObj in currentEnv {
            let entry = cast[DictionaryEntry](entryObj)
            if entry.Key is string key && entry.Value is string val {
                env[key] = val
            }
        }
        for kv in options.EnvironmentVariables {
            if let value = kv.Value {
                env[kv.Key] = value
            } else {
                let _ = env.Remove(kv.Key)
            }
        }
        // Apply runner-owned environment variables after caller overrides so they cannot be clobbered.
        env[RunIdEnvironmentVariable] = runId
        if let server = clockServer {
            env[RuntimeClock.HookEnvironmentVariable] = server.EndpointSpec
        }

        let argvStrings = List[string]()
        argvStrings.Add(options.FileName)
        for arg in options.Arguments {
            argvStrings.Add(arg)
        }

        let envStrings = List[string]()
        for kv in env {
            envStrings.Add("${kv.Key}=${kv.Value}")
        }

        var stdoutRead = -1
        var stdoutWrite = -1
        var stderrRead = -1
        var stderrWrite = -1
        var stdinRead = -1
        var stdinWrite = -1
        var childPid = 0
        var unixReservation UnixChildReservation? = nil
        var stdoutStream Stream? = nil
        var stderrStream Stream? = nil
        var stdinStream Stream? = nil
        var stdinCts CancellationTokenSource? = nil
        var outputDrainCts CancellationTokenSource? = nil
        var disposeCts CancellationTokenSource? = nil

        var fileBuf = IntPtr.Zero
        var devNullBuf = IntPtr.Zero
        var cwdBuf = IntPtr.Zero
        var actionsBuf = IntPtr.Zero
        var actionsInitialized = false
        var attrBuf = IntPtr.Zero
        var attrInitialized = false
        let allocatedUtf8 = List[nint]()
        var argvPtrs = IntPtr.Zero
        var envpPtrs = IntPtr.Zero

        try {
            fileBuf = Marshal.StringToCoTaskMemUTF8(options.FileName)
            devNullBuf = Marshal.StringToCoTaskMemUTF8("/dev/null")
            if let wd = options.WorkingDirectory {
                cwdBuf = Marshal.StringToCoTaskMemUTF8(wd)
            }
            argvPtrs = AllocNativeStringArray(argvStrings, allocatedUtf8)
            envpPtrs = AllocNativeStringArray(envStrings, allocatedUtf8)

            // 512 bytes safely exceeds posix_spawn_file_actions_t and posix_spawnattr_t across glibc, musl, and macOS.
            actionsBuf = AllocZeroed(512)
            let initActionsRc = UnixPosixNative.FileActionsInit(actionsBuf)
            if initActionsRc != 0 {
                throw Win32Exception(initActionsRc, "posix_spawn_file_actions_init failed with errno $initActionsRc.")
            }
            actionsInitialized = true

            attrBuf = AllocZeroed(512)
            let initAttrRc = UnixPosixNative.SpawnAttrInit(attrBuf)
            if initAttrRc != 0 {
                throw Win32Exception(initAttrRc, "posix_spawnattr_init failed with errno $initAttrRc.")
            }
            attrInitialized = true

            let spawnFlags = if OperatingSystem.IsMacOS() {
                int16(int32(UnixPosixNative.PosixSpawnSetPgroup) | int32(UnixPosixNative.PosixSpawnCloExecDefault))
            } else {
                UnixPosixNative.PosixSpawnSetPgroup
            }
            let setFlagsRc = UnixPosixNative.SpawnAttrSetFlags(attrBuf, spawnFlags)
            if setFlagsRc != 0 {
                throw Win32Exception(setFlagsRc, "posix_spawnattr_setflags failed with errno $setFlagsRc.")
            }
            let setPgroupRc = UnixPosixNative.SpawnAttrSetPgroup(attrBuf, 0)
            if setPgroupRc != 0 {
                throw Win32Exception(setPgroupRc, "posix_spawnattr_setpgroup failed with errno $setPgroupRc.")
            }

            // Serialize pipe + posix_spawnp + child-end close so concurrent spawns never leak fds.
            // On Linux, pipe2(O_CLOEXEC) sets close-on-exec atomically; on macOS, POSIX_SPAWN_CLOEXEC_DEFAULT
            // closes all inherited fds except stdin/stdout/stderr mapped via adddup2/addopen.
            lock unixSpawnLock {
                let (outR, outW) = CreateUnixPipe()
                stdoutRead = outR
                stdoutWrite = outW

                let (errR, errW) = CreateUnixPipe()
                stderrRead = errR
                stderrWrite = errW

                if options.StdinBytes != nil {
                    let (inR, inW) = CreateUnixPipe()
                    stdinRead = inR
                    stdinWrite = inW
                    ConfigureDup2(actionsBuf, stdinRead, 0)
                } else {
                    let openRc = UnixPosixNative.FileActionsAddOpen(actionsBuf, 0, devNullBuf, UnixPosixNative.OReadOnly, 0U)
                    if openRc != 0 {
                        throw Win32Exception(openRc, "posix_spawn_file_actions_addopen(/dev/null) failed with errno $openRc.")
                    }
                }
                ConfigureDup2(actionsBuf, stdoutWrite, 1)
                ConfigureDup2(actionsBuf, stderrWrite, 2)

                var fallbackCwd string? = nil
                if cwdBuf != IntPtr.Zero {
                    try {
                        let chdirRc = UnixPosixNative.FileActionsAddChdirNp(actionsBuf, cwdBuf)
                        if chdirRc != 0 {
                            throw Win32Exception(chdirRc, "posix_spawn_file_actions_addchdir_np failed with errno $chdirRc.")
                        }
                    } catch (EntryPointNotFoundException) {
                        fallbackCwd = Directory.GetCurrentDirectory()
                        Directory.SetCurrentDirectory(options.WorkingDirectory!!)
                    }
                }

                try {
                    let spawnRc = UnixPosixNative.PosixSpawnp(
                        out childPid,
                        fileBuf,
                        actionsBuf,
                        attrBuf,
                        argvPtrs,
                        envpPtrs
                    )
                    if spawnRc != 0 {
                        childPid = 0
                        throw Win32Exception(spawnRc, "posix_spawnp failed for '${options.FileName}' with errno $spawnRc.")
                    }
                } finally {
                    if let prevCwd = fallbackCwd {
                        try {
                            Directory.SetCurrentDirectory(prevCwd)
                        } catch (Exception) { }
                    }
                    CloseUnixFdReset(ref stdoutWrite)
                    CloseUnixFdReset(ref stderrWrite)
                    CloseUnixFdReset(ref stdinRead)
                }
            }

            let spawnedPid = childPid
            let localReservation = UnixChildReservation(spawnedPid)
            unixReservation = localReservation
            let unixExitTask = Task.Factory.StartNew(
                () -> WaitForUnixExitNoWait(spawnedPid),
                CancellationToken.None,
                TaskCreationOptions.LongRunning,
                TaskScheduler.Default
            )
            localReservation.AttachExitTask(unixExitTask)

            let localStdoutStream = FileStream(SafeFileHandle(nint(stdoutRead), true), FileAccess.Read, 4096, false)
            stdoutRead = -1
            stdoutStream = localStdoutStream

            let localStderrStream = FileStream(SafeFileHandle(nint(stderrRead), true), FileAccess.Read, 4096, false)
            stderrRead = -1
            stderrStream = localStderrStream

            var localStdinStream Stream? = nil
            if options.StdinBytes != nil {
                localStdinStream = FileStream(SafeFileHandle(nint(stdinWrite), true), FileAccess.Write, 4096, false)
                stdinWrite = -1
                stdinStream = localStdinStream
            }

            let localStdinCts = CancellationTokenSource()
            stdinCts = localStdinCts
            let localOutputDrainCts = CancellationTokenSource()
            outputDrainCts = localOutputDrainCts
            let localDisposeCts = CancellationTokenSource()
            disposeCts = localDisposeCts

            let outputToken = localOutputDrainCts.Token
            let stdoutTask = Task.Run(() -> ReadAllBytesAsync(localStdoutStream, options.OnStdoutLine, outputToken))
            let stderrTask = Task.Run(() -> ReadAllBytesAsync(localStderrStream, options.OnStderrLine, outputToken))

            return RunningChildProcess(
                nil,
                spawnedPid,
                localReservation,
                unixExitTask,
                localStdoutStream,
                localStderrStream,
                nil,
                localStdinStream,
                localStdinCts,
                localOutputDrainCts,
                localDisposeCts,
                stdoutTask,
                stderrTask,
                options.StdinBytes,
                clockServer,
                nil,
                runId,
                options.Timeout,
                options.TimeProvider
            )
        } catch (Exception) {
            if let reservation = unixReservation {
                reservation.TerminateAndReap()
                KillTaggedDescendants(runId)
            } else if childPid > 1 {
                try {
                    let _ = UnixPosixNative.Kill(-childPid, UnixPosixNative.SigKill)
                } catch (Exception) { }
                try {
                    let _ = UnixPosixNative.Kill(childPid, UnixPosixNative.SigKill)
                } catch (Exception) { }
                let _ = WaitPidLoop(childPid)
                KillTaggedDescendants(runId)
            }
            CloseUnixFdReset(ref stdoutWrite)
            CloseUnixFdReset(ref stderrWrite)
            CloseUnixFdReset(ref stdinRead)
            CloseUnixFdReset(ref stdoutRead)
            CloseUnixFdReset(ref stderrRead)
            CloseUnixFdReset(ref stdinWrite)
            DisposeCtsBestEffort(stdinCts)
            DisposeCtsBestEffort(outputDrainCts)
            DisposeCtsBestEffort(disposeCts)
            try {
                stdoutStream?.Dispose()
            } catch (Exception) { }
            try {
                stderrStream?.Dispose()
            } catch (Exception) { }
            try {
                stdinStream?.Dispose()
            } catch (Exception) { }
            try {
                clockServer?.Dispose()
            } catch (Exception) { }
            rethrow
        } finally {
            if actionsInitialized {
                let _ = UnixPosixNative.FileActionsDestroy(actionsBuf)
            }
            if attrInitialized {
                let _ = UnixPosixNative.SpawnAttrDestroy(attrBuf)
            }
            if actionsBuf != IntPtr.Zero {
                Marshal.FreeHGlobal(actionsBuf)
            }
            if attrBuf != IntPtr.Zero {
                Marshal.FreeHGlobal(attrBuf)
            }
            if argvPtrs != IntPtr.Zero {
                Marshal.FreeHGlobal(argvPtrs)
            }
            if envpPtrs != IntPtr.Zero {
                Marshal.FreeHGlobal(envpPtrs)
            }
            for ptr in allocatedUtf8 {
                if ptr != IntPtr.Zero {
                    Marshal.FreeCoTaskMem(ptr)
                }
            }
            if fileBuf != IntPtr.Zero {
                Marshal.FreeCoTaskMem(fileBuf)
            }
            if devNullBuf != IntPtr.Zero {
                Marshal.FreeCoTaskMem(devNullBuf)
            }
            if cwdBuf != IntPtr.Zero {
                Marshal.FreeCoTaskMem(cwdBuf)
            }
        }
    }

    private func CreateUnixPipe() (int32, int32) {
        let buf = Marshal.AllocHGlobal(8)
        try {
            let rc = if OperatingSystem.IsMacOS() {
                DarwinPosixNative.Pipe(buf)
            } else {
                LinuxPosixNative.Pipe2(buf, UnixPosixNative.LinuxOCloExec)
            }
            if rc != 0 {
                let err = Marshal.GetLastWin32Error()
                throw Win32Exception(err, "pipe creation failed with errno $err.")
            }
            let r = Marshal.ReadInt32(buf, 0)
            let w = Marshal.ReadInt32(buf, 4)
            return (r, w)
        } finally {
            Marshal.FreeHGlobal(buf)
        }
    }

    private func ConfigureDup2(actionsBuf nint, sourceFd int32, targetFd int32) {
        // Always register adddup2 even when sourceFd == targetFd so POSIX.1-2008 clears FD_CLOEXEC.
        let rc = UnixPosixNative.FileActionsAddDup2(actionsBuf, sourceFd, targetFd)
        if rc != 0 {
            throw Win32Exception(rc, "posix_spawn_file_actions_adddup2($sourceFd -> $targetFd) failed with errno $rc.")
        }
    }

    private func WaitForUnixExitNoWait(pid int32) int32 {
        let sigInfoBuf = AllocZeroed(256)
        try {
            let flags = UnixPosixNative.WExited | UnixPosixNative.GetWNoWait()
            for {
                let res = UnixPosixNative.WaitId(UnixPosixNative.PPid, uint32(pid), sigInfoBuf, flags)
                if res == 0 {
                    let siCode = Marshal.ReadInt32(sigInfoBuf, 8)
                    let siStatusOffset = UnixPosixNative.GetSigInfoStatusOffset()
                    let siStatus = Marshal.ReadInt32(sigInfoBuf, siStatusOffset)
                    if siCode == UnixPosixNative.CldExited {
                        return siStatus
                    }
                    if siCode == UnixPosixNative.CldKilled || siCode == UnixPosixNative.CldDumped {
                        return 128 + siStatus
                    }
                    return -1
                }
                let err = Marshal.GetLastWin32Error()
                if err == UnixPosixNative.EIntr {
                    continue
                }
                return -1
            }
        } finally {
            Marshal.FreeHGlobal(sigInfoBuf)
        }
    }

    internal func WaitPidLoop(pid int32) int32 {
        var status = 0
        for {
            let res = UnixPosixNative.WaitPid(pid, out status, 0)
            if res == pid {
                if (status & 0x7F) == 0 {
                    return (status >> 8) & 0xFF
                }
                return 128 + (status & 0x7F)
            }
            if res < 0 {
                let err = Marshal.GetLastWin32Error()
                if err == UnixPosixNative.EIntr {
                    continue
                }
                return -1
            }
        }
    }

    private func CloseUnixFdReset(ref fd int32) {
        if fd >= 0 {
            try {
                let _ = UnixPosixNative.Close(fd)
            } catch (Exception) { }
        }
        fd = -1
    }

    private func AllocZeroed(byteCount int32) nint {
        let ptr = Marshal.AllocHGlobal(byteCount)
        for i in 0 ... byteCount {
            Marshal.WriteByte(ptr, i, uint8(0))
        }
        return ptr
    }

    private func AllocNativeStringArray(values List[string], tracker List[nint]) nint {
        let table = Marshal.AllocHGlobal((values.Count + 1) * IntPtr.Size)
        for i in 0 ... values.Count {
            let strPtr = Marshal.StringToCoTaskMemUTF8(values[i])
            tracker.Add(strPtr)
            Marshal.WriteIntPtr(table, i * IntPtr.Size, strPtr)
        }
        Marshal.WriteIntPtr(table, values.Count * IntPtr.Size, IntPtr.Zero)
        return table
    }

    private func StartWindowsInJob(
        options ChildProcessOptions,
        clockServer ClockHookServer?,
        runId string
    ) RunningChildProcess {
        let env = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)
        let currentEnv = Environment.GetEnvironmentVariables()
        for entryObj in currentEnv {
            let entry = cast[DictionaryEntry](entryObj)
            if entry.Key is string key && entry.Value is string val {
                env[key] = val
            }
        }
        for kv in options.EnvironmentVariables {
            if let value = kv.Value {
                env[kv.Key] = value
            } else {
                let _ = env.Remove(kv.Key)
            }
        }
        env[RunIdEnvironmentVariable] = runId
        if let server = clockServer {
            env[RuntimeClock.HookEnvironmentVariable] = server.EndpointSpec
        }

        let cmdLine = WindowsCommandLine.BuildCommandLine(options.FileName, options.Arguments)
        let envBlock = WindowsCommandLine.BuildUnicodeEnvironmentBlock(env)

        var windowsJob WindowsJobObject? = nil
        var stdoutRead = IntPtr.Zero
        var stdoutWrite = IntPtr.Zero
        var stderrRead = IntPtr.Zero
        var stderrWrite = IntPtr.Zero
        var stdinRead = IntPtr.Zero
        var stdinWrite = IntPtr.Zero
        var hProcess = IntPtr.Zero
        var hThread = IntPtr.Zero
        var cmdBuf = IntPtr.Zero
        var envBuf = IntPtr.Zero
        var cwdBuf = IntPtr.Zero
        var attrListBuf = IntPtr.Zero
        var attrListInitialized = false
        var handleListBuf = IntPtr.Zero
        var process Process? = nil
        var stdoutStream Stream? = nil
        var stderrStream Stream? = nil
        var stdinStream Stream? = nil
        var stdinCts CancellationTokenSource? = nil
        var outputDrainCts CancellationTokenSource? = nil
        var disposeCts CancellationTokenSource? = nil

        try {
            windowsJob = WindowsJobObject.CreateOrThrow()

            var sa = default(Win32SecurityAttributes)
            sa.Length = uint32(Marshal.SizeOf[Win32SecurityAttributes]())
            sa.InheritHandle = 1

            if WindowsJobNative.CreatePipe(out stdoutRead, out stdoutWrite, ref sa, 0U) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }
            if WindowsJobNative.SetHandleInformation(stdoutRead, WindowsJobNative.HandleFlagInherit, 0U) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }

            if WindowsJobNative.CreatePipe(out stderrRead, out stderrWrite, ref sa, 0U) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }
            if WindowsJobNative.SetHandleInformation(stderrRead, WindowsJobNative.HandleFlagInherit, 0U) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }

            if options.StdinBytes != nil {
                if WindowsJobNative.CreatePipe(out stdinRead, out stdinWrite, ref sa, 0U) == 0 {
                    throw Win32Exception(Marshal.GetLastWin32Error())
                }
                if WindowsJobNative.SetHandleInformation(stdinWrite, WindowsJobNative.HandleFlagInherit, 0U) == 0 {
                    throw Win32Exception(Marshal.GetLastWin32Error())
                }
            } else {
                let nulBuf = Marshal.StringToHGlobalUni("NUL")
                try {
                    stdinRead = WindowsJobNative.CreateFileW(
                        nulBuf,
                        WindowsJobNative.GenericRead,
                        WindowsJobNative.FileShareRead | WindowsJobNative.FileShareWrite,
                        ref sa,
                        WindowsJobNative.OpenExisting,
                        0U,
                        IntPtr.Zero
                    )
                } finally {
                    Marshal.FreeHGlobal(nulBuf)
                }
                if stdinRead == IntPtr.Zero || stdinRead == IntPtr(-1) {
                    stdinRead = IntPtr.Zero
                    throw Win32Exception(Marshal.GetLastWin32Error())
                }
            }

            var attrListSize nuint = nuint(0)
            let _ = WindowsJobNative.InitializeProcThreadAttributeList(IntPtr.Zero, 1U, 0U, ref attrListSize)
            if attrListSize == nuint(0) {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }
            attrListBuf = Marshal.AllocHGlobal(nint(attrListSize))
            if WindowsJobNative.InitializeProcThreadAttributeList(attrListBuf, 1U, 0U, ref attrListSize) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }
            attrListInitialized = true

            // Explicitly restrict inherited handles to ONLY this child's three standard handles.
            let handleBytes = 3 * IntPtr.Size
            handleListBuf = Marshal.AllocHGlobal(handleBytes)
            Marshal.WriteIntPtr(handleListBuf, 0, stdinRead)
            Marshal.WriteIntPtr(handleListBuf, IntPtr.Size, stdoutWrite)
            Marshal.WriteIntPtr(handleListBuf, IntPtr.Size * 2, stderrWrite)

            if WindowsJobNative.UpdateProcThreadAttribute(
                attrListBuf,
                0U,
                WindowsJobNative.ProcThreadAttributeHandleList,
                handleListBuf,
                nuint(handleBytes),
                IntPtr.Zero,
                IntPtr.Zero
            ) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }

            var siEx = default(Win32StartupInfoExW)
            siEx.StartupInfo.Cb = uint32(Marshal.SizeOf[Win32StartupInfoExW]())
            siEx.StartupInfo.Flags = WindowsJobNative.StartfUseStdHandles
            siEx.StartupInfo.StdInput = stdinRead
            siEx.StartupInfo.StdOutput = stdoutWrite
            siEx.StartupInfo.StdError = stderrWrite
            siEx.AttributeList = attrListBuf

            cmdBuf = Marshal.StringToHGlobalUni(cmdLine)
            envBuf = Marshal.StringToHGlobalUni(envBlock)
            if let wd = options.WorkingDirectory {
                cwdBuf = Marshal.StringToHGlobalUni(wd)
            }

            var pi = default(Win32ProcessInformation)
            let creationFlags = WindowsJobNative.CreateSuspended |
                                WindowsJobNative.CreateUnicodeEnvironment |
                                WindowsJobNative.CreateNoWindow |
                                WindowsJobNative.ExtendedStartupInfoPresent
            if WindowsJobNative.CreateProcessW(
                IntPtr.Zero,
                cmdBuf,
                IntPtr.Zero,
                IntPtr.Zero,
                1,
                creationFlags,
                envBuf,
                cwdBuf,
                ref siEx,
                out pi
            ) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }

            hProcess = pi.ProcessHandle
            hThread = pi.ThreadHandle

            // Close child-side pipe ends immediately in parent so EOF works cleanly.
            CloseHandleReset(ref stdoutWrite)
            CloseHandleReset(ref stderrWrite)
            CloseHandleReset(ref stdinRead)

            // Assign suspended child to the Job Object BEFORE any child instruction executes.
            windowsJob.AssignProcessOrThrow(hProcess)

            // Attach managed Process and eagerly open its OS SafeHandle while the child is
            // still suspended so neither PID reuse nor fast exit can break handle ownership.
            let managedProcess = Process.GetProcessById(int32(pi.ProcessId))
            process = managedProcess
            if managedProcess.SafeHandle.IsInvalid {
                throw InvalidOperationException("Failed to acquire valid SafeHandle for spawned child process.")
            }

            if WindowsJobNative.ResumeThread(hThread) == 0xFFFFFFFFU {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }

            CloseHandleReset(ref hThread)
            CloseHandleReset(ref hProcess)

            let localStdoutStream = FileStream(SafeFileHandle(stdoutRead, true), FileAccess.Read, 4096, false)
            stdoutRead = IntPtr.Zero
            stdoutStream = localStdoutStream

            let localStderrStream = FileStream(SafeFileHandle(stderrRead, true), FileAccess.Read, 4096, false)
            stderrRead = IntPtr.Zero
            stderrStream = localStderrStream

            var localStdinStream Stream? = nil
            if options.StdinBytes != nil {
                localStdinStream = FileStream(SafeFileHandle(stdinWrite, true), FileAccess.Write, 4096, false)
                stdinWrite = IntPtr.Zero
                stdinStream = localStdinStream
            }

            let localStdinCts = CancellationTokenSource()
            stdinCts = localStdinCts
            let localOutputDrainCts = CancellationTokenSource()
            outputDrainCts = localOutputDrainCts
            let localDisposeCts = CancellationTokenSource()
            disposeCts = localDisposeCts

            let outputToken = localOutputDrainCts.Token
            let stdoutTask = Task.Run(() -> ReadAllBytesAsync(localStdoutStream, options.OnStdoutLine, outputToken))
            let stderrTask = Task.Run(() -> ReadAllBytesAsync(localStderrStream, options.OnStderrLine, outputToken))

            return RunningChildProcess(
                managedProcess,
                managedProcess.Id,
                nil,
                nil,
                localStdoutStream,
                localStderrStream,
                nil,
                localStdinStream,
                localStdinCts,
                localOutputDrainCts,
                localDisposeCts,
                stdoutTask,
                stderrTask,
                options.StdinBytes,
                clockServer,
                windowsJob,
                runId,
                options.Timeout,
                options.TimeProvider
            )
        } catch (Exception) {
            if hProcess != IntPtr.Zero {
                try {
                    let _ = WindowsJobNative.TerminateProcess(hProcess, 1U)
                } catch (Exception) { }
            }
            windowsJob?.TerminateAndClose()
            windowsJob?.Dispose()
            CloseHandleReset(ref hThread)
            CloseHandleReset(ref hProcess)
            CloseHandleReset(ref stdoutWrite)
            CloseHandleReset(ref stderrWrite)
            CloseHandleReset(ref stdinRead)
            CloseHandleReset(ref stdoutRead)
            CloseHandleReset(ref stderrRead)
            CloseHandleReset(ref stdinWrite)
            DisposeCtsBestEffort(stdinCts)
            DisposeCtsBestEffort(outputDrainCts)
            DisposeCtsBestEffort(disposeCts)
            try {
                stdoutStream?.Dispose()
            } catch (Exception) { }
            try {
                stderrStream?.Dispose()
            } catch (Exception) { }
            try {
                stdinStream?.Dispose()
            } catch (Exception) { }
            try {
                process?.Dispose()
            } catch (Exception) { }
            try {
                clockServer?.Dispose()
            } catch (Exception) { }
            rethrow
        } finally {
            if attrListInitialized {
                WindowsJobNative.DeleteProcThreadAttributeList(attrListBuf)
            }
            if attrListBuf != IntPtr.Zero {
                Marshal.FreeHGlobal(attrListBuf)
            }
            if handleListBuf != IntPtr.Zero {
                Marshal.FreeHGlobal(handleListBuf)
            }
            if cmdBuf != IntPtr.Zero {
                Marshal.FreeHGlobal(cmdBuf)
            }
            if envBuf != IntPtr.Zero {
                Marshal.FreeHGlobal(envBuf)
            }
            if cwdBuf != IntPtr.Zero {
                Marshal.FreeHGlobal(cwdBuf)
            }
        }
    }

    private func CloseHandleReset(ref h nint) {
        if h != IntPtr.Zero && h != IntPtr(-1) {
            try {
                let _ = WindowsJobNative.CloseHandle(h)
            } catch (Exception) { }
        }
        h = IntPtr.Zero
    }

    private func DisposeCtsBestEffort(cts CancellationTokenSource?) {
        if let c = cts {
            try {
                c.Cancel()
            } catch (Exception) { }
            try {
                c.Dispose()
            } catch (Exception) { }
        }
    }

    public async func RunAsync(options ChildProcessOptions) Task[ChildProcessResult] {
        await using let running = Start(options)
        return await running.WaitForExitAsync()
    }

    public func GetWin32SecurityAttributesSize() int32 -> Marshal.SizeOf[Win32SecurityAttributes]()
    public func GetWin32StartupInfoWSize() int32 -> Marshal.SizeOf[Win32StartupInfoW]()
    public func GetWin32StartupInfoExWSize() int32 -> Marshal.SizeOf[Win32StartupInfoExW]()
    public func GetWin32ProcessInformationSize() int32 -> Marshal.SizeOf[Win32ProcessInformation]()
    public func GetWin32JobObjectExtendedLimitInfoSize() int32 -> Marshal.SizeOf[Win32JobObjectExtendedLimitInformation]()

    internal func KillTaggedDescendants(runId string) {
        if string.IsNullOrEmpty(runId) {
            return
        }
        if OperatingSystem.IsLinux() {
            KillTaggedDescendantsLinux(runId)
        } else if OperatingSystem.IsMacOS() {
            KillTaggedDescendantsMacOS(runId)
        }
    }

    private func KillTaggedDescendantsLinux(runId string) {
        let marker = Encoding.UTF8.GetBytes("$RunIdEnvironmentVariable=$runId")
        let selfPid = Environment.ProcessId
        try {
            for procDir in Directory.EnumerateDirectories("/proc") {
                let name = Path.GetFileName(procDir)
                if !int32.TryParse(name, out let pid) || pid <= 1 || pid == selfPid {
                    continue
                }
                let environPath = Path.Combine(procDir, "environ")
                try {
                    let data = File.ReadAllBytes(environPath)
                    if ContainsByteSequence(data, marker) {
                        using let proc = Process.GetProcessById(pid)
                        if !proc.HasExited {
                            proc.Kill(true)
                        }
                    }
                } catch (Exception) { }
            }
        } catch (Exception) { }
    }

    private func KillTaggedDescendantsMacOS(runId string) {
        let marker = "$RunIdEnvironmentVariable=$runId"
        let selfPid = Environment.ProcessId
        try {
            let psi = ProcessStartInfo("/bin/ps")
            psi.UseShellExecute = false
            psi.CreateNoWindow = true
            psi.RedirectStandardOutput = true
            psi.RedirectStandardError = true
            // BSD 'e' prints environment blocks; 'ww' prevents truncation; '-x' includes non-tty processes.
            psi.ArgumentList.Add("eww")
            psi.ArgumentList.Add("-x")
            psi.ArgumentList.Add("-o")
            psi.ArgumentList.Add("pid=,command=")

            using let psProc = Process.Start(psi)
            if psProc == nil {
                return
            }
            let psPid = psProc.Id
            let output = psProc.StandardOutput.ReadToEnd()
            let _ = psProc.WaitForExit(5000)

            for rawLine in output.Split('\n') {
                let line = rawLine.Trim()
                if line.Length == 0 {
                    continue
                }
                var splitIdx = 0
                while splitIdx < line.Length && !char.IsWhiteSpace(line[splitIdx]) {
                    splitIdx += 1
                }
                if splitIdx == 0 || splitIdx >= line.Length {
                    continue
                }
                let pidText = line.Substring(0, splitIdx)
                if !int32.TryParse(pidText, out let pid) || pid <= 1 || pid == selfPid || pid == psPid {
                    continue
                }
                let rest = line.Substring(splitIdx)
                if ContainsEnvToken(rest, marker) {
                    try {
                        using let target = Process.GetProcessById(pid)
                        if !target.HasExited {
                            target.Kill(true)
                        }
                    } catch (Exception) { }
                }
            }
        } catch (Exception) { }
    }

    private func ContainsEnvToken(text string, marker string) bool {
        var searchFrom = 0
        while searchFrom <= text.Length - marker.Length {
            let idx = text.IndexOf(marker, searchFrom, StringComparison.Ordinal)
            if idx < 0 {
                return false
            }
            let endIdx = idx + marker.Length
            let validStart = idx == 0 || char.IsWhiteSpace(text[idx - 1])
            let validEnd = endIdx == text.Length || char.IsWhiteSpace(text[endIdx])
            if validStart && validEnd {
                return true
            }
            searchFrom = idx + 1
        }
        return false
    }

    private func ContainsByteSequence(haystack []uint8, needle []uint8) bool {
        if needle.Length == 0 || haystack.Length < needle.Length {
            return false
        }
        let limit = haystack.Length - needle.Length + 1
        for i in 0 ... limit {
            var matched = true
            for j in 0 ... needle.Length {
                if haystack[i + j] != needle[j] {
                    matched = false
                    break
                }
            }
            if matched {
                let endIdx = i + needle.Length
                let validStart = i == 0 || haystack[i - 1] == uint8(0)
                let validEnd = endIdx == haystack.Length || haystack[endIdx] == uint8(0)
                if validStart && validEnd {
                    return true
                }
            }
        }
        return false
    }

    private async func ReadAllBytesAsync(stream Stream, onLine Action[string]?, cancellationToken CancellationToken) Task[[]uint8] {
        using let ms = MemoryStream()
        using let lineBuffer = MemoryStream()
        let chunk = [4096]uint8

        for {
            var read = 0
            try {
                read = await stream.ReadAsync(chunk, 0, chunk.Length, cancellationToken)
            } catch (OperationCanceledException) {
                break
            } catch (ObjectDisposedException) {
                break
            } catch (IOException) {
                break
            }
            if read <= 0 {
                break
            }
            ms.Write(chunk, 0, read)

            if let handler = onLine {
                for i in 0 ... read {
                    let b = chunk[i]
                    if b == uint8(10) {
                        let lineBytes = lineBuffer.ToArray()
                        lineBuffer.SetLength(0L)
                        var len = lineBytes.Length
                        if len > 0 && lineBytes[len - 1] == uint8(13) {
                            len -= 1
                        }
                        handler(Encoding.UTF8.GetString(lineBytes, 0, len))
                    } else {
                        lineBuffer.WriteByte(b)
                    }
                }
            }
        }

        if let handler = onLine {
            if lineBuffer.Length > 0L {
                let lineBytes = lineBuffer.ToArray()
                var len = lineBytes.Length
                if len > 0 && lineBytes[len - 1] == uint8(13) {
                    len -= 1
                }
                handler(Encoding.UTF8.GetString(lineBytes, 0, len))
            }
        }

        return ms.ToArray()
    }
}

public shared class WindowsCommandLine {
    public func BuildCommandLine(fileName string, arguments IReadOnlyList[string]) string {
        ArgumentException.ThrowIfNullOrWhiteSpace(fileName, "fileName")
        ArgumentNullException.ThrowIfNull(arguments)

        let sb = StringBuilder()
        AppendQuotedArgument(sb, fileName)
        for arg in arguments {
            let _ = sb.Append(' ')
            AppendQuotedArgument(sb, arg)
        }
        return sb.ToString()
    }

    public func QuoteArgument(argument string) string {
        ArgumentNullException.ThrowIfNull(argument)
        let sb = StringBuilder()
        AppendQuotedArgument(sb, argument)
        return sb.ToString()
    }

    private func AppendQuotedArgument(sb StringBuilder, arg string) {
        if arg.Length == 0 {
            let _ = sb.Append("\"\"")
            return
        }
        var needsQuotes = false
        for i in 0 ... arg.Length {
            let ch = arg[i]
            if ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '\v' || ch == '"' {
                needsQuotes = true
                break
            }
        }
        if !needsQuotes {
            let _ = sb.Append(arg)
            return
        }

        let _ = sb.Append('"')
        var backslashes = 0
        for i in 0 ... arg.Length {
            let ch = arg[i]
            if ch == '\\' {
                backslashes += 1
            } else if ch == '"' {
                let _ = sb.Append('\\', backslashes * 2 + 1)
                let _ = sb.Append('"')
                backslashes = 0
            } else {
                if backslashes > 0 {
                    let _ = sb.Append('\\', backslashes)
                    backslashes = 0
                }
                let _ = sb.Append(ch)
            }
        }
        if backslashes > 0 {
            let _ = sb.Append('\\', backslashes * 2)
        }
        let _ = sb.Append('"')
    }

    public func BuildUnicodeEnvironmentBlock(environment IDictionary[string, string]) string {
        ArgumentNullException.ThrowIfNull(environment)
        let keys = List[string]()
        for key in environment.Keys {
            keys.Add(key)
        }
        keys.Sort(StringComparer.OrdinalIgnoreCase)

        let sb = StringBuilder()
        for key in keys {
            let value = environment[key]
            let _ = sb.Append(key)
            let _ = sb.Append('=')
            let _ = sb.Append(value)
            let _ = sb.Append('\0')
        }
        if sb.Length == 0 {
            let _ = sb.Append('\0')
        }
        let _ = sb.Append('\0')
        return sb.ToString()
    }
}

@StructLayout(LayoutKind.Sequential)
internal struct Win32SecurityAttributes {
    public var Length uint32
    public var SecurityDescriptor nint
    public var InheritHandle int32
}

@StructLayout(LayoutKind.Sequential)
internal struct Win32StartupInfoW {
    public var Cb uint32
    public var Reserved nint
    public var Desktop nint
    public var Title nint
    public var X uint32
    public var Y uint32
    public var XSize uint32
    public var YSize uint32
    public var XCountChars uint32
    public var YCountChars uint32
    public var FillAttribute uint32
    public var Flags uint32
    public var ShowWindow uint16
    public var CbReserved2 uint16
    public var LpReserved2 nint
    public var StdInput nint
    public var StdOutput nint
    public var StdError nint
}

@StructLayout(LayoutKind.Sequential)
internal struct Win32StartupInfoExW {
    public var StartupInfo Win32StartupInfoW
    public var AttributeList nint
}

@StructLayout(LayoutKind.Sequential)
internal struct Win32ProcessInformation {
    public var ProcessHandle nint
    public var ThreadHandle nint
    public var ProcessId uint32
    public var ThreadId uint32
}

@StructLayout(LayoutKind.Sequential)
internal struct Win32JobObjectBasicLimitInformation {
    public var PerProcessUserTimeLimit int64
    public var PerJobUserTimeLimit int64
    public var LimitFlags uint32
    public var MinimumWorkingSetSize nuint
    public var MaximumWorkingSetSize nuint
    public var ActiveProcessLimit uint32
    public var Affinity nuint
    public var PriorityClass uint32
    public var SchedulingClass uint32
}

@StructLayout(LayoutKind.Sequential)
internal struct Win32IoCounters {
    public var ReadOperationCount uint64
    public var WriteOperationCount uint64
    public var OtherOperationCount uint64
    public var ReadTransferCount uint64
    public var WriteTransferCount uint64
    public var OtherTransferCount uint64
}

@StructLayout(LayoutKind.Sequential)
internal struct Win32JobObjectExtendedLimitInformation {
    public var BasicLimitInformation Win32JobObjectBasicLimitInformation
    public var IoInfo Win32IoCounters
    public var ProcessMemoryLimit nuint
    public var JobMemoryLimit nuint
    public var PeakProcessMemoryUsed nuint
    public var PeakJobMemoryUsed nuint
}

internal class SafeJobObjectHandle : SafeHandleZeroOrMinusOneIsInvalid {
    public init() : base(true) { }

    public init(existingHandle nint) : base(true) {
        SetHandle(existingHandle)
    }

    protected override func ReleaseHandle() bool {
        return WindowsJobNative.CloseHandle(handle) != 0
    }
}

internal class WindowsJobObject : IDisposable {
    private const JobObjectExtendedLimitInformationClass int32 = 9
    private const JobObjectLimitKillOnJobClose uint32 = 0x00002000U

    private let jobHandle SafeJobObjectHandle
    private var terminated int32 = 0

    private init(jobHandle SafeJobObjectHandle) {
        this.jobHandle = jobHandle
    }

    public func AssignProcessOrThrow(processHandle nint) {
        if jobHandle.IsInvalid || jobHandle.IsClosed {
            throw ObjectDisposedException("WindowsJobObject")
        }
        var addedRef = false
        try {
            jobHandle.DangerousAddRef(ref addedRef)
            if WindowsJobNative.AssignProcessToJobObject(jobHandle.DangerousGetHandle(), processHandle) == 0 {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }
        } finally {
            if addedRef {
                jobHandle.DangerousRelease()
            }
        }
    }

    public func TerminateAndClose() {
        if Interlocked.Exchange(ref terminated, 1) != 0 {
            return
        }
        if !jobHandle.IsInvalid && !jobHandle.IsClosed {
            var addedRef = false
            try {
                jobHandle.DangerousAddRef(ref addedRef)
                let _ = WindowsJobNative.TerminateJobObject(jobHandle.DangerousGetHandle(), 1U)
            } catch (Exception) {
            } finally {
                if addedRef {
                    jobHandle.DangerousRelease()
                }
            }
        }
        jobHandle.Dispose()
    }

    public func Dispose() {
        jobHandle.Dispose()
    }

    shared {
        public func CreateOrThrow() WindowsJobObject {
            let raw = WindowsJobNative.CreateJobObjectW(IntPtr.Zero, IntPtr.Zero)
            if raw == IntPtr.Zero || raw == IntPtr(-1) {
                throw Win32Exception(Marshal.GetLastWin32Error())
            }
            let safeHandle = SafeJobObjectHandle(raw)
            try {
                var info = default(Win32JobObjectExtendedLimitInformation)
                info.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose
                let size = uint32(Marshal.SizeOf[Win32JobObjectExtendedLimitInformation]())
                if WindowsJobNative.SetInformationJobObject(
                    raw,
                    JobObjectExtendedLimitInformationClass,
                    ref info,
                    size
                ) == 0 {
                    throw Win32Exception(Marshal.GetLastWin32Error())
                }
                return WindowsJobObject(safeHandle)
            } catch (Exception) {
                safeHandle.Dispose()
                rethrow
            }
        }
    }
}

internal shared class WindowsJobNative {
    internal const HandleFlagInherit uint32 = 0x00000001U
    internal const StartfUseStdHandles uint32 = 0x00000100U
    internal const CreateSuspended uint32 = 0x00000004U
    internal const CreateUnicodeEnvironment uint32 = 0x00000400U
    internal const ExtendedStartupInfoPresent uint32 = 0x00080000U
    internal const CreateNoWindow uint32 = 0x08000000U
    internal const GenericRead uint32 = 0x80000000U
    internal const FileShareRead uint32 = 0x00000001U
    internal const FileShareWrite uint32 = 0x00000002U
    internal const OpenExisting uint32 = 3U
    internal let ProcThreadAttributeHandleList nint = nint(0x00020002)

    @DllImport("kernel32.dll", EntryPoint: "CreateJobObjectW", SetLastError: true)
    internal func CreateJobObjectW(jobAttributes nint, name nint) nint;

    @DllImport("kernel32.dll", EntryPoint: "SetInformationJobObject", SetLastError: true)
    internal func SetInformationJobObject(
        jobHandle nint,
        infoClass int32,
        ref info Win32JobObjectExtendedLimitInformation,
        infoLength uint32
    ) int32;

    @DllImport("kernel32.dll", EntryPoint: "AssignProcessToJobObject", SetLastError: true)
    internal func AssignProcessToJobObject(jobHandle nint, processHandle nint) int32;

    @DllImport("kernel32.dll", EntryPoint: "TerminateJobObject", SetLastError: true)
    internal func TerminateJobObject(jobHandle nint, exitCode uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "CreatePipe", SetLastError: true)
    internal func CreatePipe(
        out readPipe nint,
        out writePipe nint,
        ref pipeAttributes Win32SecurityAttributes,
        size uint32
    ) int32;

    @DllImport("kernel32.dll", EntryPoint: "SetHandleInformation", SetLastError: true)
    internal func SetHandleInformation(handle nint, mask uint32, flags uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", SetLastError: true)
    internal func CreateFileW(
        fileName nint,
        desiredAccess uint32,
        shareMode uint32,
        ref securityAttributes Win32SecurityAttributes,
        creationDisposition uint32,
        flagsAndAttributes uint32,
        templateFile nint
    ) nint;

    @DllImport("kernel32.dll", EntryPoint: "InitializeProcThreadAttributeList", SetLastError: true)
    internal func InitializeProcThreadAttributeList(
        lpAttributeList nint,
        dwAttributeCount uint32,
        dwFlags uint32,
        ref lpSize nuint
    ) int32;

    @DllImport("kernel32.dll", EntryPoint: "UpdateProcThreadAttribute", SetLastError: true)
    internal func UpdateProcThreadAttribute(
        lpAttributeList nint,
        dwFlags uint32,
        attribute nint,
        lpValue nint,
        cbSize nuint,
        lpPreviousValue nint,
        lpReturnSize nint
    ) int32;

    @DllImport("kernel32.dll", EntryPoint: "DeleteProcThreadAttributeList", SetLastError: true)
    internal func DeleteProcThreadAttributeList(lpAttributeList nint);

    @DllImport("kernel32.dll", EntryPoint: "CreateProcessW", SetLastError: true)
    internal func CreateProcessW(
        applicationName nint,
        commandLine nint,
        processAttributes nint,
        threadAttributes nint,
        inheritHandles int32,
        creationFlags uint32,
        environment nint,
        currentDirectory nint,
        ref startupInfo Win32StartupInfoExW,
        out processInformation Win32ProcessInformation
    ) int32;

    @DllImport("kernel32.dll", EntryPoint: "ResumeThread", SetLastError: true)
    internal func ResumeThread(threadHandle nint) uint32;

    @DllImport("kernel32.dll", EntryPoint: "TerminateProcess", SetLastError: true)
    internal func TerminateProcess(processHandle nint, exitCode uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "CloseHandle", SetLastError: true)
    internal func CloseHandle(handle nint) int32;
}

internal shared class UnixPosixNative {
    internal const LinuxOCloExec int32 = 0x80000
    internal const OReadOnly int32 = 0
    internal const PosixSpawnSetPgroup int16 = int16(0x02)
    internal const PosixSpawnCloExecDefault int16 = int16(0x4000)
    internal const EIntr int32 = 4
    internal const SigKill int32 = 9
    internal const PPid int32 = 1
    internal const WExited int32 = 0x4
    internal const LinuxWNoWait int32 = 0x01000000
    internal const DarwinWNoWait int32 = 0x00000020
    internal const CldExited int32 = 1
    internal const CldKilled int32 = 2
    internal const CldDumped int32 = 3

    internal func GetWNoWait() int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinWNoWait
        }
        return LinuxWNoWait
    }

    internal func GetSigInfoStatusOffset() int32 {
        if OperatingSystem.IsMacOS() {
            return 20
        }
        return if IntPtr.Size == 8 { 24 } else { 20 }
    }

    internal func Close(fd int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.Close(fd)
        }
        return LinuxPosixNative.Close(fd)
    }

    internal func Kill(pid int32, sig int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.Kill(pid, sig)
        }
        return LinuxPosixNative.Kill(pid, sig)
    }

    internal func WaitPid(pid int32, out status int32, options int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.WaitPid(pid, out status, options)
        }
        return LinuxPosixNative.WaitPid(pid, out status, options)
    }

    internal func WaitId(idType int32, id uint32, info nint, options int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.WaitId(idType, id, info, options)
        }
        return LinuxPosixNative.WaitId(idType, id, info, options)
    }

    internal func FileActionsInit(actions nint) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.FileActionsInit(actions)
        }
        return LinuxPosixNative.FileActionsInit(actions)
    }

    internal func FileActionsDestroy(actions nint) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.FileActionsDestroy(actions)
        }
        return LinuxPosixNative.FileActionsDestroy(actions)
    }

    internal func FileActionsAddDup2(actions nint, fd int32, newFd int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.FileActionsAddDup2(actions, fd, newFd)
        }
        return LinuxPosixNative.FileActionsAddDup2(actions, fd, newFd)
    }

    internal func FileActionsAddOpen(actions nint, fd int32, path nint, oflag int32, mode uint32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.FileActionsAddOpen(actions, fd, path, oflag, mode)
        }
        return LinuxPosixNative.FileActionsAddOpen(actions, fd, path, oflag, mode)
    }

    internal func FileActionsAddChdirNp(actions nint, path nint) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.FileActionsAddChdirNp(actions, path)
        }
        return LinuxPosixNative.FileActionsAddChdirNp(actions, path)
    }

    internal func SpawnAttrInit(attr nint) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.SpawnAttrInit(attr)
        }
        return LinuxPosixNative.SpawnAttrInit(attr)
    }

    internal func SpawnAttrDestroy(attr nint) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.SpawnAttrDestroy(attr)
        }
        return LinuxPosixNative.SpawnAttrDestroy(attr)
    }

    internal func SpawnAttrSetFlags(attr nint, flags int16) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.SpawnAttrSetFlags(attr, flags)
        }
        return LinuxPosixNative.SpawnAttrSetFlags(attr, flags)
    }

    internal func SpawnAttrSetPgroup(attr nint, pgroup int32) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.SpawnAttrSetPgroup(attr, pgroup)
        }
        return LinuxPosixNative.SpawnAttrSetPgroup(attr, pgroup)
    }

    internal func PosixSpawnp(
        out pid int32,
        file nint,
        actions nint,
        attr nint,
        argv nint,
        envp nint
    ) int32 {
        if OperatingSystem.IsMacOS() {
            return DarwinPosixNative.PosixSpawnp(out pid, file, actions, attr, argv, envp)
        }
        return LinuxPosixNative.PosixSpawnp(out pid, file, actions, attr, argv, envp)
    }
}

internal shared class LinuxPosixNative {
    @DllImport("libc", EntryPoint: "pipe2", SetLastError: true)
    internal func Pipe2(fds nint, flags int32) int32;

    @DllImport("libc", EntryPoint: "close", SetLastError: true)
    internal func Close(fd int32) int32;

    @DllImport("libc", EntryPoint: "kill", SetLastError: true)
    internal func Kill(pid int32, sig int32) int32;

    @DllImport("libc", EntryPoint: "waitpid", SetLastError: true)
    internal func WaitPid(pid int32, out status int32, options int32) int32;

    @DllImport("libc", EntryPoint: "waitid", SetLastError: true)
    internal func WaitId(idType int32, id uint32, info nint, options int32) int32;

    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_init")
    internal func FileActionsInit(actions nint) int32;

    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_destroy")
    internal func FileActionsDestroy(actions nint) int32;

    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_adddup2")
    internal func FileActionsAddDup2(actions nint, fd int32, newFd int32) int32;

    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_addopen")
    internal func FileActionsAddOpen(actions nint, fd int32, path nint, oflag int32, mode uint32) int32;

    @DllImport("libc", EntryPoint: "posix_spawn_file_actions_addchdir_np")
    internal func FileActionsAddChdirNp(actions nint, path nint) int32;

    @DllImport("libc", EntryPoint: "posix_spawnattr_init")
    internal func SpawnAttrInit(attr nint) int32;

    @DllImport("libc", EntryPoint: "posix_spawnattr_destroy")
    internal func SpawnAttrDestroy(attr nint) int32;

    @DllImport("libc", EntryPoint: "posix_spawnattr_setflags")
    internal func SpawnAttrSetFlags(attr nint, flags int16) int32;

    @DllImport("libc", EntryPoint: "posix_spawnattr_setpgroup")
    internal func SpawnAttrSetPgroup(attr nint, pgroup int32) int32;

    @DllImport("libc", EntryPoint: "posix_spawnp")
    internal func PosixSpawnp(
        out pid int32,
        file nint,
        actions nint,
        attr nint,
        argv nint,
        envp nint
    ) int32;
}

internal shared class DarwinPosixNative {
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "pipe", SetLastError: true)
    internal func Pipe(fds nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "close", SetLastError: true)
    internal func Close(fd int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "kill", SetLastError: true)
    internal func Kill(pid int32, sig int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitpid", SetLastError: true)
    internal func WaitPid(pid int32, out status int32, options int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "waitid", SetLastError: true)
    internal func WaitId(idType int32, id uint32, info nint, options int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_init")
    internal func FileActionsInit(actions nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_destroy")
    internal func FileActionsDestroy(actions nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_adddup2")
    internal func FileActionsAddDup2(actions nint, fd int32, newFd int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_addopen")
    internal func FileActionsAddOpen(actions nint, fd int32, path nint, oflag int32, mode uint32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawn_file_actions_addchdir_np")
    internal func FileActionsAddChdirNp(actions nint, path nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_init")
    internal func SpawnAttrInit(attr nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_destroy")
    internal func SpawnAttrDestroy(attr nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_setflags")
    internal func SpawnAttrSetFlags(attr nint, flags int16) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnattr_setpgroup")
    internal func SpawnAttrSetPgroup(attr nint, pgroup int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "posix_spawnp")
    internal func PosixSpawnp(
        out pid int32,
        file nint,
        actions nint,
        attr nint,
        argv nint,
        envp nint
    ) int32;
}
