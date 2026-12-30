package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices

// Private content-addressed blobs below a session directory. No component below the session directory is followed.
internal sealed class RewindBackupFiles(sessionDirectory string, relative []string) {
    private const DirectoryMode UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
    private const BlobMode UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite

    internal prop DirectoryPath string -> Path.Combine(sessionDirectory, Path.Combine(relative))

    internal func Write(name string, bytes []uint8) {
        CheckName(name)
        if OperatingSystem.IsWindows() {
            WriteWindows(name, bytes)
            return
        }
        using let directory = OpenUnixChain()
        let staging = ".staging-${Guid.NewGuid():N}"
        // WRONLY | CREAT | EXCL in portable flags; OpenRelative adds NOFOLLOW and CLOEXEC.
        let handle = UnixAtomicFile.OpenRelative(directory, staging, 0x61, 0x180)
        try {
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
        if OperatingSystem.IsWindows() { return ReadWindows(name, maxBytes) }
        using let directory = OpenUnixChain()
        guard let status = UnixFilePermissions.ReadAt(directory, name) else { return nil }
        if (status.Mode & 0xF000) != 0x8000 { return nil }
        using let input = FileStream(UnixAtomicFile.OpenRelative(directory, name, 0, 0), FileAccess.Read, 1)
        if (UnixFilePermissions.Read(input.SafeFileHandle).Mode & 0xF000) != 0x8000 { return nil }
        return ReadLimited(input, maxBytes)
    }

    private func OpenUnixChain() SafeFileHandle {
        var current = UnixFilePermissions.OpenDirectory(sessionDirectory)
        for name in relative {
            try {
                let created = if OperatingSystem.IsMacOS() { DarwinMakeDirectory(current, name, uint16(DirectoryMode)) }
                              else { LinuxMakeDirectory(current, name, uint32(DirectoryMode)) }
                if created != 0 && Marshal.GetLastPInvokeError() != 17 { // EEXIST
                    throw IOException("Cannot create the rewind backup directory '$name'.")
                }
                // O_NOFOLLOW | O_DIRECTORY: a symlink or other replacement fails instead of being followed.
                let child = UnixFilePermissions.TryOpenDirectoryAt(current, name)
                    ?? throw IOException("Cannot open the rewind backup directory '$name'.")
                current.Dispose()
                current = child
                let status = UnixFilePermissions.Read(current)
                if status.User != UnixFilePermissions.EffectiveUser() {
                    throw IOException("The rewind backup directory '$name' has another owner.")
                }
                if status.PermissionBits != DirectoryMode { File.SetUnixFileMode(current, DirectoryMode) }
            } catch (Exception) {
                current.Dispose()
                rethrow
            }
        }
        return current
    }

    private func WriteWindows(name string, bytes []uint8) {
        let directory = PrepareWindowsChain()
        let staging = Path.Combine(directory, ".staging-${Guid.NewGuid():N}")
        try {
            WriteWindowsStaging(staging, bytes)
            File.Move(staging, Path.Combine(directory, name), true)
        } catch (Exception) {
            try { File.Delete(staging) } catch (Exception) {}
            rethrow
        }
    }

    private func ReadWindows(name string, maxBytes int32) ([]uint8)? {
        let directory = PrepareWindowsChain()
        let path = Path.Combine(directory, name)
        if !File.Exists(path) ||
            (File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != FileAttributes.None { return nil }
        using let input = FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read)
        return ReadLimited(input, maxBytes)
    }

    private func WriteWindowsStaging(staging string, bytes []uint8) {
        using let output = FileStream(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None)
        output.Write(bytes, 0, bytes.Length)
        output.Flush(true)
    }

    // Interim on Windows: refuse reparse points below the session directory instead of pinning handles.
    private func PrepareWindowsChain() string {
        var current = sessionDirectory
        for name in relative {
            current = Path.Combine(current, name)
            let _ = Directory.CreateDirectory(current)
            if (File.GetAttributes(current) & FileAttributes.ReparsePoint) != FileAttributes.None {
                throw IOException("The rewind backup directory '$name' is a reparse point.")
            }
        }
        return current
    }

    shared {
        private func CheckName(name string) {
            if name.Length == 0 || name.IndexOfAny([]char{'/', '\\', '\0'}) >= 0 || name is "." or ".." {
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
