package Galaxy.Testing.Common

import Galaxy.Base.Time
import System
import System.Collections.Generic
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

public class RunningChildProcess : IDisposable {
    private const StateRunning int32 = 0
    private const StateCompleted int32 = 1
    private const StateTimedOut int32 = 2
    private const OutputDrainGraceMilliseconds int32 = 500

    private let process Process
    private let stdoutStream Stream
    private let stderrStream Stream
    private let stdinWriter StreamWriter?
    private let stdinStream Stream?
    private let stdinCts CancellationTokenSource
    private let outputDrainCts CancellationTokenSource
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

    public prop ProcessId int32 -> process.Id
    public prop ClockServer ClockHookServer? -> clockServer
    public prop IsCompleted bool -> completionTask.IsCompleted

    internal init(
        process Process,
        stdoutStream Stream,
        stderrStream Stream,
        stdinWriter StreamWriter?,
        stdinStream Stream?,
        stdinCts CancellationTokenSource,
        outputDrainCts CancellationTokenSource,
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
        this.stdoutStream = stdoutStream
        this.stderrStream = stderrStream
        this.stdinWriter = stdinWriter
        this.stdinStream = stdinStream
        this.stdinCts = stdinCts
        this.outputDrainCts = outputDrainCts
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

            if let bytes = stdinBytes, let writer = stdinWriter, let stream = stdinStream {
                stdinTask = Task.Run(() -> PumpStdinAsync(writer, stream, bytes, stdinCts.Token))
            } else {
                stdinTask = Task.CompletedTask
            }

            completionTask = MonitorCompletionAsync()
        } catch (Exception) {
            try {
                timeoutTimer?.Dispose()
            } catch (Exception) { }
            rethrow
        }
    }

    private async func PumpStdinAsync(
        writer StreamWriter,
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
                writer.Close()
            } catch (Exception) { }
        }
    }

    private async func MonitorCompletionAsync() Task[ChildProcessResult] {
        let exitTask = process.WaitForExitAsync()
        var drainFault Exception? = nil

        // Observe drain callback faults concurrently with process exit so a failing
        // OnStdoutLine/OnStderrLine callback never deadlocks a child blocked on pipe writes.
        var stdoutPending = true
        var stderrPending = true
        while !exitTask.IsCompleted && (stdoutPending || stderrPending) {
            var winner Task
            if stdoutPending && stderrPending {
                winner = await Task.WhenAny(exitTask, stdoutTask, stderrTask)
            } else if stdoutPending {
                winner = await Task.WhenAny(exitTask, stdoutTask)
            } else {
                winner = await Task.WhenAny(exitTask, stderrTask)
            }

            if Object.ReferenceEquals(winner, exitTask) {
                break
            }
            if Object.ReferenceEquals(winner, stdoutTask) {
                stdoutPending = false
                if stdoutTask.IsFaulted {
                    drainFault = stdoutTask.Exception?.GetBaseException()
                    break
                }
            }
            if Object.ReferenceEquals(winner, stderrTask) {
                stderrPending = false
                if stderrTask.IsFaulted {
                    drainFault = stderrTask.Exception?.GetBaseException()
                    break
                }
            }
        }

        if let fault = drainFault {
            await CleanupAfterDrainFaultAsync(exitTask)
            ExceptionDispatchInfo.Capture(fault).Throw()
        }

        try {
            await exitTask
        } catch (Exception) { }

        try {
            await stdinTask
        } catch (Exception) { }

        var stdoutBytes = []uint8{}
        var stderrBytes = []uint8{}
        try {
            stdoutBytes = await stdoutTask
            stderrBytes = await stderrTask
        } catch (ex Exception) {
            await CleanupAfterDrainFaultAsync(exitTask)
            ExceptionDispatchInfo.Capture(ex).Throw()
        }

        let previous = Interlocked.CompareExchange(ref state, StateCompleted, StateRunning)
        timeoutTimer?.Dispose()

        let wasTimedOut = previous == StateTimedOut || Volatile.Read(in state) == StateTimedOut
        var exitCode = -1
        try {
            exitCode = process.ExitCode
        } catch (Exception) { }

        return ChildProcessResult(exitCode, wasTimedOut, stdoutBytes, stderrBytes)
    }

    private async func CleanupAfterDrainFaultAsync(exitTask Task) Task {
        let _ = Interlocked.CompareExchange(ref state, StateCompleted, StateRunning)
        timeoutTimer?.Dispose()
        CancelAndCloseStdin()
        KillProcessTree()
        CancelAndCloseOutputStreams()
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
        try {
            if !process.HasExited {
                process.Kill(true)
            }
        } catch (InvalidOperationException) {
        } catch (Exception) { }
        ChildProcessRunner.KillTaggedDescendants(runId)
    }

    public func WaitForExitAsync() Task[ChildProcessResult] -> completionTask

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        timeoutTimer?.Dispose()
        KillProcessTree()
        CancelAndCloseStdin()
        CancelAndCloseOutputStreams()
        windowsJob?.Dispose()
        clockServer?.Dispose()
        try {
            process.Dispose()
        } catch (Exception) { }
        try {
            stdinCts.Dispose()
        } catch (Exception) { }
        try {
            outputDrainCts.Dispose()
        } catch (Exception) { }
    }
}

public shared class ChildProcessRunner {
    private const RunIdEnvironmentVariable string = "GALAXY_TEST_CHILD_RUN_ID"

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
        let psi = ProcessStartInfo(options.FileName)
        psi.UseShellExecute = false
        psi.CreateNoWindow = true
        psi.RedirectStandardOutput = true
        psi.RedirectStandardError = true
        psi.RedirectStandardInput = options.StdinBytes != nil

        if let wd = options.WorkingDirectory {
            psi.WorkingDirectory = wd
        }
        for arg in options.Arguments {
            psi.ArgumentList.Add(arg)
        }
        for kv in options.EnvironmentVariables {
            if let value = kv.Value {
                psi.Environment[kv.Key] = value
            } else {
                let _ = psi.Environment.Remove(kv.Key)
            }
        }
        // Apply runner-owned environment variables after caller overrides so they cannot be clobbered.
        psi.Environment[RunIdEnvironmentVariable] = runId
        if let server = clockServer {
            psi.Environment[RuntimeClock.HookEnvironmentVariable] = server.EndpointSpec
        }

        let process = Process()
        process.StartInfo = psi

        var started = false
        var stdinCts CancellationTokenSource? = nil
        var outputDrainCts CancellationTokenSource? = nil
        var windowsJob WindowsJobObject? = nil
        try {
            if !process.Start() {
                throw InvalidOperationException("Failed to start child process '${options.FileName}'.")
            }
            started = true

            if OperatingSystem.IsWindows() {
                windowsJob = WindowsJobObject.TryCreateAndAssign(process)
            }

            let localStdinCts = CancellationTokenSource()
            stdinCts = localStdinCts
            let localOutputDrainCts = CancellationTokenSource()
            outputDrainCts = localOutputDrainCts
            let stdoutStream = process.StandardOutput.BaseStream
            let stderrStream = process.StandardError.BaseStream
            var stdinWriter StreamWriter? = nil
            var stdinStream Stream? = nil
            if options.StdinBytes != nil {
                stdinWriter = process.StandardInput
                stdinStream = process.StandardInput.BaseStream
            }
            let stdoutTask = Task.Run(() -> ReadAllBytesAsync(stdoutStream, options.OnStdoutLine, localOutputDrainCts.Token))
            let stderrTask = Task.Run(() -> ReadAllBytesAsync(stderrStream, options.OnStderrLine, localOutputDrainCts.Token))

            return RunningChildProcess(
                process,
                stdoutStream,
                stderrStream,
                stdinWriter,
                stdinStream,
                localStdinCts,
                localOutputDrainCts,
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
            if started {
                windowsJob?.TerminateAndClose()
                try {
                    if !process.HasExited {
                        process.Kill(true)
                    }
                } catch (Exception) { }
                KillTaggedDescendants(runId)
            }
            windowsJob?.Dispose()
            try {
                stdinCts?.Cancel()
            } catch (Exception) { }
            try {
                stdinCts?.Dispose()
            } catch (Exception) { }
            try {
                outputDrainCts?.Cancel()
            } catch (Exception) { }
            try {
                outputDrainCts?.Dispose()
            } catch (Exception) { }
            try {
                clockServer?.Dispose()
            } catch (Exception) { }
            try {
                process.Dispose()
            } catch (Exception) { }
            rethrow
        }
    }

    public async func RunAsync(options ChildProcessOptions) Task[ChildProcessResult] {
        using let running = Start(options)
        return await running.WaitForExitAsync()
    }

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

internal class WindowsJobObject : IDisposable {
    private const JobObjectExtendedLimitInformationClass int32 = 9
    private const JobObjectLimitKillOnJobClose uint32 = 0x00002000U

    private var handle nint

    private init(handle nint) {
        this.handle = handle
    }

    public func TerminateAndClose() {
        let h = Interlocked.Exchange(ref handle, IntPtr.Zero)
        if h == IntPtr.Zero {
            return
        }
        try {
            let _ = WindowsJobNative.TerminateJobObject(h, 1U)
        } catch (Exception) { }
        try {
            let _ = WindowsJobNative.CloseHandle(h)
        } catch (Exception) { }
    }

    public func Dispose() {
        let h = Interlocked.Exchange(ref handle, IntPtr.Zero)
        if h == IntPtr.Zero {
            return
        }
        try {
            let _ = WindowsJobNative.CloseHandle(h)
        } catch (Exception) { }
    }

    shared {
        public func TryCreateAndAssign(process Process) WindowsJobObject? {
            if !OperatingSystem.IsWindows() {
                return nil
            }
            let h = WindowsJobNative.CreateJobObjectW(IntPtr.Zero, IntPtr.Zero)
            if h == IntPtr.Zero {
                return nil
            }
            try {
                var info = default(Win32JobObjectExtendedLimitInformation)
                info.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose
                let size = uint32(Marshal.SizeOf[Win32JobObjectExtendedLimitInformation]())
                if WindowsJobNative.SetInformationJobObject(h, JobObjectExtendedLimitInformationClass, ref info, size) == 0 {
                    let _ = WindowsJobNative.CloseHandle(h)
                    return nil
                }
                if WindowsJobNative.AssignProcessToJobObject(h, process.Handle) == 0 {
                    let _ = WindowsJobNative.CloseHandle(h)
                    return nil
                }
                return WindowsJobObject(h)
            } catch (Exception) {
                let _ = WindowsJobNative.CloseHandle(h)
                return nil
            }
        }
    }
}

internal shared class WindowsJobNative {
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

    @DllImport("kernel32.dll", EntryPoint: "CloseHandle", SetLastError: true)
    internal func CloseHandle(handle nint) int32;
}
