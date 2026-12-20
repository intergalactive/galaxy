package Galaxy.Base.Configuration

import Galaxy.Base.IO
import System
import System.IO
import System.Runtime.Versioning
import System.Security.AccessControl
import System.Security.Principal

public enum LaunchDirectoryStatus { Valid, Missing, Unsafe }

public shared class LaunchDirectory {
    public func Check(path string) LaunchDirectoryStatus {
        // Native path APIs would interpret U+0000 as the end of the path.
        if string.IsNullOrEmpty(path) || path.IndexOf('\0') >= 0 { return LaunchDirectoryStatus.Missing }
        try {
            if OperatingSystem.IsWindows() {
                var fullPath = Path.GetFullPath(path)
                while Path.EndsInDirectorySeparator(fullPath) && fullPath.Length > Path.GetPathRoot(fullPath)!!.Length {
                    fullPath = Path.TrimEndingDirectorySeparator(fullPath)
                }
                let (exists, descriptor) = WindowsAtomicFile.ReadDirectorySecurity(fullPath)
                if !exists { return LaunchDirectoryStatus.Missing }
                using let identity = WindowsIdentity.GetCurrent()
                return if descriptor != nil && WindowsOwnedAndPrivate(descriptor, identity.User) {
                    LaunchDirectoryStatus.Valid
                } else { LaunchDirectoryStatus.Unsafe }
            }
            // A trailing slash can otherwise force resolution of the final symlink.
            let trimmed = path.TrimEnd('/')
            let directoryPath = if trimmed.Length == 0 { "/" } else { trimmed }
            let entry = UnixFilePermissions.ReadLink(directoryPath)
            if entry == nil { return LaunchDirectoryStatus.Missing }
            if (entry.Value.Mode & 0xF000) == 0xA000 { return LaunchDirectoryStatus.Unsafe }
            let status = CheckUnixPermissions(entry.Value)
            if status != LaunchDirectoryStatus.Valid { return status }
            if OperatingSystem.IsMacOS() {
                using let directory = UnixFilePermissions.OpenDarwinSearchDirectory(directoryPath)
                let current = UnixFilePermissions.Read(directory)
                if !entry.Value.SameIdentity(current) || CheckUnixPermissions(current) != LaunchDirectoryStatus.Valid ||
                    UnixFilePermissions.HasUnsafeDarwinDirectoryAcl(directory) {
                    return LaunchDirectoryStatus.Unsafe
                }
            }
            return LaunchDirectoryStatus.Valid
        } catch (PathTooLongException) {
            return LaunchDirectoryStatus.Missing
        } catch (IOException) {
            return LaunchDirectoryStatus.Unsafe
        } catch (UnauthorizedAccessException) {
            return LaunchDirectoryStatus.Unsafe
        } catch (ArgumentException) {
            return LaunchDirectoryStatus.Missing
        }
    }

    internal func CheckUnixPermissions(status UnixFileStatus) LaunchDirectoryStatus {
        if (status.Mode & 0xF000) != 0x4000 { return LaunchDirectoryStatus.Missing }
        return if status.User == UnixFilePermissions.EffectiveUser() && (status.Mode & 0x3F) == 0 {
            LaunchDirectoryStatus.Valid
        } else { LaunchDirectoryStatus.Unsafe }
    }

    @SupportedOSPlatform("windows")
    internal func WindowsOwnedAndPrivate(descriptor RawSecurityDescriptor, user SecurityIdentifier?) bool {
        let owner = descriptor.Owner
        let dacl = descriptor.DiscretionaryAcl
        if owner == nil || !owner.Equals(user) || dacl == nil { return false }

        for i in 0 ... dacl.Count {
            let entry = dacl[i]
            let kind = entry.AceType
            if kind == AceType.AccessDenied || kind == AceType.AccessDeniedObject ||
                kind == AceType.AccessDeniedCallback || kind == AceType.AccessDeniedCallbackObject { continue }
            if kind != AceType.AccessAllowed && kind != AceType.AccessAllowedObject &&
                kind != AceType.AccessAllowedCallback && kind != AceType.AccessAllowedCallbackObject &&
                kind != AceType.AccessAllowedCompound { return false }
            let ace = entry as KnownAce
            if ace == nil { return false }
            let principal = ace.SecurityIdentifier
            let inheritOnly = (entry.AceFlags & AceFlags.InheritOnly) != AceFlags.None
            if !principal.Equals(owner) && !principal.IsWellKnown(WellKnownSidType.WinCreatorOwnerRightsSid) &&
                !principal.IsWellKnown(WellKnownSidType.LocalSystemSid) &&
                !principal.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) &&
                !(inheritOnly && principal.IsWellKnown(WellKnownSidType.CreatorOwnerSid)) { return false }
        }
        return true
    }
}
