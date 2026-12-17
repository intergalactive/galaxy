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
    private let process Process
    private let stdoutTask Task[[]uint8]
    private let stderrTask Task[[]uint8]
    private let stdinTask Task
    private let clockServer ClockHookServer?
    private let timeoutTimer ITimer?
    private var timedOut int32 = 0
    private var disposed int32 = 0

    public prop ProcessId int32 -> process.Id
    public prop ClockServer ClockHookServer? -> clockServer

    internal init(
        process Process,
        stdoutTask Task[[]uint8],
        stderrTask Task[[]uint8],
        stdinBytes ([]uint8)?,
        clockServer ClockHookServer?,
        timeout TimeSpan?,
        timeProvider TimeProvider?
    ) {
        this.process = process
        this.stdoutTask = stdoutTask
        this.stderrTask = stderrTask
        this.clockServer = clockServer

        if timeout != nil {
            let tp = timeProvider ?? TimeProvider.System
            timeoutTimer = tp.CreateTimer((_) -> OnTimeout(), nil, timeout.Value, Timeout.InfiniteTimeSpan)
        } else {
            timeoutTimer = nil
        }

        if let bytes = stdinBytes {
            stdinTask = Task.Run(() -> PumpStdin(process, bytes))
        } else {
            stdinTask = Task.CompletedTask
        }
    }

    private func PumpStdin(proc Process, bytes []uint8) {
        try {
            let stream = proc.StandardInput.BaseStream
            stream.Write(bytes, 0, bytes.Length)
            stream.Flush()
        } catch (IOException) {
        } catch (ObjectDisposedException) {
        } catch (InvalidOperationException) {
        } finally {
            try {
                proc.StandardInput.Close()
            } catch (Exception) { }
        }
    }

    private func OnTimeout() {
        if Interlocked.Exchange(ref timedOut, 1) == 0 {
            KillProcessTree()
        }
    }

    public func KillProcessTree() {
        try {
            if !process.HasExited {
                process.Kill(true)
            }
        } catch (InvalidOperationException) {
        } catch (Exception) { }
    }

    public async func WaitForExitAsync() Task[ChildProcessResult] {
        await process.WaitForExitAsync()
        timeoutTimer?.Dispose()
        await stdinTask
        let stdoutBytes = await stdoutTask
        let stderrBytes = await stderrTask
        let wasTimedOut = Volatile.Read(in timedOut) != 0
        return ChildProcessResult(process.ExitCode, wasTimedOut, stdoutBytes, stderrBytes)
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        timeoutTimer?.Dispose()
        KillProcessTree()
        clockServer?.Dispose()
        try {
            process.Dispose()
        } catch (Exception) { }
    }
}

public shared class ChildProcessRunner {
    public func Start(options ChildProcessOptions) RunningChildProcess {
        ArgumentNullException.ThrowIfNull(options)

        var clockServer ClockHookServer? = nil
        if options.EnableClockHook {
            if options.TimeProvider is ManualTimeProvider manualClock {
                clockServer = ClockHookServer(manualClock)
            } else {
                throw InvalidOperationException("EnableClockHook requires options.TimeProvider to be a ManualTimeProvider.")
            }
        }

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
        if let server = clockServer {
            psi.Environment[RuntimeClock.HookEnvironmentVariable] = server.EndpointSpec
        }

        let process = Process()
        process.StartInfo = psi

        try {
            if !process.Start() {
                clockServer?.Dispose()
                process.Dispose()
                throw InvalidOperationException("Failed to start child process '${options.FileName}'.")
            }
        } catch (Exception) {
            clockServer?.Dispose()
            process.Dispose()
            rethrow
        }

        let stdoutTask = Task.Run(() -> ReadAllBytes(process.StandardOutput.BaseStream, options.OnStdoutLine))
        let stderrTask = Task.Run(() -> ReadAllBytes(process.StandardError.BaseStream, options.OnStderrLine))

        return RunningChildProcess(
            process,
            stdoutTask,
            stderrTask,
            options.StdinBytes,
            clockServer,
            options.Timeout,
            options.TimeProvider
        )
    }

    public async func RunAsync(options ChildProcessOptions) Task[ChildProcessResult] {
        using let running = Start(options)
        return await running.WaitForExitAsync()
    }

    private func ReadAllBytes(stream Stream, onLine Action[string]?) []uint8 {
        using let ms = MemoryStream()
        using let lineBuffer = MemoryStream()
        let chunk = [4096]uint8

        for {
            let read = stream.Read(chunk, 0, chunk.Length)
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
