package Galaxy.Conformance.Peer

import System
import System.IO
import System.Runtime.InteropServices
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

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

internal data class InboundItem(Frame JsonElement, Error Exception?)

public class StreamPeerTransport : IPeerTransport {
    private let writer ContentLengthWriter
    private let stderr TextWriter
    private let onClose Action?
    private let channel Channel[InboundItem]
    private let pumpCts CancellationTokenSource = CancellationTokenSource()
    private let disconnectCts CancellationTokenSource = CancellationTokenSource()
    private let pump Task
    private var closed bool = false

    public func IsClosed() bool -> closed

    public func GetDisconnectToken() CancellationToken -> disconnectCts.Token

    public init(input Stream, output Stream, stderr TextWriter, onClose Action?) {
        this.writer = ContentLengthWriter(output)
        this.stderr = stderr
        this.onClose = onClose
        this.channel = Channel.CreateUnbounded[InboundItem](UnboundedChannelOptions{SingleReader: true, SingleWriter: true})
        let reader = ContentLengthReader(input)
        this.pump = Task.Run(() -> PumpAsync(reader))
    }

    private async func PumpAsync(reader ContentLengthReader) Task {
        var naturalEof = false
        try {
            while !pumpCts.IsCancellationRequested {
                let frame = await reader.ReadFrameAsync(pumpCts.Token)
                if frame.ValueKind == JsonValueKind.Undefined {
                    naturalEof = true
                    break
                }
                let _ = channel.Writer.TryWrite(InboundItem(frame, nil))
            }
        } catch (OperationCanceledException) {
        } catch (e Exception) {
            let _ = channel.Writer.TryWrite(InboundItem(JsonElement(), e))
        } finally {
            let _ = channel.Writer.TryComplete()
            if naturalEof && !closed {
                try {
                    disconnectCts.Cancel()
                } catch (ObjectDisposedException) {
                }
            }
        }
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
        if closed {
            throw InvalidOperationException("transport is closed")
        }
        if !await channel.Reader.WaitToReadAsync(token) {
            return JsonElement()
        }
        let item = await channel.Reader.ReadAsync(token)
        if let err = item.Error {
            throw InvalidDataException("framing error: ${err.Message}", err)
        }
        return item.Frame
    }

    public async func CheckQuietAsync(duration TimeSpan, clock TimeProvider, token CancellationToken) Task {
        if closed {
            throw InvalidOperationException("transport is closed")
        }
        if channel.Reader.TryPeek(out let existing) {
            if let err = existing.Error {
                throw InvalidDataException("framing error during quiet window: ${err.Message}", err)
            }
            throw InvalidDataException("unexpected frame arrived during quiet window (${duration.TotalMilliseconds} ms)")
        }
        if duration <= TimeSpan.Zero {
            return
        }
        using let timer = CancellationTokenSource(duration, clock)
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(token, timer.Token)
        try {
            let hasItem = await channel.Reader.WaitToReadAsync(linked.Token)
            if hasItem {
                if channel.Reader.TryPeek(out let arrived) {
                    if let err = arrived.Error {
                        throw InvalidDataException("framing error during quiet window: ${err.Message}", err)
                    }
                }
                throw InvalidDataException("unexpected frame arrived during quiet window (${duration.TotalMilliseconds} ms)")
            }
        } catch (OperationCanceledException) {
            if token.IsCancellationRequested {
                rethrow
            }
        }
    }

    public async func WriteFrameAsync(frame JsonElement, token CancellationToken) Task {
        if closed {
            throw InvalidOperationException("cannot write frame after closeTransport")
        }
        await writer.WriteFrameAsync(frame, token)
    }

    public async func WriteStdoutLineAsync(text string, token CancellationToken) Task {
        if closed {
            throw InvalidOperationException("cannot write stdout after closeTransport")
        }
        await writer.WriteRawLineAsync(text, token)
    }

    public async func WriteStderrLineAsync(text string, token CancellationToken) Task {
        await stderr.WriteLineAsync(text.AsMemory(), token)
        await stderr.FlushAsync(token)
    }

    public async func CloseTransportAsync(token CancellationToken) Task {
        if closed {
            return
        }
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
    }
}

internal shared class NativeStdio {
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
        let dupFds = FindStdoutPipeDuplicates()
        let unixHandle = Microsoft.Win32.SafeHandles.SafeFileHandle(nint(1), true)
        let unixStream = FileStream(unixHandle, FileAccess.Write, 4096, false)
        return (unixStream, () -> {
            unixStream.Dispose()
            for fd in dupFds {
                if OperatingSystem.IsLinux() {
                    let _ = LinuxClose(fd)
                } else if OperatingSystem.IsMacOS() {
                    let _ = DarwinClose(fd)
                }
            }
        })
    }

    // CoreCLR's Unix PAL duplicates stdout (e.g. fd 4) at startup. Close any duplicate FDs
    // that reference the exact same stdout pipe inode so closeTransport signals EOF immediately.
    private func FindStdoutPipeDuplicates() System.Collections.Generic.List[int32] {
        let result = System.Collections.Generic.List[int32]()
        if OperatingSystem.IsLinux() {
            try {
                let stdoutTarget = FileInfo("/proc/self/fd/1").LinkTarget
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
                if DarwinFstat(1, mem) != 0 {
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
