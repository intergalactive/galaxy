package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices

internal shared class UnixFilePermissions {
    // Portable System.Native open flags; read-only is zero.
    internal const OpenCloseOnExec int32 = 0x10
    internal const OpenNoFollow int32 = 0x200
    private const OpenDirectoryOnly int32 = 0x1000

    // Darwin fcntl.h flags: System.Native does not expose O_SEARCH (O_EXEC | O_DIRECTORY).
    private const DarwinOpenSearch int32 = 0x40100000
    private const DarwinOpenNoFollow int32 = 0x00000100
    private const DarwinOpenCloseOnExec int32 = 0x01000000

    internal func OpenDirectory(path string) SafeFileHandle -> OpenDirectory(path, false)

    internal func OpenDarwinSearchDirectory(path string) SafeFileHandle -> OpenDirectory(path, true)

    private func OpenDirectory(path string, searchOnly bool) SafeFileHandle {
        let input = Marshal.StringToCoTaskMemUTF8(path)
        try {
            let fd = if searchOnly {
                IntPtr(DarwinOpen(input, DarwinOpenSearch | DarwinOpenNoFollow | DarwinOpenCloseOnExec))
            } else {
                Open(input, OpenCloseOnExec | OpenNoFollow | OpenDirectoryOnly, 0)
            }
            if fd == IntPtr(-1) {
                throw IOException("Cannot pin the destination directory '$path' (errno ${Marshal.GetLastPInvokeError()}).")
            }
            return SafeFileHandle(fd, true)
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    internal func Read(path string) UnixFileStatus {
        let input = Marshal.StringToCoTaskMemUTF8(path)
        try {
            if Stat(input, out let status) != 0 {
                throw IOException("Cannot read target permissions for '$path' (stat errno ${Marshal.GetLastPInvokeError()}).")
            }
            return status
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    internal func Read(handle SafeFileHandle) UnixFileStatus {
        if FStat(handle, out let status) != 0 {
            throw IOException("Cannot read open file metadata (fstat errno ${Marshal.GetLastPInvokeError()}).")
        }
        return status
    }

    internal func ReadAt(directory SafeFileHandle, name string) UnixFileStatus? {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        let buffer = Marshal.AllocHGlobal(256)
        try {
            let arch = RuntimeInformation.ProcessArchitecture
            let darwin = OperatingSystem.IsMacOS()
            let result = if darwin {
                if arch == Architecture.X64 { DarwinStatAtInode64(directory, input, buffer, 0x20) }
                else { DarwinStatAt(directory, input, buffer, 0x20) }
            } else {
                if arch != Architecture.X64 && arch != Architecture.Arm64 {
                    throw PlatformNotSupportedException("Unsupported Linux fstatat ABI.")
                }
                LinuxStatAt(directory, input, buffer, 0x100)
            }
            if result != 0 {
                let error = Marshal.GetLastPInvokeError()
                if error == 2 { return nil }
                throw IOException("Cannot inspect the directory entry '$name' (fstatat errno $error).")
            }
            // These are the leading fields of the 64-bit Darwin and Linux libc stat records.
            if darwin {
                return UnixFileStatus{Device: int64(Marshal.ReadInt32(buffer)), Inode: Marshal.ReadInt64(buffer, 8),
                    Mode: int32(uint16(Marshal.ReadInt16(buffer, 4))), User: uint32(Marshal.ReadInt32(buffer, 16)),
                    Group: uint32(Marshal.ReadInt32(buffer, 20))}
            }
            let modeOffset = if arch == Architecture.X64 { 24 } else { 16 }
            let userOffset = if arch == Architecture.X64 { 28 } else { 24 }
            return UnixFileStatus{Device: Marshal.ReadInt64(buffer), Inode: Marshal.ReadInt64(buffer, 8),
                Mode: Marshal.ReadInt32(buffer, modeOffset), User: uint32(Marshal.ReadInt32(buffer, userOffset)),
                Group: uint32(Marshal.ReadInt32(buffer, userOffset + 4))}
        } finally {
            Marshal.FreeHGlobal(buffer)
            Marshal.FreeCoTaskMem(input)
        }
    }

    internal func EffectiveUser() uint32 ->
        if OperatingSystem.IsMacOS() { DarwinGetEuid() } else { LinuxGetEuid() }

    internal func SupportsPermissions(directory SafeFileHandle) bool {
        let status = Marshal.AllocHGlobal(4096)
        try {
            let result = if OperatingSystem.IsMacOS() {
                if RuntimeInformation.ProcessArchitecture == Architecture.X64 { DarwinFStatFsInode64(directory, status) }
                else { DarwinFStatFs(directory, status) }
            } else { LinuxFStatFs(directory, status) }
            if result != 0 {
                throw IOException("Cannot identify the pinned file system (errno ${Marshal.GetLastPInvokeError()}).")
            }
            if OperatingSystem.IsMacOS() {
                // f_fstypename follows the fixed 72-byte Darwin statfs header.
                let format = Marshal.PtrToStringUTF8(IntPtr.Add(status, 72))
                return format != "msdos" && format != "exfat"
            }
            let kind = Marshal.ReadIntPtr(status).ToInt64()
            return kind != 0x4D44 && kind != 0x2011BAB0
        } finally {
            Marshal.FreeHGlobal(status)
        }
    }

    internal func RequirePrivateParent(handle SafeFileHandle, path string) {
        if OperatingSystem.IsMacOS() && DarwinHasAcl(DarwinGetAcl(handle), DarwinAclCheck.Inheritable) {
            throw IOException("Cannot stage an atomic write in '$path': the directory has inheritable ACL entries.")
        }
    }

    internal func RejectTargetAcl(handle SafeFileHandle, path string) {
        if OperatingSystem.IsMacOS() {
            if DarwinHasAcl(DarwinGetAcl(handle), DarwinAclCheck.Any) { throw ExtendedAcl(path) }
        } else {
            let name = Marshal.StringToCoTaskMemUTF8("system.posix_acl_access")
            try {
                if LinuxGetXattr(handle, name, IntPtr.Zero, UIntPtr.Zero) != IntPtr(-1) {
                    throw ExtendedAcl(path)
                }
                let error = Marshal.GetLastPInvokeError()
                if error != 61 && error != 95 { throw AclError("Cannot inspect the extended ACL", error) }
            } finally {
                Marshal.FreeCoTaskMem(name)
            }
        }
    }

    internal func RejectTargetAcl(directory SafeFileHandle, name string, path string) {
        if OperatingSystem.IsMacOS() {
            let input = Marshal.StringToCoTaskMemUTF8(path)
            try {
                if DarwinHasAcl(DarwinGetLinkAcl(input, 0x100), DarwinAclCheck.Any) { throw ExtendedAcl(path) }
            } finally {
                Marshal.FreeCoTaskMem(input)
            }
        } else {
            let entry = Marshal.StringToCoTaskMemUTF8("/proc/self/fd/${directory.DangerousGetHandle()}/$name")
            let attribute = Marshal.StringToCoTaskMemUTF8("system.posix_acl_access")
            try {
                if LinuxGetLinkXattr(entry, attribute, IntPtr.Zero, UIntPtr.Zero) != IntPtr(-1) {
                    throw ExtendedAcl(path)
                }
                let error = Marshal.GetLastPInvokeError()
                if error != 61 && error != 95 { throw AclError("Cannot inspect the extended ACL", error) }
            } finally {
                GC.KeepAlive(directory)
                Marshal.FreeCoTaskMem(attribute)
                Marshal.FreeCoTaskMem(entry)
            }
        }
    }

    internal func PrepareStageAcl(handle SafeFileHandle, path string) {
        if OperatingSystem.IsMacOS() {
            // If an ACL was inherited despite the parent check, an open may already exist.
            RejectTargetAcl(handle, path)
        } else {
            // With a 0600 create mode, the Linux ACL mask cannot grant access before this removal.
            let name = Marshal.StringToCoTaskMemUTF8("system.posix_acl_access")
            try {
                if LinuxRemoveXattr(handle, name) != 0 {
                    let error = Marshal.GetLastPInvokeError()
                    if error != 61 && error != 95 { throw AclError("Cannot remove the staging ACL", error) }
                }
            } finally {
                Marshal.FreeCoTaskMem(name)
            }
        }
    }

    internal func HasUnsafeDarwinDirectoryAcl(directory SafeFileHandle) bool ->
        DarwinHasAcl(DarwinGetFdAcl(directory, 0x100), DarwinAclCheck.GrantOrInheritable)

    private enum DarwinAclCheck { Any, Inheritable, GrantOrInheritable }

    private func DarwinHasAcl(acl nint, check DarwinAclCheck) bool {
        if acl == IntPtr.Zero {
            let error = Marshal.GetLastPInvokeError()
            // filesec_get_property reports ENOENT when an open file has no ACL.
            if error == 2 || error == 45 || error == 93 { return false } // ENOENT, ENOTSUP, ENOATTR
            throw AclError("Cannot inspect the extended ACL", error)
        }
        if acl == IntPtr(1) { return false } // Darwin _FILESEC_REMOVE_ACL
        try {
            var selector = 0 // ACL_FIRST_ENTRY
            while DarwinGetEntry(acl, selector, out let entry) == 0 {
                if check == DarwinAclCheck.Any { return true }
                if DarwinGetFlags(entry, out let flags) != 0 {
                    throw AclError("Cannot inspect ACL inheritance", Marshal.GetLastPInvokeError())
                }
                if DarwinGetFlag(flags, (1 << 5) | (1 << 6)) != 0 { return true } // FILE_INHERIT | DIRECTORY_INHERIT
                if check == DarwinAclCheck.GrantOrInheritable {
                    if DarwinGetTag(entry, out let tag) != 0 {
                        throw AclError("Cannot inspect the ACL entry type", Marshal.GetLastPInvokeError())
                    }
                    if tag != 2 { return true } // ACL_EXTENDED_DENY; unknown tags fail closed.
                }
                selector = -1 // ACL_NEXT_ENTRY
            }
            let error = Marshal.GetLastPInvokeError()
            if error != 22 { throw AclError("Cannot enumerate the ACL", error) } // EINVAL at end of ACL
            return false
        } finally {
            let _ = DarwinFreeAcl(acl)
        }
    }

    private func ExtendedAcl(path string) IOException -> IOException("Cannot atomically write '$path': an extended ACL is present.")

    private func AclError(message string, error int32) IOException -> IOException("$message (errno $error).")

    internal func SetGroup(handle SafeFileHandle, group uint32) {
        if Read(handle).Group != group {
            let result = if OperatingSystem.IsMacOS() { DarwinFChown(handle, UInt32.MaxValue, group) }
                         else { LinuxFChown(handle, UInt32.MaxValue, group) }
            if result != 0 {
                throw IOException("Cannot preserve target group $group (fchown errno ${Marshal.GetLastPInvokeError()}).")
            }
        }
    }

    @DllImport("System.Native", EntryPoint: "SystemNative_Stat", SetLastError: true)
    private func Stat(path nint, out status UnixFileStatus) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_Open", SetLastError: true)
    private func Open(path nint, flags int32, mode int32) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "open", SetLastError: true)
    private func DarwinOpen(path nint, flags int32) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_FStat", SetLastError: true)
    private func FStat(fd SafeFileHandle, out status UnixFileStatus) int32;

    @DllImport("libc", EntryPoint: "fstatat", SetLastError: true)
    private func LinuxStatAt(fd SafeFileHandle, name nint, status nint, flags int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fstatat", SetLastError: true)
    private func DarwinStatAt(fd SafeFileHandle, name nint, status nint, flags int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fstatat\u0024INODE64", SetLastError: true)
    private func DarwinStatAtInode64(fd SafeFileHandle, name nint, status nint, flags int32) int32;

    @DllImport("libc", EntryPoint: "fstatfs", SetLastError: true)
    private func LinuxFStatFs(fd SafeFileHandle, status nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fstatfs", SetLastError: true)
    private func DarwinFStatFs(fd SafeFileHandle, status nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fstatfs\u0024INODE64", SetLastError: true)
    private func DarwinFStatFsInode64(fd SafeFileHandle, status nint) int32;

    @DllImport("libc", EntryPoint: "geteuid")
    private func LinuxGetEuid() uint32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "geteuid")
    private func DarwinGetEuid() uint32;

    @DllImport("libc", EntryPoint: "fchown", SetLastError: true)
    private func LinuxFChown(fd SafeFileHandle, user uint32, group uint32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "fchown", SetLastError: true)
    private func DarwinFChown(fd SafeFileHandle, user uint32, group uint32) int32;

    @DllImport("libc", EntryPoint: "fremovexattr", SetLastError: true)
    private func LinuxRemoveXattr(fd SafeFileHandle, name nint) int32;

    @DllImport("libc", EntryPoint: "fgetxattr", SetLastError: true)
    private func LinuxGetXattr(fd SafeFileHandle, name nint, value nint, size nuint) nint;

    @DllImport("libc", EntryPoint: "lgetxattr", SetLastError: true)
    private func LinuxGetLinkXattr(path nint, name nint, value nint, size nuint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_fd", SetLastError: true)
    private func DarwinGetAcl(fd SafeFileHandle) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_fd_np", SetLastError: true)
    private func DarwinGetFdAcl(fd SafeFileHandle, kind int32) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_link_np", SetLastError: true)
    private func DarwinGetLinkAcl(path nint, kind int32) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_entry", SetLastError: true)
    private func DarwinGetEntry(acl nint, selector int32, out entry nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_tag_type", SetLastError: true)
    private func DarwinGetTag(entry nint, out tag int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_flagset_np", SetLastError: true)
    private func DarwinGetFlags(entry nint, out flags nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_flag_np")
    private func DarwinGetFlag(flags nint, mask int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_free")
    private func DarwinFreeAcl(acl nint) int32;
}

// .NET 11 System.Native FileStatus: use the portable header and reserve the full native record.
@StructLayout(LayoutKind.Explicit, Size: 120)
internal struct UnixFileStatus {
    @FieldOffset(0)
    public var Flags int32
    @FieldOffset(4)
    public var Mode int32
    @FieldOffset(8)
    public var User uint32
    @FieldOffset(12)
    public var Group uint32
    @FieldOffset(88)
    public var Device int64
    @FieldOffset(104)
    public var Inode int64

    internal prop PermissionBits UnixFileMode { get { return UnixFileMode(Mode & 0x1FF) } }

    internal func SameIdentity(other UnixFileStatus) bool -> Inode != 0 && Device == other.Device && Inode == other.Inode

    internal func SamePermissions(other UnixFileStatus) bool ->
        User == other.User && Group == other.Group && (Mode & 0xFFF) == (other.Mode & 0xFFF)
}
