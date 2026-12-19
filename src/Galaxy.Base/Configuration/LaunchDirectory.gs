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
            if OperatingSystem.IsMacOS() {
                // A trailing slash can otherwise force resolution of the final symlink.
                let trimmed = path.TrimEnd('/')
                using let directory = UnixFilePermissions.OpenDarwinSearchDirectory(if trimmed.Length == 0 { "/" } else { trimmed })
                let status = CheckUnixPermissions(UnixFilePermissions.Read(directory))
                if status == LaunchDirectoryStatus.Valid && UnixFilePermissions.HasUnsafeDarwinDirectoryAcl(directory) {
                    return LaunchDirectoryStatus.Unsafe
                }
                return status
            }
            if !Directory.Exists(path) { return LaunchDirectoryStatus.Missing }
            if OperatingSystem.IsWindows() {
                return if WindowsOwnedAndPrivate(path) { LaunchDirectoryStatus.Valid } else { LaunchDirectoryStatus.Unsafe }
            }
            return CheckUnixPermissions(UnixFilePermissions.Read(path))
        } catch (IOException) {
            return if Directory.Exists(path) { LaunchDirectoryStatus.Unsafe } else { LaunchDirectoryStatus.Missing }
        } catch (UnauthorizedAccessException) {
            return LaunchDirectoryStatus.Unsafe
        }
    }

    private func CheckUnixPermissions(status UnixFileStatus) LaunchDirectoryStatus {
        if (status.Mode & 0xF000) != 0x4000 { return LaunchDirectoryStatus.Missing }
        return if status.User == UnixFilePermissions.EffectiveUser() && (status.Mode & 0x3F) == 0 {
            LaunchDirectoryStatus.Valid
        } else { LaunchDirectoryStatus.Unsafe }
    }

    @SupportedOSPlatform("windows")
    private func WindowsOwnedAndPrivate(path string) bool {
        using let identity = WindowsIdentity.GetCurrent()
        let security = FileSystemAclExtensions.GetAccessControl(DirectoryInfo(path),
            AccessControlSections.Owner | AccessControlSections.Access)
        let descriptor = RawSecurityDescriptor(security.GetSecurityDescriptorBinaryForm(), 0)
        let owner = descriptor.Owner
        let dacl = descriptor.DiscretionaryAcl
        if owner == nil || !owner.Equals(identity.User) || dacl == nil { return false }

        for i in 0 ... dacl.Count {
            let entry = dacl[i]
            if (entry.AceFlags & AceFlags.InheritOnly) != AceFlags.None { continue }
            if let ace = entry as QualifiedAce {
                if ace.AceQualifier != AceQualifier.AccessAllowed || ace.AccessMask == 0 { continue }
                let principal = ace.SecurityIdentifier
                if !principal.Equals(owner) && !principal.IsWellKnown(WellKnownSidType.LocalSystemSid) &&
                    !principal.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) {
                    return false
                }
            } else {
                return false
            }
        }
        return true
    }
}
