package Galaxy.Conformance.Peer

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public interface IStepWaiter {
    func WaitForStepAsync(step string, token CancellationToken) Task;
}

public class StepStateTailer : IStepWaiter {
    private let filePath string
    private let clock TimeProvider
    private let pollInterval TimeSpan

    public init(filePath string) {
        this.filePath = Path.GetFullPath(filePath)
        this.clock = TimeProvider.System
        this.pollInterval = TimeSpan.FromMilliseconds(100)
    }

    public init(filePath string, clock TimeProvider, pollInterval TimeSpan) {
        this.filePath = Path.GetFullPath(filePath)
        this.clock = clock
        this.pollInterval = pollInterval
    }

    public async func WaitForStepAsync(step string, token CancellationToken) Task {
        let dir = Path.GetDirectoryName(filePath) ?? throw InvalidDataException("State file has no parent directory: '$filePath'")
        let fileName = Path.GetFileName(filePath)
        let sync = Object()
        var signal = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        using let watcher = FileSystemWatcher(dir, fileName)
        watcher.NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName | NotifyFilters.CreationTime
        let trigger = () -> {
            var current TaskCompletionSource[bool]? = nil
            lock sync {
                current = signal
            }
            let _ = current?.TrySetResult(true)
        }
        watcher.Changed += (_, _) -> trigger()
        watcher.Created += (_, _) -> trigger()
        watcher.Renamed += (_, _) -> trigger()
        watcher.EnableRaisingEvents = true

        var offset int64 = 0
        while true {
            var waitTask Task[bool] = signal.Task
            lock sync {
                signal = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
                waitTask = signal.Task
            }

            let scan = ScanFile(step, ref offset)
            if scan == 1 {
                return
            }
            if scan == -1 {
                throw InvalidDataException("scenario ended before step '$step' was recorded in state file")
            }

            token.ThrowIfCancellationRequested()

            using let delayCts = CancellationTokenSource.CreateLinkedTokenSource(token)
            let delayTask = Task.Delay(pollInterval, clock, delayCts.Token)
            let completed = await Task.WhenAny(waitTask, delayTask)
            delayCts.Cancel()
            if completed == delayTask && token.IsCancellationRequested {
                // One final scan in case the step arrived concurrently with cancellation/disconnect.
                let finalScan = ScanFile(step, ref offset)
                if finalScan == 1 {
                    return
                }
                if finalScan == -1 {
                    throw InvalidDataException("scenario ended before step '$step' was recorded in state file")
                }
                token.ThrowIfCancellationRequested()
            }
        }
    }

    // Returns 1 if step found, -1 if terminal eof reached, 0 if still pending.
    private func ScanFile(targetStep string, ref offset int64) int32 {
        if !File.Exists(filePath) {
            return 0
        }
        let utf8 = UTF8Encoding(false, true)
        var bytes []uint8 = Array.Empty[uint8]()
        try {
            using let stream = FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)
            if stream.Length <= offset {
                return 0
            }
            let _ = stream.Seek(offset, SeekOrigin.Begin)
            let toRead = int32(stream.Length - offset)
            bytes = [toRead]uint8
            var total = 0
            while total < toRead {
                let n = stream.Read(bytes, total, toRead - total)
                if n == 0 {
                    break
                }
                total += n
            }
            if total == 0 {
                return 0
            }
            if total < toRead {
                Array.Resize(ref bytes, total)
            }
        } catch (FileNotFoundException) {
            return 0
        } catch (IOException) {
            return 0
        }

        var lineStart = 0
        for i in 0 ... bytes.Length {
            if bytes[i] != 10 {
                continue
            }
            var lineEnd = i
            if lineEnd > lineStart && bytes[lineEnd - 1] == 13 {
                lineEnd--
            }
            let lineLen = lineEnd - lineStart
            if lineLen > 0 {
                let text = utf8.GetString(bytes, lineStart, lineLen)
                let doc = PeerJson.Parse(text)
                if doc.ValueKind == JsonValueKind.Object {
                    if doc.TryGetProperty("step", out let stepEl) &&
                       stepEl.ValueKind == JsonValueKind.String &&
                       stepEl.GetString() == targetStep &&
                       doc.TryGetProperty("outcome", out _) {
                        offset += int64(i + 1)
                        return 1
                    }
                    if doc.TryGetProperty("eof", out let eofEl) && eofEl.ValueKind == JsonValueKind.True {
                        offset += int64(i + 1)
                        return -1
                    }
                }
            }
            lineStart = i + 1
        }
        offset += int64(lineStart)
        return 0
    }
}

public shared class IncarnationStore {
    private let processGate Object = Object()

    // Atomically claims and returns the next 0-based incarnation index across processes and threads.
    public func ClaimNext(filePath string) int32 {
        let fullPath = Path.GetFullPath(filePath)
        if let dir = Path.GetDirectoryName(fullPath) {
            let _ = Directory.CreateDirectory(dir)
        }
        let deadline = DateTimeOffset.UtcNow.AddSeconds(10)
        while true {
            try {
                lock processGate {
                    using let stream = FileStream(fullPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)
                    var current int32 = 0
                    if stream.Length > 0 {
                        let data = [int32(stream.Length)]uint8
                        var total = 0
                        while total < data.Length {
                            let n = stream.Read(data, total, data.Length - total)
                            if n == 0 {
                                break
                            }
                            total += n
                        }
                        let raw = Encoding.UTF8.GetString(data, 0, total).Trim()
                        if raw.Length > 0 {
                            current = int32.Parse(raw, CultureInfo.InvariantCulture)
                        }
                    }
                    let next = current + 1
                    let encoded = Encoding.UTF8.GetBytes(next.ToString(CultureInfo.InvariantCulture) + "\n")
                    let _ = stream.Seek(0, SeekOrigin.Begin)
                    stream.Write(encoded, 0, encoded.Length)
                    stream.SetLength(int64(encoded.Length))
                    stream.Flush(true)
                    return current
                }
            } catch (e IOException) {
                if DateTimeOffset.UtcNow >= deadline {
                    throw IOException("timed out acquiring incarnation lock '$fullPath': ${e.Message}", e)
                }
                Thread.Sleep(5)
            }
        }
    }
}

public class PeerResultLog {
    private let verdictsDir string

    public init(verdictsDir string) {
        this.verdictsDir = Path.GetFullPath(verdictsDir)
    }

    shared {
        public func DefaultVerdictsDir(stateFile string) string -> Path.GetFullPath(stateFile) + ".verdicts"
    }

    public func VerdictFilePath(incarnation int32) string {
        return Path.Combine(verdictsDir, "incarnation-${incarnation.ToString(CultureInfo.InvariantCulture)}.verdict.json")
    }

    public func WriteStarted(incarnation int32) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteNumber("incarnation", incarnation)
        writer.WriteString("status", "started")
        writer.WriteEndObject()
        writer.Flush()
        ms.WriteByte(10)
        WriteAtomic(VerdictFilePath(incarnation), ms.ToArray())
    }

    public func WriteCompleted(incarnation int32, exitCode int32) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteNumber("incarnation", incarnation)
        writer.WriteString("status", "ok")
        writer.WriteNumber("exitCode", exitCode)
        writer.WriteEndObject()
        writer.Flush()
        ms.WriteByte(10)
        WriteAtomic(VerdictFilePath(incarnation), ms.ToArray())
    }

    public func WriteFailed(incarnation int32, error string) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteNumber("incarnation", incarnation)
        writer.WriteString("status", "failed")
        writer.WriteString("error", error)
        writer.WriteEndObject()
        writer.Flush()
        ms.WriteByte(10)
        WriteAtomic(VerdictFilePath(incarnation), ms.ToArray())
    }

    public func WriteStartupFailure(error string) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms)
        writer.WriteStartObject()
        writer.WriteNumber("incarnation", -1)
        writer.WriteString("status", "failed")
        writer.WriteString("error", error)
        writer.WriteEndObject()
        writer.Flush()
        ms.WriteByte(10)
        let path = Path.Combine(verdictsDir, "startup-${Environment.ProcessId}-${Guid.NewGuid():N}.verdict.json")
        WriteAtomic(path, ms.ToArray())
    }

    // Write each incarnation's verdict to its own file via temp+flush+move so concurrent
    // incarnations never overwrite or interleave each other's records on any OS.
    private func WriteAtomic(targetPath string, bytes []uint8) {
        let _ = Directory.CreateDirectory(verdictsDir)
        let tempPath = Path.Combine(verdictsDir, ".${Path.GetFileName(targetPath)}.${Guid.NewGuid():N}.tmp")
        try {
            using let stream = FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None)
            stream.Write(bytes, 0, bytes.Length)
            stream.Flush(true)
        } catch (Exception) {
            try {
                if File.Exists(tempPath) { File.Delete(tempPath) }
            } catch (Exception) {
            }
            rethrow
        }

        let deadline = DateTimeOffset.UtcNow.AddSeconds(5)
        while true {
            try {
                File.Move(tempPath, targetPath, true)
                return
            } catch (IOException) {
                if DateTimeOffset.UtcNow >= deadline {
                    try { if File.Exists(tempPath) { File.Delete(tempPath) } } catch (Exception) { }
                    rethrow
                }
                Thread.Sleep(5)
            } catch (UnauthorizedAccessException) {
                if DateTimeOffset.UtcNow >= deadline {
                    try { if File.Exists(tempPath) { File.Delete(tempPath) } } catch (Exception) { }
                    rethrow
                }
                Thread.Sleep(5)
            }
        }
    }
}
