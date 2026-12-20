package Galaxy.Runtime.Host

import Microsoft.Win32.SafeHandles
import System
import System.ComponentModel
import System.IO
import System.Runtime.InteropServices
import System.Threading

internal unsafe sealed class ProcessSignals : IDisposable {
    shared {
        private var requested int32
        internal prop Requested bool -> Volatile.Read(in requested) != 0

        private func Request(context PosixSignalContext) {
            context.Cancel = true
            Volatile.Write(ref requested, 1)
        }

        @UnmanagedCallersOnly
        private func HandleConsoleSignal(kind uint32) int32 {
            if kind > 2U { return 0 }
            Volatile.Write(ref requested, 1)
            return 1
        }

        @DllImport("kernel32.dll", SetLastError: true)
        private func SetConsoleCtrlHandler(handler nint, add int32) int32;

        private func WindowsHandler(add bool) bool ->
            SetConsoleCtrlHandler(nint(&ProcessSignals.HandleConsoleSignal), if add { 1 } else { 0 }) != 0
    }

    private let interrupt PosixSignalRegistration?
    private let terminate PosixSignalRegistration?

    internal init() {
        if OperatingSystem.IsWindows() {
            if !WindowsHandler(true) { throw Win32Exception(Marshal.GetLastPInvokeError()) }
        } else {
            let registration = PosixSignalRegistration.Create(PosixSignal.SIGINT, Request)
            try {
                terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, Request)
                interrupt = registration
            } catch (Exception) {
                registration.Dispose()
                rethrow
            }
        }
    }

    public func Dispose() {
        if OperatingSystem.IsWindows() { let _ = WindowsHandler(false) }
        interrupt?.Dispose()
        terminate?.Dispose()
    }
}

internal shared class StandalonePlatform {
    private const StdOutputHandle int32 = -11
    private const StdErrorHandle int32 = -12
    private const DuplicateSameAccess uint32 = 2U
    private const FileTypePipe uint32 = 3U
    private const PipeNoWait uint32 = 1U
    private const OpenFiles int32 = 8 // Darwin RLIMIT_NOFILE
    private const UnlimitedTarget uint64 = 1048576UL
    private const UnixFileTypeMask int32 = 0xF000
    private const UnixFifo int32 = 0x1000
    private const UnixCharDevice int32 = 0x2000
    private const UnixSocket int32 = 0xC000

    @StructLayout(LayoutKind.Sequential)
    private struct FileLimits {
        internal var Soft uint64
        internal var Hard uint64
    }

    // .NET 11 System.Native FileStatus; only the portable Mode field is needed.
    @StructLayout(LayoutKind.Explicit, Size: 120)
    private struct StderrFileStatus {
        @FieldOffset(4)
        internal var Mode int32
    }

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getrlimit")
    private func MacGetLimit(resource int32, out limits FileLimits) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "setrlimit")
    private func MacSetLimit(resource int32, in limits FileLimits) int32;

    @DllImport("kernel32.dll", SetLastError: true)
    private func GetStdHandle(kind int32) nint;

    @DllImport("kernel32.dll")
    private func GetCurrentProcess() nint;

    @DllImport("kernel32.dll", SetLastError: true)
    private func DuplicateHandle(sourceProcess nint, source nint, targetProcess nint,
                                        out target nint, access uint32, inherit int32, options uint32) int32;

    @DllImport("kernel32.dll")
    private func GetFileType(handle nint) uint32;

    @DllImport("kernel32.dll", EntryPoint: "GetNamedPipeHandleStateW")
    private func GetNamedPipeHandleState(handle nint, out mode uint32, instances nint,
                                        maxCount nint, timeout nint, userName nint, userNameSize uint32) int32;

    @DllImport("kernel32.dll")
    private func SetNamedPipeHandleState(handle nint, in mode uint32, maxCount nint, timeout nint) int32;

    @DllImport("kernel32.dll")
    private func WriteFile(handle nint, bytes nint, count uint32, out written uint32, overlapped nint) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_FStat")
    private func UnixFStat(fd nint, out status StderrFileStatus) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_IsATty")
    private func UnixIsATty(fd nint) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_FcntlGetIsNonBlocking")
    private func UnixGetNonBlocking(fd nint, out enabled int32) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_FcntlSetIsNonBlocking")
    private func UnixSetNonBlocking(fd nint, enabled int32) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_Write")
    private func UnixWrite(fd nint, bytes nint, count int32) int32;

    // True means a write was attempted, even if the sink was full or closed.
    internal func TryWriteStderrNow(bytes []uint8) bool {
        let pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned)
        try {
            let data = pinned.AddrOfPinnedObject()
            return if OperatingSystem.IsWindows() { TryWriteWindowsStderr(data, uint32(bytes.Length)) }
                   else { TryWriteUnixStderr(data, bytes.Length) }
        } finally { pinned.Free() }
    }

    private func TryWriteWindowsStderr(data nint, length uint32) bool {
        let handle = GetStdHandle(StdErrorHandle)
        if GetFileType(handle) != FileTypePipe { return false }
        let knownMode = GetNamedPipeHandleState(handle, out let previous, 0, 0, 0, 0, 0U) != 0
        let mode = (if knownMode { previous } else { 0U }) | PipeNoWait
        if SetNamedPipeHandleState(handle, in mode, 0, 0) == 0 { return false }
        try {
            let _ = WriteFile(handle, data, length, out _, 0)
            return true
        } finally {
            if knownMode && previous != mode { let _ = SetNamedPipeHandleState(handle, in previous, 0, 0) }
        }
    }

    private func TryWriteUnixStderr(data nint, length int32) bool {
        let fd = nint(2)
        if UnixFStat(fd, out let status) != 0 { return false }
        let kind = status.Mode & UnixFileTypeMask
        // Regular files and arbitrary devices need not honor O_NONBLOCK.
        if kind != UnixFifo && kind != UnixSocket && (kind != UnixCharDevice || UnixIsATty(fd) == 0) { return false }
        if UnixGetNonBlocking(fd, out let previous) != 0 { return false }
        if previous == 0 && UnixSetNonBlocking(fd, 1) != 0 { return false }
        try {
            let _ = UnixWrite(fd, data, length)
            return true
        } finally {
            if previous == 0 { let _ = UnixSetNonBlocking(fd, 0) }
        }
    }

    internal func RaiseFileLimitIfNeeded() {
        // On Linux .NET already lifts the limit during runtime initialization.
        var limits FileLimits
        if !OperatingSystem.IsMacOS() || MacGetLimit(OpenFiles, out limits) != 0 { return }
        let target = if limits.Hard == uint64(int64.MaxValue) { UnlimitedTarget } else { limits.Hard }
        var low = limits.Soft
        if low >= target { return }
        limits.Soft = target
        if MacSetLimit(OpenFiles, in limits) == 0 { return }
        var high = target - 1UL
        while low < high {
            let candidate = low + (high - low + 1UL) / 2UL
            limits.Soft = candidate
            if MacSetLimit(OpenFiles, in limits) == 0 { low = candidate }
            else { high = candidate - 1UL }
        }
    }

    internal func OpenStdout() Stream {
        if !OperatingSystem.IsWindows() {
            // UnixConsoleStream suppresses broken-pipe errors; the transport must observe them.
            return FileStream(SafeFileHandle(nint(1), false), FileAccess.Write, 1, false)
        }
        if !Console.IsOutputRedirected { return Console.OpenStandardOutput() }
        let process = GetCurrentProcess()
        if DuplicateHandle(process, GetStdHandle(StdOutputHandle), process,
            out let duplicate, 0U, 0, DuplicateSameAccess) == 0 {
            throw Win32Exception(Marshal.GetLastPInvokeError())
        }
        let handle = SafeFileHandle(duplicate, true)
        try {
            return FileStream(handle, FileAccess.Write, 1, false)
        } catch (Exception) {
            handle.Dispose()
            rethrow
        }
    }
}
