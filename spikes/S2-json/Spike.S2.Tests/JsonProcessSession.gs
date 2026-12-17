package Spike.S2.Tests

import Spike.S2.Json
import System
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipelines
import System.Text
import System.Threading
import System.Threading.Tasks

public data class JsonProcessExitSummary(
    ExitCode int32,
    StderrText string
)

public class JsonProcessSession : IDisposable {
    private let process Process
    private let stdoutReader PipeReader
    private let stderrTask Task[string]
    private var stdinClosed int32 = 0
    private var disposed int32 = 0

    private init(process Process, stdoutReader PipeReader, stderrTask Task[string]) {
        this.process = process
        this.stdoutReader = stdoutReader
        this.stderrTask = stderrTask
    }

    public async func SendRawPayloadAsync(
        rawBodyJson string,
        timeout TimeSpan
    ) Task[[]uint8] {
        let bodyBytes = Encoding.UTF8.GetBytes(rawBodyJson)
        let frame = ContentLengthFramer.EncodeFrame(bodyBytes)

        using let sendCts = CancellationTokenSource(timeout)
        let stdinStream = process.StandardInput.BaseStream
        await stdinStream.WriteAsync(ReadOnlyMemory[uint8](frame), sendCts.Token)
        await stdinStream.FlushAsync(sendCts.Token)

        let response = await ReadNextFrameAsync(timeout)
        if response == nil {
            throw InvalidOperationException("Child stdout reached EOF before replying to raw JSON-RPC payload.")
        }
        return response
    }

    public async func SendRawNotificationAsync(
        rawBodyJson string,
        timeout TimeSpan
    ) Task {
        let bodyBytes = Encoding.UTF8.GetBytes(rawBodyJson)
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
        let idStr = id.ToString(CultureInfo.InvariantCulture)
        let bodyText = if let rawParams = rawParamsJson {
            "{\"jsonrpc\":\"2.0\",\"id\":$idStr,\"method\":\"$method\",\"params\":$rawParams}"
        } else {
            "{\"jsonrpc\":\"2.0\",\"id\":$idStr,\"method\":\"$method\"}"
        }
        return await SendRawPayloadAsync(bodyText, timeout)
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

    public async func WaitForCleanExitAsync(timeout TimeSpan) Task[JsonProcessExitSummary] {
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

        return JsonProcessExitSummary(process.ExitCode, stderrText)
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
    }

    shared {
        public func Start(invocation JsonExeInvocation, workingDirectory string) JsonProcessSession {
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

            let proc = Process.Start(psi)
            if proc == nil {
                throw InvalidOperationException("Failed to start S2 process '${invocation.FileName}'.")
            }

            let pipeReader = PipeReader.Create(proc.StandardOutput.BaseStream)
            let stderrStream = proc.StandardError.BaseStream
            let stderrTask = Task.Run(() -> DrainStreamToUtf8Async(stderrStream))
            return JsonProcessSession(proc, pipeReader, stderrTask)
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
