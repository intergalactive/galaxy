package Galaxy.Conformance.Peer

import System
import System.Collections.Generic
import System.IO
import System.Runtime.InteropServices
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Conformance.Tests")

public interface IPeerTransport : IAsyncDisposable {
    func IsClosed() bool;
    func GetDisconnectToken() CancellationToken;
    func ReadFrameAsync(token CancellationToken) Task[JsonElement];
    func TryReadQueuedFrame(out frame JsonElement) bool;
    func CheckQuietAsync(duration TimeSpan, clock TimeProvider, token CancellationToken) Task;
    func WriteFrameAsync(frame JsonElement, token CancellationToken) Task;
    func WriteStdoutLineAsync(text string, token CancellationToken) Task;
    func WriteStderrLineAsync(text string, token CancellationToken) Task;
    func CloseTransportAsync(token CancellationToken) Task;
}

internal data class InboundItem(Frame JsonElement, RawId string?, Error Exception?)

public class StreamPeerTransport : IPeerTransport {
    private let writer ContentLengthWriter
    private let stderr TextWriter
    private let onClose Action?
    private let channel Channel[InboundItem]
    private let pumpCts CancellationTokenSource = CancellationTokenSource()
    private let disconnectCts CancellationTokenSource = CancellationTokenSource()
    private let inputCutoff InboundCutoff
    private let requests RequestLedger = RequestLedger()
    private let pump Task
    private var closed bool = false
    private var inputFailure Exception? = nil

    public func IsClosed() bool -> closed

    public func GetDisconnectToken() CancellationToken -> disconnectCts.Token

    internal func ThrowIfInputFailed() {
        if let failure = inputFailure {
            throw InvalidDataException("framing error: ${failure.Message}", failure)
        }
    }

    public convenience init(input Stream, output Stream, stderr TextWriter, onClose Action?) {
        init(input, output, stderr, onClose, nil, TimeProvider.System)
    }

    internal init(input Stream, output Stream, stderr TextWriter, onClose Action?, available Func[int32]?, clock TimeProvider) {
        this.writer = ContentLengthWriter(output)
        this.stderr = stderr
        this.onClose = onClose
        this.channel = Channel.CreateUnbounded[InboundItem](UnboundedChannelOptions{SingleReader: true, SingleWriter: true})
        this.inputCutoff = InboundCutoff(input, available, clock)
        let reader = ContentLengthReader(inputCutoff.ReadAsync)
        this.pump = Task.Run(() -> PumpAsync(reader))
    }

    private async func PumpAsync(reader ContentLengthReader) Task {
        var naturalEof = false
        try {
            while !pumpCts.IsCancellationRequested {
                let (frame, rawId) = await reader.ReadWireFrameAsync(pumpCts.Token)
                if frame.ValueKind == JsonValueKind.Undefined {
                    naturalEof = true
                    break
                }
                requests.Ingest(frame)
                let _ = channel.Writer.TryWrite(InboundItem(frame, rawId, nil))
            }
        } catch (OperationCanceledException) {
        } catch (e Exception) {
            inputFailure = e
            let _ = channel.Writer.TryWrite(InboundItem(JsonElement(), nil, e))
        } finally {
            let _ = channel.Writer.TryComplete()
            inputCutoff.Complete()
            if (naturalEof || inputFailure != nil) && !closed && !inputCutoff.IsSealed() {
                try {
                    disconnectCts.Cancel()
                } catch (ObjectDisposedException) {
                }
            }
        }
    }

    internal func SealInboundAsync(token CancellationToken) Task {
        inputCutoff.Seal()
        return pump.WaitAsync(token)
    }

    public func TryReadQueuedFrame(out frame JsonElement) bool {
        if !channel.Reader.TryRead(out let item) {
            frame = JsonElement()
            return false
        }
        if let err = item.Error {
            throw InvalidDataException("framing error: ${err.Message}", err)
        }
        frame = item.Frame
        return true
    }

    public async func ReadFrameAsync(token CancellationToken) Task[JsonElement] {
        let (frame, _) = await ReadWireFrameAsync(token)
        return frame
    }

    internal async func ReadWireFrameAsync(token CancellationToken) Task[(JsonElement, string?)] {
        if closed {
            throw InvalidOperationException("transport is closed")
        }
        if !await channel.Reader.WaitToReadAsync(token) {
            return (JsonElement(), nil)
        }
        let item = await channel.Reader.ReadAsync(token)
        if let err = item.Error {
            throw InvalidDataException("framing error: ${err.Message}", err)
        }
        return (item.Frame, item.RawId)
    }

    public async func CheckQuietAsync(duration TimeSpan, clock TimeProvider, token CancellationToken) Task {
        if closed {
            throw InvalidOperationException("transport is closed")
        }
        RejectQuietFrame(duration)
        let checkpoint = inputCutoff.CreateCheckpoint()
        try {
            if duration > TimeSpan.Zero {
                using let timer = CancellationTokenSource(duration, clock)
                using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, timer.Token)
                using let registration = timer.Token.Register(() -> inputCutoff.StartCheckpoint(checkpoint))
                try {
                    if !await channel.Reader.WaitToReadAsync(linked.Token) {
                        return
                    }
                    RejectQuietFrame(duration)
                } catch (OperationCanceledException) {
                    token.ThrowIfCancellationRequested()
                }
                // Disposing the registration joins the deadline callback before we wait for its checkpoint.
            } else {
                inputCutoff.StartCheckpoint(checkpoint)
            }
            if let boundary = checkpoint {
                await boundary.Reached.Task.WaitAsync(token)
                RejectQuietFrame(duration)
            }
        } finally {
            inputCutoff.ReleaseCheckpoint(checkpoint)
        }
    }

    private func RejectQuietFrame(duration TimeSpan) {
        if channel.Reader.TryPeek(out let arrived) {
            if let err = arrived.Error {
                throw InvalidDataException("framing error during quiet window: ${err.Message}", err)
            }
            throw InvalidDataException("unexpected frame arrived during quiet window (${duration.TotalMilliseconds} ms)")
        }
    }

    public async func WriteFrameAsync(frame JsonElement, token CancellationToken) Task {
        if closed {
            throw InvalidOperationException("cannot write frame after closeTransport")
        }
        await writer.WriteFrameAsync(frame, token)
    }

    internal async func WriteReplyAsync(idKey string, frame JsonElement, rawId string, token CancellationToken) Task {
        if closed {
            throw InvalidOperationException("cannot write frame after closeTransport")
        }
        let reply = requests.Reply(idKey, () -> writer.WriteWireFrameAsync(frame, rawId, token))
        await reply.ConfigureAwait(false)
        requests.Complete(idKey, reply)
    }

    shared {
        internal func ValidateStdoutLine(text string) {
            if text.Contains('\r') || text.Contains('\n') {
                throw InvalidDataException("stdout must contain exactly one line without CR or LF")
            }
            let colon = text.IndexOf(':')
            if colon >= 0 {
                let name = text.Substring(0, colon).Trim()
                if name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase) ||
                   name.Equals("Content-Type", StringComparison.OrdinalIgnoreCase) {
                    throw InvalidDataException("stdout cannot emit a JSON-RPC framing header")
                }
            }
        }
    }

    public async func WriteStdoutLineAsync(text string, token CancellationToken) Task {
        if closed {
            throw InvalidOperationException("cannot write stdout after closeTransport")
        }
        ValidateStdoutLine(text)
        await writer.WriteRawLineAsync(text, token)
    }

    internal class RequestLedger {
        private let gate Object = Object()
        private let requests Dictionary[string, Task?] = Dictionary[string, Task?](StringComparer.Ordinal)

        internal func Ingest(frame JsonElement) {
            if frame.ValueKind != JsonValueKind.Object || !frame.TryGetProperty("method", out let method) ||
               method.ValueKind != JsonValueKind.String || !frame.TryGetProperty("id", out let id) ||
               (id.ValueKind != JsonValueKind.String && id.ValueKind != JsonValueKind.Number) {
                return
            }
            let key = ApiSchemaValidator.RequestIdKey(id)
            lock gate {
                if requests.TryGetValue(key, out let reply) && (reply == nil || !reply.IsCompletedSuccessfully) {
                    throw InvalidDataException("client->peer: duplicate in-flight request id ${id.GetRawText()}")
                }
                requests[key] = nil
            }
        }

        internal func Reply(key string, write Func[Task]) Task {
            lock gate {
                let reply = write()
                requests[key] = reply
                return reply
            }
        }

        internal func Complete(key string, reply Task) {
            lock gate {
                if requests.TryGetValue(key, out let prior) && prior == reply {
                    let _ = requests.Remove(key)
                }
            }
        }
    }

    public async func WriteStderrLineAsync(text string, token CancellationToken) Task {
        await stderr.WriteLineAsync(text.AsMemory(), token)
        await stderr.FlushAsync(token)
    }

    public async func CloseTransportAsync(token CancellationToken) Task {
        if closed {
            return
        }
        await SealInboundAsync(token)
        closed = true
        try {
            await writer.FlushAsync(token)
        } catch (IOException) {
        }
        pumpCts.Cancel()
        if let closeAction = onClose {
            closeAction()
        }
    }

    public async func DisposeAsync() ValueTask {
        pumpCts.Cancel()
        try {
            await pump.WaitAsync(TimeSpan.FromMilliseconds(200))
        } catch (Exception) {
        }
        pumpCts.Dispose()
        disconnectCts.Dispose()
        inputCutoff.Dispose()
    }
}

// The codec is the only reader. A cutoff takes a byte snapshot under the same gate
// as physical reads, so buffered bytes and exactly those bytes already in the pipe
// remain visible to the pump. The synthetic EOF also diagnoses a truncated frame.
internal class InputCheckpoint {
    internal let Reached TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Remaining int32 = 0
}

internal class InboundCutoff : IDisposable {
    private let input Stream
    private let available Func[int32]?
    private let clock TimeProvider
    private let gate Object = Object()
    private let sealedInput CancellationTokenSource = CancellationTokenSource()
    private var remaining int32 = 0
    private var isSealed bool = false
    private var completed bool = false
    private var checkpoint InputCheckpoint? = nil
    private var changed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    internal init(input Stream, available Func[int32]?, clock TimeProvider) {
        this.input = input
        this.available = available
        this.clock = clock
    }

    internal func IsSealed() bool {
        lock gate {
            return isSealed
        }
    }

    internal func Seal() {
        lock gate {
            if isSealed {
                return
            }
            if let probe = available {
                remaining = Math.Max(0, probe())
            }
            isSealed = true
            WakeReader()
        }
        sealedInput.Cancel()
    }

    internal func CreateCheckpoint() InputCheckpoint? -> if available != nil { InputCheckpoint() } else { nil }

    internal func StartCheckpoint(boundary InputCheckpoint?) {
        if let b = boundary {
            lock gate {
                if completed || isSealed {
                    let _ = b.Reached.TrySetResult()
                } else if let probe = available {
                    try {
                        b.Remaining = probe()
                        checkpoint = b
                        WakeReader()
                    } catch (e Exception) {
                        let _ = b.Reached.TrySetException(e)
                    }
                }
            }
        }
    }

    internal func ReleaseCheckpoint(boundary InputCheckpoint?) {
        lock gate {
            if boundary != nil && checkpoint == boundary {
                checkpoint = nil
                WakeReader()
            }
        }
    }

    internal func Complete() {
        lock gate {
            completed = true
            if let b = checkpoint {
                let _ = b.Reached.TrySetResult()
            }
        }
    }

    private func WakeReader() {
        let _ = changed.TrySetResult()
        changed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    }

    internal func ReadAsync(bytes []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        if let probe = available {
            return ReadProbedAsync(bytes, offset, count, token, probe)
        }
        return ReadManagedAsync(bytes, offset, count, token)
    }

    private async func ReadProbedAsync(bytes []uint8, offset int32, count int32, token CancellationToken, probe Func[int32]) Task[int32] {
        while true {
            token.ThrowIfCancellationRequested()
            var wake Task
            lock gate {
                let boundary = checkpoint
                let ready = if isSealed { remaining } else if let b = boundary { b.Remaining } else { probe() }
                if ready > 0 {
                    let read = input.Read(bytes, offset, Math.Min(count, ready))
                    if isSealed {
                        remaining -= read
                    } else if let b = boundary {
                        b.Remaining -= read
                    }
                    return read
                }
                if isSealed || ready < 0 {
                    return 0
                }
                if let b = boundary {
                    // The decoder has published every complete frame before requesting more bytes.
                    // Keep the current read alive so a partial frame can resume after the check.
                    let _ = b.Reached.TrySetResult()
                }
                wake = changed.Task
            }
            let _ = await Task.WhenAny(wake, Task.Delay(TimeSpan.FromMilliseconds(5), clock, token)).ConfigureAwait(false)
        }
    }

    private async func ReadManagedAsync(bytes []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        if !IsSealed() {
            using let wake = CancellationTokenSource.CreateLinkedTokenSource(token, sealedInput.Token)
            try {
                return await input.ReadAsync(bytes, offset, count, wake.Token).ConfigureAwait(false)
            } catch (OperationCanceledException) {
                token.ThrowIfCancellationRequested()
                if !IsSealed() {
                    rethrow
                }
            }
        }
        return await ReadImmediateAsync(bytes, offset, count, token).ConfigureAwait(false)
    }

    private async func ReadImmediateAsync(bytes []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        // The adapter for arbitrary managed streams has no OS availability probe.
        // Cancel and join any asynchronous read before reporting the cutoff.
        using let immediate = CancellationTokenSource.CreateLinkedTokenSource(token)
        let read = input.ReadAsync(bytes, offset, count, immediate.Token)
        if !read.IsCompleted {
            immediate.Cancel()
        }
        try {
            return await read.ConfigureAwait(false)
        } catch (OperationCanceledException) {
            token.ThrowIfCancellationRequested()
            return 0
        }
    }

    public func Dispose() {
        sealedInput.Dispose()
    }
}

@StructLayout(LayoutKind.Sequential)
internal struct StdinPollFd {
    internal var Fd int32
    internal var Events int16
    internal var Returned int16
}

internal shared class NativeStdio {
    private const StdInputHandle int32 = -10
    private const StdOutputHandle int32 = -11

    @DllImport("libc", EntryPoint: "close", SetLastError: true)
    private func LinuxClose(fd int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "close", SetLastError: true)
    private func DarwinClose(fd int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fstat", SetLastError: true)
    private func DarwinArm64Fstat(fd int32, buf nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fstat$$INODE64", SetLastError: true)
    private func DarwinX64Fstat(fd int32, buf nint) int32;

    @DllImport("kernel32.dll", EntryPoint: "GetStdHandle", SetLastError: true)
    private func GetStdHandle(which int32) nint;

    @DllImport("kernel32.dll", EntryPoint: "SetStdHandle", SetLastError: true)
    private func SetStdHandle(which int32, handle nint) int32;

    @DllImport("kernel32.dll", EntryPoint: "CloseHandle", SetLastError: true)
    private func CloseHandle(handle nint) int32;

    @DllImport("kernel32.dll", EntryPoint: "PeekNamedPipe", SetLastError: true)
    private func PeekNamedPipe(handle nint, buffer nint, size uint32, read nint, out available uint32, left nint) int32;

    @DllImport("kernel32.dll", EntryPoint: "GetFileType", SetLastError: true)
    private func GetFileType(handle nint) uint32;

    @DllImport("kernel32.dll", EntryPoint: "SetFilePointerEx", SetLastError: true)
    private func GetPosition(handle nint, distance int64, out position int64, origin uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "GetFileSizeEx", SetLastError: true)
    private func GetFileSize(handle nint, out length int64) int32;

    // Let native code call variadic ioctl: Darwin Arm64 passes its third
    // argument differently from a fixed-signature P/Invoke.
    @DllImport("System.Native", EntryPoint: "SystemNative_GetBytesAvailable")
    private func BytesReady(fd nint, out count int32) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_ConvertErrorPalToPlatform")
    private func ToPlatformError(error int32) int32;

    @DllImport("libc", EntryPoint: "poll", SetLastError: true)
    private func PollStdin(ref descriptor StdinPollFd, count nuint, timeout int32) int32;

    // Positive: immediately readable bytes. Zero: temporarily empty. Negative: EOF.
    internal func AvailableStdin() int32 {
        if OperatingSystem.IsWindows() {
            let handle = GetStdHandle(StdInputHandle)
            if PeekNamedPipe(handle, nint(0), 0, nint(0), out let available, nint(0)) != 0 {
                return int32(Math.Min(available, uint32(int32.MaxValue)))
            }
            let error = Marshal.GetLastPInvokeError()
            if error == 109 || error == 232 {
                return -1
            }
            let fileType = GetFileType(handle)
            if fileType == 1 && GetFileSize(handle, out let size) != 0 &&
               GetPosition(handle, 0, out let position, 1) != 0 {
                return if size > position { int32(Math.Min(size - position, int64(int32.MaxValue))) } else { -1 }
            }
            if error == 6 || (fileType == 2 && Console.IsInputRedirected) {
                return -1
            }
            throw IOException("could not inspect peer stdin ($error)")
        }
        let probeError = BytesReady(nint(0), out let count)
        if probeError != 0 {
            let error = ToPlatformError(probeError)
            if IsStdinEofError(error) {
                return -1
            }
            throw IOException("could not inspect peer stdin ($error)")
        }
        if count > 0 {
            return count
        }
        var descriptor = default(StdinPollFd)
        descriptor.Events = 1
        let ready = PollStdin(ref descriptor, nuint(1), 0)
        if ready < 0 && Marshal.GetLastPInvokeError() != 4 {
            throw IOException("could not poll peer stdin (${Marshal.GetLastPInvokeError()})")
        }
        if ready > 0 {
            // Readiness can change between ioctl and poll; do not turn newly arrived data into EOF.
            let refreshError = BytesReady(nint(0), out let refreshed)
            if refreshError != 0 {
                let error = ToPlatformError(refreshError)
                if IsStdinEofError(error) { return -1 }
                throw IOException("could not inspect ready peer stdin ($error)")
            }
            return if refreshed > 0 { refreshed } else { -1 }
        }
        return 0
    }

    private func IsStdinEofError(error int32) bool {
        // Darwin's /dev/null returns ENODEV for FIONREAD; a closed fd gives EBADF.
        return error == 9 || error == 25 || (OperatingSystem.IsMacOS() && error == 19)
    }

    // Open stdout directly without touching Console.Out so closeTransport cleanly delivers EOF
    // to the peer's client while the peer process remains alive.
    internal func OpenOwnedStdout() (Stream, Action) {
        if OperatingSystem.IsWindows() {
            let handle = GetStdHandle(StdOutputHandle)
            if handle != nint(0) && handle != nint(-1) {
                let safeHandle = Microsoft.Win32.SafeHandles.SafeFileHandle(handle, true)
                let stream = FileStream(safeHandle, FileAccess.Write, 4096, false)
                return (stream, () -> {
                    stream.Dispose()
                    let _ = SetStdHandle(StdOutputHandle, nint(0))
                })
            }
            let fallback = Console.OpenStandardOutput()
            return (fallback, () -> fallback.Dispose())
        }
        let dupFds = FindPipeDuplicates(1)
        let unixHandle = Microsoft.Win32.SafeHandles.SafeFileHandle(nint(1), true)
        let unixStream = FileStream(unixHandle, FileAccess.Write, 4096, false)
        return (unixStream, () -> {
            unixStream.Dispose()
            for fd in dupFds {
                CloseUnixFd(fd)
            }
        })
    }

    internal func CloseStdin(stream Stream) {
        stream.Dispose()
        if OperatingSystem.IsWindows() {
            let handle = GetStdHandle(StdInputHandle)
            if handle != nint(0) && handle != nint(-1) {
                let _ = SetStdHandle(StdInputHandle, nint(0))
                let _ = CloseHandle(handle)
            }
        } else {
            let duplicates = FindPipeDuplicates(0)
            CloseUnixFd(0)
            for fd in duplicates {
                CloseUnixFd(fd)
            }
        }
    }

    private func CloseUnixFd(fd int32) {
        if OperatingSystem.IsLinux() {
            let _ = LinuxClose(fd)
        } else if OperatingSystem.IsMacOS() {
            let _ = DarwinClose(fd)
        }
    }

    // Close any Unix PAL duplicates of the endpoint's pipe or socket as well as the standard fd.
    private func FindPipeDuplicates(standardFd int32) System.Collections.Generic.List[int32] {
        let result = System.Collections.Generic.List[int32]()
        if OperatingSystem.IsLinux() {
            try {
                let stdoutTarget = FileInfo("/proc/self/fd/$standardFd").LinkTarget
                if stdoutTarget == nil || (!stdoutTarget.StartsWith("pipe:[", StringComparison.Ordinal) &&
                                           !stdoutTarget.StartsWith("socket:[", StringComparison.Ordinal)) {
                    return result
                }
                for entry in Directory.EnumerateFileSystemEntries("/proc/self/fd") {
                    let name = Path.GetFileName(entry)
                    if int32.TryParse(name, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out let fd) &&
                       fd > 2 {
                        try {
                            let target = FileInfo(entry).LinkTarget
                            if target == stdoutTarget {
                                result.Add(fd)
                            }
                        } catch (Exception) {
                        }
                    }
                }
            } catch (Exception) {
            }
            return result
        }
        if OperatingSystem.IsMacOS() {
            let mem = Marshal.AllocHGlobal(256)
            try {
                if DarwinFstat(standardFd, mem) != 0 {
                    return result
                }
                let stdoutDev = Marshal.ReadInt32(mem, 0)
                let stdoutMode = uint16(Marshal.ReadInt16(mem, 4)) & uint16(0xF000)
                let stdoutIno = Marshal.ReadInt64(mem, 8)
                // Only match pipe (0x1000) or socket (0xC000) descriptors.
                if stdoutMode != uint16(0x1000) && stdoutMode != uint16(0xC000) {
                    return result
                }
                for fd in 3 ... 64 {
                    if DarwinFstat(fd, mem) == 0 {
                        let dev = Marshal.ReadInt32(mem, 0)
                        let mode = uint16(Marshal.ReadInt16(mem, 4)) & uint16(0xF000)
                        let ino = Marshal.ReadInt64(mem, 8)
                        if dev == stdoutDev && mode == stdoutMode && ino == stdoutIno {
                            result.Add(fd)
                        }
                    }
                }
            } finally {
                Marshal.FreeHGlobal(mem)
            }
        }
        return result
    }

    private func DarwinFstat(fd int32, buf nint) int32 {
        if RuntimeInformation.OSArchitecture == Architecture.Arm64 {
            return DarwinArm64Fstat(fd, buf)
        }
        return DarwinX64Fstat(fd, buf)
    }
}
