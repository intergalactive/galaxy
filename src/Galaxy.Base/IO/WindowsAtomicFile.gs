package Galaxy.Base.IO

import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.IO
import System.Runtime.InteropServices
import System.Runtime.Versioning
import System.Security.AccessControl

@SupportedOSPlatform("windows")
internal shared class WindowsAtomicFile {
    internal func Write(path string, temporaryName string, durable bool,
                        write Action[FileStream], flush Action[FileStream, bool], delay Action[TimeSpan]) {
        let (resolved, exists) = AtomicFileWriter.ResolveWindowsTarget(path)
        let parentPath = Path.GetDirectoryName(resolved)!!
        using let parent = PinDirectory(parentPath, false)
        let directory = FinalDirectoryPath(parent, parentPath)
        let target = Path.Combine(directory, Path.GetFileName(resolved))
        let temporary = Path.Combine(directory, temporaryName)
        let acls = exists && SupportsAcls(parent, parentPath)
        using let original = if exists { OpenFile(target, acls) } else { nil }
        if exists && original == nil { throw AtomicFileWriter.DestinationChanged(path) }
        let identity (int64, int64, int64)? = if original != nil { Identity(original, target) } else { nil }
        let access = if acls && original != nil { GetDacl(original, target) } else { nil }
        let directoryPins = List[SafeFileHandle]()
        try {
            PinCanonicalDirectories(directory, directoryPins)
            if Identity(directoryPins[directoryPins.Count - 1], directory) != Identity(parent, parentPath) {
                throw AtomicFileWriter.DestinationChanged(path)
            }
            ValidateTarget(path, resolved, target, parent, identity, access)
            let validate = () -> {
                ValidateTarget(path, resolved, target, parent, identity, access)
                // Legacy Windows replacement cannot overwrite an open target, even with delete sharing.
                original?.Dispose()
            }
            WriteStage(target, exists, temporary, durable, access, write, flush, delay, validate)
        } finally {
            for pin in directoryPins { pin.Dispose() }
        }
    }

    private func WriteStage(target string, exists bool, temporary string, durable bool, access RawSecurityDescriptor?,
                            write Action[FileStream], flush Action[FileStream, bool], delay Action[TimeSpan], validate Action) {
        let rights = FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.Synchronize |
            (if access != nil { FileSystemRights.ChangePermissions | FileSystemRights.ReadPermissions } else { FileSystemRights(0) })
        using let stream = FileSystemAclExtensions.Create(FileInfo(temporary), FileMode.CreateNew,
            rights, FileShare.Delete, 4096, FileOptions.None, nil)
        let handle = stream.SafeFileHandle
        var published = false
        var stage SafeFileHandle? = nil
        try {
            let identity = Identity(handle, temporary)
            let control = OpenFile(temporary, access != nil, true)
            stage = control
            if control == nil || Identity(control, temporary) != identity {
                throw IOException("The staged file changed before writing: '$temporary'.")
            }
            if access != nil { PreserveDacl(handle, temporary, access) }
            write(stream)
            flush(stream, durable)
            // Release data access before MoveFileEx; the separate handle still owns cleanup rights.
            stream.Dispose()
            AtomicFileWriter.ReplaceWithRetry(true, () -> {
                if access != nil && !SameDacl(GetDacl(control, temporary), access) {
                    throw IOException("The staged DACL changed before commit: '$temporary'.")
                }
                using let entry = OpenFile(temporary, false)
                if entry == nil || Identity(entry, temporary) != identity {
                    throw IOException("The staged file changed before commit: '$temporary'.")
                }
                validate()
                let flags = (if exists { 1u } else { 0u }) | (if durable { 8u } else { 0u })
                let error = Move(temporary, target, flags)
                if error != 0 {
                    let moveError = Win32Failure("Cannot commit the atomic write", target, error)
                    if durable {
                        var stillStaged = false
                        try {
                            using let source = OpenFile(temporary, false)
                            stillStaged = source != nil && Identity(source, temporary) == identity
                        } catch (e IOException) {
                            published = true
                            throw Unconfirmed(target, AggregateException(moveError, e))
                        }
                        if !stillStaged {
                            published = true
                            throw Unconfirmed(target, moveError)
                        }
                    }
                    throw moveError
                }
                published = true
            }, delay)
        } catch (failure Exception) {
            if published { rethrow }
            try {
                var remove = uint8(1)
                let cleanup = if !handle.IsClosed { handle } else { stage!! }
                if SetDisposition(cleanup, DeleteInfo, ref remove, 1) == 0 {
                    throw Win32Failure("Cannot remove staged file", temporary, Marshal.GetLastPInvokeError())
                }
            } catch (cleanup Exception) {
                throw AggregateException("Atomic write and temporary file cleanup both failed.", failure, cleanup)
            }
            rethrow
        } finally {
            stage?.Dispose()
        }
    }

    private func Unconfirmed(target string, cause Exception) IOException ->
        IOException("Atomic write to '$target' may have published; its durable commit is unconfirmed.", cause)

    private func ValidateTarget(path string, resolved string, target string, parent SafeFileHandle,
                                identity (int64, int64, int64)?, access RawSecurityDescriptor?) {
        let (current, exists) = AtomicFileWriter.ResolveWindowsTarget(path)
        if current != resolved || exists != (identity != nil) { throw AtomicFileWriter.DestinationChanged(path) }
        let currentParent = Path.GetDirectoryName(current)!!
        using let folder = PinDirectory(currentParent, false)
        if Identity(folder, currentParent) != Identity(parent, currentParent) { throw AtomicFileWriter.DestinationChanged(path) }
        using let entry = OpenFile(target, access != nil)
        if entry == nil {
            if identity != nil { throw AtomicFileWriter.DestinationChanged(path) }
            return
        }
        if identity == nil || Identity(entry, target) != identity.Value ||
            (access != nil && !SameDacl(GetDacl(entry, target), access)) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
    }

    private func PinCanonicalDirectories(path string, pins List[SafeFileHandle]) {
        let paths = Stack[string]()
        var current string? = path
        while current != nil && current.Length > 0 {
            paths.Push(current)
            current = Path.GetDirectoryName(current)
        }
        for directory in paths {
            let handle = PinDirectory(directory, true)
            pins.Add(handle)
            if (Attributes(handle, directory) & 0x410) != 0x10 {
                throw IOException("Cannot pin the destination's canonical directory '$directory'.")
            }
        }
    }

    private func FinalDirectoryPath(handle SafeFileHandle, path string) string {
        let buffer = Marshal.AllocHGlobal(65536)
        try {
            // A volume GUID gives the move a local, canonical namespace independent of drive aliases.
            let length = GetFinalPath(handle, buffer, 32768, 1)
            if length == 0 { throw Win32Failure("Cannot pin the destination's local volume", path, Marshal.GetLastPInvokeError()) }
            if length >= 32768 { throw IOException("Destination directory path is too long: '$path'.") }
            return Marshal.PtrToStringUni(buffer, int32(length))
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func OpenFile(path string, readDacl bool, delete bool = false) SafeFileHandle? {
        let name = Marshal.StringToHGlobalUni(path)
        try {
            let access = 0x80u | (if readDacl { 0x20000u } else { 0u }) | (if delete { 0x10000u } else { 0u })
            let handle = CreateFile(name, access, 7, IntPtr.Zero, 3,
                                    OpenReparsePoint | DirectoryFlags, IntPtr.Zero)
            if handle.IsInvalid {
                let error = Marshal.GetLastPInvokeError()
                handle.Dispose()
                if error == 2 || error == 3 { return nil }
                throw Win32Failure("Cannot inspect the atomic write entry", path, error)
            }
            try {
                if (Attributes(handle, path) & 0x410) != 0 { throw AtomicFileWriter.DestinationChanged(path) }
                return handle
            } catch (Exception) {
                handle.Dispose()
                rethrow
            }
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    private func PinDirectory(path string, noFollow bool) SafeFileHandle {
        let name = Marshal.StringToHGlobalUni(path)
        try {
            let flags = DirectoryFlags | (if noFollow { OpenReparsePoint } else { 0u })
            let handle = CreateFile(name, 0x80, 3, IntPtr.Zero, 3, flags, IntPtr.Zero)
            if handle.IsInvalid {
                let error = Marshal.GetLastPInvokeError()
                handle.Dispose()
                throw Win32Failure("Cannot pin the atomic write entry", path, error)
            }
            return handle
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    private func Attributes(handle SafeFileHandle, path string) int32 {
        let buffer = Marshal.AllocHGlobal(52)
        try {
            if GetBasicInfo(handle, buffer) == 0 { throw Win32Failure("Cannot inspect file attributes", path, Marshal.GetLastPInvokeError()) }
            return Marshal.ReadInt32(buffer)
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func Identity(handle SafeFileHandle, path string) (int64, int64, int64) {
        let buffer = Marshal.AllocHGlobal(52)
        try {
            if GetFileInfo(handle, 18, buffer, 24) != 0 {
                let low = Marshal.ReadInt64(buffer, 8)
                let high = Marshal.ReadInt64(buffer, 16)
                if low != 0 || high != 0 { return (Marshal.ReadInt64(buffer), low, high) }
            }
            if GetBasicInfo(handle, buffer) == 0 { throw Win32Failure("Cannot read the file identity", path, Marshal.GetLastPInvokeError()) }
            let index = Marshal.ReadInt64(buffer, 44)
            if index == 0 { throw IOException("The file system did not supply an identity for '$path'.") }
            return (int64(Marshal.ReadInt32(buffer, 28)), index, 0)
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func SupportsAcls(handle SafeFileHandle, path string) bool {
        if GetVolumeInformation(handle, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero,
                                out let flags, IntPtr.Zero, 0) == 0 {
            throw Win32Failure("Cannot identify the staged file's volume capabilities", path, Marshal.GetLastPInvokeError())
        }
        return (flags & 8) != 0 // FILE_PERSISTENT_ACLS
    }

    private func PreserveDacl(handle SafeFileHandle, temporary string, expected RawSecurityDescriptor) {
        let bytes = AclBytes(expected.DiscretionaryAcl)
        let dacl = if bytes.Length != 0 { Marshal.AllocHGlobal(bytes.Length) } else { IntPtr.Zero }
        try {
            if dacl != IntPtr.Zero { Marshal.Copy(bytes, 0, dacl, bytes.Length) }
            let protection = if (expected.ControlFlags & ControlFlags.DiscretionaryAclProtected) != ControlFlags.None {
                0x80000000u
            } else { 0x20000000u }
            let applied = SetSecurityInfo(handle, FileObject, DaclInformation | protection,
                                          IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero)
            if applied != 0 { throw Win32Failure("Cannot preserve the target DACL", temporary, applied) }
            if !SameDacl(GetDacl(handle, temporary), expected) {
                throw IOException("Staged file '$temporary' does not have the target DACL and inheritance flags.")
            }
        } finally {
            Marshal.FreeHGlobal(dacl)
        }
    }

    private func GetDacl(handle SafeFileHandle, path string) RawSecurityDescriptor {
        let result = GetSecurityInfo(handle, FileObject, DaclInformation, IntPtr.Zero, IntPtr.Zero,
                                    IntPtr.Zero, IntPtr.Zero, out let descriptor)
        if result != 0 { throw Win32Failure("Cannot verify the staged DACL", path, result) }
        try {
            return ReadDacl(descriptor, path)
        } finally {
            let _ = LocalFree(descriptor)
        }
    }

    private func SameDacl(actual RawSecurityDescriptor, expected RawSecurityDescriptor) bool {
        let flags = ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected |
            ControlFlags.DiscretionaryAclAutoInherited | ControlFlags.DiscretionaryAclAutoInheritRequired
        return (expected.ControlFlags & flags) == (actual.ControlFlags & flags) &&
            AclBytes(expected.DiscretionaryAcl).AsSpan().SequenceEqual(AclBytes(actual.DiscretionaryAcl))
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

    private func Move(source string, target string, flags uint32) int32 {
        let from = Marshal.StringToHGlobalUni(source)
        let to = Marshal.StringToHGlobalUni(target)
        try {
            return if MoveFile(from, to, flags) != 0 { 0 } else { Marshal.GetLastPInvokeError() }
        } finally {
            Marshal.FreeHGlobal(to)
            Marshal.FreeHGlobal(from)
        }
    }

    private func Win32Failure(message string, path string, error int32) IOException ->
        IOException("$message '$path': ${Win32Exception(error).Message}", -2147024896 | error)

    private const DeleteInfo int32 = 4
    private const FileObject int32 = 1
    private const DaclInformation uint32 = 4
    private const DirectoryFlags uint32 = 0x02000000
    private const OpenReparsePoint uint32 = 0x00200000

    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", SetLastError: true)
    private func CreateFile(name nint, access uint32, sharing uint32, security nint, disposition uint32,
                            flags uint32, template nint) SafeFileHandle;
    @DllImport("kernel32.dll", EntryPoint: "GetFinalPathNameByHandleW", SetLastError: true)
    private func GetFinalPath(handle SafeFileHandle, buffer nint, size uint32, flags uint32) uint32;
    @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandleEx", SetLastError: true)
    private func GetFileInfo(handle SafeFileHandle, kind int32, buffer nint, size uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandle", SetLastError: true)
    private func GetBasicInfo(handle SafeFileHandle, buffer nint) int32;
    @DllImport("kernel32.dll", EntryPoint: "MoveFileExW", SetLastError: true)
    private func MoveFile(source nint, target nint, flags uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "GetVolumeInformationByHandleW", SetLastError: true)
    private func GetVolumeInformation(handle SafeFileHandle, label nint, labelSize uint32, serial nint,
                                      maxComponent nint, out flags uint32, format nint, formatSize uint32) int32;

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
    private func SetDisposition(handle SafeFileHandle, kind int32, ref remove uint8, size uint32) int32;
}
