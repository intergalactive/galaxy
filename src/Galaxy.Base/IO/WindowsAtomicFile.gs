package Galaxy.Base.IO

import Galaxy.Base.Configuration
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.ComponentModel
import System.IO
import System.Runtime.InteropServices
import System.Runtime.Versioning
import System.Security.AccessControl
import System.Security.Principal
import System.Threading

@SupportedOSPlatform("windows")
internal shared class WindowsAtomicFile {
    internal func ReadDirectorySecurity(path string) (bool, RawSecurityDescriptor?) {
        let name = Marshal.StringToHGlobalUni(ExtendedPath(path))
        try {
            // READ_CONTROL | FILE_READ_ATTRIBUTES, without listing or traversing the final entry.
            using let handle = CreateFile(name, 0x20080, 7, IntPtr.Zero, 3,
                OpenReparsePoint | DirectoryFlags, IntPtr.Zero)
            if handle.IsInvalid {
                let error = Marshal.GetLastPInvokeError()
                if IsMissingDirectoryError(error) { return (false, nil) }
                if error == 5 {
                    // The owner retains READ_CONTROL with an empty DACL, but not READ_ATTRIBUTES.
                    return ReadSecurityOnlyDirectory(path)
                }
                throw Win32Failure("Cannot inspect directory security", path, error)
            }
            let attributes = Attributes(handle, path)
            if (attributes & 0x400) != 0 { return (true, nil) }
            if (attributes & 0x10) == 0 { return (false, nil) }
            return (true, ReadLaunchDacl(handle, path))
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    private func ReadLaunchDacl(handle SafeFileHandle, path string) RawSecurityDescriptor? {
        try {
            return GetDacl(handle, path, true)
        } catch (ArgumentException) {
            return nil
        }
    }

    private func IsMissingDirectoryError(error int32) bool -> error == 2 || error == 3 || error == 206 || error == 267

    private func ReadSecurityOnlyDirectory(path string) (bool, RawSecurityDescriptor?) {
        // CreateFileW adds access rights; use NtCreateFile to request only READ_CONTROL.
        let nativePath = "\\??\\" + ExtendedPath(path).Substring(4)
        if nativePath.Length >= 32767 { return (true, nil) }
        let name = Marshal.StringToHGlobalUni(nativePath)
        let unicode = Marshal.AllocHGlobal(Marshal.SizeOf[WindowsUnicodeName]())
        try {
            let length = uint16(nativePath.Length * 2)
            Marshal.StructureToPtr[WindowsUnicodeName](WindowsUnicodeName{Length: length, Capacity: uint16(length + 2), Buffer: name}, unicode, false)
            let attributes = WindowsObjectAttributes{Length: uint32(Marshal.SizeOf[WindowsObjectAttributes]()), Name: unicode, Flags: 0x40}
            let result = NtCreateFile(out let file, 0x20000, in attributes, out _, IntPtr.Zero, 0, 7, 1,
                OpenReparsePoint | 1, IntPtr.Zero, 0) // FILE_DIRECTORY_FILE
            if result < 0 { return (!IsMissingDirectoryError(NtError(result)), nil) }
            using let handle = SafeFileHandle(file, true)
            return (true, if IsNotReparsePoint(handle) { ReadLaunchDacl(handle, path) } else { nil })
        } finally {
            Marshal.FreeHGlobal(unicode)
            Marshal.FreeHGlobal(name)
        }
    }

    private func IsNotReparsePoint(handle SafeFileHandle) bool {
        using let completed = EventWaitHandle(false, EventResetMode.AutoReset)
        let io = Marshal.AllocHGlobal(Marshal.SizeOf[WindowsIoStatus]())
        // REPARSE_GUID_DATA_BUFFER header; the reparse payload is never needed.
        let buffer = Marshal.AllocHGlobal(24)
        try {
            var status = NtFsControlFile(handle, completed.SafeWaitHandle, IntPtr.Zero, IntPtr.Zero, io,
                0x900A8, IntPtr.Zero, 0, buffer, 24) // FSCTL_GET_REPARSE_POINT requires no attribute access.
            if status == 0x103 { // STATUS_PENDING
                let _ = completed.WaitOne()
                status = Marshal.ReadInt32(io)
            }
            return status < 0 && NtError(status) == 4390 // ERROR_NOT_A_REPARSE_POINT
        } finally {
            Marshal.FreeHGlobal(buffer)
            Marshal.FreeHGlobal(io)
        }
    }

    internal func Write(path string, temporaryName string, durable bool,
                        write Action[FileStream], flush Action[FileStream, bool], delay Action[TimeSpan],
                        inspectStage Action[SafeFileHandle]?, expectation AtomicFileExpectation?,
                        applyDacl Action[SafeFileHandle]?) {
        let (resolved, exists) = AtomicFileWriter.ResolveWindowsTarget(path)
        let parentPath = Path.GetDirectoryName(resolved)!!
        using let parent = PinDirectory(parentPath, false, readDacl: !exists)
        let directory = FinalPath(parent, parentPath, true)
        let target = Path.Combine(directory, Path.GetFileName(resolved))
        expectation?.CheckTarget(target)
        let temporary = Path.Combine(directory, temporaryName)
        if !SupportsAcls(parent, parentPath) {
            throw IOException("Cannot atomically write '$path': the volume does not support a private staging DACL.")
        }
        using let original = if exists { OpenFile(target, true) } else { nil }
        if exists && original == nil { throw AtomicFileWriter.DestinationChanged(path) }
        let identity (int64, int64, int64)? = if original != nil { Identity(original, target) } else { nil }
        let access = if original != nil { GetDacl(original, target) } else { nil }
        let directoryPins = List[SafeFileHandle]()
        try {
            PinCanonicalDirectories(directory, directoryPins)
            if Identity(directoryPins[directoryPins.Count - 1], directory) != Identity(parent, parentPath) {
                throw AtomicFileWriter.DestinationChanged(path)
            }
            ValidateTarget(path, resolved, target, parent, identity, access)
            let validate = () -> {
                expectation?.CheckBaseline(target)
                ValidateTarget(path, resolved, target, parent, identity, access)
                // Legacy Windows replacement cannot overwrite an open target, even with delete sharing.
                original?.Dispose()
            }
            WriteStage(parent, target, exists, temporary, durable, access, write, flush, delay, validate, inspectStage, applyDacl, expectation)
        } finally {
            for pin in directoryPins { pin.Dispose() }
        }
    }

    private func WriteStage(parent SafeFileHandle, target string, exists bool, temporary string, durable bool, access RawSecurityDescriptor?,
                            write Action[FileStream], flush Action[FileStream, bool], delay Action[TimeSpan], validate Action,
                            inspectStage Action[SafeFileHandle]?, applyDacl Action[SafeFileHandle]?,
                            expectation AtomicFileExpectation?) {
        let stageRights = FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.Synchronize |
            FileSystemRights.ChangePermissions | FileSystemRights.ReadPermissions |
            (if expectation != nil { FileSystemRights.ReadAttributes } else { FileSystemRights(0) })
        let rights = if exists { stageRights } else { stageRights | FileSystemRights.TakeOwnership }
        let privateAcl = PrivateStageDescriptor()
        using let handle = CreateStage(parent, temporary, uint32(rights), durable, privateAcl)
        var renamed = false
        var committed = false
        try {
            let initial = GetDacl(handle, temporary, true)
            if !IsPrivateOwnerAcl(initial, privateAcl) {
                throw IOException("Staged file '$temporary' was not created with its protected current-user DACL.")
            }
            inspectStage?.Invoke(handle)
            if expectation != nil { expectation.StagedIdentity = Identity(handle, temporary) }
            {
                using let borrowed = SafeFileHandle(handle.DangerousGetHandle(), false)
                using let stream = FileStream(borrowed, FileAccess.Write)
                if access != nil {
                    if applyDacl != nil { applyDacl(handle) }
                    else { PreserveDacl(handle, temporary, access) }
                }
                write(stream)
                flush(stream, durable)
            }
            var inherited RawSecurityDescriptor? = nil
            AtomicFileWriter.ReplaceWithRetry(true, () -> {
                if access != nil && !SameDacl(GetDacl(handle, temporary), access) {
                    throw IOException("The staged DACL changed before commit: '$temporary'.")
                }
                validate()
                if !exists { inherited = DefaultFileSecurity(parent, target) }
                let error = RenameHandle(handle, target, exists)
                if error != 0 {
                    throw Win32Failure("Cannot commit the atomic write", target, error)
                }
            }, delay)
            renamed = true
            // Share modes do not prevent security-only opens. Keep the stage private until it has the final name.
            let finalSecurity = inherited
            if finalSecurity != nil {
                applyDacl?.Invoke(handle)
                ApplyDefaultFileSecurity(handle, target, finalSecurity)
            }
            committed = true
            if durable && FlushFile(handle) == 0 {
                let failure = Win32Failure("Cannot flush the published file", target, Marshal.GetLastPInvokeError())
                throw IOException("Atomic write published '$target', but its durable commit is unconfirmed.", failure)
            }
        } catch (failure Exception) {
            if committed { rethrow }
            try {
                RollBackStage(handle, if renamed { target } else { temporary }, renamed)
            } catch (cleanup Exception) {
                throw AggregateException("Atomic write and file cleanup both failed.", failure, cleanup)
            }
            rethrow
        }
    }

    private func RollBackStage(handle SafeFileHandle, path string, renamed bool) {
        var posixError = 0
        if renamed {
            var flags = DeleteDisposition | PosixDisposition
            // The link is unlinked when this handle closes, even if a metadata-only handle stays open.
            if SetDispositionEx(handle, DeleteInfoEx, ref flags, 4) != 0 { return }
            posixError = Marshal.GetLastPInvokeError()
        }
        var remove = uint8(1)
        if SetDisposition(handle, DeleteInfo, ref remove, 1) == 0 {
            let failure = Win32Failure("Cannot remove uncommitted file", path, Marshal.GetLastPInvokeError())
            if !renamed { throw failure }
            throw AggregateException("Both Windows rollback dispositions failed.",
                Win32Failure("Cannot unlink the uncommitted file with POSIX semantics", path, posixError), failure)
        }
        if renamed {
            throw Win32Failure("Marked the uncommitted file for deletion, but immediate removal is not guaranteed",
                path, posixError)
        }
    }

    private func DefaultFileSecurity(parent SafeFileHandle, path string) RawSecurityDescriptor {
        let parentSecurity = GetDacl(parent, path)
        let parentBytes = [parentSecurity.BinaryLength]uint8
        parentSecurity.GetBinaryForm(parentBytes, 0)
        let parentBuffer = Marshal.AllocHGlobal(parentBytes.Length)
        try {
            Marshal.Copy(parentBytes, 0, parentBuffer, parentBytes.Length)
            using let identity = WindowsIdentity.GetCurrent()
            let mapping = WindowsFileGenericMapping{Read: 0x120089, Write: 0x120116, Execute: 0x1200A0, All: 0x1F01FF}
            // Without a creator descriptor, Windows uses TokenOwner, not TokenUser.
            if CreatePrivateObjectSecurityEx(parentBuffer, IntPtr.Zero, out let descriptor,
                IntPtr.Zero, 0, 1, identity.AccessToken, in mapping) == 0 { // SEF_DACL_AUTO_INHERIT
                throw Win32Failure("Cannot derive the default file security", path, Marshal.GetLastPInvokeError())
            }
            var security = descriptor
            try {
                return ReadDacl(security, path)
            } finally {
                let _ = DestroyPrivateObjectSecurity(ref security)
            }
        } finally {
            Marshal.FreeHGlobal(parentBuffer)
        }
    }

    internal func DefaultFileSecurityUpdate(expected RawSecurityDescriptor, path string) (uint32, RawSecurityDescriptor) {
        let owner = expected.Owner ?? throw IOException("Cannot determine the default owner for '$path'.")
        return (OwnerInformation | DaclInformation, DaclUpdate(expected, owner))
    }

    private func ApplyDefaultFileSecurity(handle SafeFileHandle, path string, expected RawSecurityDescriptor) {
        let (information, requested) = DefaultFileSecurityUpdate(expected, path)
        // An owner-only update could grant implicit WRITE_DAC before an inherited OWNER RIGHTS ACE takes effect.
        let status = SetSecurityDescriptor(handle, information, requested)
        if status < 0 {
            throw Win32Failure("Cannot set the default file owner and DACL", path, NtError(status))
        }
        let final = GetDacl(handle, path, true)
        if !requested.Owner!!.Equals(final.Owner) || !SameDacl(final, expected) {
            throw IOException("File '$path' does not have its default owner and inherited DACL. " +
                "Expected ${DaclSummary(expected)}; actual ${DaclSummary(final)}. " +
                "ACE match: ${SameAces(final.DiscretionaryAcl, expected.DiscretionaryAcl)}.")
        }
    }

    private func PrivateStageDescriptor() RawSecurityDescriptor {
        using let identity = WindowsIdentity.GetCurrent()
        let user = identity.User
        if user == nil { throw IOException("Cannot identify the Windows user who will own the staging file.") }
        let acl = RawAcl(2, 1)
        acl.InsertAce(0, CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
            int32(FileSystemRights.FullControl), user, false, nil))
        return RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected,
            user, nil, nil, acl)
    }

    internal func CreatePrivateDirectory(parentPath string, path string) SafeFileHandle {
        using let parent = PinDirectory(parentPath, true, readDacl: true, addSubdirectory: true)
        using let identity = WindowsIdentity.GetCurrent()
        let owner = identity.User!!
        if (Attributes(parent, parentPath) & 0x410) != 0x10 ||
            !LaunchDirectory.WindowsOwnedAndPrivate(GetDacl(parent, parentPath, true), owner) ||
            !SupportsAcls(parent, parentPath) {
            throw IOException("The pinned data directory is not private.")
        }

        let acl = RawAcl(2, 3)
        let principals = []SecurityIdentifier{owner, SecurityIdentifier(WellKnownSidType.LocalSystemSid, nil),
            SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, nil)}
        for i in 0 ... principals.Length {
            acl.InsertAce(i, CommonAce(AceFlags.ContainerInherit | AceFlags.ObjectInherit, AceQualifier.AccessAllowed,
                int32(FileSystemRights.FullControl), principals[i], false, nil))
        }
        let descriptor = RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected,
            owner, nil, nil, acl)
        // Metadata only: SYNCHRONIZE | READ_CONTROL | FILE_READ_ATTRIBUTES.
        let child = CreateStage(parent, path, 0x120080u, false, descriptor, directory: true)
        try {
            let actual = GetDacl(child, path, true)
            if (Attributes(child, path) & 0x410) != 0x10 ||
                (actual.ControlFlags & ControlFlags.DiscretionaryAclProtected) == ControlFlags.None ||
                !LaunchDirectory.WindowsOwnedAndPrivate(actual, owner) {
                throw IOException("The new temporary directory is not private.")
            }
            return child
        } catch (Exception) {
            ClosePrivateDirectory(child, path)
            rethrow
        }
    }

    internal func ClosePrivateDirectory(directory SafeFileHandle, path string) {
        try {
            // Use the held directory's current name, not the exported path, and verify any reopen by identity.
            let current = FinalPath(directory, path, true)
            let name = Marshal.StringToHGlobalUni(current)
            try {
                using let removal = CreateFile(name, 0x10080u, 7, IntPtr.Zero, 3,
                    OpenReparsePoint | DirectoryFlags, IntPtr.Zero)
                if removal.IsInvalid || (Attributes(removal, current) & 0x410) != 0x10 ||
                    Identity(removal, current) != Identity(directory, path) { return }
                var remove = uint8(1)
                // The kernel refuses to mark a nonempty directory for deletion.
                let _ = SetDisposition(removal, DeleteInfo, ref remove, 1)
            } finally {
                Marshal.FreeHGlobal(name)
            }
        } catch (IOException) {
            // If identity cannot be verified, leave the directory alone.
        } finally {
            directory.Dispose()
        }
    }

    private func CreateStage(parent SafeFileHandle, path string, access uint32, durable bool,
                             privateAcl RawSecurityDescriptor, directory bool = false, allowPathFallback bool = true) SafeFileHandle {
        let name = Path.GetFileName(path)
        let characters = Marshal.StringToHGlobalUni(name)
        let text = Marshal.AllocHGlobal(Marshal.SizeOf[WindowsUnicodeName]())
        let bytes = [privateAcl.BinaryLength]uint8
        let descriptor = Marshal.AllocHGlobal(bytes.Length)
        try {
            privateAcl.GetBinaryForm(bytes, 0)
            Marshal.Copy(bytes, 0, descriptor, bytes.Length)
            let length = uint16(name.Length * 2)
            Marshal.StructureToPtr[WindowsUnicodeName](WindowsUnicodeName{Length: length, Capacity: uint16(length + 2), Buffer: characters}, text, false)
            let attributes = WindowsObjectAttributes{Length: uint32(Marshal.SizeOf[WindowsObjectAttributes]()),
                Root: parent.DangerousGetHandle(), Name: text, Flags: 0x40, Security: descriptor}
            let options = OpenReparsePoint | (if directory { 0x21u } else { 0x60u }) |
                (if durable { 2u } else { 0u }) // FILE_WRITE_THROUGH
            // Files stay exclusively held until rename; temporary directories are shared with children.
            let status = NtCreateFile(out let handle, access, in attributes, out _, IntPtr.Zero,
                                      0x80, (if directory { 7u } else { 0u }), 2, options, IntPtr.Zero, 0)
            if status < 0 {
                let error = NtError(status)
                // Some redirectors cannot open relative to a directory handle.
                if allowPathFallback && !directory && (error == 1 || error == 50 || error == 87) {
                    let absolute = Marshal.StringToHGlobalUni(ExtendedPath(path))
                    try {
                        let flags = OpenReparsePoint | 0x80 | (if durable { 0x80000000u } else { 0u })
                        let security = WindowsSecurityAttributes{Length: uint32(Marshal.SizeOf[WindowsSecurityAttributes]()),
                            Descriptor: descriptor}
                        let fallback = CreateFileWithSecurity(absolute, access, 0, in security, 1, flags, IntPtr.Zero)
                        if !fallback.IsInvalid { return fallback }
                        let fallbackError = Marshal.GetLastPInvokeError()
                        fallback.Dispose()
                        throw Win32Failure("Cannot create the staging file", path, fallbackError)
                    } finally {
                        Marshal.FreeHGlobal(absolute)
                    }
                }
                throw Win32Failure("Cannot create the staging file", path, error)
            }
            return SafeFileHandle(handle, true)
        } finally {
            GC.KeepAlive(parent)
            Marshal.FreeHGlobal(descriptor)
            Marshal.FreeHGlobal(text)
            Marshal.FreeHGlobal(characters)
        }
    }

    private func RenameHandle(stage SafeFileHandle, target string, replace bool, parent SafeFileHandle? = nil) int32 {
        // FILE_RENAME_INFO: BOOLEAN, aligned RootDirectory, DWORD, inline UTF-16.
        let characters = (if parent == nil { ExtendedPath(target) } else { target }).ToCharArray()
        let lengthOffset = 2 * IntPtr.Size
        let nameOffset = lengthOffset + 4
        let size = nameOffset + characters.Length * 2 + 2
        let buffer = Marshal.AllocHGlobal(size)
        try {
            Marshal.WriteIntPtr(buffer, if replace { IntPtr(1) } else { IntPtr.Zero })
            Marshal.WriteIntPtr(buffer, IntPtr.Size, parent?.DangerousGetHandle() ?? IntPtr.Zero)
            Marshal.WriteInt32(buffer, lengthOffset, characters.Length * 2)
            Marshal.Copy(characters, 0, IntPtr.Add(buffer, nameOffset), characters.Length)
            Marshal.WriteInt16(buffer, nameOffset + characters.Length * 2, 0)
            if parent != nil {
                let result = NtSetInformationFile(stage, out _, buffer, uint32(size), 10) // FileRenameInformation
                return if result >= 0 { 0 } else { NtError(result) }
            }
            return if SetRename(stage, 3, buffer, uint32(size)) != 0 { 0 } else { Marshal.GetLastPInvokeError() }
        } finally {
            GC.KeepAlive(parent)
            Marshal.FreeHGlobal(buffer)
        }
    }

    internal func EnsurePrivateLogDirectory(path string) {
        using let parent = PinDirectory(Path.GetDirectoryName(path)!!, true, addSubdirectory: true)
        if (Attributes(parent, path) & 0x410) != 0x10 || !SupportsAcls(parent, path) {
            throw UnauthorizedAccessException()
        }
        try {
            using let child = CreateStage(parent, path, 0x120080u, false, PrivateStageDescriptor(), directory: true)
        } catch (error IOException) when ((error.HResult & 0xffff) is 80 or 183) {
            // A concurrent creator won; the pinned open still validates its ACL.
        }
    }

    internal func OpenRewindRoot(root string) SafeFileHandle {
        // A UNC or device root need not give stable local file identities or relative opens.
        if root.Length != 3 || !char.IsAsciiLetter(root[0]) || root[1] != ':' || root[2] != '\\' ||
            DriveInfo(root).DriveType == DriveType.Network {
            throw IOException("The rewind session directory must be on a local volume.")
        }
        let handle = PinDirectory(root, true)
        try {
            CheckRewindDirectory(handle, root)
            if !string.Equals(FinalPath(handle, root, false).TrimEnd('\\'), ExtendedPath(root).TrimEnd('\\'),
                StringComparison.OrdinalIgnoreCase) {
                throw IOException("The rewind volume root resolves to a different directory.")
            }
            using let observed = PinDirectory(root, true)
            CheckRewindIdentity(handle, observed, root)
            return handle
        } catch (Exception) {
            handle.Dispose()
            rethrow
        }
    }

    internal func OpenRewindDirectory(parent SafeFileHandle, name string, create bool, privateOnly bool,
                                      beforeIdentityCheck Action[string]?) SafeFileHandle {
        // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, plus READ_CONTROL and create rights for private directories.
        let access = if privateOnly { 0x20087u } else { 0x81u }
        var child SafeFileHandle? = nil
        if create {
            try {
                child = CreateStage(parent, name, access | 0x100000u, false, PrivateStageDescriptor(), directory: true)
            } catch (error IOException) when ((error.HResult & 0xFFFF) is 80 or 183) {
                // Open the existing entry relative to the same parent; never follow a collision.
            }
        }
        let opened = child ?? OpenLogEntry(parent, name, 1, access, 7)
            ?? throw IOException("The rewind directory '$name' is missing.")
        try {
            CheckRewindDirectory(opened, name)
            beforeIdentityCheck?.Invoke(name)
            using let observed = OpenLogEntry(parent, name, 1, 0x80, 7)
            CheckRewindIdentity(opened, observed, name)
            return opened
        } catch (Exception) {
            opened.Dispose()
            rethrow
        }
    }

    internal func RequirePrivateRewindDirectory(handle SafeFileHandle, name string) {
        CheckRewindDirectory(handle, name)
        using let user = WindowsIdentity.GetCurrent()
        if !SupportsAcls(handle, name) || !LaunchDirectory.WindowsOwnedAndPrivate(GetDacl(handle, name, true), user.User) {
            throw IOException("The rewind directory '$name' is not private.")
        }
    }

    internal func WriteRewindBlob(parent SafeFileHandle, staging string, name string, bytes []uint8) {
        let acl = PrivateStageDescriptor()
        // DELETE | READ_CONTROL | SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_WRITE_DATA.
        using let handle = CreateStage(parent, staging, 0x130082u, false, acl, allowPathFallback: false)
        try {
            CheckLogEntry(handle, staging)
            if !IsPrivateOwnerAcl(GetDacl(handle, staging, true), acl) {
                throw IOException("The rewind staging file is not private.")
            }
            let _ = Identity(handle, staging)
            RandomAccess.Write(handle, bytes, 0L)
            RandomAccess.FlushToDisk(handle)
            let error = RenameHandle(handle, name, true, parent)
            if error != 0 { throw Win32Failure("Cannot publish the rewind backup", name, error) }
        } catch (Exception) {
            RollBackStage(handle, staging, false)
            rethrow
        }
    }

    internal func OpenRewindBlob(parent SafeFileHandle, name string) FileStream? {
        guard let handle = OpenLogEntry(parent, name, 1, 0x81, 3) else { return nil }
        try {
            if (Attributes(handle, name) & 0x450) != 0 {
                handle.Dispose()
                return nil
            }
            using let observed = OpenLogEntry(parent, name, 1, 0x80, 7)
            CheckRewindIdentity(handle, observed, name)
            return FileStream(handle, FileAccess.Read, 1)
        } catch (Exception) {
            handle.Dispose()
            rethrow
        }
    }

    private func CheckRewindDirectory(handle SafeFileHandle, name string) {
        if (Attributes(handle, name) & 0x410) != 0x10 {
            throw IOException("The rewind directory '$name' is not a directory or is a reparse point.")
        }
    }

    private func CheckRewindIdentity(opened SafeFileHandle, observed SafeFileHandle?, name string) {
        if observed == nil || Identity(opened, name) != Identity(observed, name) {
            throw IOException("The rewind entry '$name' changed identity.")
        }
    }

    internal func CreatePrivateLogEntry(parent SafeFileHandle, name string) SafeFileHandle {
        let expected = PrivateStageDescriptor()
        // The synchronous NtCreateFile path requires explicit SYNCHRONIZE access.
        let rights = FileSystemRights.Write | FileSystemRights.ReadPermissions |
            FileSystemRights.ReadAttributes | FileSystemRights.Synchronize
        let entry = CreateStage(parent, name, uint32(rights), false, expected, allowPathFallback: false)
        try {
            CheckLogEntry(entry, name)
            if !IsPrivateOwnerAcl(GetDacl(entry, name, true), expected) { throw UnauthorizedAccessException() }
            return entry
        } catch (Exception) {
            entry.Dispose()
            rethrow
        }
    }

    internal func PinLogDirectory(path string, privateOnly bool = false) SafeFileHandle {
        let handle = PinDirectory(path, true, readDacl: privateOnly)
        try {
            if (Attributes(handle, path) & 0x410) != 0x10 {
                throw IOException("The log directory must be a directory and must not be a link.")
            }
            if privateOnly {
                let expected = PrivateStageDescriptor()
                let actual = GetDacl(handle, path, true)
                if !IsPrivateOwnerAcl(actual, expected) {
                    throw UnauthorizedAccessException()
                }
            }
            return handle
        } catch (Exception) {
            handle.Dispose()
            rethrow
        }
    }

    internal func OpenLogEntry(parent SafeFileHandle, name string, disposition uint32,
                               access uint32, share uint32) SafeFileHandle? {
        let characters = Marshal.StringToHGlobalUni(name)
        let text = Marshal.AllocHGlobal(Marshal.SizeOf[WindowsUnicodeName]())
        try {
            let length = uint16(name.Length * 2)
            Marshal.StructureToPtr[WindowsUnicodeName](WindowsUnicodeName{Length: length, Capacity: uint16(length + 2), Buffer: characters}, text, false)
            let attributes = WindowsObjectAttributes{Length: uint32(Marshal.SizeOf[WindowsObjectAttributes]()),
                Root: parent.DangerousGetHandle(), Name: text, Flags: 0x40}
            // Open synchronously, with SYNCHRONIZE, and inspect any reparse point rather than following it.
            let result = NtCreateFile(out let handle, access | 0x100000u, in attributes, out _, IntPtr.Zero,
                0x80, share, disposition, OpenReparsePoint | 0x20, IntPtr.Zero, 0)
            if result >= 0 { return SafeFileHandle(handle, true) }
            let error = NtError(result)
            if disposition == 1 && (error == 2 || error == 3) { return nil }
            throw Win32Failure("Cannot open the log entry", name, error)
        } finally {
            GC.KeepAlive(parent)
            Marshal.FreeHGlobal(text)
            Marshal.FreeHGlobal(characters)
        }
    }

    internal func OpenWorkspaceReadNoFollow(parentPath string, name string) FileStream? {
        using let parent = PinLogDirectory(parentPath)
        let handle = OpenLogEntry(parent, name, 1, 0x81, 7) // FILE_READ_DATA | FILE_READ_ATTRIBUTES
        if handle == nil { return nil }
        try {
            if (Attributes(handle, name) & 0x450) == 0 { return FileStream(handle, FileAccess.Read) }
        } catch (Exception) {
            handle.Dispose()
            rethrow
        }
        handle.Dispose()
        return nil
    }

    internal func CheckLogEntry(handle SafeFileHandle, name string) {
        if (Attributes(handle, name) & 0x450) != 0 { throw IOException("A log file must be a regular file.") }
    }

    internal func RotateLogEntry(parent SafeFileHandle, source string, target string) {
        using let handle = OpenLogEntry(parent, source, 1, 0x10080, 7) // DELETE | FILE_READ_ATTRIBUTES
        if handle == nil { return }
        CheckLogEntry(handle, source)
        let error = RenameHandle(handle, target, true, parent)
        if error != 0 { throw Win32Failure("Cannot rotate the log entry", source, error) }
    }

    internal func ListLogEntries(parent SafeFileHandle) List[string] {
        let names = List[string]()
        let size = 65536
        let buffer = Marshal.AllocHGlobal(size)
        try {
            var kind = 15 // FileFullDirectoryRestartInfo, then FileFullDirectoryInfo.
            while GetFileInfo(parent, kind, buffer, uint32(size)) != 0 {
                kind = 14
                var offset = 0
                while true {
                    // FILE_FULL_DIR_INFO: NextEntryOffset at 0, FileNameLength at 60, FileName at 68.
                    let length = Marshal.ReadInt32(buffer, offset + 60)
                    let name = Marshal.PtrToStringUni(buffer + offset + 68, length / 2)
                    if name != "." && name != ".." { names.Add(name) }
                    let next = Marshal.ReadInt32(buffer, offset)
                    if next == 0 { break }
                    offset += next
                }
            }
            let error = Marshal.GetLastPInvokeError()
            if error != 18 { throw Win32Failure("Cannot list the log directory", ".", error) } // ERROR_NO_MORE_FILES
            return names
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    internal func ReadLogEntryModified(parent SafeFileHandle, name string) DateTime? {
        using let handle = OpenLogEntry(parent, name, 1, 0x80, 7) // FILE_READ_ATTRIBUTES
        if handle == nil { return nil }
        CheckLogEntry(handle, name)
        let buffer = Marshal.AllocHGlobal(52)
        try {
            if GetBasicInfo(handle, buffer) == 0 { throw Win32Failure("Cannot inspect the log entry", name, Marshal.GetLastPInvokeError()) }
            return DateTime.FromFileTimeUtc(Marshal.ReadInt64(buffer, 20)) // BY_HANDLE_FILE_INFORMATION.ftLastWriteTime
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    internal func DeleteLogEntry(parent SafeFileHandle, name string) {
        using let handle = OpenLogEntry(parent, name, 1, 0x10080, 7) // DELETE | FILE_READ_ATTRIBUTES
        if handle == nil { return }
        CheckLogEntry(handle, name)
        var flags = DeleteDisposition | PosixDisposition
        if SetDispositionEx(handle, DeleteInfoEx, ref flags, 4) != 0 { return }
        var remove = uint8(1)
        if SetDisposition(handle, DeleteInfo, ref remove, 1) == 0 {
            throw Win32Failure("Cannot delete the log entry", name, Marshal.GetLastPInvokeError())
        }
    }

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

    internal func CanonicalLockTarget(path string) string {
        let (resolved, _) = AtomicFileWriter.ResolveWindowsTarget(path)
        let parentPath = Path.GetDirectoryName(resolved)!!
        using let parent = PinDirectory(parentPath, false)
        return Path.Combine(FinalPath(parent, parentPath, true), Path.GetFileName(resolved))
    }

    internal func TryOpenLease(path string, existingOnly bool = false) SafeFileHandle? {
        let name = Marshal.StringToHGlobalUni(ExtendedPath(path))
        try {
            // OPEN_EXISTING or OPEN_ALWAYS, exclusive data access, and do not follow reparse points.
            let handle = CreateFile(name, 0xC0000000u, 0, IntPtr.Zero, if existingOnly { 3u } else { 4u }, OpenReparsePoint, IntPtr.Zero)
            if handle.IsInvalid {
                let error = Marshal.GetLastPInvokeError()
                handle.Dispose()
                if error == 32 || error == 33 { return nil }
                if existingOnly && error == 2 { throw FileNotFoundException(nil, path) }
                throw Win32Failure("Cannot open the file lease", path, error)
            }
            try {
                if (Attributes(handle, path) & 0x410) != 0 {
                    throw IOException("The lock entry is not a regular file: '$path'.")
                }
                return handle
            } catch (Exception) {
                handle.Dispose()
                rethrow
            }
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    private func ExtendedPath(fullPath string) string {
        if fullPath.StartsWith("\\\\?\\", StringComparison.Ordinal) || fullPath.StartsWith("\\\\.\\", StringComparison.Ordinal) {
            return fullPath
        }
        return if fullPath.StartsWith("\\\\", StringComparison.Ordinal) {
            "\\\\?\\UNC\\" + fullPath.Substring(2)
        } else { "\\\\?\\" + fullPath }
    }

    internal func ResolveLinkReferent(path string) string {
        let name = Marshal.StringToHGlobalUni(ExtendedPath(path))
        try {
            using let handle = CreateFile(name, 0x80, 7, IntPtr.Zero, 3, DirectoryFlags, IntPtr.Zero)
            if handle.IsInvalid {
                let error = Marshal.GetLastPInvokeError()
                let failure = Win32Failure("Cannot open the symbolic link referent", path, error)
                if error == 2 || error == 3 { throw FileNotFoundException(failure.Message, path, failure) }
                throw failure
            }
            if (Attributes(handle, path) & 0x10) != 0 {
                throw IOException("Atomic write requires a file destination: '$path'.")
            }
            // Retain the native \\?\UNC\ prefix: removing \\?\ makes UNC\... relative.
            return FinalPath(handle, path, false)
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    private func FinalPath(handle SafeFileHandle, path string, preferVolumeGuid bool) string {
        let buffer = Marshal.AllocHGlobal(65536)
        try {
            // A volume GUID gives the move a local, canonical namespace independent of drive aliases.
            var length = if preferVolumeGuid { GetFinalPath(handle, buffer, 32768, 1) } else { 0u }
            if length == 0 { length = GetFinalPath(handle, buffer, 32768, 0) }
            if length == 0 { throw Win32Failure("Cannot obtain a normalized destination path", path, Marshal.GetLastPInvokeError()) }
            if length >= 32768 { throw IOException("Destination path is too long: '$path'.") }
            return Marshal.PtrToStringUni(buffer, int32(length))
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    internal func CaptureBaseline(path string, maxBytes int32?) AtomicFileBaseline? {
        using let handle = OpenReadFile(path, noFollow: true)
        if handle == nil { return nil }
        let needsFilterOpen = RequiresFilterOpen(handle, path)
        let identity = Identity(handle, path)
        using let reopened = if needsFilterOpen { OpenReadFile(path, noFollow: false) } else { nil }
        if needsFilterOpen && (reopened == nil || Identity(reopened, path) != identity) {
            throw AtomicFileWriter.DestinationChanged(path)
        }
        using let stream = FileStream(reopened ?? handle, FileAccess.Read)
        return AtomicFileBaseline(AtomicFileRead.ReadBytes(stream, maxBytes), identity)
    }

    private func OpenReadFile(path string, noFollow bool) SafeFileHandle? {
        let name = Marshal.StringToHGlobalUni(ExtendedPath(path))
        try {
            // GENERIC_READ, share read/write/delete, and anonymous SECURITY_SQOS_PRESENT.
            let flags = (if noFollow { OpenReparsePoint } else { 0u }) | 0x00100000u
            let handle = CreateFile(name, 0x80000000u, 7, IntPtr.Zero, 3, flags, IntPtr.Zero)
            if !handle.IsInvalid { return handle }
            let error = Marshal.GetLastPInvokeError()
            handle.Dispose()
            if error == 2 || error == 3 { return nil }
            let failure = Win32Failure("Cannot open the file for reading", path, error)
            if error == 5 { throw UnauthorizedAccessException(failure.Message, failure) }
            throw failure
        } finally {
            Marshal.FreeHGlobal(name)
        }
    }

    private func RequiresFilterOpen(handle SafeFileHandle, path string) bool {
        let buffer = Marshal.AllocHGlobal(8)
        try {
            if GetFileInfo(handle, 9, buffer, 8) == 0 { // FileAttributeTagInfo
                throw Win32Failure("Cannot inspect the file for reading", path, Marshal.GetLastPInvokeError())
            }
            let attributes = FileAttributes(Marshal.ReadInt32(buffer))
            if (attributes & FileAttributes.Directory) != FileAttributes.None {
                throw IOException("Cannot read a directory as a file: '$path'.")
            }
            if (attributes & FileAttributes.ReparsePoint) == FileAttributes.None { return false }
            if (Marshal.ReadInt32(buffer, 4) & 0x20000000) != 0 { // IsReparseTagNameSurrogate
                throw FileReadNameSurrogateException(path)
            }
            return true
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func OpenFile(path string, readDacl bool) SafeFileHandle? {
        let name = Marshal.StringToHGlobalUni(ExtendedPath(path))
        try {
            let access = 0x80u | (if readDacl { 0x20000u } else { 0u })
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

    private func PinDirectory(path string, noFollow bool, readDacl bool = false, addSubdirectory bool = false) SafeFileHandle {
        let name = Marshal.StringToHGlobalUni(ExtendedPath(path))
        try {
            let flags = DirectoryFlags | (if noFollow { OpenReparsePoint } else { 0u })
            // FILE_LIST_DIRECTORY is data access and enforces the share mode; READ_ATTRIBUTES alone does not.
            let access = 0x81u | (if readDacl { 0x20000u } else { 0u }) | (if addSubdirectory { 0x24u } else { 0u })
            let handle = CreateFile(name, access, 3, IntPtr.Zero, 3, flags, IntPtr.Zero)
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

    internal func Identity(handle SafeFileHandle, path string) (int64, int64, int64) {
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
        // FileFsAttributeInformation is supported by SMB; GetVolumeInformationByHandleW isn't.
        let buffer = Marshal.AllocHGlobal(65536)
        try {
            let status = NtQueryVolumeInformationFile(handle, out let io, buffer, 65536, 5)
            if status < 0 {
                throw Win32Failure("Cannot identify the staged file's volume capabilities", path, NtError(status))
            }
            // FILE_FS_ATTRIBUTE_INFORMATION: flags, component length, filesystem name length and name.
            if io.Information < 12 { throw IOException("Incomplete volume capabilities for '$path'.") }
            return (Marshal.ReadInt32(buffer) & 8) != 0 // FILE_PERSISTENT_ACLS
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func PreserveDacl(handle SafeFileHandle, temporary string, expected RawSecurityDescriptor) {
        // Reapplying an already inherited DACL can change its inheritance state.
        let inherited = GetDacl(handle, temporary)
        if SameDacl(inherited, expected) { return }
        let status = SetSecurityDescriptor(handle, DaclInformation, DaclUpdate(expected, nil))
        let autoInherited = (expected.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != ControlFlags.None
        let native = GetDacl(handle, temporary)
        if status >= 0 && SameDacl(native, expected) { return }

        let isProtected = (expected.ControlFlags & ControlFlags.DiscretionaryAclProtected) != ControlFlags.None
        let protection = if isProtected { 0x80000000u } else { 0x20000000u }
        let acl = expected.DiscretionaryAcl
        let applied = ApplyAcl(handle, temporary, acl, protection)
        if SameDacl(applied, expected) { return }
        var actual = applied
        if autoInherited && !isProtected && acl != nil {
            // Ask the filesystem to derive inherited ACEs from the shared parent, not from copied entries.
            let explicitAcl = RawAcl(acl.Revision, acl.Count)
            var i = 0
            while i < acl.Count {
                let ace = acl[i]
                if (ace.AceFlags & AceFlags.Inherited) == AceFlags.None { explicitAcl.InsertAce(explicitAcl.Count, ace) }
                i++
            }
            actual = ApplyAcl(handle, temporary, explicitAcl, protection)
            if SameDacl(actual, expected) { return }
        }
        throw IOException("Staged file '$temporary' does not have the target DACL and inheritance flags. " +
            "Expected ${DaclSummary(expected)}; inherited ${DaclSummary(inherited)}; " +
            "native ${DaclSummary(native)} (NTSTATUS 0x${status:X8}); applied ${DaclSummary(applied)}; " +
            "final ${DaclSummary(actual)}. ACE match: native ${SameAces(native.DiscretionaryAcl, acl)}, " +
            "applied ${SameAces(applied.DiscretionaryAcl, acl)}, final ${SameAces(actual.DiscretionaryAcl, acl)}.")
    }

    private func DaclUpdate(expected RawSecurityDescriptor, owner SecurityIdentifier?) RawSecurityDescriptor {
        // Supply the descriptor, not just its ACL, so the kernel receives the inheritance control bits.
        if (expected.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) == ControlFlags.None { return expected }
        return RawSecurityDescriptor(expected.ControlFlags | ControlFlags.DiscretionaryAclAutoInheritRequired,
            owner, nil, nil, expected.DiscretionaryAcl)
    }

    private func SetSecurityDescriptor(handle SafeFileHandle, information uint32, requested RawSecurityDescriptor) int32 {
        let descriptor = [requested.BinaryLength]uint8
        requested.GetBinaryForm(descriptor, 0)
        let buffer = Marshal.AllocHGlobal(descriptor.Length)
        try {
            Marshal.Copy(descriptor, 0, buffer, descriptor.Length)
            return NtSetSecurityObject(handle, information, buffer)
        } finally {
            Marshal.FreeHGlobal(buffer)
        }
    }

    private func ApplyAcl(handle SafeFileHandle, temporary string, acl RawAcl?, protection uint32) RawSecurityDescriptor {
        let bytes = AclBytes(acl)
        let dacl = if bytes.Length != 0 { Marshal.AllocHGlobal(bytes.Length) } else { IntPtr.Zero }
        try {
            if dacl != IntPtr.Zero { Marshal.Copy(bytes, 0, dacl, bytes.Length) }
            let applied = SetSecurityInfo(handle, FileObject, DaclInformation | protection,
                                          IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero)
            if applied != 0 { throw Win32Failure("Cannot preserve the target DACL", temporary, applied) }
            return GetDacl(handle, temporary)
        } finally {
            Marshal.FreeHGlobal(dacl)
        }
    }

    private func GetDacl(handle SafeFileHandle, path string, readOwner bool = false) RawSecurityDescriptor {
        let info = DaclInformation | (if readOwner { OwnerInformation } else { 0u })
        let result = GetSecurityInfo(handle, FileObject, info, IntPtr.Zero, IntPtr.Zero,
                                    IntPtr.Zero, IntPtr.Zero, out let descriptor)
        if result != 0 { throw Win32Failure("Cannot verify the staged DACL", path, result) }
        try {
            return ReadDacl(descriptor, path)
        } finally {
            let _ = LocalFree(descriptor)
        }
    }

    private func SameDacl(actual RawSecurityDescriptor, expected RawSecurityDescriptor) bool {
        if (expected.ControlFlags & DaclFlags) != (actual.ControlFlags & DaclFlags) { return false }
        return SameAces(actual.DiscretionaryAcl, expected.DiscretionaryAcl)
    }

    private func IsPrivateOwnerAcl(actual RawSecurityDescriptor, expected RawSecurityDescriptor) bool {
        let flags = ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected
        return expected.Owner!!.Equals(actual.Owner) && (actual.ControlFlags & flags) == flags &&
            SameAces(actual.DiscretionaryAcl, expected.DiscretionaryAcl)
    }

    private func SameAces(left RawAcl?, right RawAcl?) bool {
        if left == nil || right == nil { return left == nil && right == nil }
        if left.Count != right.Count { return false }
        // Only consecutive ordinary allows or consecutive ordinary denies commute.
        // Never reorder other ACE types or move a deny across an allow.
        var i = 0
        while i < left.Count {
            if left[i].Equals(right[i]) {
                i++
                continue
            }
            let kind = left[i].AceType
            if kind != AceType.AccessAllowed && kind != AceType.AccessDenied { return false }
            var end = i
            while end < left.Count && left[end].AceType == kind && right[end].AceType == kind { end++ }
            if end == i { return false }
            let used = [end - i]bool
            var j = i
            while j < end {
                var k = i
                while k < end && (used[k - i] || !left[j].Equals(right[k])) { k++ }
                if k == end { return false }
                used[k - i] = true
                j++
            }
            i = end
        }
        return true
    }

    private func DaclSummary(descriptor RawSecurityDescriptor) string ->
        "${descriptor.ControlFlags & DaclFlags}, ${descriptor.DiscretionaryAcl?.Count ?? -1} ACEs"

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

    private func Win32Failure(message string, path string, error int32) IOException ->
        IOException("$message '$path': ${Win32Exception(error).Message}", -2147024896 | error)

    private const DeleteInfo int32 = 4
    private const DeleteInfoEx int32 = 21
    private const DeleteDisposition uint32 = 1
    private const PosixDisposition uint32 = 2
    private const FileObject int32 = 1
    private const OwnerInformation uint32 = 1
    private const DaclInformation uint32 = 4
    private const DaclFlags ControlFlags = ControlFlags.DiscretionaryAclPresent | ControlFlags.DiscretionaryAclProtected |
        ControlFlags.DiscretionaryAclAutoInherited | ControlFlags.DiscretionaryAclAutoInheritRequired
    private const DirectoryFlags uint32 = 0x02000000
    private const OpenReparsePoint uint32 = 0x00200000

    @DllImport("ntdll.dll")
    private func NtCreateFile(out handle nint, access uint32, in attributes WindowsObjectAttributes,
                              out io WindowsIoStatus, allocation nint, fileAttributes uint32, sharing uint32,
                              disposition uint32, options uint32, extendedAttributes nint, extendedSize uint32) int32;
    @DllImport("ntdll.dll")
    private func NtSetInformationFile(handle SafeFileHandle, out io WindowsIoStatus, buffer nint, size uint32, kind int32) int32;
    @DllImport("ntdll.dll", EntryPoint: "RtlNtStatusToDosError")
    private func NtError(status int32) int32;
    @DllImport("ntdll.dll")
    private func NtSetSecurityObject(handle SafeFileHandle, info uint32, descriptor nint) int32;
    @DllImport("ntdll.dll")
    private func NtQueryVolumeInformationFile(handle SafeFileHandle, out io WindowsIoStatus, buffer nint,
                                              size uint32, kind int32) int32;
    @DllImport("ntdll.dll")
    private func NtFsControlFile(handle SafeFileHandle, event SafeWaitHandle, apc nint, context nint,
                                 io nint, code uint32, input nint, inputSize uint32, output nint, outputSize uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", SetLastError: true)
    private func CreateFile(name nint, access uint32, sharing uint32, security nint, disposition uint32,
                            flags uint32, template nint) SafeFileHandle;
    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", SetLastError: true)
    private func CreateFileWithSecurity(name nint, access uint32, sharing uint32, in security WindowsSecurityAttributes,
                                        disposition uint32, flags uint32, template nint) SafeFileHandle;
    @DllImport("kernel32.dll", EntryPoint: "GetFinalPathNameByHandleW", SetLastError: true)
    private func GetFinalPath(handle SafeFileHandle, buffer nint, size uint32, flags uint32) uint32;
    @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandleEx", SetLastError: true)
    private func GetFileInfo(handle SafeFileHandle, kind int32, buffer nint, size uint32) int32;
    @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandle", SetLastError: true)
    private func GetBasicInfo(handle SafeFileHandle, buffer nint) int32;
    @DllImport("kernel32.dll", EntryPoint: "FlushFileBuffers", SetLastError: true)
    private func FlushFile(handle SafeFileHandle) int32;

    @DllImport("advapi32.dll")
    private func GetSecurityInfo(handle SafeFileHandle, kind int32, info uint32, owner nint, group nint,
                                 dacl nint, sacl nint, out descriptor nint) int32;

    @DllImport("advapi32.dll", SetLastError: true)
    private func CreatePrivateObjectSecurityEx(parent nint, creator nint, out descriptor nint, objectType nint,
        isDirectory int32, flags uint32, token SafeAccessTokenHandle, in mapping WindowsFileGenericMapping) int32;

    @DllImport("advapi32.dll")
    private func DestroyPrivateObjectSecurity(ref descriptor nint) int32;

    @DllImport("advapi32.dll")
    private func SetSecurityInfo(handle SafeFileHandle, kind int32, info uint32, owner nint, group nint,
                                 dacl nint, sacl nint) int32;

    @DllImport("advapi32.dll")
    private func GetSecurityDescriptorLength(descriptor nint) uint32;

    @DllImport("kernel32.dll")
    private func LocalFree(pointer nint) nint;

    @DllImport("kernel32.dll", EntryPoint: "SetFileInformationByHandle", SetLastError: true)
    private func SetDisposition(handle SafeFileHandle, kind int32, ref remove uint8, size uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "SetFileInformationByHandle", SetLastError: true)
    private func SetDispositionEx(handle SafeFileHandle, kind int32, ref flags uint32, size uint32) int32;

    @DllImport("kernel32.dll", EntryPoint: "SetFileInformationByHandle", SetLastError: true)
    private func SetRename(handle SafeFileHandle, kind int32, buffer nint, size uint32) int32;
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsFileGenericMapping {
    public var Read uint32
    public var Write uint32
    public var Execute uint32
    public var All uint32
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsSecurityAttributes {
    public var Length uint32
    public var Descriptor nint
    public var Inherit int32
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsUnicodeName {
    public var Length uint16
    public var Capacity uint16
    public var Buffer nint
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsObjectAttributes {
    public var Length uint32
    public var Root nint
    public var Name nint
    public var Flags uint32
    public var Security nint
    public var QualityOfService nint
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsIoStatus {
    public var Status nint
    public var Information nuint
}
