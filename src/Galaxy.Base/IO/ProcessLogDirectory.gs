package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices
import System.Threading

internal class ProcessLogDirectory : IDisposable {
    private let handle SafeFileHandle

    internal init(path string) {
        handle = if OperatingSystem.IsWindows() { WindowsAtomicFile.PinLogDirectory(path) }
                 else { UnixFilePermissions.OpenDirectory(path) }
    }

    public func Dispose() -> handle.Dispose()

    internal func Exists(name string, regularOnly bool = false) bool {
        if OperatingSystem.IsWindows() {
            using let entry = WindowsAtomicFile.OpenLogEntry(handle, name, 1, 0x80, 7)
            if entry == nil { return false }
            if regularOnly { WindowsAtomicFile.CheckLogEntry(entry, name) }
        } else {
            guard let entry = UnixFilePermissions.ReadAt(handle, name) else { return false }
            if regularOnly { CheckUnixRegular(entry) }
        }
        return true
    }

    internal func OpenLock() LockLease -> LockLease(Open(".galaxy-log.lock", FileMode.OpenOrCreate, true))

    internal sealed class LockLease(entry SafeFileHandle) : IDisposable {
        private var held SafeFileHandle? = entry

        public func Dispose() {
            guard let file = Interlocked.Exchange(ref held, nil) else { return }
            try {
                // A concurrent process launch can inherit the file description until exec.
                if !OperatingSystem.IsWindows() { let _ = Flock(file, 8) } // LOCK_UN
            } finally {
                file.Dispose()
            }
        }
    }

    internal func Open(name string, mode FileMode, exclusive bool = false) SafeFileHandle {
        if OperatingSystem.IsWindows() {
            let disposition = switch mode {
                case FileMode.Open: 1u
                case FileMode.CreateNew: 2u
                default: 3u // FILE_OPEN_IF
            }
            let entry = WindowsAtomicFile.OpenLogEntry(handle, name, disposition, 0x40000080u, if exclusive { 0u } else { 1u })
                ?? throw FileNotFoundException("Cannot open the log entry.", name)
            try {
                WindowsAtomicFile.CheckLogEntry(entry, name)
                return entry
            } catch (Exception) {
                entry.Dispose()
                rethrow
            }
        }
        return OpenUnix(name, mode, exclusive)
    }

    internal func Rotate(source string, target string) {
        if OperatingSystem.IsWindows() {
            WindowsAtomicFile.RotateLogEntry(handle, source, target)
        } else if Exists(source, regularOnly: true) {
            UnixAtomicFile.Rename(handle, source, target, true)
        }
    }

    private func OpenUnix(name string, mode FileMode, exclusive bool) SafeFileHandle {
        let darwin = OperatingSystem.IsMacOS()
        // O_WRONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW. Nonblocking open avoids waiting on a non-regular entry.
        let openFlags = if darwin { 0x1000105 }
            else { 0x80801 | (if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 { 0x8000 } else { 0x20000 }) }
        let append = if mode != FileMode.Append { 0 } else if darwin { 8 } else { 0x400 }
        let flags = openFlags | append
        var fd = IntPtr(-1)
        if mode != FileMode.Open {
            // Use the portable shim for variadic creation (notably on Darwin arm64).
            fd = CreateUnixEntry(handle, name, 0x61 | UnixFilePermissions.OpenCloseOnExec | UnixFilePermissions.OpenNoFollow, 0x180)
            if fd == IntPtr(-1) && (mode == FileMode.CreateNew || Marshal.GetLastPInvokeError() != 17) {
                throw UnixError("Cannot create the log entry", name)
            }
        }
        if fd == IntPtr(-1) {
            fd = IntPtr(if darwin { DarwinOpenAt(handle, name, flags) } else { LinuxOpenAt(handle, name, flags) })
            if fd == IntPtr(-1) { throw UnixError("Cannot open the log entry", name) }
        }
        let entry = SafeFileHandle(fd, true)
        try {
            CheckUnixRegular(UnixFilePermissions.Read(entry))
            let operation = if exclusive { 6 } else { 5 } // LOCK_EX/LOCK_SH | LOCK_NB, as with FileStream sharing.
            if Flock(entry, operation) != 0 { throw UnixError("Cannot lock the log entry", name) }
            return entry
        } catch (Exception) {
            entry.Dispose()
            rethrow
        }
    }

    shared {
        private func Flock(file SafeFileHandle, operation int32) int32 ->
            if OperatingSystem.IsMacOS() { DarwinFlock(file, operation) } else { LinuxFlock(file, operation) }

        private func CheckUnixRegular(entry UnixFileStatus) {
            if (entry.Mode & 0xF000) != 0x8000 { throw IOException("A log file must be a regular file.") }
        }

        private func UnixError(message string, name string) IOException {
            let error = Marshal.GetLastPInvokeError()
            return IOException("$message '$name' (errno $error).", error)
        }

        @DllImport("System.Native", EntryPoint: "SystemNative_OpenAt", CharSet: CharSet.Ansi, SetLastError: true)
        private func CreateUnixEntry(directory SafeFileHandle, name string, flags int32, mode int32) nint;
        @DllImport("libc", EntryPoint: "openat", CharSet: CharSet.Ansi, SetLastError: true)
        private func LinuxOpenAt(directory SafeFileHandle, name string, flags int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "openat", CharSet: CharSet.Ansi, SetLastError: true)
        private func DarwinOpenAt(directory SafeFileHandle, name string, flags int32) int32;

        @DllImport("libc", EntryPoint: "flock", SetLastError: true)
        private func LinuxFlock(file SafeFileHandle, operation int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "flock", SetLastError: true)
        private func DarwinFlock(file SafeFileHandle, operation int32) int32;
    }
}
