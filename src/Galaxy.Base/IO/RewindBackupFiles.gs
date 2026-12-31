package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices
import System.Text

internal sealed class RewindBackupFiles(sessionDirectory string, relative []string) : IDisposable {
    private const DirectoryMode UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
    private const BlobMode UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite
    private let gate object = Object()
    private let initialization object = Object()
    private var pinned SafeFileHandle? = nil
    private var disposed bool

    internal var BeforeDirectoryOpenForTest Action[string]? = nil
    internal var BeforeWindowsIdentityCheckForTest Action[string]? = nil

    internal func Write(name string, bytes []uint8) {
        CheckName(name)
        using let directory = OpenChain()
        let staging = ".staging-${Guid.NewGuid():N}"
        if OperatingSystem.IsWindows() {
            WindowsAtomicFile.WriteRewindBlob(directory, staging, name, bytes)
            return
        }
        // WRONLY | CREAT | EXCL in portable flags; OpenRelative adds NOFOLLOW and CLOEXEC.
        let handle = UnixAtomicFile.OpenRelative(directory, staging, 0x61, 0x180)
        try {
            UnixFilePermissions.PrepareStageAcl(handle, staging)
            File.SetUnixFileMode(handle, BlobMode)
            using let output = FileStream(handle, FileAccess.Write, 1)
            output.Write(bytes, 0, bytes.Length)
            output.Flush(true)
        } catch (Exception) {
            handle.Dispose()
            UnixAtomicFile.Remove(directory, staging)
            rethrow
        }
        try { UnixAtomicFile.Rename(directory, staging, name, true) }
        catch (Exception) {
            UnixAtomicFile.Remove(directory, staging)
            rethrow
        }
    }

    // Returns nil when the blob is missing, not a regular file, or larger than the limit.
    internal func TryRead(name string, maxBytes int32) ([]uint8)? {
        CheckName(name)
        using let directory = OpenChain()
        if OperatingSystem.IsWindows() {
            using let input = WindowsAtomicFile.OpenRewindBlob(directory, name)
            return if input == nil { nil } else { ReadLimited(input, maxBytes) }
        }
        guard let status = UnixFilePermissions.ReadAt(directory, name) else { return nil }
        if (status.Mode & 0xF000) != 0x8000 { return nil }
        guard let handle = UnixAtomicFile.TryOpenRelativeRead(directory, name) else { return nil }
        using let input = FileStream(handle, FileAccess.Read, 1)
        let opened = UnixFilePermissions.Read(handle)
        if (opened.Mode & 0xF000) != 0x8000 || !opened.SameIdentity(status) { return nil }
        return ReadLimited(input, maxBytes)
    }

    public func Dispose() {
        lock gate {
            disposed = true
            pinned?.Dispose()
            pinned = nil
        }
    }

    private func OpenAnchor() SafeFileHandle {
        if !Path.IsPathFullyQualified(sessionDirectory) { throw IOException("The rewind session path must be absolute.") }
        let fullPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(sessionDirectory))
        if fullPath == Path.GetPathRoot(fullPath) { throw IOException("A volume root cannot be a private session directory.") }
        let path = if OperatingSystem.IsWindows() { fullPath } else {
            if !OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS() {
                throw PlatformNotSupportedException("Cannot pin the rewind session directory on this platform.")
            }
            // Resolve system aliases in the ancestors, but leave the session leaf for the no-follow open.
            let _ = UTF8Encoding(false, true).GetByteCount(fullPath)
            let parent = AtomicFileWriter.ResolveUnixReadTarget(Path.GetDirectoryName(fullPath)!!)
                ?? throw IOException("Cannot resolve the rewind session directory '$fullPath'.")
            Path.Join(parent, Path.GetFileName(fullPath))
        }
        let root = Path.GetPathRoot(path)!!
        let components = path.Substring(root.Length).Split(Path.DirectorySeparatorChar)
        var current = if OperatingSystem.IsWindows() { WindowsAtomicFile.OpenRewindRoot(root) } else {
            UnixFilePermissions.OpenDirectory(root)
        }
        try {
            for i in 0 ... components.Length {
                let name = components[i]
                let child = OpenDirectory(current, name, false, i == components.Length - 1)
                current.Dispose()
                current = child
            }
            lock gate {
                ObjectDisposedException.ThrowIf(disposed, this)
                pinned = current
            }
            return current
        } catch (Exception) {
            current.Dispose()
            rethrow
        }
    }

    private func OpenChain() SafeFileHandle {
        if relative.Length == 0 { throw InvalidOperationException("The backup directory must be below the session.") }
        let session = BorrowAnchor()
        var current = session
        try {
            for name in relative {
                let child = OpenDirectory(current, name, true, true)
                if current != session { current.Dispose() }
                current = child
            }
            return current
        } catch (Exception) {
            if current != session { current.Dispose() }
            rethrow
        } finally {
            session.DangerousRelease()
        }
    }

    private func BorrowAnchor() SafeFileHandle {
        lock initialization {
            var session SafeFileHandle?
            lock gate {
                ObjectDisposedException.ThrowIf(disposed, this)
                session = pinned
            }
            // A session directory that does not exist yet may be created by session storage later.
            let handle = session ?? OpenAnchor()
            lock gate {
                ObjectDisposedException.ThrowIf(disposed, this)
                // Prevent disposal from closing the anchor while descent still uses it.
                var borrowed = false
                handle.DangerousAddRef(ref borrowed)
            }
            return handle
        }
    }

    private func OpenDirectory(parent SafeFileHandle, name string, create bool, privateOnly bool) SafeFileHandle {
        CheckName(name)
        let child = if OperatingSystem.IsWindows() {
            WindowsAtomicFile.OpenRewindDirectory(parent, name, create, privateOnly, BeforeWindowsIdentityCheckForTest)
        } else {
            if create {
                let created = if OperatingSystem.IsMacOS() { DarwinMakeDirectory(parent, name, uint16(DirectoryMode)) }
                              else { LinuxMakeDirectory(parent, name, uint32(DirectoryMode)) }
                if created != 0 && Marshal.GetLastPInvokeError() != 17 { // EEXIST
                    throw IOException("Cannot create the rewind backup directory '$name'.")
                }
                BeforeDirectoryOpenForTest?.Invoke(name)
            }
            UnixFilePermissions.TryOpenDirectoryAt(parent, name)
                ?? throw IOException("Cannot open the rewind backup directory '$name'.")
        }
        try {
            if privateOnly { RequirePrivate(child, name) }
            return child
        } catch (Exception) {
            child.Dispose()
            rethrow
        }
    }

    private func RequirePrivate(handle SafeFileHandle, name string) {
        if OperatingSystem.IsWindows() {
            WindowsAtomicFile.RequirePrivateRewindDirectory(handle, name)
            return
        }
        let status = UnixFilePermissions.Read(handle)
        if status.User != UnixFilePermissions.EffectiveUser() || status.PermissionBits != DirectoryMode ||
            !UnixFilePermissions.SupportsPermissions(handle) ||
            (OperatingSystem.IsMacOS() && UnixFilePermissions.HasUnsafeDarwinDirectoryAcl(handle)) {
            throw IOException("The rewind directory '$name' is not private.")
        }
    }

    shared {
        private func CheckName(name string) {
            if name.Length == 0 || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name is "." or ".." {
                throw ArgumentException("A backup name must be one path component.", nameof(name))
            }
        }

        private func ReadLimited(input Stream, maxBytes int32) ([]uint8)? {
            using let output = MemoryStream()
            let buffer = GC.AllocateUninitializedArray[uint8](65536)
            while true {
                let count = input.Read(buffer, 0, buffer.Length)
                if count == 0 { return output.ToArray() }
                if count > int64(maxBytes) - output.Length { return nil }
                output.Write(buffer, 0, count)
            }
        }

        @DllImport("libc", EntryPoint: "mkdirat", CharSet: CharSet.Ansi, ExactSpelling: true, SetLastError: true)
        private func LinuxMakeDirectory(directory SafeFileHandle, name string, mode uint32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkdirat", CharSet: CharSet.Ansi, ExactSpelling: true,
            SetLastError: true)
        private func DarwinMakeDirectory(directory SafeFileHandle, name string, mode uint16) int32;
    }
}
