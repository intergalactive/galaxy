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
    private const DuplicateSameAccess uint32 = 2U
    private const MacOpenFiles int32 = 8
    private const LinuxOpenFiles int32 = 7
    private const UnlimitedTarget uint64 = 1048576UL

    @StructLayout(LayoutKind.Sequential)
    private struct FileLimits {
        internal var Soft uint64
        internal var Hard uint64
    }

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getrlimit")
    private func MacGetLimit(resource int32, out limits FileLimits) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "setrlimit")
    private func MacSetLimit(resource int32, in limits FileLimits) int32;

    @DllImport("libc", EntryPoint: "getrlimit")
    private func LinuxGetLimit(resource int32, out limits FileLimits) int32;

    @DllImport("libc", EntryPoint: "setrlimit")
    private func LinuxSetLimit(resource int32, in limits FileLimits) int32;

    @DllImport("kernel32.dll", SetLastError: true)
    private func GetStdHandle(kind int32) nint;

    @DllImport("kernel32.dll")
    private func GetCurrentProcess() nint;

    @DllImport("kernel32.dll")
    private func TerminateProcess(process nint, exitCode uint32) int32;

    @DllImport("libc", EntryPoint: "_exit")
    private func LinuxExit(exitCode int32);

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "_exit")
    private func MacExit(exitCode int32);

    @DllImport("kernel32.dll", SetLastError: true)
    private func DuplicateHandle(sourceProcess nint, source nint, targetProcess nint,
                                        out target nint, access uint32, inherit int32, options uint32) int32;

    internal func ExitImmediately(exitCode int32) {
        // Do not run process-exit callbacks while a worker may be blocked on stderr.
        if OperatingSystem.IsWindows() {
            let _ = TerminateProcess(GetCurrentProcess(), uint32(exitCode))
        } else if OperatingSystem.IsMacOS() {
            MacExit(exitCode)
        } else {
            LinuxExit(exitCode)
        }
        Environment.Exit(exitCode)
    }

    internal func RaiseFileLimitIfNeeded() {
        var limits FileLimits
        if OperatingSystem.IsLinux() {
            if LinuxGetLimit(LinuxOpenFiles, out limits) != 0 { return }
            let target = limits.Hard == uint64.MaxValue ? UnlimitedTarget : limits.Hard
            if limits.Soft < target {
                limits.Soft = target
                let _ = LinuxSetLimit(LinuxOpenFiles, in limits)
            }
            return
        }
        if !OperatingSystem.IsMacOS() || MacGetLimit(MacOpenFiles, out limits) != 0 { return }
        let target = if limits.Hard == uint64(int64.MaxValue) { UnlimitedTarget } else { limits.Hard }
        var low = limits.Soft
        if low >= target { return }
        limits.Soft = target
        if MacSetLimit(MacOpenFiles, in limits) == 0 { return }
        var high = target - 1UL
        while low < high {
            let candidate = low + (high - low + 1UL) / 2UL
            limits.Soft = candidate
            if MacSetLimit(MacOpenFiles, in limits) == 0 { low = candidate }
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
