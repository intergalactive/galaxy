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

    internal func TryOpenDirectoryAt(directory SafeFileHandle, name string) SafeFileHandle? {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        try {
            let fd = OpenAt(directory, input, OpenCloseOnExec | OpenNoFollow | OpenDirectoryOnly, 0)
            if fd == IntPtr(-1) {
                if Marshal.GetLastPInvokeError() == 13 { return nil } // EACCES
                throw IOException("Cannot pin the new directory.")
            }
            return SafeFileHandle(fd, true)
        } finally {
            Marshal.FreeCoTaskMem(input)
        }
    }

    internal func OpenLinuxPathDirectory(path string) SafeFileHandle ->
        RequireLinuxPathDirectory(LinuxOpen(path, LinuxPathDirectoryFlags()))

    internal func OpenLinuxPathDirectoryAt(directory SafeFileHandle, name string) SafeFileHandle ->
        RequireLinuxPathDirectory(LinuxOpenAt(directory, name, LinuxPathDirectoryFlags()))

    private func LinuxPathDirectoryFlags() int32 {
        // arm64 and x64 encode O_DIRECTORY and O_NOFOLLOW differently.
        let directoryNoFollow = if RuntimeInformation.ProcessArchitecture == Architecture.Arm64 { 0xC000 } else { 0x30000 }
        return 0x280000 | directoryNoFollow // O_PATH | O_CLOEXEC
    }

    private func RequireLinuxPathDirectory(fd int32) SafeFileHandle {
        if fd < 0 { throw IOException("Cannot pin the directory without read access.") }
        return SafeFileHandle(IntPtr(fd), true)
    }

    @DllImport("System.Native", EntryPoint: "SystemNative_OpenAt", SetLastError: true)
    private func OpenAt(directory SafeFileHandle, name nint, flags int32, mode int32) nint;

    @DllImport("libc", EntryPoint: "openat", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxOpenAt(directory SafeFileHandle, name string, flags int32) int32;

    @DllImport("libc", EntryPoint: "open", CharSet: CharSet.Ansi, ExactSpelling: true)
    private func LinuxOpen(path string, flags int32) int32;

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

    internal func ReadLink(path string) UnixFileStatus? {
        let input = Marshal.StringToCoTaskMemUTF8(path)
        try {
            if LStat(input, out let status) == 0 { return status }
            let error = Marshal.GetLastPInvokeError()
            let nameTooLong = if OperatingSystem.IsMacOS() { 63 } else { 36 }
            if error == 2 || error == 20 || error == nameTooLong { return nil } // ENOENT, ENOTDIR, ENAMETOOLONG
            throw IOException("Cannot inspect the directory entry '$path' (lstat errno $error).")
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

    internal func ReadDarwinMetadataAt(directory SafeFileHandle, name string) (UnixFileStatus, []uint8) {
        let input = Marshal.StringToCoTaskMemUTF8(name)
        let buffer = Marshal.AllocHGlobal(DarwinAttrMaxBuffer)
        try {
            let request = DarwinAttrList{BitmapCount: 5, Common: DarwinRequiredMetadata | DarwinAttrExtendedSecurity | 0x80000000u}
            // FSOPT_NOFOLLOW | FSOPT_REPORT_FULLSIZE | FSOPT_PACK_INVAL_ATTRS.
            if DarwinGetAttrListAt(directory, input, in request, buffer, nuint(DarwinAttrMaxBuffer), nuint(0xD)) != 0 {
                throw IOException("Cannot inspect the metadata for '$name' (getattrlistat errno ${Marshal.GetLastPInvokeError()}).")
            }
            // Packed response: length, returned bitmaps, dev, uid, gid, mode, ACL reference, file ID.
            let size = Marshal.ReadInt32(buffer)
            let returned = uint32(Marshal.ReadInt32(buffer, 4))
            if size < 56 || size > DarwinAttrMaxBuffer || (returned & DarwinRequiredMetadata) != DarwinRequiredMetadata {
                throw IOException("Incomplete Darwin file metadata.")
            }
            let status = UnixFileStatus{Device: int64(Marshal.ReadInt32(buffer, 24)), Inode: Marshal.ReadInt64(buffer, 48),
                Mode: Marshal.ReadInt32(buffer, 36), User: uint32(Marshal.ReadInt32(buffer, 28)),
                Group: uint32(Marshal.ReadInt32(buffer, 32))}
            if (returned & DarwinAttrExtendedSecurity) == 0 { return (status, Array.Empty[uint8]()) }
            return (status, ReadDarwinAttrAcl(buffer, size))
        } finally {
            Marshal.FreeHGlobal(buffer)
            Marshal.FreeCoTaskMem(input)
        }
    }

    private func ReadDarwinAttrAcl(buffer nint, size int32) []uint8 {
        // attrreference's displacement is relative to the reference itself, not the buffer.
        let displacement = Marshal.ReadInt32(buffer, 40)
        let length = Marshal.ReadInt32(buffer, 44)
        if displacement < 16 || displacement > size - 40 || length < 44 || length > size - 40 - displacement {
            throw IOException("Invalid Darwin extended security attribute.")
        }
        let security = IntPtr.Add(buffer, 40 + displacement)
        // kauth_filesec: magic, two 16-byte GUIDs, entry count, flags, then 24-byte ACEs.
        let entries = Marshal.ReadInt32(security, 36)
        if Marshal.ReadInt32(security) != 0x012cc16d || entries < -1 || entries > 128 ||
            length != 44 + (if entries == -1 { 0 } else { entries * 24 }) {
            throw IOException("Invalid Darwin extended security record.")
        }
        if entries == -1 { return Array.Empty[uint8]() } // KAUTH_FILESEC_NOACL
        let acl = DarwinCopyAclInNative(security)
        if acl == IntPtr.Zero { throw AclError("Cannot deserialize the extended ACL", Marshal.GetLastPInvokeError()) }
        return SerializeDarwinAcl(acl)
    }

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
        if OperatingSystem.IsMacOS() &&
            DarwinHasUnsafeAcl(DarwinGetFdAcl(handle, DarwinExtendedAcl), DarwinAclCheck.InheritableGrantToOthers, out _) {
            throw IOException("Cannot stage an atomic write in '$path': the directory has an inheritable ACL grant to another principal.")
        }
    }

    internal func ReadAcl(handle SafeFileHandle, linuxPathOnly bool = false) []uint8 {
        if OperatingSystem.IsMacOS() {
            return SerializeDarwinAcl(DarwinGetFdAcl(handle, DarwinExtendedAcl))
        }
        // fgetxattr rejects O_PATH descriptors. A procfs descriptor link still
        // resolves to the same pinned inode, not to an entry in the target directory.
        let entry = if linuxPathOnly {
            Marshal.StringToCoTaskMemUTF8("/proc/self/fd/${handle.DangerousGetHandle()}")
        } else { IntPtr.Zero }
        try {
            return ReadLinuxAcl(handle, entry)
        } finally {
            GC.KeepAlive(handle)
            Marshal.FreeCoTaskMem(entry)
        }
    }

    private func ReadLinuxAcl(handle SafeFileHandle, entry nint) []uint8 {
        let attribute = Marshal.StringToCoTaskMemUTF8(LinuxAccessAcl)
        try {
            let read = (buffer nint, size nuint) ->
                if entry == IntPtr.Zero { LinuxGetXattr(handle, attribute, buffer, size) }
                else { LinuxGetPathXattr(entry, attribute, buffer, size) }
            let length = read(IntPtr.Zero, UIntPtr.Zero)
            if length == IntPtr(-1) {
                let error = Marshal.GetLastPInvokeError()
                if error == 61 || error == 95 { return Array.Empty[uint8]() } // ENODATA, ENOTSUP
                throw AclError("Cannot inspect the extended ACL", error)
            }
            let buffer = Marshal.AllocHGlobal(length)
            try {
                let count = read(buffer, nuint(length.ToInt64()))
                if count == IntPtr(-1) { throw AclError("Cannot read the extended ACL", Marshal.GetLastPInvokeError()) }
                if count != length { throw IOException("The extended ACL changed while reading it.") }
                let bytes = [length.ToInt32()]uint8
                Marshal.Copy(buffer, bytes, 0, bytes.Length)
                return bytes
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        } finally {
            Marshal.FreeCoTaskMem(attribute)
        }
    }

    private func SerializeDarwinAcl(acl nint) []uint8 {
        if !HasDarwinAcl(acl) { return Array.Empty[uint8]() }
        try {
            let length = DarwinAclSize(acl)
            if length == IntPtr(-1) { throw AclError("Cannot size the extended ACL", Marshal.GetLastPInvokeError()) }
            let buffer = Marshal.AllocHGlobal(length)
            try {
                if DarwinCopyAclOut(buffer, acl, length) != length {
                    throw AclError("Cannot serialize the extended ACL", Marshal.GetLastPInvokeError())
                }
                let bytes = [length.ToInt32()]uint8
                Marshal.Copy(buffer, bytes, 0, bytes.Length)
                return bytes
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        } finally {
            let _ = DarwinFreeAcl(acl)
        }
    }

    internal func ApplyAcl(handle SafeFileHandle, acl []uint8) {
        let buffer = Marshal.AllocHGlobal(acl.Length)
        try {
            Marshal.Copy(acl, 0, buffer, acl.Length)
            if OperatingSystem.IsMacOS() {
                let nativeAcl = DarwinCopyAclIn(buffer)
                if nativeAcl == IntPtr.Zero { throw AclError("Cannot deserialize the extended ACL", Marshal.GetLastPInvokeError()) }
                try {
                    SetDarwinAcl(handle, nativeAcl)
                } finally {
                    let _ = DarwinFreeAcl(nativeAcl)
                }
            } else {
                let attribute = Marshal.StringToCoTaskMemUTF8(LinuxAccessAcl)
                try {
                    if LinuxSetXattr(handle, attribute, buffer, nuint(acl.Length), 0) != 0 {
                        throw AclError("Cannot preserve the target ACL", Marshal.GetLastPInvokeError())
                    }
                } finally {
                    Marshal.FreeCoTaskMem(attribute)
                }
            }
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func SetDarwinAcl(handle SafeFileHandle, acl nint) {
        if DarwinSetFdAcl(handle, acl, DarwinExtendedAcl) != 0 {
            throw AclError("Cannot set the staging ACL", Marshal.GetLastPInvokeError())
        }
    }

    internal func PrepareStageAcl(handle SafeFileHandle, path string) {
        if OperatingSystem.IsMacOS() {
            // Detect an unsafe inheritance change between the parent check and creation.
            if DarwinHasUnsafeAcl(DarwinGetFdAcl(handle, DarwinExtendedAcl), DarwinAclCheck.GrantToOthers, out let hasAcl) {
                throw IOException("The staged file '$path' inherited an ACL grant to another principal.")
            }
            if !hasAcl { return }
            SetDarwinAcl(handle, DarwinRemoveAcl)
        } else {
            // With a 0600 create mode, the Linux ACL mask cannot grant access before this removal.
            let name = Marshal.StringToCoTaskMemUTF8(LinuxAccessAcl)
            try {
                if LinuxRemoveXattr(handle, name) != 0 {
                    let error = Marshal.GetLastPInvokeError()
                    if error != 61 && error != 95 { throw AclError("Cannot remove the staging ACL", error) }
                }
            } finally {
                Marshal.FreeCoTaskMem(name)
            }
        }
        if ReadAcl(handle).Length != 0 { throw IOException("The staged file '$path' still has an inherited ACL.") }
    }

    internal func HasUnsafeDarwinDirectoryAcl(directory SafeFileHandle) bool ->
        DarwinHasUnsafeAcl(DarwinGetFdAcl(directory, DarwinExtendedAcl), DarwinAclCheck.GrantOrInheritable, out _)

    private enum DarwinAclCheck { GrantOrInheritable, InheritableGrantToOthers, GrantToOthers }

    private func HasDarwinAcl(acl nint) bool {
        if acl == IntPtr.Zero {
            let error = Marshal.GetLastPInvokeError()
            // filesec_get_property reports ENOENT when an open file has no ACL.
            if error == 2 || error == 45 || error == 93 { return false } // ENOENT, ENOTSUP, ENOATTR
            throw AclError("Cannot inspect the extended ACL", error)
        }
        return acl != DarwinRemoveAcl
    }

    private func DarwinHasUnsafeAcl(acl nint, check DarwinAclCheck, out hasAcl bool) bool {
        hasAcl = HasDarwinAcl(acl)
        if !hasAcl { return false }
        try {
            var selector = 0 // ACL_FIRST_ENTRY
            var userUuid = Array.Empty[uint8]()
            while DarwinGetEntry(acl, selector, out let entry) == 0 {
                selector = -1 // ACL_NEXT_ENTRY
                if DarwinGetFlags(entry, out let flags) != 0 {
                    throw AclError("Cannot inspect ACL inheritance", Marshal.GetLastPInvokeError())
                }
                let inheritable = DarwinGetFlag(flags, 1 << 5) != 0 || DarwinGetFlag(flags, 1 << 6) != 0
                if check == DarwinAclCheck.GrantOrInheritable && inheritable { return true }
                if DarwinGetTag(entry, out let tag) != 0 {
                    throw AclError("Cannot inspect the ACL entry type", Marshal.GetLastPInvokeError())
                }
                if tag == 2 { continue } // ACL_EXTENDED_DENY
                if tag != 1 || check == DarwinAclCheck.GrantOrInheritable { return true }
                if check == DarwinAclCheck.InheritableGrantToOthers && !inheritable { continue }
                if userUuid.Length == 0 { userUuid = DarwinUserUuid() }
                if !DarwinEntryNamesUser(entry, userUuid) { return true }
            }
            let error = Marshal.GetLastPInvokeError()
            if error != 22 { throw AclError("Cannot enumerate the ACL", error) } // EINVAL at end of ACL
            return false
        } finally {
            let _ = DarwinFreeAcl(acl)
        }
    }

    private func DarwinUserUuid() []uint8 {
        let buffer = Marshal.AllocHGlobal(16)
        try {
            let error = DarwinUidToUuid(EffectiveUser(), buffer)
            if error != 0 { throw AclError("Cannot identify the effective user's ACL principal", error) }
            let uuid = [16]uint8
            Marshal.Copy(buffer, uuid, 0, uuid.Length)
            return uuid
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func DarwinEntryNamesUser(entry nint, uuid []uint8) bool {
        let qualifier = DarwinGetQualifier(entry)
        if qualifier == IntPtr.Zero { throw AclError("Cannot inspect the ACL principal", Marshal.GetLastPInvokeError()) }
        try {
            for i in 0 ... uuid.Length {
                if Marshal.ReadByte(qualifier, i) != uuid[i] { return false }
            }
            return true
        } finally {
            let _ = DarwinFreeAcl(qualifier)
        }
    }

    private const LinuxAccessAcl string = "system.posix_acl_access"
    private const DarwinExtendedAcl int32 = 0x100
    private const DarwinAttrMaxBuffer int32 = 8192
    private const DarwinAttrExtendedSecurity uint32 = 0x00400000u
    // ATTR_CMN_DEVID | ATTR_CMN_OWNERID | ATTR_CMN_GRPID | ATTR_CMN_ACCESSMASK | ATTR_CMN_FILEID.
    private const DarwinRequiredMetadata uint32 = 0x02038002u
    private let DarwinRemoveAcl nint = IntPtr(1) // _FILESEC_REMOVE_ACL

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

    @DllImport("System.Native", EntryPoint: "SystemNative_LStat", SetLastError: true)
    private func LStat(path nint, out status UnixFileStatus) int32;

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

    @DllImport("libc", EntryPoint: "getxattr", SetLastError: true)
    private func LinuxGetPathXattr(path nint, name nint, value nint, size nuint) nint;

    @DllImport("libc", EntryPoint: "fsetxattr", SetLastError: true)
    private func LinuxSetXattr(fd SafeFileHandle, name nint, value nint, size nuint, flags int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_fd_np", SetLastError: true)
    private func DarwinGetFdAcl(fd SafeFileHandle, kind int32) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_set_fd_np", SetLastError: true)
    private func DarwinSetFdAcl(fd SafeFileHandle, acl nint, kind int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_size", SetLastError: true)
    private func DarwinAclSize(acl nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_copy_ext", SetLastError: true)
    private func DarwinCopyAclOut(buffer nint, acl nint, length nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_copy_int", SetLastError: true)
    private func DarwinCopyAclIn(buffer nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_copy_int_native", SetLastError: true)
    private func DarwinCopyAclInNative(buffer nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "getattrlistat", SetLastError: true)
    private func DarwinGetAttrListAt(fd SafeFileHandle, name nint, in attributes DarwinAttrList,
                                    buffer nint, size nuint, options nuint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_entry", SetLastError: true)
    private func DarwinGetEntry(acl nint, selector int32, out entry nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_tag_type", SetLastError: true)
    private func DarwinGetTag(entry nint, out tag int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_flagset_np", SetLastError: true)
    private func DarwinGetFlags(entry nint, out flags nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_flag_np")
    private func DarwinGetFlag(flags nint, mask int32) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_qualifier", SetLastError: true)
    private func DarwinGetQualifier(entry nint) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mbr_uid_to_uuid")
    private func DarwinUidToUuid(user uint32, uuid nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_free")
    private func DarwinFreeAcl(acl nint) int32;
}

@StructLayout(LayoutKind.Explicit, Size: 24)
internal struct DarwinAttrList {
    @FieldOffset(0)
    public var BitmapCount uint16
    @FieldOffset(4)
    public var Common uint32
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
    @FieldOffset(16)
    public var Size int64
    @FieldOffset(40)
    public var ModificationTime int64
    @FieldOffset(48)
    public var ModificationTimeNanoseconds int64
    @FieldOffset(56)
    public var ChangeTime int64
    @FieldOffset(64)
    public var ChangeTimeNanoseconds int64
    @FieldOffset(88)
    public var Device int64
    @FieldOffset(104)
    public var Inode int64

    internal prop PermissionBits UnixFileMode { get { return UnixFileMode(Mode & 0x1FF) } }

    internal func SameIdentity(other UnixFileStatus) bool -> Inode != 0 && Device == other.Device && Inode == other.Inode

    internal func SamePermissions(other UnixFileStatus) bool ->
        User == other.User && Group == other.Group && (Mode & 0xFFF) == (other.Mode & 0xFFF)
}
