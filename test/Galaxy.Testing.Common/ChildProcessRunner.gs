package Galaxy.Testing.Common

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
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

    private let process Process
    private let stdoutStream Stream
    private let stderrStream Stream
    private let stdinWriter StreamWriter?
    private let stdinStream Stream?
    private let drainCts CancellationTokenSource
    private let stdoutTask Task[[]uint8]
    private let stderrTask Task[[]uint8]
    private let stdinTask Task
    private let clockServer ClockHookServer?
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
        drainCts CancellationTokenSource,
        stdoutTask Task[[]uint8],
        stderrTask Task[[]uint8],
        stdinBytes ([]uint8)?,
        clockServer ClockHookServer?,
        runId string,
        timeout TimeSpan?,
        timeProvider TimeProvider?
    ) {
        this.process = process
        this.stdoutStream = stdoutStream
        this.stderrStream = stderrStream
        this.stdinWriter = stdinWriter
        this.stdinStream = stdinStream
        this.drainCts = drainCts
        this.stdoutTask = stdoutTask
        this.stderrTask = stderrTask
        this.clockServer = clockServer
        this.runId = runId

        try {
            if timeout != nil && timeout.Value != Timeout.InfiniteTimeSpan {
                let tp = timeProvider ?? TimeProvider.System
                timeoutTimer = tp.CreateTimer((_) -> OnTimeout(), nil, timeout.Value, Timeout.InfiniteTimeSpan)
            }

            if let bytes = stdinBytes, let writer = stdinWriter, let stream = stdinStream {
                stdinTask = Task.Run(() -> PumpStdinAsync(writer, stream, bytes, drainCts.Token))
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
        try {
            await process.WaitForExitAsync()
        } catch (Exception) { }

        try {
            await stdinTask
        } catch (Exception) { }

        let stdoutBytes = await stdoutTask
        let stderrBytes = await stderrTask

        let previous = Interlocked.CompareExchange(ref state, StateCompleted, StateRunning)
        timeoutTimer?.Dispose()

        let wasTimedOut = previous == StateTimedOut || Volatile.Read(in state) == StateTimedOut
        var exitCode = -1
        try {
            exitCode = process.ExitCode
        } catch (Exception) { }

        return ChildProcessResult(exitCode, wasTimedOut, stdoutBytes, stderrBytes)
    }

    private func OnTimeout() {
        if Interlocked.CompareExchange(ref state, StateTimedOut, StateRunning) != StateRunning {
            return
        }
        KillProcessTree()
        CancelAndCloseStreams()
    }

    private func CancelAndCloseStreams() {
        try {
            drainCts.Cancel()
        } catch (ObjectDisposedException) { }
        try {
            stdinStream?.Dispose()
        } catch (Exception) { }
        try {
            stdinWriter?.Close()
        } catch (Exception) { }
        try {
            stdoutStream.Dispose()
        } catch (Exception) { }
        try {
            stderrStream.Dispose()
        } catch (Exception) { }
    }

    public func KillProcessTree() {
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
        CancelAndCloseStreams()
        clockServer?.Dispose()
        try {
            process.Dispose()
        } catch (Exception) { }
        try {
            drainCts.Dispose()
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
        var drainCts CancellationTokenSource? = nil
        try {
            if !process.Start() {
                throw InvalidOperationException("Failed to start child process '${options.FileName}'.")
            }
            started = true

            let localDrainCts = CancellationTokenSource()
            drainCts = localDrainCts
            let stdoutStream = process.StandardOutput.BaseStream
            let stderrStream = process.StandardError.BaseStream
            var stdinWriter StreamWriter? = nil
            var stdinStream Stream? = nil
            if options.StdinBytes != nil {
                stdinWriter = process.StandardInput
                stdinStream = process.StandardInput.BaseStream
            }
            let stdoutTask = Task.Run(() -> ReadAllBytesAsync(stdoutStream, options.OnStdoutLine, localDrainCts.Token))
            let stderrTask = Task.Run(() -> ReadAllBytesAsync(stderrStream, options.OnStderrLine, localDrainCts.Token))

            return RunningChildProcess(
                process,
                stdoutStream,
                stderrStream,
                stdinWriter,
                stdinStream,
                localDrainCts,
                stdoutTask,
                stderrTask,
                options.StdinBytes,
                clockServer,
                runId,
                options.Timeout,
                options.TimeProvider
            )
        } catch (Exception) {
            if started {
                try {
                    if !process.HasExited {
                        process.Kill(true)
                    }
                } catch (Exception) { }
                KillTaggedDescendants(runId)
            }
            try {
                drainCts?.Cancel()
            } catch (Exception) { }
            try {
                drainCts?.Dispose()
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

    internal func KillTaggedDescendants(runId string) {
        if !OperatingSystem.IsLinux() || string.IsNullOrEmpty(runId) {
            return
        }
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

        try {
            for {
                let read = await stream.ReadAsync(chunk, 0, chunk.Length, cancellationToken)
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
        } catch (OperationCanceledException) {
        } catch (ObjectDisposedException) {
        } catch (IOException) { }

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
