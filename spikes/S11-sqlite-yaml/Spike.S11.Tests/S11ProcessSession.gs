package Spike.S11.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import Spike.S11.SqliteYaml
import System
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public data class S11ProcessExitSummary(
    ExitCode int32,
    StderrText string
)

public class S11ProcessSession : IDisposable {
    private let process Process
    private let stdoutReader PipeReader
    private let stderrTask Task[string]
    private var stdinClosed int32 = 0
    private var disposed int32 = 0

    public prop ClockServer ClockHookServer?

    private init(
        process Process,
        stdoutReader PipeReader,
        stderrTask Task[string],
        clockServer ClockHookServer?
    ) {
        this.process = process
        this.stdoutReader = stdoutReader
        this.stderrTask = stderrTask
        ClockServer = clockServer
    }

    public async func WriteRpcRequestAsync(
        id int32,
        method string,
        rawParamsJson string?,
        timeout TimeSpan
    ) Task {
        let idStr = id.ToString(CultureInfo.InvariantCulture)
        let bodyText = if let rawParams = rawParamsJson {
            "{\"jsonrpc\":\"2.0\",\"id\":$idStr,\"method\":\"$method\",\"params\":$rawParams}"
        } else {
            "{\"jsonrpc\":\"2.0\",\"id\":$idStr,\"method\":\"$method\"}"
        }
        let bodyBytes = Encoding.UTF8.GetBytes(bodyText)
        let frame = ContentLengthFramer.EncodeFrame(bodyBytes)

        using let sendCts = CancellationTokenSource(timeout)
        let stdinStream = process.StandardInput.BaseStream
        await stdinStream.WriteAsync(ReadOnlyMemory[uint8](frame), sendCts.Token)
        await stdinStream.FlushAsync(sendCts.Token)
    }

    public async func SendRpcRequestAsync(
        id int32,
        method string,
        rawParamsJson string?,
        timeout TimeSpan
    ) Task[[]uint8] {
        await WriteRpcRequestAsync(id, method, rawParamsJson, timeout)
        let response = await ReadNextFrameAsync(timeout)
        if response == nil {
            throw InvalidOperationException("Child stdout reached EOF before replying to '$method' (id=$id).")
        }
        return response
    }

    public async func ReadNextFrameAsync(timeout TimeSpan) Task[([]uint8)?] {
        using let timeoutCts = CancellationTokenSource(timeout)
        while true {
            let readResult = await stdoutReader.ReadAsync(timeoutCts.Token)
            let buffer = readResult.Buffer
            let outcome = ContentLengthFramer.TryReadFrame(buffer)

            if outcome.Status == FrameReadStatus.FrameReady {
                stdoutReader.AdvanceTo(outcome.Remaining.Start, outcome.Remaining.Start)
                return outcome.Payload!!
            }
            if outcome.Status == FrameReadStatus.ProtocolError {
                stdoutReader.AdvanceTo(buffer.End)
                throw InvalidOperationException("Protocol error reading child stdout: ${outcome.ErrorMessage ?? "unknown"}")
            }

            stdoutReader.AdvanceTo(buffer.Start, buffer.End)
            if readResult.IsCompleted {
                if buffer.Length > 0L {
                    throw InvalidOperationException("Child stdout ended with ${buffer.Length} truncated trailing byte(s).")
                }
                return nil
            }
        }
    }

    public func CloseStdin() {
        if Interlocked.Exchange(ref stdinClosed, 1) != 0 {
            return
        }
        try {
            process.StandardInput.BaseStream.Flush()
        } catch (Exception) { }
        try {
            process.StandardInput.Close()
        } catch (Exception) { }
    }

    public async func WaitForCleanExitAsync(timeout TimeSpan) Task[S11ProcessExitSummary] {
        CloseStdin()
        let eofFrame = await ReadNextFrameAsync(timeout)
        if eofFrame != nil {
            throw InvalidOperationException("Expected stdout EOF after closing stdin, but received an unexpected trailing frame.")
        }

        using let exitCts = CancellationTokenSource(timeout)
        await process.WaitForExitAsync(exitCts.Token)
        let stderrText = await stderrTask.WaitAsync(timeout)
        try {
            await stdoutReader.CompleteAsync()
        } catch (Exception) { }

        return S11ProcessExitSummary(process.ExitCode, stderrText)
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        CloseStdin()
        try {
            if !process.HasExited {
                process.Kill(true)
            }
        } catch (Exception) { }
        try {
            stdoutReader.Complete()
        } catch (Exception) { }
        try {
            process.Dispose()
        } catch (Exception) { }
        try {
            ClockServer?.Dispose()
        } catch (Exception) { }
    }

    shared {
        public func Start(
            invocation S11ExeInvocation,
            workingDirectory string,
            extraArgs []string,
            clock ManualTimeProvider?
        ) S11ProcessSession {
            let psi = ProcessStartInfo()
            psi.FileName = invocation.FileName
            psi.WorkingDirectory = workingDirectory
            psi.UseShellExecute = false
            psi.CreateNoWindow = true
            psi.RedirectStandardInput = true
            psi.RedirectStandardOutput = true
            psi.RedirectStandardError = true

            for arg in invocation.Arguments {
                psi.ArgumentList.Add(arg)
            }
            for arg in extraArgs {
                psi.ArgumentList.Add(arg)
            }

            var clockServer ClockHookServer? = nil
            if let manualClock = clock {
                clockServer = ClockHookServer(manualClock)
                psi.Environment[RuntimeClock.HookEnvironmentVariable] = clockServer.EndpointSpec
            }

            try {
                let proc = Process.Start(psi)
                if proc == nil {
                    throw InvalidOperationException("Failed to start S11 process '${invocation.FileName}'.")
                }

                let pipeReader = PipeReader.Create(proc.StandardOutput.BaseStream)
                let stderrStream = proc.StandardError.BaseStream
                let stderrTask = Task.Run(() -> DrainStreamToUtf8Async(stderrStream))
                return S11ProcessSession(proc, pipeReader, stderrTask, clockServer)
            } catch (Exception) {
                clockServer?.Dispose()
                rethrow
            }
        }

        private async func DrainStreamToUtf8Async(stream Stream) Task[string] {
            using let ms = MemoryStream()
            let buf = [4096]uint8
            while true {
                let read = await stream.ReadAsync(buf, 0, buf.Length)
                if read <= 0 {
                    break
                }
                ms.Write(buf, 0, read)
            }
            return Encoding.UTF8.GetString(ms.ToArray())
        }
    }
}
