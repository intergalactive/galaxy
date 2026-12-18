package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.ComponentModel
import System.IO
import System.Runtime.InteropServices
import System.Runtime.Versioning
import System.Security.AccessControl

@SupportedOSPlatform("windows")
internal shared class WindowsAtomicFile {
    internal func Write(target string, exists bool, temporary string, durable bool,
                        write Action[FileStream], flush Action[FileStream, bool], delay Action[TimeSpan]) {
        let rights = FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.Synchronize |
            (if exists { FileSystemRights.ChangePermissions | FileSystemRights.ReadPermissions } else { FileSystemRights(0) })
        using let stream = FileSystemAclExtensions.Create(FileInfo(temporary), FileMode.CreateNew,
            rights, FileShare.None, 4096, FileOptions.None, nil)
        let handle = stream.SafeFileHandle
        try {
            if exists && SupportsAcls(handle, temporary) { PreserveDacl(handle, target, temporary) }
            write(stream)
            flush(stream, durable)
            AtomicFileWriter.ReplaceWithRetry(true, () -> Rename(handle, target), delay)
        } catch (failure Exception) {
            try {
                var remove = uint8(1)
                if SetDisposition(handle, DeleteInfo, ref remove, 1) == 0 {
                    throw Win32Failure("Cannot remove staged file", temporary, Marshal.GetLastPInvokeError())
                }
            } catch (cleanup Exception) {
                throw AggregateException("Atomic write and temporary file cleanup both failed.", failure, cleanup)
            }
            rethrow
        }
    }

    private func SupportsAcls(handle SafeFileHandle, path string) bool {
        if GetVolumeInformation(handle, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero,
                                out let flags, IntPtr.Zero, 0) == 0 {
            throw Win32Failure("Cannot identify the staged file's volume capabilities", path, Marshal.GetLastPInvokeError())
        }
        return (flags & 8) != 0 // FILE_PERSISTENT_ACLS
    }

    private func PreserveDacl(handle SafeFileHandle, target string, temporary string) {
        let name = Marshal.StringToHGlobalUni(target)
        try {
            let result = GetNamedSecurityInfo(name, FileObject, DaclInformation, IntPtr.Zero,
                                             IntPtr.Zero, out let dacl, IntPtr.Zero, out let descriptor)
            if result != 0 { throw Win32Failure("Cannot read the target DACL", target, result) }
            try {
                let expected = ReadDacl(descriptor, target)
                let protection = if (expected.ControlFlags & ControlFlags.DiscretionaryAclProtected) != ControlFlags.None {
                    0x80000000u
                } else { 0x20000000u }
                let applied = SetSecurityInfo(handle, FileObject, DaclInformation | protection,
                                              IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero)
                if applied != 0 { throw Win32Failure("Cannot preserve the target DACL", temporary, applied) }
                VerifyDacl(handle, temporary, expected)
            } finally {
                let _ = LocalFree(descriptor)
            }
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    private func VerifyDacl(handle SafeFileHandle, path string, expected RawSecurityDescriptor) {
        let result = GetSecurityInfo(handle, FileObject, DaclInformation, IntPtr.Zero, IntPtr.Zero,
                                    IntPtr.Zero, IntPtr.Zero, out let descriptor)
        if result != 0 { throw Win32Failure("Cannot verify the staged DACL", path, result) }
        try {
            let actual = ReadDacl(descriptor, path)
            let flags = ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected |
                ControlFlags.DiscretionaryAclAutoInherited | ControlFlags.DiscretionaryAclAutoInheritRequired
            let expectedAcl = AclBytes(expected.DiscretionaryAcl)
            let actualAcl = AclBytes(actual.DiscretionaryAcl)
            if (expected.ControlFlags & flags) != (actual.ControlFlags & flags) ||
                !expectedAcl.AsSpan().SequenceEqual(actualAcl) {
                throw IOException("Staged file '$path' does not have the target DACL and inheritance flags.")
            }
        } finally {
            let _ = LocalFree(descriptor)
        }
    }

    private func ReadDacl(descriptor nint, path string) RawSecurityDescriptor {
        // GetSecurityInfo returns a self-relative descriptor, including the ACE inheritance bits.
        let length = GetSecurityDescriptorLength(descriptor)
        if length == 0 { throw IOException("Cannot read DACL descriptor for '$path'.") }
        let bytes = [int32(length)]uint8
        Marshal.Copy(descriptor, bytes, 0, int32(length))
        return RawSecurityDescriptor(bytes, 0)
    }

    private func AclBytes(acl RawAcl?) []uint8 {
        if acl == nil { return []uint8{} }
        let bytes = [acl.BinaryLength]uint8
        acl.GetBinaryForm(bytes, 0)
        return bytes
    }

    private func Rename(handle SafeFileHandle, target string) {
        let (info, size) = AllocateRenameInfo(target)
        try {
            if SetRename(handle, RenameInfo, info, size) == 0 {
                throw Win32Failure("Cannot replace destination", target, Marshal.GetLastPInvokeError())
            }
        } finally {
            Marshal.FreeHGlobal(info)
        }
    }

    internal func AllocateRenameInfo(target string) (nint, uint32) {
        let name = target.ToCharArray()
        // FILE_RENAME_INFO has a pointer-aligned root handle followed by the inline UTF-16 name.
        let lengthOffset = 2 * IntPtr.Size
        let nameOffset = lengthOffset + 4
        let nameLength = 2 * name.Length
        let size = nameOffset + nameLength + 2
        let info = Marshal.AllocHGlobal(size)
        try {
            Marshal.WriteIntPtr(info, IntPtr(1))
            Marshal.WriteIntPtr(info, IntPtr.Size, IntPtr.Zero)
            Marshal.WriteInt32(info, lengthOffset, nameLength)
            // Copy code units instead of encoding, so names with lone surrogates remain unchanged.
            Marshal.Copy(name, 0, IntPtr.Add(info, nameOffset), name.Length)
            Marshal.WriteInt16(info, nameOffset + nameLength, 0)
            return (info, uint32(size))
        } catch (Exception) {
            Marshal.FreeHGlobal(info)
            rethrow
        }
    }

    private func Win32Failure(message string, path string, error int32) IOException ->
        IOException("$message '$path': ${Win32Exception(error).Message}", -2147024896 | error)

    private const RenameInfo int32 = 3
    private const DeleteInfo int32 = 4
    private const FileObject int32 = 1
    private const DaclInformation uint32 = 4

    @DllImport("kernel32.dll", EntryPoint: "GetVolumeInformationByHandleW", SetLastError: true)
    private func GetVolumeInformation(handle SafeFileHandle, label nint, labelSize uint32, serial nint,
                                      maxComponent nint, out flags uint32, format nint, formatSize uint32) int32;

    @DllImport("advapi32.dll", EntryPoint: "GetNamedSecurityInfoW")
    private func GetNamedSecurityInfo(path nint, kind int32, info uint32, owner nint, group nint,
                                      out dacl nint, sacl nint, out descriptor nint) int32;

    @DllImport("advapi32.dll")
    private func GetSecurityInfo(handle SafeFileHandle, kind int32, info uint32, owner nint, group nint,
                                 dacl nint, sacl nint, out descriptor nint) int32;

    @DllImport("advapi32.dll")
    private func SetSecurityInfo(handle SafeFileHandle, kind int32, info uint32, owner nint, group nint,
                                 dacl nint, sacl nint) int32;

    @DllImport("advapi32.dll")
    private func GetSecurityDescriptorLength(descriptor nint) uint32;

    @DllImport("kernel32.dll")
    private func LocalFree(pointer nint) nint;

    @DllImport("kernel32.dll", EntryPoint: "SetFileInformationByHandle", SetLastError: true)
    private func SetRename(handle SafeFileHandle, kind int32, info nint, size uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "SetFileInformationByHandle", SetLastError: true)
    private func SetDisposition(handle SafeFileHandle, kind int32, ref remove uint8, size uint32) int32;
}
