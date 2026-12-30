package Galaxy.Base.IO

import Galaxy.Base.Processes
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.IO
import System.Runtime.InteropServices
import System.Threading

internal class ProcessLogDirectory : IDisposable {
    private let handle SafeFileHandle
    private let privateOnly bool

    internal init(path string, privateOnly bool = false) {
        this.privateOnly = privateOnly
        handle = if OperatingSystem.IsWindows() { WindowsAtomicFile.PinLogDirectory(path, privateOnly) }
                 else { UnixFilePermissions.OpenDirectory(path) }
        if privateOnly && !OperatingSystem.IsWindows() {
            try {
                let info = UnixFilePermissions.Read(handle)
                if info.User != UnixFilePermissions.EffectiveUser() || (info.Mode & 0x3F) != 0 {
                    throw UnauthorizedAccessException()
                }
            } catch (Exception) {
                handle.Dispose()
                rethrow
            }
        }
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
            if privateOnly {
                if mode != FileMode.CreateNew { throw ArgumentOutOfRangeException(nameof(mode)) }
                return WindowsAtomicFile.CreatePrivateLogEntry(handle, name)
            }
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

    internal func Names() List[string] {
        if OperatingSystem.IsWindows() { return WindowsAtomicFile.ListLogEntries(handle) }
        // Read a fresh descriptor for the pinned directory; closing the stream closes it.
        let reopened = UnixFilePermissions.TryOpenDirectoryAt(handle, ".")
            ?? throw IOException("Cannot reopen the log directory.")
        let stream = if !OperatingSystem.IsMacOS() { LinuxFdOpenDir(reopened) }
            else if RuntimeInformation.ProcessArchitecture == Architecture.X64 { DarwinFdOpenDirInode64(reopened) }
            else { DarwinFdOpenDir(reopened) }
        if stream == IntPtr.Zero {
            let error = Marshal.GetLastPInvokeError()
            reopened.Dispose()
            throw IOException("Cannot list the log directory (errno $error).", error)
        }
        reopened.SetHandleAsInvalid()
        let names = List[string]()
        try {
            for {
                let result = ReadDir(stream, out let entry)
                // The runtime's native shim returns -1 at the end, or the raw errno on failure.
                if result == -1 { return names }
                if result != 0 { throw IOException("Cannot list the log directory (errno $result).", result) }
                let name = Marshal.PtrToStringUTF8(entry.Name)
                if name != "." && name != ".." { names.Add(name) }
            }
        } finally {
            let _ = CloseDir(stream)
        }
    }

    // Returns the last write time of a regular entry, or nil when the entry is gone.
    internal func Modified(name string) DateTime? {
        if OperatingSystem.IsWindows() { return WindowsAtomicFile.ReadLogEntryModified(handle, name) }
        guard let entry = UnixFilePermissions.ReadAt(handle, name) else { return nil }
        CheckUnixRegular(entry)
        // O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW, as in OpenUnix.
        let flags = if OperatingSystem.IsMacOS() { 0x1000104 }
            else { 0x80800 | (if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 { 0x8000 } else { 0x20000 }) }
        let fd = if OperatingSystem.IsMacOS() { DarwinOpenAt(handle, name, flags) } else { LinuxOpenAt(handle, name, flags) }
        if fd == -1 {
            if Marshal.GetLastPInvokeError() == 2 { return nil }
            throw UnixError("Cannot open the log entry", name)
        }
        using let file = SafeFileHandle(IntPtr(fd), true)
        let status = UnixFilePermissions.Read(file)
        CheckUnixRegular(status)
        return DateTime.UnixEpoch.AddTicks(status.ModificationTime * TimeSpan.TicksPerSecond +
            status.ModificationTimeNanoseconds / 100)
    }

    internal func Delete(name string) {
        if OperatingSystem.IsWindows() { WindowsAtomicFile.DeleteLogEntry(handle, name) }
        else { UnixAtomicFile.Remove(handle, name) }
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

        @DllImport("libc", EntryPoint: "fdopendir", SetLastError: true)
        private func LinuxFdOpenDir(directory SafeFileHandle) nint;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fdopendir", SetLastError: true)
        private func DarwinFdOpenDir(directory SafeFileHandle) nint;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fdopendir\u0024INODE64", SetLastError: true)
        private func DarwinFdOpenDirInode64(directory SafeFileHandle) nint;
        @DllImport("System.Native", EntryPoint: "SystemNative_ReadDir")
        private func ReadDir(directory nint, out entry ProcfsDirectoryEntry) int32;
        @DllImport("System.Native", EntryPoint: "SystemNative_CloseDir")
        private func CloseDir(directory nint) int32;

        @DllImport("libc", EntryPoint: "flock", SetLastError: true)
        private func LinuxFlock(file SafeFileHandle, operation int32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "flock", SetLastError: true)
        private func DarwinFlock(file SafeFileHandle, operation int32) int32;
    }
}
