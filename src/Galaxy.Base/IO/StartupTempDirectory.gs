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
            WindowsAtomicFile.ClosePrivateDirectory(entry)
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
        private func OpenUnix(root string, name string) (SafeFileHandle, SafeFileHandle) {
            let mac = OperatingSystem.IsMacOS()
            let directory = if mac { UnixFilePermissions.OpenDarwinSearchDirectory(root) }
                else { UnixFilePermissions.OpenDirectory(root) }
            try {
                if LaunchDirectory.CheckUnixPermissions(UnixFilePermissions.Read(directory)) != LaunchDirectoryStatus.Valid ||
                    (mac && UnixFilePermissions.HasUnsafeDarwinDirectoryAcl(directory)) {
                    throw IOException("The pinned data directory is not private.")
                }
                let result = if mac { DarwinMakeDirectory(directory, name, 0x1C0) }
                    else { LinuxMakeDirectory(directory, name, 0x1C0u) }
                if result != 0 { throw IOException("Cannot create the temporary directory.") }
                var child SafeFileHandle? = nil
                try {
                    child = UnixFilePermissions.OpenDirectoryAt(directory, name)
                    let status = UnixFilePermissions.Read(child)
                    if LaunchDirectory.CheckUnixPermissions(status) != LaunchDirectoryStatus.Valid ||
                        (status.Mode & 0xFFF) != 0x1C0 ||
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

        private func RemoveUnix(directory SafeFileHandle, name string) {
            let _ = if OperatingSystem.IsMacOS() { DarwinUnlink(directory, name, 0x80) }
                else { LinuxUnlink(directory, name, 0x200) } // AT_REMOVEDIR
        }

        @DllImport("libc", EntryPoint: "mkdirat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func LinuxMakeDirectory(directory SafeFileHandle, name string, mode uint32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkdirat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func DarwinMakeDirectory(directory SafeFileHandle, name string, mode uint16) int32;

        @DllImport("libc", EntryPoint: "unlinkat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func LinuxUnlink(directory SafeFileHandle, name string, flags int32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "unlinkat", CharSet: CharSet.Ansi, ExactSpelling: true)
        private func DarwinUnlink(directory SafeFileHandle, name string, flags int32) int32;
    }
}
