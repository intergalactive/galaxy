package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices
import System.Runtime.Versioning

@UnsupportedOSPlatform("windows")
internal shared class UnixAtomicFile {
    internal func Write(path string, temporary string, durable bool, write Action[FileStream],
                        flush Action[FileStream, bool], setGroup Action[SafeFileHandle, uint32]?,
                        syncDirectory Action[SafeFileHandle]?) {
        let (target, exists) = AtomicFileWriter.ResolveUnixTarget(path)
        let parent = Path.GetDirectoryName(target)!!
        let name = Path.GetFileName(target)
        using let directory = OpenDirectory(parent)
        let directoryStatus = UnixFilePermissions.Read(directory)
        let hasPermissions = UnixFilePermissions.SupportsPermissions(directory)
        using let original = if exists { OpenExisting(directory, name) } else { nil }
        let metadata UnixFileStatus? = if original != nil { UnixFilePermissions.Read(original) } else { nil }
        let user = if hasPermissions { UnixFilePermissions.EffectiveUser() } else { uint32(0) }
        if hasPermissions && metadata != nil && metadata.Value.User != user {
            throw IOException("Cannot atomically replace '$target': its owner differs from the effective user.")
        }
        // Check the path selected by resolution against the open directory and file before staging.
        ValidateTarget(path, target, directory, directoryStatus, metadata, hasPermissions)
        if hasPermissions { UnixFilePermissions.RequirePrivateParent(directory, parent) }
        let mode = if metadata != nil { metadata.Value.PermissionBits } else { UnixFileMode(0x180) }

        using let stage = OpenRelative(directory, temporary, WriteOnly | Create | Exclusive, if hasPermissions { 0x180 } else { 0x1B6 })
        let staged = UnixFilePermissions.Read(stage)
        var published = false
        try {
            {
                using let borrowed = SafeFileHandle(stage.DangerousGetHandle(), false)
                using let stream = FileStream(borrowed, FileAccess.Write)
                if hasPermissions {
                    UnixFilePermissions.PrepareStageAcl(stage, temporary)
                    if metadata != nil {
                        if setGroup != nil { setGroup(stage, metadata.Value.Group) }
                        else { UnixFilePermissions.SetGroup(stage, metadata.Value.Group) }
                    }
                    File.SetUnixFileMode(stage, mode)
                    VerifyPermissions(stage, temporary, user, mode, metadata)
                }
                write(stream)
                flush(stream, durable)
            }
            if hasPermissions { VerifyPermissions(stage, temporary, user, mode, metadata) }
            using let entry = OpenExisting(directory, temporary)
            if !staged.SameIdentity(UnixFilePermissions.Read(entry)) {
                throw IOException("The staged file '$temporary' changed before commit.")
            }
            ValidateTarget(path, target, directory, directoryStatus, metadata, hasPermissions)
            Rename(directory, temporary, name, exists)
            published = true
            if durable {
                try {
                    if syncDirectory != nil { syncDirectory(directory) }
                    else if FSync(directory) != 0 { throw NativeFailure("Cannot sync directory", parent) }
                } catch (e Exception) {
                    throw IOException("Atomic write published '$path', but its durable commit is unconfirmed.", e)
                }
            }
        } catch (failure Exception) {
            if !published {
                try {
                    using let entry = TryOpenExisting(directory, temporary)
                    if entry != nil && staged.SameIdentity(UnixFilePermissions.Read(entry)) {
                        Remove(directory, temporary)
                    }
                } catch (cleanup Exception) {
                    throw AggregateException("Atomic write and temporary file cleanup both failed.", failure, cleanup)
                }
            }
            rethrow
        }
    }

    private func ValidateTarget(path string, target string, directory SafeFileHandle, directoryStatus UnixFileStatus,
                                metadata UnixFileStatus?, hasPermissions bool) {
        let (current, exists) = AtomicFileWriter.ResolveUnixTarget(path)
        if current != target || exists != (metadata != nil) ||
            !directoryStatus.SameIdentity(UnixFilePermissions.Read(Path.GetDirectoryName(current)!!)) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        using let entry = TryOpenExisting(directory, Path.GetFileName(current))
        if entry == nil {
            if metadata != nil { throw AtomicFileWriter.DestinationChanged(path) }
            return
        }
        let status = UnixFilePermissions.Read(entry)
        if metadata == nil || !metadata.Value.SameIdentity(status) ||
            !status.SameIdentity(UnixFilePermissions.Read(current)) ||
            (hasPermissions && !metadata.Value.SamePermissions(status)) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        if hasPermissions { UnixFilePermissions.RejectTargetAcl(entry, path) }
    }

    private func VerifyPermissions(handle SafeFileHandle, path string, user uint32, mode UnixFileMode, metadata UnixFileStatus?) {
        let status = UnixFilePermissions.Read(handle)
        if status.User != user || (status.Mode & 0xFFF) != int32(mode) ||
            (metadata != nil && status.Group != metadata.Value.Group) {
            throw IOException("Staged file '$path' does not have the intended owner, group, or mode.")
        }
        UnixFilePermissions.RejectTargetAcl(handle, path)
    }

    private func OpenDirectory(path string) SafeFileHandle {
        let input = Marshal.StringToCoTaskMemUTF8(path)
        try {
            let fd = Open(input, CloseOnExec | NoFollow | DirectoryOnly, 0)
            if fd == IntPtr(-1) { throw NativeFailure("Cannot pin the destination directory", path) }
            return SafeFileHandle(fd, true)
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    private func OpenExisting(directory SafeFileHandle, name string) SafeFileHandle {
        let entry = TryOpenExisting(directory, name)
        if entry == nil { throw IOException("The directory entry '$name' disappeared before commit.") }
        return entry
    }

    private func TryOpenExisting(directory SafeFileHandle, name string) SafeFileHandle? {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        try {
            var fd = OpenWithoutBlocking(directory, input, 0)
            if fd == -1 && Marshal.GetLastPInvokeError() == 13 {
                fd = OpenWithoutBlocking(directory, input, WriteOnly)
            }
            if fd == -1 {
                if Marshal.GetLastPInvokeError() == 2 { return nil }
                throw NativeFailure("Cannot inspect the directory entry", name)
            }
            let handle = SafeFileHandle(IntPtr(fd), true)
            try {
                if (UnixFilePermissions.Read(handle).Mode & 0xF000) != 0x8000 {
                    throw IOException("Atomic write requires a regular file: '$name'.")
                }
                return handle
            } catch (Exception) {
                handle.Dispose()
                rethrow
            }
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    private func OpenWithoutBlocking(directory SafeFileHandle, path nint, access int32) int32 {
        // The pinned PAL OpenAt does not accept O_NONBLOCK. These calls use only the fixed
        // openat arguments (no O_CREAT or variadic mode), including on Darwin arm64.
        if OperatingSystem.IsMacOS() {
            return DarwinOpenAt(directory, path, access | 0x01000000 | 0x100 | 4)
        }
        let arch = RuntimeInformation.ProcessArchitecture
        let noFollow = if arch == Architecture.Arm64 { 0x8000 } else if arch == Architecture.X64 { 0x20000 } else { 0 }
        if noFollow == 0 { throw PlatformNotSupportedException("Unsupported Linux openat ABI.") }
        return LinuxOpenAt(directory, path, access | 0x80000 | noFollow | 0x800)
    }

    private func OpenRelative(directory SafeFileHandle, name string, flags int32, mode int32) SafeFileHandle {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        try {
            let fd = OpenAt(directory, input, flags | NoFollow | CloseOnExec, mode)
            if fd == IntPtr(-1) { throw NativeFailure("Cannot create the staging file", name) }
            return SafeFileHandle(fd, true)
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    private func Rename(directory SafeFileHandle, source string, target string, exists bool) {
        let from = Marshal.StringToCoTaskMemUTF8(source)
        let to = Marshal.StringToCoTaskMemUTF8(target)
        try {
            let result = if OperatingSystem.IsMacOS() {
                if exists { DarwinRename(directory, from, directory, to) }
                else { DarwinRenameExclusive(directory, from, directory, to, 4) } // RENAME_EXCL
            } else {
                if exists { LinuxRename(directory, from, directory, to) }
                else { RenameExclusiveLinux(directory, from, to) }
            }
            if result != 0 { throw NativeFailure("Cannot commit the atomic write", target) }
        } catch (e EntryPointNotFoundException) {
            throw IOException("The platform does not provide the required atomic rename operation.", e)
        } finally {
            Marshal.FreeCoTaskMem(to)
            Marshal.FreeCoTaskMem(from)
        }
    }

    private func RenameExclusiveLinux(directory SafeFileHandle, from nint, to nint) int32 {
        try {
            return LinuxRenameExclusive(directory, from, directory, to, 1) // RENAME_NOREPLACE
        } catch (EntryPointNotFoundException) {
            // Some musl versions expose the kernel operation only via syscall.
            let arch = RuntimeInformation.ProcessArchitecture
            let number = if arch == Architecture.X64 { 316 } else if arch == Architecture.Arm64 { 276 } else { -1 }
            if number < 0 { rethrow }
            return int32(LinuxRenameSyscall(IntPtr(number), directory, from, directory, to, 1).ToInt64())
        }
    }

    private func Remove(directory SafeFileHandle, name string) {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        try {
            if UnlinkAt(directory, input, 0) != 0 && Marshal.GetLastPInvokeError() != 2 {
                throw NativeFailure("Cannot remove the staging file", name)
            }
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    private func NativeFailure(message string, path string) IOException ->
        IOException("$message '$path' (errno ${Marshal.GetLastPInvokeError()}).")

    // Portable PAL flags from the same pinned runtime as UnixFileStatus.
    private const WriteOnly int32 = 1
    private const CloseOnExec int32 = 0x10
    private const Create int32 = 0x20
    private const Exclusive int32 = 0x40
    private const NoFollow int32 = 0x200
    private const DirectoryOnly int32 = 0x1000

    @DllImport("System.Native", EntryPoint: "SystemNative_Open", SetLastError: true)
    private func Open(path nint, flags int32, mode int32) nint;
    @DllImport("System.Native", EntryPoint: "SystemNative_OpenAt", SetLastError: true)
    private func OpenAt(dir SafeFileHandle, path nint, flags int32, mode int32) nint;
    @DllImport("libc", EntryPoint: "openat", SetLastError: true)
    private func LinuxOpenAt(dir SafeFileHandle, path nint, flags int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "openat", SetLastError: true)
    private func DarwinOpenAt(dir SafeFileHandle, path nint, flags int32) int32;
    @DllImport("System.Native", EntryPoint: "SystemNative_UnlinkAt", SetLastError: true)
    private func UnlinkAt(dir SafeFileHandle, path nint, flags int32) int32;
    @DllImport("System.Native", EntryPoint: "SystemNative_FSync", SetLastError: true)
    private func FSync(dir SafeFileHandle) int32;
    @DllImport("libc", EntryPoint: "renameat", SetLastError: true)
    private func LinuxRename(fromDir SafeFileHandle, from nint, toDir SafeFileHandle, to nint) int32;
    @DllImport("libc", EntryPoint: "renameat2", SetLastError: true)
    private func LinuxRenameExclusive(fromDir SafeFileHandle, from nint, toDir SafeFileHandle, to nint, flags uint32) int32;
    @DllImport("libc", EntryPoint: "syscall", SetLastError: true)
    private func LinuxRenameSyscall(number nint, fromDir SafeFileHandle, from nint, toDir SafeFileHandle, to nint, flags uint32) nint;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "renameat", SetLastError: true)
    private func DarwinRename(fromDir SafeFileHandle, from nint, toDir SafeFileHandle, to nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "renameatx_np", SetLastError: true)
    private func DarwinRenameExclusive(fromDir SafeFileHandle, from nint, toDir SafeFileHandle, to nint, flags uint32) int32;
}
