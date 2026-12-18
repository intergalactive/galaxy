package Spike.S1.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import Spike.S1.Transport
import System
import System.Buffers
import System.Diagnostics
import System.Globalization
import System.IO
import System.IO.Pipelines
import System.Text
import System.Threading
import System.Threading.Tasks

public data class TransportExitSummary(
    ExitCode int32,
    StderrText string,
    TotalStdoutBytesRead int64,
    ReportedOutboundBytes int64,
    ReportedOutboundFrames int64,
    ReportedOutboundFlushes int64,
    ReportedMaxBatchSize int32
)

internal class CountingReadStream : Stream {
    private let inner Stream
    private var totalBytesRead int64 = 0L

    public prop TotalBytesRead int64 -> Interlocked.Read(in totalBytesRead)

    public init(inner Stream) {
        this.inner = inner
    }

    public override prop CanRead bool -> inner.CanRead
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> false
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 {
        get -> throw NotSupportedException()
        set -> throw NotSupportedException()
    }

    public override func Flush() { }

    public override func Read(buffer []uint8, offset int32, count int32) int32 {
        let read = inner.Read(buffer, offset, count)
        if read > 0 {
            let _ = Interlocked.Add(ref totalBytesRead, int64(read))
        }
        return read
    }

    public override async func ReadAsync(
        buffer Memory[uint8],
        cancellationToken CancellationToken = default(CancellationToken)
    ) ValueTask[int32] {
        let read = await inner.ReadAsync(buffer, cancellationToken)
        if read > 0 {
            let _ = Interlocked.Add(ref totalBytesRead, int64(read))
        }
        return read
    }

    public override async func ReadAsync(
        buffer []uint8,
        offset int32,
        count int32,
        cancellationToken CancellationToken
    ) Task[int32] {
        let read = await inner.ReadAsync(buffer, offset, count, cancellationToken)
        if read > 0 {
            let _ = Interlocked.Add(ref totalBytesRead, int64(read))
        }
        return read
    }

    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func SetLength(value int64) -> throw NotSupportedException()
    public override func Write(buffer []uint8, offset int32, count int32) -> throw NotSupportedException()
}

public class TransportProcessSession : IDisposable {
    private let process Process
    private let clockServer ClockHookServer?
    private let countingStdout CountingReadStream
    private let stdoutReader PipeReader
    private let stdoutFrameReader ContentLengthFrameReader = ContentLengthFrameReader()
    private let stderrTask Task[string]
    private var stdinClosed int32 = 0
    private var disposed int32 = 0

    public prop Stdin Stream -> process.StandardInput.BaseStream
    public prop ClockServer ClockHookServer? -> clockServer
    public prop TotalStdoutBytesRead int64 -> countingStdout.TotalBytesRead

    private init(
        process Process,
        clockServer ClockHookServer?,
        countingStdout CountingReadStream,
        stdoutReader PipeReader,
        stderrTask Task[string]
    ) {
        this.process = process
        this.clockServer = clockServer
        this.countingStdout = countingStdout
        this.stdoutReader = stdoutReader
        this.stderrTask = stderrTask
    }

    public async func WriteFrameAsync(frame []uint8, cancellationToken CancellationToken) Task {
        await Stdin.WriteAsync(ReadOnlyMemory[uint8](frame), cancellationToken)
        await Stdin.FlushAsync(cancellationToken)
    }

    public async func ReadNextFrameAsync(timeout TimeSpan) Task[([]uint8)?] {
        using let timeoutCts = CancellationTokenSource(timeout)
        while true {
            let readResult = await stdoutReader.ReadAsync(timeoutCts.Token)
            let buffer = readResult.Buffer
            let outcome = stdoutFrameReader.TryReadFrame(buffer)

            if outcome.Status == FrameReadStatus.FrameReady {
                stdoutReader.AdvanceTo(outcome.Remaining.Start, outcome.Remaining.Start)
                return outcome.Payload!!
            }
            if outcome.Status == FrameReadStatus.ProtocolError {
                stdoutReader.AdvanceTo(buffer.End)
                throw InvalidOperationException("Protocol error reading child stdout: ${outcome.ErrorMessage ?? "unknown"}")
            }

            stdoutReader.AdvanceTo(outcome.Remaining.Start, outcome.Remaining.End)
            if readResult.IsCompleted {
                if stdoutFrameReader.HasPendingBody {
                    throw InvalidOperationException(
                        "Child stdout ended mid-frame (expected ${stdoutFrameReader.PendingBodyLength} body byte(s), got ${outcome.Remaining.Length})."
                    )
                }
                if outcome.Remaining.Length > 0L {
                    throw InvalidOperationException("Child stdout ended with ${outcome.Remaining.Length} truncated trailing byte(s).")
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

    public func CloseStdout() {
        process.StandardOutput.Close()
    }

    public async func WaitForCleanExitAsync(timeout TimeSpan) Task[TransportExitSummary] {
        CloseStdin()
        let eofFrame = await ReadNextFrameAsync(timeout)
        if eofFrame != nil {
            throw InvalidOperationException("Expected stdout EOF after closing stdin, but received an unexpected trailing frame.")
        }
        return await WaitForExitAsync(timeout)
    }

    public async func WaitForExitAsync(timeout TimeSpan) Task[TransportExitSummary] {
        using let exitCts = CancellationTokenSource(timeout)
        await process.WaitForExitAsync(exitCts.Token)
        let stderrText = await stderrTask.WaitAsync(timeout)
        try {
            await stdoutReader.CompleteAsync()
        } catch (Exception) { }

        let reportedBytes = ParseInt64Metric(stderrText, "OUTBOUND_BYTES=")
        let reportedFrames = ParseInt64Metric(stderrText, "OUTBOUND_FRAMES=")
        let reportedFlushes = ParseInt64Metric(stderrText, "OUTBOUND_FLUSHES=")
        let reportedMaxBatch = int32(ParseInt64Metric(stderrText, "MAX_BATCH_SIZE="))

        return TransportExitSummary(
            process.ExitCode,
            stderrText,
            countingStdout.TotalBytesRead,
            reportedBytes,
            reportedFrames,
            reportedFlushes,
            reportedMaxBatch
        )
    }

    private func ParseInt64Metric(stderrText string, prefix string) int64 {
        let lines = stderrText.Replace("\r\n", "\n").Split('\n')
        for line in lines {
            let trimmed = line.Trim()
            if trimmed.StartsWith(prefix, StringComparison.Ordinal) {
                let valueText = trimmed.Substring(prefix.Length).Trim()
                if int64.TryParse(valueText, NumberStyles.Integer, CultureInfo.InvariantCulture, out let parsed) {
                    return parsed
                }
            }
        }
        return -1L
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
        clockServer?.Dispose()
        try {
            process.Dispose()
        } catch (Exception) { }
    }

    shared {
        public func Start(
            invocation TransportInvocation,
            workingDirectory string,
            clock ManualTimeProvider?
        ) TransportProcessSession {
            var server ClockHookServer? = nil
            if let manualClock = clock {
                server = ClockHookServer(manualClock)
            }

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
            if let hookServer = server {
                psi.Environment[RuntimeClock.HookEnvironmentVariable] = hookServer.EndpointSpec
            }

            let proc = Process.Start(psi)
            if proc == nil {
                server?.Dispose()
                throw InvalidOperationException("Failed to start transport process '${invocation.FileName}'.")
            }

            let counting = CountingReadStream(proc.StandardOutput.BaseStream)
            let pipeReader = PipeReader.Create(counting)
            let stderrStream = proc.StandardError.BaseStream
            let stderrTask = Task.Run(() -> DrainStreamToUtf8Async(stderrStream))

            return TransportProcessSession(proc, server, counting, pipeReader, stderrTask)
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
