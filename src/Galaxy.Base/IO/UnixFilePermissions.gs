package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.IO
import System.Runtime.InteropServices

internal shared class UnixFilePermissions {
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
            throw IOException("Cannot read staged file permissions (fstat errno ${Marshal.GetLastPInvokeError()}).")
        }
        return status
    }

    internal func EffectiveUser() uint32 ->
        if OperatingSystem.IsMacOS() { DarwinGetEuid() } else { LinuxGetEuid() }

    internal func SupportsPermissions(directory string) bool {
        let input = Marshal.StringToCoTaskMemUTF8(directory)
        let name = Marshal.AllocHGlobal(64)
        try {
            if GetFileSystemType(input, name, 64, out let kind) != 0 {
                throw IOException("Cannot identify the file system for '$directory' (errno ${Marshal.GetLastPInvokeError()}).")
            }
            if OperatingSystem.IsMacOS() {
                let format = Marshal.PtrToStringUTF8(name)
                return format != "msdos" && format != "exfat"
            }
            return kind != 0x4D44 && kind != 0x2011BAB0 // Linux FAT and exFAT magic values.
        } finally {
            Marshal.FreeHGlobal(name)
            Marshal.FreeCoTaskMem(input)
        }
    }

    internal func RemoveInheritedAcl(handle SafeFileHandle) {
        if OperatingSystem.IsMacOS() {
            let acl = DarwinGetAcl(handle)
            if acl == IntPtr.Zero {
                let error = Marshal.GetLastPInvokeError()
                if error != 2 && error != 45 && error != 93 { throw AclError(error) } // ENOENT, ENOTSUP, ENOATTR
                return
            }
            let _ = DarwinFreeAcl(acl)
            let empty = DarwinInitAcl(0)
            if empty == IntPtr.Zero { throw AclError(Marshal.GetLastPInvokeError()) }
            try {
                if DarwinSetAcl(handle, empty) != 0 { throw AclError(Marshal.GetLastPInvokeError()) }
            } finally {
                let _ = DarwinFreeAcl(empty)
            }
        } else {
            let name = Marshal.StringToCoTaskMemUTF8("system.posix_acl_access")
            try {
                if LinuxRemoveXattr(handle, name) != 0 {
                    let error = Marshal.GetLastPInvokeError()
                    if error != 61 && error != 95 { throw AclError(error) } // ENODATA, ENOTSUP
                }
            } finally {
                Marshal.FreeCoTaskMem(name)
            }
        }
    }

    private func AclError(error int32) IOException -> IOException("Cannot remove the staged file's inherited ACL (errno $error).")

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

    @DllImport("System.Native", EntryPoint: "SystemNative_FStat", SetLastError: true)
    private func FStat(fd SafeFileHandle, out status UnixFileStatus) int32;

    @DllImport("System.Native", EntryPoint: "SystemNative_GetFileSystemTypeNameForMountPoint", SetLastError: true)
    private func GetFileSystemType(path nint, format nint, length int32, out kind int64) int32;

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

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_get_fd", SetLastError: true)
    private func DarwinGetAcl(fd SafeFileHandle) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_init", SetLastError: true)
    private func DarwinInitAcl(count int32) nint;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_set_fd", SetLastError: true)
    private func DarwinSetAcl(fd SafeFileHandle, acl nint) int32;

    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "acl_free")
    private func DarwinFreeAcl(acl nint) int32;
}

// .NET 11 System.Native FileStatus: use the portable header and reserve the full native record.
@StructLayout(LayoutKind.Sequential, Size: 120)
internal struct UnixFileStatus {
    public var Flags int32
    public var Mode int32
    public var User uint32
    public var Group uint32

    internal prop PermissionBits UnixFileMode { get { return UnixFileMode(Mode & 0x1FF) } }
}
