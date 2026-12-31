package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices
import System.Runtime.Versioning

@UnsupportedOSPlatform("windows")
internal shared class UnixAtomicFile {
    internal func Write(path string, callerPath string, temporary string, durable bool, write Action[FileStream],
                        flush Action[FileStream, bool], setGroup Action[SafeFileHandle, uint32]?,
                        syncDirectory Action[SafeFileHandle]?, setMode Action[SafeFileHandle, UnixFileMode]?,
                        statStage Func[SafeFileHandle, UnixFileStatus]?, expectation AtomicFileExpectation?) {
        let (target, exists) = AtomicFileWriter.ResolveUnixTarget(path, callerPath)
        expectation?.CheckTarget(target)
        let parent = Path.GetDirectoryName(target)!!
        let name = Path.GetFileName(target)
        using let directory = UnixFilePermissions.OpenDirectory(parent)
        let directoryStatus = UnixFilePermissions.Read(directory)
        if !UnixFilePermissions.SupportsPermissions(directory) {
            throw IOException("Cannot stage an atomic write in '$parent': the volume does not support private Unix permissions.")
        }
        let metadata = UnixFilePermissions.ReadAt(directory, name)
        if exists != (metadata != nil) { throw AtomicFileWriter.DestinationChanged(path) }
        let user = UnixFilePermissions.EffectiveUser()
        if metadata != nil && metadata.Value.User != user {
            throw IOException("Cannot atomically replace '$target': its owner differs from the effective user.")
        }
        // Check the path selected by resolution against the open directory and file before staging.
        let acl = ValidateTarget(path, target, directory, directoryStatus, metadata)
        let parentMode = UnixFileMode(directoryStatus.Mode)
        let groupAccess = UnixFileMode.GroupWrite | UnixFileMode.GroupExecute
        let otherAccess = UnixFileMode.OtherWrite | UnixFileMode.OtherExecute
        let sharedWrites = (parentMode & groupAccess) == groupAccess || (parentMode & otherAccess) == otherAccess
        if (directoryStatus.User != user && directoryStatus.User != 0) ||
            (sharedWrites && (parentMode & UnixFileMode.StickyBit) == UnixFileMode(0)) {
            throw IOException("Cannot stage an atomic write in '$parent': the directory does not protect staging entries from other users.")
        }
        UnixFilePermissions.RequirePrivateParent(directory, parent)
        let mode = if metadata != nil { metadata.Value.PermissionBits } else { UnixFileMode(0x180) }

        using let stage = OpenRelative(directory, temporary, WriteOnly | Create | Exclusive, 0x180)
        var staged UnixFileStatus? = nil
        var published = false
        try {
            let identity = if statStage != nil { statStage(stage) } else { UnixFilePermissions.Read(stage) }
            staged = identity
            if identity.User != user || (identity.PermissionBits & ~UnixFileMode(0x180)) != UnixFileMode(0) {
                throw IOException("Staged file '$temporary' was not created with private permissions.")
            }
            {
                using let borrowed = SafeFileHandle(stage.DangerousGetHandle(), false)
                using let stream = FileStream(borrowed, FileAccess.Write)
                UnixFilePermissions.PrepareStageAcl(stage, temporary)
                if metadata != nil {
                    if setGroup != nil { setGroup(stage, metadata.Value.Group) }
                    else { UnixFilePermissions.SetGroup(stage, metadata.Value.Group) }
                }
                if acl.Length != 0 { UnixFilePermissions.ApplyAcl(stage, acl) }
                // Linux sets the mode from the access ACL. Chmod before that would expose the
                // mask as the owning group's permissions; chmod after it could rewrite the ACL.
                if acl.Length == 0 || !OperatingSystem.IsLinux() {
                    if setMode != nil { setMode(stage, mode) }
                    else { File.SetUnixFileMode(stage, mode) }
                }
                VerifyPermissions(stage, temporary, user, mode, metadata, acl)
                write(stream)
                flush(stream, durable)
            }
            VerifyPermissions(stage, temporary, user, mode, metadata, acl)
            let entry = UnixFilePermissions.ReadAt(directory, temporary)
            if entry == nil || !identity.SameIdentity(entry.Value) {
                throw IOException("The staged file '$temporary' changed before commit.")
            }
            if expectation != nil {
                CheckBaseline(directory, name, target, expectation.Baseline)
                expectation.StagedIdentity = (identity.Device, identity.Inode, 0L)
            }
            if !SameAcl(ValidateTarget(path, target, directory, directoryStatus, metadata), acl) {
                throw AtomicFileWriter.DestinationChanged(path)
            }
            if !exists && OperatingSystem.IsLinux() && TryLinkStage(directory, stage, name) {
                published = true
                try {
                    Remove(directory, temporary)
                } catch (e IOException) {
                    throw IOException("Atomic write published '$path', but could not remove its staging entry.", e)
                }
            } else {
                Rename(directory, temporary, name, exists)
                published = true
            }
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
                    if staged == nil {
                        // The exclusive entry belongs to us even if its first metadata read failed.
                        Remove(directory, temporary)
                    } else {
                        let entry = UnixFilePermissions.ReadAt(directory, temporary)
                        if entry != nil && staged.Value.SameIdentity(entry.Value) { Remove(directory, temporary) }
                    }
                } catch (cleanup Exception) {
                    throw AggregateException("Atomic write and temporary file cleanup both failed.", failure, cleanup)
                }
            }
            rethrow
        }
    }

    private func ValidateTarget(path string, target string, directory SafeFileHandle, directoryStatus UnixFileStatus,
                                metadata UnixFileStatus?) []uint8 {
        let (current, exists) = AtomicFileWriter.ResolveUnixTarget(path)
        if current != target || exists != (metadata != nil) ||
            !directoryStatus.SameIdentity(UnixFilePermissions.Read(Path.GetDirectoryName(current)!!)) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        let name = Path.GetFileName(current)
        let entry = UnixFilePermissions.ReadAt(directory, name)
        if entry == nil {
            if metadata != nil { throw AtomicFileWriter.DestinationChanged(path) }
            return Array.Empty[uint8]()
        }
        let status = entry.Value
        if (status.Mode & 0xF000) != 0x8000 { throw IOException("Atomic write requires a regular file: '$name'.") }
        if metadata == nil || !metadata.Value.SameIdentity(status) ||
            !status.SameIdentity(UnixFilePermissions.Read(current)) ||
            !metadata.Value.SamePermissions(status) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        let (snapshot, acl) = if OperatingSystem.IsMacOS() {
            UnixFilePermissions.ReadDarwinMetadataAt(directory, name)
        } else {
            ReadLinuxTargetMetadata(directory, name, path, status)
        }
        if !status.SameIdentity(snapshot) || !status.SamePermissions(snapshot) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        let after = UnixFilePermissions.ReadAt(directory, name)
        if after == nil || !snapshot.SameIdentity(after.Value) ||
            !snapshot.SamePermissions(after.Value) || !snapshot.SameIdentity(UnixFilePermissions.Read(current)) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        return acl
    }

    private func ReadLinuxTargetMetadata(directory SafeFileHandle, name string, path string,
                                         expected UnixFileStatus) (UnixFileStatus, []uint8) {
        let (opened, pathOnly) = OpenExisting(directory, name, path, true)
        using let handle = opened
        if handle == nil { throw AtomicFileWriter.DestinationChanged(path) }
        let pinned = UnixFilePermissions.Read(handle)
        if (pinned.Mode & 0xF000) != 0x8000 || !expected.SameIdentity(pinned) || !expected.SamePermissions(pinned) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        let acl = UnixFilePermissions.ReadAcl(handle, pathOnly)
        if !pinned.SamePermissions(UnixFilePermissions.Read(handle)) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        return (pinned, acl)
    }

    private func SameAcl(left []uint8, right []uint8) bool ->
        ReadOnlyMemory[uint8](left).Span.SequenceEqual(ReadOnlyMemory[uint8](right).Span)

    private func VerifyPermissions(handle SafeFileHandle, path string, user uint32, mode UnixFileMode,
                                   metadata UnixFileStatus?, acl []uint8) {
        let status = UnixFilePermissions.Read(handle)
        if status.User != user || (status.Mode & 0xFFF) != int32(mode) ||
            (metadata != nil && status.Group != metadata.Value.Group) {
            throw IOException("Staged file '$path' does not have the intended owner, group, or mode.")
        }
        if !SameAcl(UnixFilePermissions.ReadAcl(handle), acl) {
            throw IOException("Staged file '$path' does not have the intended ACL.")
        }
    }

    internal func CaptureBaseline(target string, maxBytes int32? = nil) AtomicFileBaseline? {
        using let handle = OpenBaseline(nil, target, target)
        if handle == nil { return nil }
        let identity = ReadBaselineIdentity(handle, target)
        using let stream = FileStream(handle, FileAccess.Read)
        return AtomicFileBaseline(AtomicFileRead.ReadBytes(stream, maxBytes), identity)
    }

    private func CheckBaseline(directory SafeFileHandle, name string, target string, expected AtomicFileBaseline?) {
        using let handle = OpenBaseline(directory, name, target)
        if handle == nil {
            if expected == nil { return }
            throw AtomicFileWriter.DestinationChanged(target)
        }
        if expected == nil || ReadBaselineIdentity(handle, target) != expected.Identity {
            throw AtomicFileWriter.DestinationChanged(target)
        }
        using let stream = FileStream(handle, FileAccess.Read)
        if !expected.Bytes.Span.SequenceEqual(AtomicFileRead.ReadBytes(stream).Span) {
            throw AtomicFileWriter.DestinationChanged(target)
        }
    }

    private func ReadBaselineIdentity(handle SafeFileHandle, target string) (int64, int64, int64) {
        var status UnixFileStatus
        try { status = UnixFilePermissions.Read(handle) }
        catch (IOException) { throw AtomicFileWriter.DestinationChanged(target) }
        if (status.Mode & 0xF000) != 0x8000 || status.Inode == 0 { throw AtomicFileWriter.DestinationChanged(target) }
        return (status.Device, status.Inode, 0L)
    }

    private func OpenBaseline(directory SafeFileHandle?, name string, target string) SafeFileHandle? {
        let (handle, _) = OpenExisting(directory, name, target, false)
        return handle
    }

    private func OpenExisting(directory SafeFileHandle?, name string, target string, metadataOnly bool) (SafeFileHandle?, bool) {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        try {
            // System.Native's OpenAt does not accept a nonblocking-open flag.
            var pathOnly = false
            while true {
                let fd = if OperatingSystem.IsMacOS() {
                    if directory == nil { DarwinOpen(input, DarwinBaselineFlags) }
                    else { DarwinOpenAt(directory, input, DarwinBaselineFlags) }
                } else {
                    let noFollow = if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 { 0x8000 } else { 0x20000 }
                    let flags = noFollow | (if pathOnly { 0x280000 } else { LinuxBaselineFlags }) // O_PATH | O_CLOEXEC
                    if directory == nil { LinuxOpen(input, flags) }
                    else { LinuxOpenAt(directory, input, flags) }
                }
                if fd >= 0 { return (SafeFileHandle(IntPtr(fd), true), pathOnly) }
                let errno = Marshal.GetLastPInvokeError()
                if errno == 4 { continue } // EINTR
                if errno == 2 { return (nil, false) } // ENOENT
                if metadataOnly && !pathOnly && OperatingSystem.IsLinux() && errno == 13 {
                    pathOnly = true
                    continue
                }
                throw AtomicFileWriter.DestinationChanged(target)
            }
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    internal func OpenRelative(directory SafeFileHandle, name string, flags int32, mode int32) SafeFileHandle {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        try {
            let fd = OpenAt(directory, input, flags | UnixFilePermissions.OpenNoFollow | UnixFilePermissions.OpenCloseOnExec, mode)
            if fd == IntPtr(-1) { throw NativeFailure("Cannot create the staging file", name) }
            return SafeFileHandle(fd, true)
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    internal func TryOpenRelativeRead(directory SafeFileHandle, name string) SafeFileHandle? {
        let (handle, _) = OpenExisting(directory, name, name, false)
        return handle
    }

    @SupportedOSPlatform("macos")
    internal func TryPublishDarwinNewEntry(directory SafeFileHandle, source string, target string) bool {
        let from = Marshal.StringToCoTaskMemUTF8(source)
        let to = Marshal.StringToCoTaskMemUTF8(target)
        try {
            if RenameExclusive(int32(directory.DangerousGetHandle()), from, to) == 0 { return true }
            if Marshal.GetLastPInvokeError() == 17 { return false } // EEXIST
            throw NativeFailure("Cannot publish the lock entry", target)
        } catch (e EntryPointNotFoundException) {
            throw IOException("The platform does not provide the required atomic rename operation.", e)
        } finally {
            GC.KeepAlive(directory)
            Marshal.FreeCoTaskMem(to)
            Marshal.FreeCoTaskMem(from)
        }
    }

    internal func Rename(directory SafeFileHandle, source string, target string, exists bool) {
        let from = Marshal.StringToCoTaskMemUTF8(source)
        let to = Marshal.StringToCoTaskMemUTF8(target)
        try {
            let result = if OperatingSystem.IsMacOS() {
                if exists { DarwinRename(directory, from, directory, to) }
                else { RenameExclusive(int32(directory.DangerousGetHandle()), from, to) }
            } else {
                if exists { LinuxRename(directory, from, directory, to) }
                else { RenameExclusive(int32(directory.DangerousGetHandle()), from, to) }
            }
            if result != 0 { throw NativeFailure("Cannot commit the atomic write", target) }
        } catch (e EntryPointNotFoundException) {
            throw IOException("The platform does not provide the required atomic rename operation.", e)
        } finally {
            GC.KeepAlive(directory)
            Marshal.FreeCoTaskMem(to)
            Marshal.FreeCoTaskMem(from)
        }
    }

    private func TryLinkStage(directory SafeFileHandle, stage SafeFileHandle, name string) bool {
        // Following procfs's descriptor link binds the source inode without AT_EMPTY_PATH privileges.
        let from = Marshal.StringToCoTaskMemUTF8("/proc/self/fd/${stage.DangerousGetHandle()}")
        let to = Marshal.StringToCoTaskMemUTF8(name)
        try {
            if LinuxLink(-100, from, directory, to, 0x400) == 0 { return true } // AT_FDCWD, AT_SYMLINK_FOLLOW
            let error = Marshal.GetLastPInvokeError()
            if error == 1 || error == 2 || error == 18 || error == 38 || error == 95 { return false }
            throw NativeFailure("Cannot link the staging handle into the destination", name)
        } finally {
            GC.KeepAlive(stage)
            Marshal.FreeCoTaskMem(to)
            Marshal.FreeCoTaskMem(from)
        }
    }

    internal func RenameWorkspaceEntry(source string, target string) {
        let from = Marshal.StringToCoTaskMemUTF8(source)
        let to = Marshal.StringToCoTaskMemUTF8(target)
        try {
            // Both paths are absolute; use the platform's AT_FDCWD value.
            if RenameExclusive(if OperatingSystem.IsMacOS() { -2 } else { -100 }, from, to) != 0 {
                throw NativeFailure("Cannot move the workspace entry without replacing its destination", target)
            }
        } catch (e EntryPointNotFoundException) {
            throw IOException("The platform does not provide the required atomic no-replace rename.", e)
        } finally {
            Marshal.FreeCoTaskMem(to)
            Marshal.FreeCoTaskMem(from)
        }
    }

    internal func OpenWorkspaceFile(path string, access FileAccess, overwrite bool = false,
                                    noFollow bool = false) FileStream {
        let input = Marshal.StringToCoTaskMemUTF8(path)
        try {
            let darwin = OperatingSystem.IsMacOS()
            let write = access == FileAccess.Write
            let flags = (if darwin { DarwinBaselineFlags & ~0x100 } else { LinuxBaselineFlags }) |
                (if noFollow { if darwin { 0x100 } else if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 {
                    0x8000
                } else { 0x20000 } } else { 0 }) | (if write { 1 } else { 0 })
            var fd int32
            for {
                fd = if write && overwrite { OpenWorkspaceForOverwrite(input, flags, darwin) }
                     // Exclusive creation never opens an existing FIFO; the PAL handles the native variadic ABI.
                     else if write { int32(CreateFile(input, WriteOnly | Create | Exclusive | UnixFilePermissions.OpenCloseOnExec, 0x1B6)) }
                     else if darwin { DarwinOpen(input, flags) } else { LinuxOpen(input, flags) }
                if fd >= 0 { break }
                let errno = Marshal.GetLastPInvokeError()
                if errno == 4 { continue }
                if errno == 2 { throw FileNotFoundException("Workspace file not found.", path) }
                if errno == 20 { throw DirectoryNotFoundException(path) }
                if errno is 6 or 21 { throw NonRegularWorkspaceFile(path) }
                throw NativeFailure("Cannot open the workspace file", path)
            }
            let handle = SafeFileHandle(IntPtr(fd), true)
            try {
                if (UnixFilePermissions.Read(handle).Mode & 0xF000) != 0x8000 { throw NonRegularWorkspaceFile(path) }
                // O_TRUNC would run before validating the descriptor.
                if write && overwrite { RandomAccess.SetLength(handle, 0) }
                return FileStream(handle, access)
            } catch (Exception) {
                handle.Dispose()
                rethrow
            }
        } finally { Marshal.FreeCoTaskMem(input) }
    }

    private func OpenWorkspaceForOverwrite(path nint, flags int32, darwin bool) int32 {
        let mode = 0x1B6 // 0666, filtered by umask.
        if !darwin { return LinuxOpenWithMode(path, flags | 0x40, mode) } // O_CREAT
        let createFlags = flags | 0x200 // O_CREAT
        if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 {
            return DarwinOpenWithStackMode(path, createFlags, 0, 0, 0, 0, 0, 0, mode)
        }
        return DarwinOpenWithMode(path, createFlags, mode)
    }

    private func NonRegularWorkspaceFile(path string) IOException ->
        IOException("Workspace file is not a regular file: '$path'.")

    private func RenameExclusive(directory int32, from nint, to nint) int32 {
        if OperatingSystem.IsMacOS() { return DarwinRenameExclusive(directory, from, directory, to, 4) } // RENAME_EXCL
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

    internal func Remove(directory SafeFileHandle, name string) {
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
    private const Create int32 = 0x20
    private const Exclusive int32 = 0x40
    // O_CLOEXEC | O_NOCTTY | O_NONBLOCK; add the architecture's O_NOFOLLOW on Linux.
    private const LinuxBaselineFlags int32 = 0x80000 | 0x100 | 0x800
    private const DarwinBaselineFlags int32 = 0x01000000 | 0x20000 | 0x4 | 0x100 // Also O_NOFOLLOW.

    @DllImport("System.Native", EntryPoint: "SystemNative_OpenAt", SetLastError: true)
    private func OpenAt(dir SafeFileHandle, path nint, flags int32, mode int32) nint;
    @DllImport("System.Native", EntryPoint: "SystemNative_Open", SetLastError: true)
    private func CreateFile(path nint, flags int32, mode int32) nint;
    @DllImport("libc", EntryPoint: "open", SetLastError: true)
    private func LinuxOpen(path nint, flags int32) int32;
    @DllImport("libc", EntryPoint: "open", SetLastError: true)
    private func LinuxOpenWithMode(path nint, flags int32, mode int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "open", SetLastError: true)
    private func DarwinOpen(path nint, flags int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "open", SetLastError: true)
    private func DarwinOpenWithMode(path nint, flags int32, mode int32) int32;
    // Darwin arm64 passes variadic arguments on the stack, after the eight integer argument registers.
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "open", SetLastError: true)
    private func DarwinOpenWithStackMode(path nint, flags int32, x2 nint, x3 nint, x4 nint, x5 nint, x6 nint, x7 nint, mode int32) int32;
    @DllImport("libc", EntryPoint: "openat", SetLastError: true)
    private func LinuxOpenAt(dir SafeFileHandle, path nint, flags int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "openat", SetLastError: true)
    private func DarwinOpenAt(dir SafeFileHandle, path nint, flags int32) int32;
    @DllImport("libc", EntryPoint: "linkat", SetLastError: true)
    private func LinuxLink(fromDir int32, from nint, toDir SafeFileHandle, to nint, flags int32) int32;
    @DllImport("System.Native", EntryPoint: "SystemNative_UnlinkAt", SetLastError: true)
    private func UnlinkAt(dir SafeFileHandle, path nint, flags int32) int32;
    @DllImport("System.Native", EntryPoint: "SystemNative_FSync", SetLastError: true)
    private func FSync(dir SafeFileHandle) int32;
    @DllImport("libc", EntryPoint: "renameat", SetLastError: true)
    private func LinuxRename(fromDir SafeFileHandle, from nint, toDir SafeFileHandle, to nint) int32;
    @DllImport("libc", EntryPoint: "renameat2", SetLastError: true)
    private func LinuxRenameExclusive(fromDir int32, from nint, toDir int32, to nint, flags uint32) int32;
    @DllImport("libc", EntryPoint: "syscall", SetLastError: true)
    private func LinuxRenameSyscall(number nint, fromDir int32, from nint, toDir int32, to nint, flags uint32) nint;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "renameat", SetLastError: true)
    private func DarwinRename(fromDir SafeFileHandle, from nint, toDir SafeFileHandle, to nint) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "renameatx_np", SetLastError: true)
    private func DarwinRenameExclusive(fromDir int32, from nint, toDir int32, to nint, flags uint32) int32;
}
