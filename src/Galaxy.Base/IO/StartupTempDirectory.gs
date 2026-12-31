package Galaxy.Base.IO

import Galaxy.Base.Configuration
import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices

internal sealed class StartupTempDirectory : IDisposable {
    internal let Path string
    private let name string
    private let parent SafeFileHandle?
    private let entry SafeFileHandle
    private var disposed bool

    internal init(dataDirectory string) {
        var root = if OperatingSystem.IsWindows() { System.IO.Path.GetFullPath(dataDirectory) } else { dataDirectory }
        while System.IO.Path.EndsInDirectorySeparator(root) && root.Length > System.IO.Path.GetPathRoot(root)!!.Length {
            root = System.IO.Path.TrimEndingDirectorySeparator(root)
        }
        name = "tmp-${Guid.NewGuid():N}"
        Path = System.IO.Path.Combine(root, name)
        if OperatingSystem.IsWindows() {
            entry = WindowsAtomicFile.CreatePrivateDirectory(root, Path)
        } else {
            let (directory, child) = OpenUnix(root, name)
            parent = directory
            entry = child
        }
    }

    public func Dispose() {
        if disposed { return }
        disposed = true
        if OperatingSystem.IsWindows() {
            WindowsAtomicFile.ClosePrivateDirectory(entry, Path)
        } else {
            let directory = parent!!
            try {
                let current = UnixFilePermissions.ReadAt(directory, name)
                if current != nil && current.Value.SameIdentity(UnixFilePermissions.Read(entry)) {
                    RemoveUnix(directory, name)
                }
            } catch (IOException) {
                // Cleanup is best-effort; do not delete a replacement or a child's files.
            } finally {
                entry.Dispose()
                directory.Dispose()
            }
        }
    }

    shared {
        private const OwnerMode UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute

        private func OpenUnix(root string, name string) (SafeFileHandle, SafeFileHandle) {
            let mac = OperatingSystem.IsMacOS()
            let directory = if mac { UnixFilePermissions.OpenDarwinSearchDirectory(root) }
                else { UnixFilePermissions.OpenLinuxPathDirectory(root) }
            try {
                if LaunchDirectory.CheckUnixPermissions(UnixFilePermissions.Read(directory)) != LaunchDirectoryStatus.Valid ||
                    (mac && UnixFilePermissions.HasUnsafeDarwinDirectoryAcl(directory)) {
                    throw IOException("The pinned data directory is not private.")
                }
                let result = if mac { DarwinMakeDirectory(directory, name, uint16(OwnerMode)) }
                    else { LinuxMakeDirectory(directory, name, uint32(OwnerMode)) }
                if result != 0 { throw IOException("Cannot create the temporary directory.") }
                var child SafeFileHandle? = nil
                try {
                    child = OpenUnixChild(directory, name)
                    RequirePrivateUnixDirectory(UnixFilePermissions.Read(child))
                    File.SetUnixFileMode(child, OwnerMode)
                    let status = UnixFilePermissions.Read(child)
                    RequirePrivateUnixDirectory(status)
                    if status.PermissionBits != OwnerMode ||
                        (mac && UnixFilePermissions.HasUnsafeDarwinDirectoryAcl(child)) {
                        throw IOException("The new temporary directory is not private.")
                    }
                    return (directory, child)
                } catch (Exception) {
                    child?.Dispose()
                    RemoveUnix(directory, name)
                    rethrow
                }
            } catch (Exception) {
                directory.Dispose()
                rethrow
            }
        }

        private func OpenUnixChild(directory SafeFileHandle, name string) SafeFileHandle {
            if let child = UnixFilePermissions.TryOpenDirectoryAt(directory, name) { return child }
            // A restrictive umask can prevent the initial read-open.
            if OperatingSystem.IsMacOS() {
                guard let status = UnixFilePermissions.ReadAt(directory, name) else {
                    throw IOException("The new temporary directory is missing.")
                }
                RequirePrivateUnixDirectory(status)
                // AT_SYMLINK_NOFOLLOW, relative to the already-validated parent.
                if DarwinChangeModeAt(directory, name, uint16(OwnerMode), 0x20) != 0 {
                    throw IOException("Cannot restore the temporary directory's owner permissions.")
                }
            } else {
                using let pinned = UnixFilePermissions.OpenLinuxPathDirectoryAt(directory, name)
                let status = UnixFilePermissions.Read(pinned)
                RequirePrivateUnixDirectory(status)
                RestoreLinuxOwnerMode(pinned)
                let reopened = OpenUnixChildForRead(directory, name)
                try {
                    if !status.SameIdentity(UnixFilePermissions.Read(reopened)) {
                        throw IOException("The temporary directory changed during owner permission repair.")
                    }
                    return reopened
                } catch (Exception) {
                    reopened.Dispose()
                    rethrow
                }
            }
            return OpenUnixChildForRead(directory, name)
        }

        private func OpenUnixChildForRead(directory SafeFileHandle, name string) SafeFileHandle {
            guard let child = UnixFilePermissions.TryOpenDirectoryAt(directory, name) else {
                throw IOException("Cannot open the new temporary directory.")
            }
            return child
        }

        internal func RestoreLinuxOwnerMode(pinned SafeFileHandle,
                                           procfsRepair Action[SafeFileHandle, int32]? = nil,
                                           descriptorRepair Func[SafeFileHandle, int32]? = nil) {
            let error = descriptorRepair?.Invoke(pinned) ?? TryChangeLinuxMode(pinned)
            if error == 0 { return }
            // Older kernels return ENOSYS or EINVAL; a syscall filter may also deny the call.
            try {
                if procfsRepair != nil {
                    procfsRepair(pinned, error)
                } else {
                    // This procfs link still refers to the pinned inode, not the original name.
                    File.SetUnixFileMode("/proc/self/fd/${pinned.DangerousGetHandle()}", OwnerMode)
                }
            } catch (cause Exception) when (cause is IOException or UnauthorizedAccessException) {
                throw IOException("Cannot restore the temporary directory's owner permissions: fchmodat2 failed (errno $error) and the procfs fallback failed.", cause)
            }
        }

        private func TryChangeLinuxMode(pinned SafeFileHandle) int32 {
            // x64 and arm64 use syscall 452 for fchmodat2. AT_EMPTY_PATH allows an O_PATH fd.
            if LinuxChangeMode(nint(452), pinned, "", uint32(OwnerMode), 0x1000) == 0 { return 0 }
            return Marshal.GetLastPInvokeError()
        }

        private func RequirePrivateUnixDirectory(status UnixFileStatus) {
            if LaunchDirectory.CheckUnixPermissions(status) != LaunchDirectoryStatus.Valid {
                throw IOException("The new temporary directory is not private.")
            }
        }

        private func RemoveUnix(directory SafeFileHandle, name string) {
            let _ = if OperatingSystem.IsMacOS() { DarwinUnlink(directory, name, 0x80) }
                else { LinuxUnlink(directory, name, 0x200) } // AT_REMOVEDIR
        }

        @DllImport("libc", EntryPoint: "mkdirat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func LinuxMakeDirectory(directory SafeFileHandle, name string, mode uint32) int32;

        @DllImport("libc", EntryPoint: "syscall", CharSet: CharSet.Ansi, ExactSpelling: true, SetLastError: true)
        private func LinuxChangeMode(number nint, directory SafeFileHandle, path string, mode uint32, flags int32) nint;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkdirat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func DarwinMakeDirectory(directory SafeFileHandle, name string, mode uint16) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fchmodat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func DarwinChangeModeAt(directory SafeFileHandle, name string, mode uint16, flags int32) int32;

        @DllImport("libc", EntryPoint: "unlinkat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func LinuxUnlink(directory SafeFileHandle, name string, flags int32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "unlinkat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func DarwinUnlink(directory SafeFileHandle, name string, flags int32) int32;
    }
}
