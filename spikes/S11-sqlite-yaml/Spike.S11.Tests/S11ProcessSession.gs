package Spike.S11.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import Spike.S11.SqliteYaml
import System
import System.Collections.Generic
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
    private let stderrGate object = Object()
    private let stderrLines List[string] = List[string]()
    private let stderrWaiters List[(string, TaskCompletionSource[string])] = List[(string, TaskCompletionSource[string])]()
    private var stdinClosed int32 = 0
    private var stdoutClosed int32 = 0
    private var disposed int32 = 0

    public prop ClockServer ClockHookServer?

    private init(
        process Process,
        stdoutReader PipeReader,
        clockServer ClockHookServer?
    ) {
        this.process = process
        this.stdoutReader = stdoutReader
        ClockServer = clockServer
        let stderrStream = process.StandardError.BaseStream
        this.stderrTask = Task.Run(() -> DrainStderrLinesAsync(stderrStream))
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
        await WriteRawFrameAsync(bodyText, timeout)
    }

    public async func WriteRpcNotificationAsync(
        method string,
        rawParamsJson string?,
        timeout TimeSpan
    ) Task {
        let bodyText = if let rawParams = rawParamsJson {
            "{\"jsonrpc\":\"2.0\",\"method\":\"$method\",\"params\":$rawParams}"
        } else {
            "{\"jsonrpc\":\"2.0\",\"method\":\"$method\"}"
        }
        await WriteRawFrameAsync(bodyText, timeout)
    }

    private async func WriteRawFrameAsync(bodyText string, timeout TimeSpan) Task {
        let bodyBytes = Encoding.UTF8.GetBytes(bodyText)
        let frame = ContentLengthFramer.EncodeFrame(bodyBytes)
        await WriteRawBytesAsync(frame, timeout)
    }

    public async func WriteRawBytesAsync(rawBytes []uint8, timeout TimeSpan) Task {
        using let sendCts = CancellationTokenSource(timeout)
        let stdinStream = process.StandardInput.BaseStream
        await stdinStream.WriteAsync(ReadOnlyMemory[uint8](rawBytes), sendCts.Token)
        await stdinStream.FlushAsync(sendCts.Token)
    }

    public async func SendRawPayloadAsync(rawBodyJson string, timeout TimeSpan) Task[[]uint8] {
        await WriteRawFrameAsync(rawBodyJson, timeout)
        let response = await ReadNextFrameAsync(timeout)
        if response == nil {
            throw InvalidOperationException("Child stdout reached EOF before replying to raw JSON-RPC payload.")
        }
        return response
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

    public async func WaitForStderrLineAsync(expectedExactLine string, timeout TimeSpan) Task[string] {
        var existing string? = nil
        let tcs = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        lock stderrGate {
            for line in stderrLines {
                if string.Equals(line, expectedExactLine, StringComparison.Ordinal) {
                    existing = line
                    break
                }
            }
            if existing == nil {
                stderrWaiters.Add((expectedExactLine, tcs))
            }
        }
        if let found = existing {
            return found
        }
        return await tcs.Task.WaitAsync(timeout)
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

    public async func WaitForStdoutBytesAsync(timeout TimeSpan) Task {
        using let timeoutCts = CancellationTokenSource(timeout)
        let readResult = await stdoutReader.ReadAsync(timeoutCts.Token)
        let hasBytes = !readResult.Buffer.IsEmpty
        let start = readResult.Buffer.Start
        stdoutReader.AdvanceTo(start, start)
        if !hasBytes {
            throw EndOfStreamException("Child stdout ended before the first write.")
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

    public func CloseStdoutReadEnd() {
        if Interlocked.Exchange(ref stdoutClosed, 1) != 0 {
            return
        }
        try {
            stdoutReader.Complete()
        } catch (Exception) { }
        try {
            process.StandardOutput.Close()
        } catch (Exception) { }
    }

    public async func WaitForExitOnlyAsync(timeout TimeSpan) Task[S11ProcessExitSummary] {
        using let exitCts = CancellationTokenSource(timeout)
        await process.WaitForExitAsync(exitCts.Token)
        let stderrText = await stderrTask.WaitAsync(timeout)
        return S11ProcessExitSummary(process.ExitCode, stderrText)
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

    private async func DrainStderrLinesAsync(stream Stream) Task[string] {
        let sb = StringBuilder()
        using let reader = StreamReader(stream, UTF8Encoding(false))
        while true {
            let line = await reader.ReadLineAsync()
            if line == nil {
                break
            }
            let _ = sb.AppendLine(line)
            let toNotify = List[TaskCompletionSource[string]]()
            lock stderrGate {
                stderrLines.Add(line)
                var i = stderrWaiters.Count - 1
                while i >= 0 {
                    let (expected, waiter) = stderrWaiters[i]
                    if string.Equals(line, expected, StringComparison.Ordinal) {
                        toNotify.Add(waiter)
                        stderrWaiters.RemoveAt(i)
                    }
                    i -= 1
                }
            }
            for w in toNotify {
                let _ = w.TrySetResult(line)
            }
        }
        return sb.ToString()
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        CloseStdin()
        CloseStdoutReadEnd()
        try {
            if !process.HasExited {
                process.Kill(true)
            }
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
            clock ManualTimeProvider?,
            pauseAtNativeStep bool = false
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
                if pauseAtNativeStep {
                    psi.Environment[JsonRpcServer.NativeStepPauseEnvironmentVariable] = "1"
                }
            }

            try {
                let proc = Process.Start(psi)
                if proc == nil {
                    throw InvalidOperationException("Failed to start S11 process '${invocation.FileName}'.")
                }

                let pipeReader = PipeReader.Create(proc.StandardOutput.BaseStream)
                return S11ProcessSession(proc, pipeReader, clockServer)
            } catch (Exception) {
                clockServer?.Dispose()
                rethrow
            }
        }
    }
}
